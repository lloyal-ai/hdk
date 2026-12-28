/**
 * Live streams for a harness: sound heard and spoken as it happens, each stream on a channel of its own.
 *
 * @packageDocumentation
 * @category Live
 */
export { useLiveCommands } from './commands';
export type { LiveCommandsOptions } from './commands';
export type { Listener } from './listening';
export type { LiveAdmission, LiveFact, LiveJoinContext, LiveStream } from './stream';
export { HotWindow } from './hot-window';
export type { FrameGroupInput, FrameObservation, HeardInput, HotWindowOptions, TranscriptObservation } from './hot-window';
export { LivePerception } from './perception';
export type { LivePerceptionOptions, LivePerceptionView } from './perception';
export { DEFAULT_ADMISSION_POLICY } from './admission';
export type { AdmissionEvent, AdmissionPolicy, AdmissionRecorded, AdmissionRequest, AdmissionSuppressed, AdmissionTrigger } from './admission';
export { prepareObservation, liveVisualAttention } from './visual';
export type { LiveVisualAttentionOptions, PreparedObservation, VisualAdmission, VisualAttention } from './visual';
