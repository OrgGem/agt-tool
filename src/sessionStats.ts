// Desktop session statistics and checklist rules adapted from WhiteBr1ck/agy-powertools at
// 325c967 (MIT, see providerContext.ts). All paths are derived from the selected conversation.
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { addCounts, readStoredUsage, tokenCounts, totalTokens, type TokenCounts } from './sessionUsage';

type TaskStatus = 'complete' | 'running' | 'pending' | 'skipped' | 'failed';
type Task = { title: string; status: TaskStatus };
type Checklist = { tasks: Task[]; source: 'task.md' | 'update_steps'; updatedAt: number };
export interface DesktopSessionStats {
  conversationId: string;
  usage: (TokenCounts & { totalTokens: number; cacheHitPercent: number | null; tokensPerSecond: number | null }) | null;
  checklist: { source: Checklist['source']; tasks: Task[]; completed: number } | null;
  partial: boolean;
}

const updateStatuses = new Map<string, TaskStatus>([
  ['done', 'complete'],
  ['in_progress', 'running'],
  ['pending', 'pending'],
  ['skipped', 'skipped'],
  ['failed', 'failed'],
]);

function updateTasks(raw: unknown): Task[] {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (typeof item?.title !== 'string' || !item.title.trim()) return [];
    const status = typeof item.status === 'string' ? updateStatuses.get(item.status.trim().toLowerCase()) : undefined;
    return [{ title: item.title.trim(), status: status ?? 'pending' }];
  });
}

async function readTaskFile(directory: string) {
  const filename = join(directory, 'task.md');
  try {
    const info = await stat(filename);
    if (!info.isFile() || info.size > 1024 * 1024) return { checklist: null, partial: true };
    const markdown = await readFile(filename, 'utf8');
    const entries = markdown.split('\n').flatMap((line) => {
      const match = line.match(/^(\s*)[-*+]\s+\[([ xX/\-])\]\s+(.+)/);
      if (!match) return [];
      const status: TaskStatus = /x/i.test(match[2]) ? 'complete' : /[/\-]/.test(match[2]) ? 'running' : 'pending';
      return [{ depth: match[1].length, title: match[3].replace(/\*\*|`/g, '').trim(), status }];
    });
    // Nested checklists count leaves, so a parent and its children do not count the same work twice.
    const tasks = entries
      .filter((entry, i) => !entries[i + 1] || entries[i + 1].depth <= entry.depth)
      .map(({ title, status }) => ({ title, status }));
    const checklist: Checklist | null = tasks.length ? { source: 'task.md', tasks, updatedAt: info.mtimeMs } : null;
    return { checklist, partial: false };
  } catch (error) {
    return { checklist: null, partial: (error as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
}

async function readTranscript(directory: string) {
  const filename = join(directory, '.system_generated', 'logs', 'transcript.jsonl');
  const perStep = new Map<number, TokenCounts>();
  let unindexed: TokenCounts | null = null;
  let checklist: Checklist | null = null;
  let checklistStep: number | null = null;
  let turnStep: number | null = null;
  let turnTime = 0;
  let partial = false;
  try {
    const info = await stat(filename);
    if (!info.isFile()) throw new Error('Expected a transcript file');
    if (info.size > 0) {
      // Stream the snapshot present at open. An unfinished JSONL line can be read on the next refresh.
      const input = createReadStream(filename, { encoding: 'utf8', end: info.size - 1 });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          let step;
          try {
            step = JSON.parse(line);
          } catch {
            partial = true;
            continue;
          }
          if (!step || typeof step.type !== 'string') continue;
          const index = Number.isSafeInteger(step.step_index) && step.step_index >= 0 ? Number(step.step_index) : null;
          if (step.type === 'USER_INPUT') {
            turnStep = index;
            turnTime = Date.parse(step.created_at) || 0;
          }
          if (step.type !== 'PLANNER_RESPONSE') continue;
          const counts = tokenCounts(step.input_tokens, step.cache_read_tokens, step.output_tokens);
          if (counts) {
            if (index === null) unindexed = addCounts(unindexed, counts);
            else perStep.set(index, counts);
          }
          if (!Array.isArray(step.tool_calls)) continue;
          for (const call of step.tool_calls) {
            if (typeof call?.name !== 'string' || !/(?:^|[:.])update_steps$/.test(call.name)) continue;
            const tasks = updateTasks(call.args?.steps);
            if (tasks.length) {
              checklist = { tasks, source: 'update_steps', updatedAt: Date.parse(step.created_at) || 0 };
              checklistStep = index;
            }
          }
        }
      } finally {
        lines.close();
        input.destroy();
      }
    }
  } catch (error) {
    partial = (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return { perStep, unindexed, checklist, checklistStep, turnStep, turnTime, partial };
}

export async function getDesktopSessionStats(
  dataDirectory: string,
  conversationId: unknown,
): Promise<DesktopSessionStats | null> {
  if (typeof conversationId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(conversationId))
    return null;
  const directory = join(dataDirectory, 'brain', conversationId);
  const [transcript, markdown] = await Promise.all([readTranscript(directory), readTaskFile(directory)]);
  const stored = await readStoredUsage(
    join(dataDirectory, 'conversations', conversationId + '.db'),
    markdown.checklist ? transcript.checklistStep : null,
  );

  // A linked generation owns all its planner steps, even in a mixed-format session.
  // A transcript row without a step could mirror any linked generation; use SQLite for that ambiguity.
  const ambiguousTranscript =
    stored.indexedGenerations && transcript.unindexed && totalTokens(transcript.unindexed) > 0;
  let remainingTranscript = stored.indexedGenerations ? null : transcript.unindexed;
  for (const [index, tokens] of transcript.perStep) {
    if (!stored.coveredSteps.has(index)) remainingTranscript = addCounts(remainingTranscript, tokens);
  }
  // Without a step link, several planner rows may mirror one generation. Use the
  // per-generation SQLite measurements for this remainder whenever they are available.
  const hasStoredRemainder = stored.unindexedGenerations !== null && totalTokens(stored.unindexedGenerations) > 0;
  const ambiguousRemainder = hasStoredRemainder && remainingTranscript !== null && totalTokens(remainingTranscript) > 0;
  const remainder = hasStoredRemainder
    ? stored.unindexedGenerations
    : (remainingTranscript ?? stored.unindexedGenerations);
  const counts = addCounts(addCounts(stored.indexedGenerations, remainder), stored.checkpoints);
  const input = counts ? counts.inputTokens + counts.cacheReadTokens : 0;

  let checklist = transcript.checklist;
  if (checklist && stored.checklistTime) checklist.updatedAt = stored.checklistTime;
  if (markdown.checklist) {
    const currentTurnUpdate =
      checklist &&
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
          totalTokens: totalTokens(counts),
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
    partial:
      transcript.partial || markdown.partial || stored.partial || Boolean(ambiguousTranscript) || ambiguousRemainder,
  };
}
