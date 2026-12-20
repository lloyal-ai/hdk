/**
 * `@lloyal-labs/desktop` — a harness in a native window. The Electron main
 * process is a thin host: it owns the window and forks the project's own cli
 * bin as the engine; heavy work (native inference, the harness) lives there,
 * so the UI thread never blocks.
 *
 * @packageDocumentation
 * @category Desktop
 */
export { createEngine } from './engine';
export type { Engine, CreateEngineOpts, InstallFrame } from './engine';
export { serveEngine } from './serve-engine';
export { registerContentScheme, serveContentScheme, CONTENT_ORIGIN } from './content';
export { cannotRun } from './cannot-run';
export { placeHarness, seedIfAbsent, SeedFailed } from './placement';
export type { HarnessPlacement } from './placement';
export { readBounded, TooLarge, TooSlow } from './read-bounded';
export { createWindow } from './window';
export type { CreateWindowOpts } from './window';
export { allowMedia, cameraConsent, pickDisplaySource, screenConsent } from './media';
export type { AllowMediaOpts, DisplaySourcePicker, MediaConsent, MediaRequestOrigin } from './media';
export { allowMicrophone, microphoneConsent, prepareMicrophone } from './microphone';
export { CHANNELS } from './preload-channels';
