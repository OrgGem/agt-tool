"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fields = fields;
exports.nested = nested;
exports.generationStepIndices = generationStepIndices;
exports.readProviderTokens = readProviderTokens;
/* Adapted from WhiteBr1ck/agy-powertools at 325c967.
MIT License

Copyright (c) 2026 WhiteBr1ck and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// Wire reader for the local Antigravity protobuf schema. Unknown fields are skipped.
function fields(bytes) {
    const data = Buffer.from(bytes || []);
    const result = new Map();
    let offset = 0;
    const varint = () => {
        let value = 0n;
        for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
            const byte = data[offset++];
            value |= BigInt(byte & 127) << shift;
            if (!(byte & 128))
                return value;
        }
        throw new Error('Invalid protobuf varint');
    };
    while (offset < data.length) {
        const key = Number(varint());
        const number = key >>> 3;
        const wire = key & 7;
        if (!number)
            throw new Error('Invalid protobuf field');
        let value;
        if (wire === 0)
            value = Number(BigInt.asIntN(64, varint()));
        else if ([1, 2, 5].includes(wire)) {
            const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
            if (length < 0 || offset + length > data.length)
                throw new Error('Truncated protobuf');
            value = data.subarray(offset, offset + length);
            offset += length;
        }
        else
            throw new Error('Unsupported protobuf wire type');
        if (!result.has(number))
            result.set(number, []);
        result.get(number).push(value);
    }
    return result;
}
function nested(map, key) {
    const value = map.get(key)?.[0];
    return fields(Buffer.isBuffer(value) ? value : Buffer.alloc(0));
}
/** step_indices may be packed or unpacked in the native protobuf. */
function* generationStepIndices(record) {
    for (const value of record.get(2) || []) {
        if (typeof value === 'number') {
            yield value;
            continue;
        }
        let index = 0;
        let shift = 0;
        for (const byte of value) {
            index += (byte & 127) * 2 ** shift;
            if (byte & 128) {
                shift += 7;
                if (shift > 49)
                    break;
            }
            else {
                yield index;
                index = 0;
                shift = 0;
            }
        }
    }
}
// The last step must be covered by this generation. Later turns or compaction
// invalidate its measurement until the next provider response arrives.
function readProviderTokens(filename, model) {
    let db;
    try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(filename, { readOnly: true });
        const row = db.prepare('SELECT CASE WHEN length(data) <= 1048576 THEN data END AS data, (SELECT MAX(idx) FROM steps) AS step FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
        if (!(row?.data instanceof Uint8Array) || typeof row.step !== 'number')
            return;
        const record = fields(row.data);
        let covered = false;
        for (const index of generationStepIndices(record)) {
            if (index === row.step) {
                covered = true;
                break;
            }
        }
        if (!covered)
            return;
        const chat = nested(record, 1);
        const modelId = chat.get(21)?.[0] || chat.get(19)?.[0];
        if (!Buffer.isBuffer(modelId) || modelId.toString().toLowerCase() !== model.toLowerCase())
            return;
        const usage = nested(chat, 4);
        const input = usage.get(2)?.[0] ?? 0;
        const cached = usage.get(5)?.[0] ?? 0;
        if (typeof input !== 'number' || input < 0 || typeof cached !== 'number' || cached < 0)
            return;
        const total = input + cached;
        if (Number.isSafeInteger(total) && total > 0)
            return total;
    }
    catch {
        // Older Electron releases and unrecognized databases use transcript estimates.
    }
    finally {
        db?.close();
    }
}
//# sourceMappingURL=providerContext.js.map