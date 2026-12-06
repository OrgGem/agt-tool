"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getDesktopSessionStats = getDesktopSessionStats;
// Desktop session statistics and checklist rules adapted from WhiteBr1ck/agy-powertools at
// 325c967 (MIT, see providerContext.ts). All paths are derived from the selected conversation.
const node_fs_1 = require("node:fs");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const node_readline_1 = require("node:readline");
const sessionUsage_1 = require("./sessionUsage");
const updateStatuses = new Map([
    ['done', 'complete'],
    ['in_progress', 'running'],
    ['pending', 'pending'],
    ['skipped', 'skipped'],
    ['failed', 'failed'],
]);
function updateTasks(raw) {
    if (typeof raw === 'string') {
        try {
            raw = JSON.parse(raw);
        }
        catch {
            return [];
        }
    }
    if (!Array.isArray(raw))
        return [];
    return raw.flatMap((item) => {
        if (typeof item?.title !== 'string' || !item.title.trim())
            return [];
        const status = typeof item.status === 'string' ? updateStatuses.get(item.status.trim().toLowerCase()) : undefined;
        return [{ title: item.title.trim(), status: status ?? 'pending' }];
    });
}
async function readTaskFile(directory) {
    const filename = (0, node_path_1.join)(directory, 'task.md');
    try {
        const info = await (0, promises_1.stat)(filename);
        if (!info.isFile() || info.size > 1024 * 1024)
            return { checklist: null, partial: true };
        const markdown = await (0, promises_1.readFile)(filename, 'utf8');
        const entries = markdown.split('\n').flatMap((line) => {
            const match = line.match(/^(\s*)[-*+]\s+\[([ xX/\-])\]\s+(.+)/);
            if (!match)
                return [];
            const status = /x/i.test(match[2]) ? 'complete' : /[/\-]/.test(match[2]) ? 'running' : 'pending';
            return [{ depth: match[1].length, title: match[3].replace(/\*\*|`/g, '').trim(), status }];
        });
        // Nested checklists count leaves, so a parent and its children do not count the same work twice.
        const tasks = entries
            .filter((entry, i) => !entries[i + 1] || entries[i + 1].depth <= entry.depth)
            .map(({ title, status }) => ({ title, status }));
        const checklist = tasks.length ? { source: 'task.md', tasks, updatedAt: info.mtimeMs } : null;
        return { checklist, partial: false };
    }
    catch (error) {
        return { checklist: null, partial: error.code !== 'ENOENT' };
    }
}
async function readTranscript(directory) {
    const filename = (0, node_path_1.join)(directory, '.system_generated', 'logs', 'transcript.jsonl');
    const perStep = new Map();
    let unindexed = null;
    let checklist = null;
    let checklistStep = null;
    let turnStep = null;
    let turnTime = 0;
    let partial = false;
    try {
        const info = await (0, promises_1.stat)(filename);
        if (!info.isFile())
            throw new Error('Expected a transcript file');
        if (info.size > 0) {
            // Stream the snapshot present at open. An unfinished JSONL line can be read on the next refresh.
            const input = (0, node_fs_1.createReadStream)(filename, { encoding: 'utf8', end: info.size - 1 });
            const lines = (0, node_readline_1.createInterface)({ input, crlfDelay: Infinity });
            try {
                for await (const line of lines) {
                    if (!line.trim())
                        continue;
                    let step;
                    try {
                        step = JSON.parse(line);
                    }
                    catch {
                        partial = true;
                        continue;
                    }
                    if (!step || typeof step.type !== 'string')
                        continue;
                    const index = Number.isSafeInteger(step.step_index) && step.step_index >= 0 ? Number(step.step_index) : null;
                    if (step.type === 'USER_INPUT') {
                        turnStep = index;
                        turnTime = Date.parse(step.created_at) || 0;
                    }
                    if (step.type !== 'PLANNER_RESPONSE')
                        continue;
                    const counts = (0, sessionUsage_1.tokenCounts)(step.input_tokens, step.cache_read_tokens, step.output_tokens);
                    if (counts) {
                        if (index === null)
                            unindexed = (0, sessionUsage_1.addCounts)(unindexed, counts);
                        else
                            perStep.set(index, counts);
                    }
                    if (!Array.isArray(step.tool_calls))
                        continue;
                    for (const call of step.tool_calls) {
                        if (typeof call?.name !== 'string' || !/(?:^|[:.])update_steps$/.test(call.name))
                            continue;
                        const tasks = updateTasks(call.args?.steps);
                        if (tasks.length) {
                            checklist = { tasks, source: 'update_steps', updatedAt: Date.parse(step.created_at) || 0 };
                            checklistStep = index;
                        }
                    }
                }
            }
            finally {
                lines.close();
                input.destroy();
            }
        }
    }
    catch (error) {
        partial = error.code !== 'ENOENT';
    }
    return { perStep, unindexed, checklist, checklistStep, turnStep, turnTime, partial };
}
async function getDesktopSessionStats(dataDirectory, conversationId) {
    if (typeof conversationId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(conversationId))
        return null;
    const directory = (0, node_path_1.join)(dataDirectory, 'brain', conversationId);
    const [transcript, markdown] = await Promise.all([readTranscript(directory), readTaskFile(directory)]);
    const stored = await (0, sessionUsage_1.readStoredUsage)((0, node_path_1.join)(dataDirectory, 'conversations', conversationId + '.db'), markdown.checklist ? transcript.checklistStep : null);
    // A linked generation owns all its planner steps, even in a mixed-format session.
    // A transcript row without a step could mirror any linked generation; use SQLite for that ambiguity.
    const ambiguousTranscript = stored.indexedGenerations && transcript.unindexed && (0, sessionUsage_1.totalTokens)(transcript.unindexed) > 0;
    let remainingTranscript = stored.indexedGenerations ? null : transcript.unindexed;
    for (const [index, tokens] of transcript.perStep) {
        if (!stored.coveredSteps.has(index))
            remainingTranscript = (0, sessionUsage_1.addCounts)(remainingTranscript, tokens);
    }
    // Without a step link, several planner rows may mirror one generation. Use the
    // per-generation SQLite measurements for this remainder whenever they are available.
    const hasStoredRemainder = stored.unindexedGenerations !== null && (0, sessionUsage_1.totalTokens)(stored.unindexedGenerations) > 0;
    const ambiguousRemainder = hasStoredRemainder && remainingTranscript !== null && (0, sessionUsage_1.totalTokens)(remainingTranscript) > 0;
    const remainder = hasStoredRemainder
        ? stored.unindexedGenerations
        : (remainingTranscript ?? stored.unindexedGenerations);
    const counts = (0, sessionUsage_1.addCounts)((0, sessionUsage_1.addCounts)(stored.indexedGenerations, remainder), stored.checkpoints);
    const input = counts ? counts.inputTokens + counts.cacheReadTokens : 0;
    let checklist = transcript.checklist;
    if (checklist && stored.checklistTime)
        checklist.updatedAt = stored.checklistTime;
    if (markdown.checklist) {
        const currentTurnUpdate = checklist &&
            !checklist.updatedAt &&
            transcript.checklistStep !== null &&
            transcript.turnStep !== null &&
            transcript.checklistStep >= transcript.turnStep &&
            transcript.turnTime > markdown.checklist.updatedAt;
        if (!checklist || (markdown.checklist.updatedAt > checklist.updatedAt && !currentTurnUpdate))
            checklist = markdown.checklist;
    }
    return {
        conversationId,
        usage: counts
            ? {
                ...counts,
                totalTokens: (0, sessionUsage_1.totalTokens)(counts),
                cacheHitPercent: input > 0 ? Number(((counts.cacheReadTokens * 100) / input).toFixed(1)) : null,
                tokensPerSecond: stored.tokensPerSecond,
            }
            : null,
        checklist: checklist
            ? {
                source: checklist.source,
                tasks: checklist.tasks,
                completed: checklist.tasks.filter((task) => task.status === 'complete').length,
            }
            : null,
        partial: transcript.partial || markdown.partial || stored.partial || Boolean(ambiguousTranscript) || ambiguousRemainder,
    };
}
//# sourceMappingURL=sessionStats.js.map