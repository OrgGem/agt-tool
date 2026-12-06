import { type TokenCounts } from './sessionUsage';
type TaskStatus = 'complete' | 'running' | 'pending' | 'skipped' | 'failed';
type Task = {
    title: string;
    status: TaskStatus;
};
type Checklist = {
    tasks: Task[];
    source: 'task.md' | 'update_steps';
    updatedAt: number;
};
export interface DesktopSessionStats {
    conversationId: string;
    usage: (TokenCounts & {
        totalTokens: number;
        cacheHitPercent: number | null;
        tokensPerSecond: number | null;
    }) | null;
    checklist: {
        source: Checklist['source'];
        tasks: Task[];
        completed: number;
    } | null;
    partial: boolean;
}
export declare function getDesktopSessionStats(dataDirectory: string, conversationId: unknown): Promise<DesktopSessionStats | null>;
export {};
//# sourceMappingURL=sessionStats.d.ts.map