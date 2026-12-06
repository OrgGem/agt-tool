import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDesktopSessionStats } from '../sessionStats';

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const otherId = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
let root: string;
let brain: string;
let dbPath: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agy-session-stats-'));
  brain = join(root, 'brain', id);
  mkdirSync(join(brain, '.system_generated', 'logs'), { recursive: true });
  mkdirSync(join(root, 'conversations'));
  dbPath = join(root, 'conversations', id + '.db');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function transcript(steps: unknown[], tail = '') {
  writeFileSync(
    join(brain, '.system_generated', 'logs', 'transcript.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n' + tail,
  );
}
function varint(value: number): Buffer {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}
const integer = (key: number, value: number) => Buffer.concat([varint(key * 8), varint(value)]);
function bytes(key: number, value: Buffer | string) {
  const data = Buffer.from(value);
  return Buffer.concat([varint(key * 8 + 2), varint(data.length), data]);
}
function counters(input: number, cache: number, output: number) {
  return Buffer.concat([integer(2, input), integer(5, cache), integer(3, output)]);
}
function generation(step: number | null, counts: Buffer, ttft: number, stream: number, request: string) {
  const chat = Buffer.concat([
    bytes(4, counts),
    bytes(11, integer(1, ttft)),
    bytes(12, integer(1, stream)),
    bytes(20, Buffer.concat([bytes(1, 'request_id'), bytes(2, request)])),
  ]);
  return Buffer.concat(step === null ? [bytes(1, chat)] : [bytes(1, chat), bytes(2, varint(step))]);
}

describe('Desktop session statistics', () => {
  it('sums recorded input, cache and output across turns, and deduplicates mirrored steps and requests', async () => {
    transcript([
      { type: 'USER_INPUT', content: 'private input', input_tokens: 9000 },
      { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 80, cache_read_tokens: 20, output_tokens: 100 },
      { type: 'PLANNER_RESPONSE', step_index: 4, input_tokens: '1', cache_read_tokens: 2, output_tokens: 3 },
    ]);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        'CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB)',
      );
      const gen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
      gen.run(1, generation(1, counters(80, 20, 100), 1, 2, 'first'));
      gen.run(2, generation(1, counters(80, 20, 100), 1, 2, 'first'));
      gen.run(3, generation(3, counters(10, 0, 500), 19, 1, 'buffered'));
      gen.run(4, generation(4, counters(0, 0, 0), 0, 0, 'placeholder'));
      const cp = db.prepare('INSERT INTO steps VALUES (?, 23, ?)');
      const usage = (request: string) => Buffer.concat([counters(5, 5, 10), bytes(7, request)]);
      cp.run(1, bytes(9, usage('covered-step')));
      cp.run(6, bytes(9, usage('first')));
      cp.run(7, bytes(28, bytes(2, usage('checkpoint'))));
      cp.run(8, bytes(9, usage('checkpoint')));
    } finally {
      db.close();
    }
    const before = readFileSync(dbPath);
    const stats = await getDesktopSessionStats(root, id);
    expect(stats).toEqual({
      conversationId: id,
      partial: false,
      checklist: null,
      usage: {
        inputTokens: 96,
        cacheReadTokens: 27,
        outputTokens: 613,
        totalTokens: 736,
        cacheHitPercent: 22,
        tokensPerSecond: 27.3, // (100 + 500) / (2 + 20) seconds
      },
    });
    expect(readFileSync(dbPath)).toEqual(before);
  });

  it('counts a linked request once across transcript mirrors even with a legacy generation in the same session', async () => {
    const mirror = { type: 'PLANNER_RESPONSE', input_tokens: 80, output_tokens: 20 };
    const legacy = { type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 7, output_tokens: 3 };
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
      const gen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
      // An earlier copy of the same request lacked step indices.
      gen.run(0, generation(null, counters(80, 0, 20), 0, 0, 'first'));
      gen.run(1, Buffer.concat([generation(1, counters(80, 0, 20), 0, 0, 'first'), integer(2, 2)]));
      gen.run(2, generation(null, counters(7, 0, 3), 0, 0, 'legacy'));
      for (const extra of [[legacy], [], [legacy, { ...legacy, step_index: 4 }]]) {
        transcript([{ ...mirror, step_index: 1 }, { ...mirror, step_index: 2 }, ...extra]);
        expect(await getDesktopSessionStats(root, id)).toMatchObject({
          partial: extra.length > 0,
          usage: { inputTokens: 87, outputTokens: 23, totalTokens: 110 },
        });
      }
    } finally {
      db.close();
    }
  });

  it.each([1, 9])(
    'deduplicates checkpoint request IDs learned from a covered step with mirror at %i',
    async (mirrorStep) => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(
          'CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)',
        );
        const counts = counters(10, 0, 2);
        db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(generation(4, counts, 0, 0, ''));
        const cp = db.prepare('INSERT INTO steps VALUES (?, 23, ?)');
        const mirrored = bytes(9, Buffer.concat([counts, bytes(7, 'checkpoint-id')]));
        // The covered step can carry only the request ID; its mirror has the counters.
        cp.run(4, bytes(9, bytes(7, 'checkpoint-id')));
        cp.run(mirrorStep, mirrored);
        expect((await getDesktopSessionStats(root, id))?.usage).toMatchObject({
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
        });
      } finally {
        db.close();
      }
    },
  );

  it('uses a single source for unlinked legacy records and sees committed WAL changes on refresh', async () => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)');
      const gen = db.prepare('INSERT INTO gen_metadata(data) VALUES (?)');
      gen.run(generation(null, counters(15, 5, 10), 0, 0, 'old'));
      expect((await getDesktopSessionStats(root, id))?.usage).toMatchObject({ totalTokens: 30, tokensPerSecond: null });
      gen.run(generation(null, counters(5, 0, 0), 0, 0, 'new'));
      expect((await getDesktopSessionStats(root, id))?.usage?.totalTokens).toBe(35);
      transcript([{ type: 'PLANNER_RESPONSE', input_tokens: 20, cache_read_tokens: 5, output_tokens: 10 }]);
      expect((await getDesktopSessionStats(root, id))?.usage?.totalTokens).toBe(35);
    } finally {
      db.close();
    }
  });

  it('flags a transcript row with no step that could mirror an indexed generation', async () => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata VALUES(1, ?)').run(generation(2, counters(80, 0, 20), 0, 0, 'first'));
      transcript([
        { type: 'PLANNER_RESPONSE', input_tokens: 80, output_tokens: 20 },
        { type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 7, output_tokens: 3 },
      ]);
      expect(await getDesktopSessionStats(root, id)).toMatchObject({ partial: true, usage: { totalTokens: 110 } });
    } finally {
      db.close();
    }
  });

  it('keeps explicit zero counts distinct from unavailable usage and scopes every read to the requested ID', async () => {
    transcript([{ type: 'PLANNER_RESPONSE', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 }]);
    expect((await getDesktopSessionStats(root, id))?.usage).toEqual({
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheHitPercent: null,
      tokensPerSecond: null,
    });
    expect((await getDesktopSessionStats(root, otherId))?.usage).toBeNull();
    for (const invalid of [undefined, '', '../' + id, { conversationId: id }]) {
      expect(await getDesktopSessionStats(root, invalid)).toBeNull();
    }
    expect(existsSync(dbPath)).toBe(false);
  });

  it('uses the latest valid update_steps or newer Markdown leaf tasks, independently of token availability', async () => {
    const tasks = [
      { title: 'Investigate', status: 'done' },
      { title: 'Implement', status: 'in_progress' },
      { title: 'Follow up', status: 'pending' },
      { title: 'Optional', status: 'skipped' },
      { title: 'Retry', status: 'failed' },
    ];
    transcript(
      [
        { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Old plan' }] } }] },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          created_at: '2025-01-02T00:00:00Z',
          tool_calls: [
            { name: 'functions.update_steps', args: { steps: JSON.stringify(tasks) } },
            { name: 'update_steps', args: { steps: 'invalid' } },
          ],
        },
        { type: 'USER_INPUT', tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'User text' }] } }] },
      ],
      '{"incomplete":',
    );
    const filename = join(brain, 'task.md');
    writeFileSync(filename, '- [ ] Parent\n  - [X] **Child one**\n  - [/] Child two\n- [ ] Child three');
    const stamp = (day: number) => new Date(Date.UTC(2025, 0, day));
    utimesSync(filename, stamp(1), stamp(1));
    const first = await getDesktopSessionStats(root, id);
    expect(first).toMatchObject({ partial: true, usage: null, checklist: { source: 'update_steps', completed: 1 } });
    expect(first?.checklist?.tasks.map((task) => task.status)).toEqual([
      'complete',
      'running',
      'pending',
      'skipped',
      'failed',
    ]);
    expect((await getDesktopSessionStats(root, otherId))?.checklist).toBeNull();
    utimesSync(filename, stamp(3), stamp(3));
    expect((await getDesktopSessionStats(root, id))?.checklist).toMatchObject({
      source: 'task.md',
      completed: 1,
      tasks: [
        { title: 'Child one', status: 'complete' },
        { title: 'Child two', status: 'running' },
        { title: 'Child three', status: 'pending' },
      ],
    });
  });

  it('preserves recorded transcript counts and progress alongside a malformed generation', async () => {
    transcript([
      {
        type: 'PLANNER_RESPONSE',
        input_tokens: 8,
        output_tokens: 2,
        tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Next', status: 'pending' }] } }],
      },
    ]);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata(data) VALUES (?)').run(Buffer.from([18, 6, 255]));
    } finally {
      db.close();
    }
    expect(await getDesktopSessionStats(root, id)).toMatchObject({
      partial: true,
      usage: { totalTokens: 10, tokensPerSecond: null },
      checklist: { completed: 0, source: 'update_steps' },
    });
  });
});
