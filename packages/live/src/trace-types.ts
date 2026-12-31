/**
 * The trace events live writes itself, declared into the one trace vocabulary agents owns.
 *
 * @category Live
 */
import type { LiveRetainedTrack } from '@lloyal-labs/binding';
import type { ChangeTrigger, ChangeTriggerSuppressed } from './change-trigger';
import type { CortexTraceEvent } from './visual-cortex';

export {};

declare module '@lloyal-labs/lloyal-agents' {
  interface TraceVocabulary {
    /** A stream was opened and given an address. `retained` says whether its sound will be kept. */
    'stream:opened': { requestId: string; retained: boolean };
    /** A view asked to open a stream and was refused. */
    'stream:refused': { requestId: string; reason: string };
    /** The stream's channel arrived and was taken up. */
    'stream:connected': {};
    /** Every message the view sent on the stream, in order, before it was acted on; audio by its count. `valid` is
     *  whether the binding accepted it. */
    'stream:received': { message: unknown; valid: boolean };
    /** Every message the engine sent on the stream, in order; audio by its count. */
    'stream:sent': { message: unknown };
    /** Each step of something asked to be spoken. */
    'stream:utterance': { requestId: string; participant: string; correlationId?: string } & (
      | { step: 'asked'; text: string }
      | { step: 'refused'; reason: string }
      | { step: 'firstAudioSent'; startSample: number }
      | { step: 'cancelAsked'; by: 'view' | 'hush' | 'asker' }
      | { step: 'ended'; ending: 'spoken' | 'cancelled' | 'failed' }
    );
    /** The harness hushes a participant: asked, then done once `hushed` has been sent. */
    'stream:hush': { participant: string } & (
      | { step: 'asked'; utterances: number }
      | { step: 'done' }
    );
    /** The transcriber says speech started or stopped. */
    'stream:speech': { track: string; edge: 'started' | 'stopped'; sample: number };
    /** Every reading of a stretch of a track, with words or none. */
    'stream:reading': { track: string; piece: string; for: 'hearing' | 'stop'; startSample: number; endSample: number; text: string; ms: number };
    /** The turn detector answers at a stop. */
    'stream:weighed': { track: string; piece: string; sample: number; ended: number; ms: number };
    /** A view's frame group was admitted or refused on a video track. */
    'stream:frames': { track: string; frames: number; outcome: 'recorded' | 'refused'; reason?: string; changedAt?: number };
    /** A change-trigger policy emitted a trigger for the harness. */
    'perception:trigger': { requestId: string; trigger: ChangeTrigger };
    /** A change trigger was suppressed before emission. */
    'perception:triggerSuppressed': { decision: ChangeTriggerSuppressed };
    /** A cortex observation/coalescing/admission/eviction/state fact. */
    'cortex:state': Omit<CortexTraceEvent, 'type'>;
    /** The channel is closed and `live:closed` is about to be said. */
    'stream:closed': { reason?: string; retained: readonly LiveRetainedTrack[]; retentionFailed?: readonly { track: string; error: string }[] };
  }
}
