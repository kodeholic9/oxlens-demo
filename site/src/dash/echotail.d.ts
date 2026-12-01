// author: kodeholic (powered by Claude)
// echotail.js 의 형
export declare const ECHO_TAIL_BYTES: readonly number[]
export declare function cutEchoTail<T extends { readonly bytes: number }>(frames: readonly T[]): T[] | null
