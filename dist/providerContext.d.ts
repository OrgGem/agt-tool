export declare function fields(bytes: Uint8Array): Map<number, (number | Buffer<ArrayBufferLike>)[]>;
export declare function nested(map: ReturnType<typeof fields>, key: number): Map<number, (number | Buffer<ArrayBufferLike>)[]>;
/** step_indices may be packed or unpacked in the native protobuf. */
export declare function generationStepIndices(record: ReturnType<typeof fields>): Generator<number>;
export declare function readProviderTokens(filename: string, model: string): number | undefined;
//# sourceMappingURL=providerContext.d.ts.map