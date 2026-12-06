"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.tokenCounts = tokenCounts;
exports.addCounts = addCounts;
exports.totalTokens = totalTokens;
exports.readStoredUsage = readStoredUsage;
const promises_1 = require("node:timers/promises");
const providerContext_1 = require("./providerContext");
function tokenCounts(input, cached, output) {
    const counters = [input, cached, output].filter((value) => value != null);
    if (!counters.length ||
        !counters.every((value) => (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
            Number.isSafeInteger(Number(value)) &&
            Number(value) >= 0))
        return null;
    return { inputTokens: Number(input ?? 0), cacheReadTokens: Number(cached ?? 0), outputTokens: Number(output ?? 0) };
}
function addCounts(a, b) {
    if (!a || !b)
        return a ?? b;
    return {
        inputTokens: a.inputTokens + b.inputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        outputTokens: a.outputTokens + b.outputTokens,
    };
}
function totalTokens(counts) {
    return counts.inputTokens + counts.cacheReadTokens + counts.outputTokens;
}
function usageCounts(usage) {
    return tokenCounts(usage.get(2)?.[0], usage.get(5)?.[0], usage.get(3)?.[0]);
}
function milliseconds(record, key) {
    if (!Buffer.isBuffer(record.get(key)?.[0]))
        return null;
    const time = (0, providerContext_1.nested)(record, key);
    const seconds = time.get(1)?.[0] ?? 0;
    const nanos = time.get(2)?.[0] ?? 0;
    if (typeof seconds !== 'number' || typeof nanos !== 'number' || seconds < 0 || nanos < 0 || nanos >= 1e9)
        return null;
    return seconds * 1000 + nanos / 1e6;
}
function text(record, key) {
    const value = record.get(key)?.[0];
    return Buffer.isBuffer(value) ? value.toString('utf8') : '';
}
function generationRequestId(chat) {
    for (const bytes of chat.get(20) || []) {
        if (!Buffer.isBuffer(bytes))
            continue;
        const entry = (0, providerContext_1.fields)(bytes);
        if (text(entry, 1) === 'request_id')
            return text(entry, 2);
    }
    return '';
}
// Powertools uses stream time for measured decoding and whole-request time for
// short/buffered responses, whose final flush would otherwise inflate the rate.
function speedDuration(output, ttft, stream) {
    if (stream === null)
        return null;
    const whole = ttft === null ? null : ttft + stream;
    const buffered = whole !== null && stream < 1500 && stream < 0.06 * whole && output >= 500;
    return stream >= 500 && output >= 20 && !buffered ? stream : whole;
}
async function scanMetadata(db, sql, visit) {
    let partial = false;
    let nextYield = performance.now() + 12;
    for (const row of db.prepare(sql).iterate()) {
        if (performance.now() >= nextYield) {
            await (0, promises_1.setImmediate)();
            nextYield = performance.now() + 12;
        }
        if (!(row.payload instanceof Uint8Array) || typeof row.idx !== 'number') {
            partial = true;
            continue;
        }
        try {
            visit((0, providerContext_1.fields)(row.payload), row.idx);
        }
        catch {
            partial = true;
        }
    }
    return partial;
}
async function readStoredUsage(filename, checklistStep) {
    const generations = new Map();
    let indexedGenerations = null;
    let unindexedGenerations = null;
    // A null entry means a generation already accounts for this checkpoint ID.
    const checkpointsByRequest = new Map();
    let checkpoints = null;
    let timedOutput = 0;
    let duration = 0;
    let checklistTime = null;
    let partial = false;
    const coveredSteps = new Set();
    let db;
    try {
        // Older Electron versions can still report counters from the transcript.
        const sqlite = require('node:sqlite');
        db = new sqlite.DatabaseSync(filename, { readOnly: true });
        db.exec('BEGIN'); // Read generations and checkpoints from the same SQLite snapshot.
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'").get()) {
            partial = await scanMetadata(db, 'SELECT idx, CASE WHEN length(data) <= 1048576 THEN data END AS payload FROM gen_metadata ORDER BY idx', (record, rowIndex) => {
                const chat = (0, providerContext_1.nested)(record, 1);
                const counts = usageCounts((0, providerContext_1.nested)(chat, 4));
                if (!counts)
                    return;
                // A placeholder with zero usage must not mask later transcript/SQLite measurements.
                if (!totalTokens(counts)) {
                    unindexedGenerations ?? (unindexedGenerations = counts);
                    return;
                }
                // An unnamed generation is unique to its SQLite row.
                const key = generationRequestId(chat) || rowIndex;
                let indexed = false;
                for (const index of (0, providerContext_1.generationStepIndices)(record)) {
                    coveredSteps.add(index);
                    indexed = true;
                }
                const previous = generations.get(key);
                if (previous) {
                    previous.indexed || (previous.indexed = indexed);
                    return;
                }
                generations.set(key, { counts, indexed });
                const ms = speedDuration(counts.outputTokens, milliseconds(chat, 11), milliseconds(chat, 12));
                if (ms !== null && ms > 0 && counts.outputTokens > 0) {
                    timedOutput += counts.outputTokens;
                    duration += ms;
                }
            });
        }
        const columns = new Set(db
            .prepare('PRAGMA table_info(steps)')
            .all()
            .map((col) => col.name));
        if (columns.has('metadata') && columns.has('step_type')) {
            // Checkpoint requests may have no generation row. Exclude both step and request-ID mirrors.
            const incomplete = await scanMetadata(db, 'SELECT idx, CASE WHEN length(metadata) <= 1048576 THEN metadata END AS payload FROM steps WHERE step_type = 23', (record, index) => {
                const usage = (0, providerContext_1.nested)(record, 9);
                let counts = usageCounts(usage);
                let request = text(usage, 7) || text(usage, 11) || text(record, 35);
                if (!counts || !totalTokens(counts) || !request) {
                    const mirror = (0, providerContext_1.nested)((0, providerContext_1.nested)(record, 28), 2);
                    if (!counts || !totalTokens(counts))
                        counts = usageCounts(mirror);
                    request || (request = text(mirror, 7) || text(mirror, 11));
                }
                if (coveredSteps.has(index)) {
                    // The covered row may be the only link between a generation and its checkpoint mirrors.
                    if (request)
                        checkpointsByRequest.set(request, null);
                    return;
                }
                if (!counts || !totalTokens(counts))
                    return;
                if (!request)
                    checkpoints = addCounts(checkpoints, counts);
                else if (!generations.has(request) && !checkpointsByRequest.has(request))
                    checkpointsByRequest.set(request, counts);
            });
            partial || (partial = incomplete);
        }
        if (columns.has('metadata') && checklistStep !== null) {
            const row = db
                .prepare('SELECT metadata FROM steps WHERE idx = ? AND length(metadata) <= 1048576')
                .get(checklistStep);
            if (row?.metadata instanceof Uint8Array) {
                const record = (0, providerContext_1.fields)(row.metadata);
                checklistTime = milliseconds(record, 8) ?? milliseconds(record, 1);
            }
        }
    }
    catch {
        // Missing database or optional SQLite module is normal for transcript-only sessions.
        partial || (partial = db !== undefined);
    }
    finally {
        db?.close();
    }
    for (const { counts, indexed } of generations.values()) {
        if (indexed)
            indexedGenerations = addCounts(indexedGenerations, counts);
        else
            unindexedGenerations = addCounts(unindexedGenerations, counts);
    }
    for (const counts of checkpointsByRequest.values())
        checkpoints = addCounts(checkpoints, counts);
    return {
        coveredSteps,
        indexedGenerations,
        unindexedGenerations,
        checkpoints,
        tokensPerSecond: duration > 0 ? Number(((timedOutput * 1000) / duration).toFixed(1)) : null,
        checklistTime,
        partial,
    };
}
//# sourceMappingURL=sessionUsage.js.map