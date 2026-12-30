/**
 * Turning live visual observations into media inputs and bounded spine attention.
 *
 * `prepareObservation` is the pure half: materialize the stored frame roots and build the projector's input.
 * `liveVisualAttention` is the pool half: append a closed visual turn to the spine and stage its roots. Refusals
 * are returned as outcomes so a harness does not have to import agents' refusal classes or read the branch ledger.
 *
 * @category Live
 */
import type { Operation } from 'effection';
import { Attachments, ClosedTurnRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext, ClosedTurnMedia, SpineRefusalReason } from '@lloyal-labs/lloyal-agents';
import { attachmentId, checkVideoFrames, frameGroupRefusal, materializeImages, uniqueAttachments, videoInput } from '@lloyal-labs/media';
import type { Attachment, AttachmentStore, ProjectorInput } from '@lloyal-labs/media';
import type { FrameObservation } from './hot-window';

const observationKey = (o: FrameObservation): string =>
  JSON.stringify([o.source, o.track, o.timeMs, o.timesMs, o.roots.map((r) => r.digest), o.detail.digest]);

/** One prepared observation: its liveness key, projector input, staged roots, and detail id. */
export interface PreparedObservation {
  key: string;
  input: ProjectorInput;
  attachments: readonly Attachment[];
  detailId: string;
}

/**
 * Materialize one observation and build the exact input and roots for one visual turn.
 * Synchronous and pure over the store and observation; a missing or mismatched root throws.
 */
export function prepareObservation(store: AttachmentStore, observation: FrameObservation): PreparedObservation {
  const groupRefusal = frameGroupRefusal(observation.roots.length, observation.timesMs, observation.changedAtMs);
  if (groupRefusal) throw new Error(`live visual: ${observation.id} ${groupRefusal}`);
  const checked = checkVideoFrames(store, observation.roots.map((root, i) => ({ root, tMs: observation.timesMs[i]! })));
  if ('refused' in checked) throw new Error(`live visual: ${observation.id} ${checked.refused}`);
  const frameInputs = checked.bytes;
  if (!observation.roots.some((root) => root.digest === observation.detail.digest)) {
    materializeImages(store, [observation.detail]);
  }
  const input = frameInputs.length === 1
    ? frameInputs[0]!
    : videoInput(frameInputs, observation.timesMs, { originMs: observation.timeMs });
  return {
    key: observationKey(observation),
    input,
    attachments: uniqueAttachments([...observation.roots, observation.detail]),
    detailId: attachmentId(observation.detail),
  };
}

/** What happened to a requested visual observation on the spine. */
export type VisualAdmission =
  | {
      kind: 'admitted';
      /** Whether this observation's media was already live and nothing was appended. */
      alreadyLive: boolean;
      /** Cells moved by this call; zero when already live. */
      moved: number;
      /** Media roots staged by this call; empty when already live. */
      roots: readonly Attachment[];
      /** Detail ids whose media was staged by this call; empty when already live. */
      detailIds: readonly string[];
      /** Per-observation ledger spans admitted by this call; empty when already live. */
      media: readonly ClosedTurnMedia[];
    }
  | {
      kind: 'refused';
      reason: SpineRefusalReason;
    };

export interface LiveVisualAttentionOptions {
  pool: PoolContext;
  /** Defaults to the active `Attachments` context. */
  store?: AttachmentStore;
}

export interface VisualAttention {
  /** Admit one observation with its model-facing note. */
  admitObservation(observation: FrameObservation, note: string): Operation<VisualAdmission>;
}

/**
 * Compose live observations with media materialization and a pool spine's ordered closed-turn and eviction lane.
 * The caller owns the model-facing note and when to capture/evict.
 */
export function liveVisualAttention(options: LiveVisualAttentionOptions): Operation<VisualAttention> {
  return (function* () {
    const store = options.store ?? (yield* Attachments.expect());
    const admitObservation = function* (observation: FrameObservation, note: string): Operation<VisualAdmission> {
      const prepared = prepareObservation(store, observation);
      let admission;
      try {
        admission = yield* options.pool.appendClosedTurnToSpine(note, [{
          input: prepared.input,
          attachments: prepared.attachments,
          mediaKey: prepared.key,
        }], { admission: 'foreground' });
      } catch (error) {
        if (error instanceof ClosedTurnRefused) return { kind: 'refused', reason: error.reason };
        throw error;
      }
      const admitted = new Set(admission.admittedKeys);
      const staged = admitted.has(prepared.key) ? prepared : undefined;
      return {
        kind: 'admitted',
        alreadyLive: admission.alreadyLive,
        moved: admission.moved,
        roots: staged ? staged.attachments : [],
        detailIds: staged ? [staged.detailId] : [],
        media: admission.media,
      };
    };

    return {
      *admitObservation(observation, note) {
        return yield* admitObservation(observation, note);
      },
    };
  })();
}
