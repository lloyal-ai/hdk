/**
 * Turning live visual observations into media inputs and bounded spine attention.
 *
 * `prepareSnapshot` is the pure half: materialize the stored frame roots and build the projector's
 * inputs. `liveVisualAttention` is the pool half: append a closed visual turn to the spine and
 * stage its roots. Refusals are returned as outcomes so a harness does not have to import
 * agents' refusal classes or read the branch ledger.
 *
 * @category Live
 */
import type { Operation } from 'effection';
import { Attachments, ClosedTurnRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext, ClosedTurnMedia } from '@lloyal-labs/lloyal-agents';
import { attachmentId, checkVideoFrames, frameGroupRefusal, materializeImages, uniqueAttachments, videoInput } from '@lloyal-labs/media';
import type { Attachment, AttachmentStore, ProjectorInput } from '@lloyal-labs/media';
import type { LivePerceptionView } from './perception';
import type { PerceptionSnapshot } from './hot-window';

const observationKey = (o: PerceptionSnapshot['observations'][number]): string =>
  JSON.stringify([o.source, o.track, o.timeMs, o.timesMs, o.roots.map((r) => r.digest), o.detail.digest]);

/** One prepared observation: its liveness key, projector input, staged roots, and detail id. */
export interface PreparedObservation {
  key: string;
  input: ProjectorInput;
  attachments: readonly Attachment[];
  detailId: string;
}

/** A snapshot after media verification and input assembly: ready to append to a branch. */
export interface PreparedSnapshot {
  snapshot: PerceptionSnapshot;
  entries: readonly PreparedObservation[];
}

/**
 * Materialize every selected observation and build the exact inputs and roots for one visual turn.
 * Synchronous and pure over the store and snapshot; a missing or mismatched root throws.
 */
export function prepareSnapshot(store: AttachmentStore, snapshot: PerceptionSnapshot): PreparedSnapshot {
  const entries: PreparedObservation[] = [];
  const seen = new Set<string>();
  for (const observation of snapshot.observations) {
    const key = observationKey(observation);
    if (seen.has(key)) continue;
    seen.add(key);
    const groupRefusal = frameGroupRefusal(observation.roots.length, observation.timesMs);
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
    entries.push({
      key,
      input,
      attachments: uniqueAttachments([...observation.roots, observation.detail]),
      detailId: attachmentId(observation.detail),
    });
  }
  return { snapshot, entries };
}

/** What happened to a requested visual snapshot on the spine. */
export type VisualAdmission =
  | {
      kind: 'admitted';
      snapshot: PerceptionSnapshot;
      /** Whether this snapshot's media was already live and only the note was appended. */
      alreadyLive: boolean;
      /** Cells moved by this call, including note-only cells when already live. */
      moved: number;
      /** Media roots staged by this call; empty when already live. */
      roots: readonly Attachment[];
      /** Detail ids whose media was staged by this call; empty when already live. Full window ids stay on snapshot.moments. */
      detailIds: readonly string[];
      /** Per-observation ledger spans admitted by this call; empty when already live. */
      media: readonly ClosedTurnMedia[];
    }
  | {
      kind: 'empty';
      snapshot?: PerceptionSnapshot;
    }
  | {
      kind: 'refused';
      snapshot: PerceptionSnapshot;
      reason: 'closedTurn';
    };

export interface LiveVisualAttentionOptions {
  pool: PoolContext;
  /** Required only for `admitUtterance`; `admitSnapshot` can be used without one. */
  perception?: LivePerceptionView;
  /** Defaults to the active `Attachments` context. */
  store?: AttachmentStore;
}

export interface VisualAttention {
  /** Select from perception, then admit as a closed visual turn on the pool spine. */
  admitUtterance(opts: {
    startMs: number;
    endMs: number;
    note: string;
    alreadyLiveNote?: string;
    source?: string;
    track?: string;
    lookbackMs?: number;
    slots?: number;
  }): Operation<VisualAdmission>;
  /** Admit an already selected snapshot (for a watch, check, or other trigger). `alreadyLiveNote` is appended when every
   *  keyed observation is already live; `note` is used otherwise. */
  admitSnapshot(snapshot: PerceptionSnapshot | undefined, note: string, opts?: { alreadyLiveNote?: string }): Operation<VisualAdmission>;
}

/**
 * Compose live perception snapshots with media materialization and a pool spine's ordered
 * closed-turn and eviction lane. The caller owns the model-facing note and when to capture/evict.
 */
export function liveVisualAttention(options: LiveVisualAttentionOptions): Operation<VisualAttention> {
  return (function* () {
    const store = options.store ?? (yield* Attachments.expect());
    const admitSnapshot = function* (snapshot: PerceptionSnapshot | undefined, note: string, opts?: { alreadyLiveNote?: string }): Operation<VisualAdmission> {
      if (!snapshot || snapshot.observations.length === 0) {
        return snapshot ? { kind: 'empty', snapshot } : { kind: 'empty' };
      }
      const prepared = prepareSnapshot(store, snapshot);
      let admission;
      try {
        admission = yield* options.pool.appendClosedTurnToSpine(note, prepared.entries.map((entry) => ({
          input: entry.input,
          attachments: entry.attachments,
          mediaKey: entry.key,
        })), opts?.alreadyLiveNote !== undefined ? { alreadyLiveContent: opts.alreadyLiveNote } : undefined);
      } catch (error) {
        if (error instanceof ClosedTurnRefused) return { kind: 'refused', snapshot, reason: 'closedTurn' };
        throw error;
      }
      const admitted = new Set(admission.admittedKeys);
      const staged = prepared.entries.filter((entry) => admitted.has(entry.key));
      return {
        kind: 'admitted', snapshot,
        alreadyLive: admission.alreadyLive,
        moved: admission.moved,
        roots: staged.flatMap((entry) => entry.attachments),
        detailIds: staged.map((entry) => entry.detailId),
        media: admission.media,
      };
    };

    return {
      *admitUtterance(opts) {
        if (!options.perception) throw new Error('live visual: admitUtterance needs a perception');
        const snapshot = options.perception.snapshotForUtterance({
          startMs: opts.startMs,
          endMs: opts.endMs,
          ...(opts.source !== undefined ? { source: opts.source } : {}),
          ...(opts.track !== undefined ? { track: opts.track } : {}),
          ...(opts.lookbackMs !== undefined ? { lookbackMs: opts.lookbackMs } : {}),
          ...(opts.slots !== undefined ? { slots: opts.slots } : {}),
        });
        return yield* admitSnapshot(snapshot, opts.note, opts.alreadyLiveNote !== undefined ? { alreadyLiveNote: opts.alreadyLiveNote } : undefined);
      },
      *admitSnapshot(snapshot, note, opts) {
        return yield* admitSnapshot(snapshot, note, opts);
      },
    };
  })();
}
