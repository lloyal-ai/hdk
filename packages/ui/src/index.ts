/**
 * `@lloyal-labs/ui` — the view side of a harness, for React.
 *
 * The provider connects a bridge's projection once; the hooks read the fold,
 * the wire's status, the command sink and the content plane's origin. The
 * primitives are the pieces every harness view rebuilt: markdown with math,
 * the one enlarged view of an asset, and what a root is. The generic agent
 * fold is framework-free and lives at `@lloyal-labs/ui/fold`, so a fold that
 * runs where React does not (a terminal, a desktop shell's own process) takes
 * that entry alone; a markdown body's headings, links and heading ids are
 * `@lloyal-labs/ui/prose`, framework-free too.
 *
 * Browser-safe: nothing here imports a Node module.
 *
 * @packageDocumentation
 * @category UI
 */
export { HarnessProvider, projectionFor, useHarness, useProjection, useSend, useConnection, useAvailability, useRecover, useInstall, useChooseFile, useContentOrigin, installView, subscribeInstall } from './provider.js';
export type { Harness, ChooseFile, ChooseFileOpts } from './provider.js';
export { Installer } from './installer.js';
export type { InstallerProps, InstallerStep } from './installer.js';
export { Markdown } from './markdown.js';
export type { MarkdownComponents } from './markdown.js';
export { Lightbox } from './lightbox.js';
export type { LightboxProps } from './lightbox.js';
export { Popover } from './popover.js';
export type { PopoverProps } from './popover.js';
export { resolveAsset, useAssets, pageFacts, pageList } from './assets.js';
export type { Asset } from './assets.js';
export * from './fold.js';
export * from './prose.js';
export { RecordingWaveform } from './recording-waveform.js';
export type { RecordingWaveformProps } from './recording-waveform.js';
export { useVoiceInput, insertTranscript } from './voice-input.js';
export { MicGlyph, SpeakerGlyph } from './glyphs.js';
export { liveStream, useLive, useLiveFeature } from './live-stream.js';
export type { Live, LiveFeature, LiveHandlers, LiveStreamHandle } from './live-stream.js';
export { useReadAloud } from './read-aloud.js';
export type { ReadAloud, ReadAloudPhase } from './read-aloud.js';
export { useListening } from './listening.js';
export type { Caption, Listening, ListeningOptions, ListeningPhase } from './listening.js';
export { liveCapture } from './live-capture.js';
export { livePlayback } from './live-playback.js';
export type { LivePlayback, PlaybackContext, TrackSamples } from './live-playback.js';
export { describeProgress, ingestVideo, useVideoCapabilities } from './video.js';
export { ProgressRing } from './progress-ring.js';
export type { ProgressRingProps } from './progress-ring.js';
export type { AttachedVideo, VideoProgress } from './video.js';
export { momentClock, videoTracks, videoView } from './video-view.js';
export type { VideoTracks, VideoView } from './video-view.js';
export { VideoCard } from './video-card.js';
export type { VideoCardProps } from './video-card.js';
export type { VoiceInput, VoiceInputOptions, VoicePhase } from './voice-input.js';
