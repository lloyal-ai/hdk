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
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import { attachmentId, checkVideoFrames, frameGroupRefusal, materializeImages, videoInput } from '@lloyal-labs/media';
import type { Attachment, AttachmentStore, ProjectorInput } from '@lloyal-labs/media';
import type { LivePerceptionView } from './perception';
import type { PerceptionSnapshot } from './hot-window';

/** A snapshot after media verification and input assembly: ready to append to a branch. */
export interface PreparedSnapshot {
  snapshot: PerceptionSnapshot;
  /** Temporal identity of the prepared turn without the caller note. */
  mediaIdentity: string;
  /** One input per selected observation: its image, or one video input for a frame group. */
  inputs: readonly ProjectorInput[];
  /** Every observation root plus its detail root, in staging order. */
  roots: readonly Attachment[];
  /** Model-facing 12-hex detail ids, in observation order. */
  detailIds: readonly string[];
}

/**
 * Materialize every selected observation and build the exact inputs and roots for one visual turn.
 * Synchronous and pure over the store and snapshot; a missing or mismatched root throws.
 */
export function prepareSnapshot(store: AttachmentStore, snapshot: PerceptionSnapshot): PreparedSnapshot {
  const inputs: ProjectorInput[] = [];
  const roots: Attachment[] = [];
  const detailIds: string[] = [];
  for (const observation of snapshot.observations) {
    const groupRefusal = frameGroupRefusal(observation.roots.length, observation.timesMs);
    if (groupRefusal) throw new Error(`live visual: ${observation.id} ${groupRefusal}`);
    const checked = checkVideoFrames(store, observation.roots.map((root, i) => ({ root, tMs: observation.timesMs[i]! })));
    if ('refused' in checked) throw new Error(`live visual: ${observation.id} ${checked.refused}`);
    const frameInputs = materializeImages(store, observation.roots);
    materializeImages(store, [observation.detail]);
    if (frameInputs.length === 1) {
      inputs.push(frameInputs[0]!);
    } else {
      inputs.push(videoInput(frameInputs, observation.timesMs, { originMs: observation.timeMs }));
    }
    roots.push(...observation.roots, observation.detail);
    detailIds.push(attachmentId(observation.detail));
  }
  const mediaIdentity = JSON.stringify(snapshot.observations.map((o) => [o.source, o.track, o.timeMs, o.timesMs, o.roots.map((r) => r.digest), o.detail.digest]));
  return { snapshot, mediaIdentity, inputs, roots, detailIds };
}

/** What happened to a requested visual snapshot on the spine. */
export type VisualAdmission =
  | {
      kind: 'admitted';
      snapshot: PerceptionSnapshot;
      /** Whether this snapshot's media was already live and no append ran. */
      alreadyLive: boolean;
      /** Cells moved by this call; 0 when already live. */
      moved: number;
      /** Roots staged by this call; empty when already live. */
      roots: readonly Attachment[];
      /** Detail ids staged by this call; empty when already live. Full window ids stay on snapshot.moments. */
      detailIds: readonly string[];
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
    source?: string;
    track?: string;
    lookbackMs?: number;
    slots?: number;
  }): Operation<VisualAdmission>;
  /** Admit an already selected snapshot (for a watch, check, or other trigger). */
  admitSnapshot(snapshot: PerceptionSnapshot | undefined, note: string): Operation<VisualAdmission>;
}

/**
 * Compose live perception snapshots with media materialization and a pool spine's ordered
 * closed-turn and eviction lane. The caller owns the model-facing note and when to capture/evict.
 */
export function liveVisualAttention(options: LiveVisualAttentionOptions): Operation<VisualAttention> {
  return (function* () {
    const store = options.store ?? (yield* Attachments.expect());
    const admitSnapshot = function* (snapshot: PerceptionSnapshot | undefined, note: string): Operation<VisualAdmission> {
      if (!snapshot || snapshot.observations.length === 0) {
        return snapshot ? { kind: 'empty', snapshot } : { kind: 'empty' };
      }
      const prepared = prepareSnapshot(store, snapshot);
      const mediaKey = JSON.stringify([note, prepared.mediaIdentity]);
      let admission: { moved: number; alreadyLive: boolean };
      try {
        admission = yield* options.pool.appendClosedTurnToSpine(note, prepared.inputs, { attachments: prepared.roots, mediaKey });
      } catch (error) {
        if (error instanceof ClosedTurnRefused) return { kind: 'refused', snapshot, reason: 'closedTurn' };
        throw error;
      }
      if (admission.alreadyLive) {
        return { kind: 'admitted', snapshot, alreadyLive: true, moved: 0, roots: [], detailIds: [] };
      }
      return { kind: 'admitted', snapshot, alreadyLive: false, moved: admission.moved, roots: prepared.roots, detailIds: prepared.detailIds };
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
        return yield* admitSnapshot(snapshot, opts.note);
      },
      *admitSnapshot(snapshot, note) {
        return yield* admitSnapshot(snapshot, note);
      },
    };
  })();
}
