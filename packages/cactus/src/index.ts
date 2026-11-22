/**
 * `@lloyal-labs/cactus` — the Cactus engine, as a child process.
 *
 * The engine is C++ and ships prebuilt for each platform, so nothing here is native: it finds the binary
 * ({@link resolveCactus}) and runs it once per recording ({@link transcribe}). That is the whole surface,
 * and it is deliberately smaller than a daemon: a cold run including the model load is fast enough that a
 * resident child is a decision a caller takes later rather than a shape this package imposes now.
 *
 * Why a child at all, and never an addon: `lloyal.node` refuses a second native image in one process, and
 * this engine is a separate project with its own allocator. A process boundary is the only arrangement
 * both agree on. It also means a crash here kills a child, not the application.
 *
 * @packageDocumentation
 * @category Cactus
 */

export { CactusError } from './types';
export type { CactusFailure, CactusTranscript, CactusWord } from './types';
export { resolveCactus } from './resolve';
export type { CactusBinary } from './resolve';
export { transcribe } from './run';
export type { TranscribeOptions } from './run';
