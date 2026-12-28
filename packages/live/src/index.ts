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
export type { FrameGroupInput, FrameObservation, HeardInput, HotWindowOptions, MomentView, PerceptionSnapshot, SnapshotOptions, TranscriptObservation } from './hot-window';
export { VisualEvidence } from './evidence';
export type { ObservationCursor, ResolvedEvaluation, ResolveChangeOptions, SelectionProvenance } from './evidence';
export { LivePerception } from './perception';
export type { LivePerceptionOptions, LivePerceptionView } from './perception';
export { DEFAULT_ADMISSION_POLICY } from './admission';
export type { AdmissionEvent, AdmissionPolicy, AdmissionRecorded, AdmissionSelection, AdmissionSuppressed, AdmissionTrigger, ChangeAdmissionPolicy, ChangeTrigger, DeferredAdmission, PerceptionAdmission, SnapshotAdmission, UtteranceAdmissionInput, UtteranceAdmissionPolicy, UtteranceTrigger, WatchAdmissionInput, WatchTrigger } from './admission';
export { prepareSnapshot, liveVisualAttention } from './visual';
export type { LiveVisualAttentionOptions, PreparedObservation, PreparedSnapshot, VisualAdmission, VisualAttention } from './visual';
