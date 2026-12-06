export interface TokenCounts {
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
}
export declare function tokenCounts(input: unknown, cached: unknown, output: unknown): TokenCounts | null;
export declare function addCounts(a: TokenCounts | null, b: TokenCounts | null): TokenCounts | null;
export declare function totalTokens(counts: TokenCounts): number;
interface StoredUsage {
    indexedGenerations: TokenCounts | null;
    unindexedGenerations: TokenCounts | null;
    checkpoints: TokenCounts | null;
    coveredSteps: Set<number>;
    tokensPerSecond: number | null;
    checklistTime: number | null;
    partial: boolean;
}
export declare function readStoredUsage(filename: string, checklistStep: number | null): Promise<StoredUsage>;
export {};
//# sourceMappingURL=sessionUsage.d.ts.map