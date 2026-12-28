/**
 * Admission policy: when a stream observation or harness-formed utterance becomes a causal snapshot for the model,
 * and which bounded snapshot it selects.
 *
 * This is the pure policy state machine. LivePerception owns the stream facts, track lifecycle, snapshot selection,
 * and timer scope; the harness owns what to say and do with a selected admission.
 *
 * @category Live
 */
import { assertBoundMs, assertNonNegative, assertSlots } from './hot-window';
import { copySnapshot, copySnapshotWindow } from './hot-window';
import type { FrameObservation, PerceptionSnapshot, SnapshotOptions } from './hot-window';

export type AdmissionSelection = Pick<SnapshotOptions, 'lookbackMs' | 'slots'>;

export interface UtteranceAdmissionPolicy extends AdmissionSelection {
  readonly kind: 'utterance';
}

export interface ChangeAdmissionPolicy {
  readonly kind: 'change';
  /** Snapshot selection for explicit utterance/watch admissions; defaults to the window's utterance defaults. */
  readonly explicit?: AdmissionSelection;
  /** Per-source override for explicit utterance/watch selection (for example, a smaller screen fallback). */
  readonly explicitBySource?: Readonly<Record<string, AdmissionSelection>>;
  /** Video source to watch; omitted watches every source. */
  readonly source?: string;
  /** Minimum changed pixels for a change trigger after a track's first observation. */
  readonly minChangedPixels?: number;
  /** A track's first observation is a change even when the gate reports no changed pixels. Default true. */
  readonly triggerOnTrackStart?: boolean;
  /** Quiet period in arrival (wall-clock) milliseconds after the latest qualifying observation. */
  readonly debounceMs?: number;
  /** Minimum stream-time gap between emitted triggers on one track. */
  readonly cooldownMs?: number;
}

export type AdmissionPolicy = UtteranceAdmissionPolicy | ChangeAdmissionPolicy;

/** The session default: change-triggered admission with a 2s cooldown; explicit utterance/watch snapshots keep
 *  the window's defaults. */
export const DEFAULT_ADMISSION_POLICY: AdmissionPolicy = { kind: 'change', cooldownMs: 2_000 };

export interface UtteranceTrigger {
  readonly kind: 'utterance';
  /** Utterance end on the stream clock, the causal cutoff. */
  readonly atMs: number;
  readonly utteranceId?: string;
  readonly text?: string;
}

export interface ChangeTrigger {
  readonly kind: 'change';
  /** Triggering observation end on the stream clock, the causal cutoff. */
  readonly atMs: number;
  readonly observationId?: string;
  readonly source: string;
  readonly track: string;
  readonly changedPixels?: number;
  /** Stream-clock time of the first frame in the observation group that passed the pixel gate. */
  readonly changedAtMs?: number;
  readonly reason: 'changed' | 'trackStart' | 'sourceSwitch';
}

export interface WatchTrigger {
  readonly kind: 'watch';
  readonly atMs: number;
  readonly name: string;
  readonly source?: string;
  readonly track?: string;
}

export type AdmissionTrigger = UtteranceTrigger | ChangeTrigger | WatchTrigger;

export interface SnapshotAdmission {
  readonly kind: 'snapshot';
  readonly id: string;
  readonly trigger: UtteranceTrigger | WatchTrigger;
  readonly source: string;
  readonly track: string;
  readonly snapshot: PerceptionSnapshot;
}

/** A change trigger carries identity only; its evaluation evidence is resolved when inference runs. */
export interface DeferredAdmission {
  readonly kind: 'deferred';
  readonly id: string;
  readonly trigger: ChangeTrigger;
  readonly source: string;
  readonly track: string;
}

export type PerceptionAdmission = SnapshotAdmission | DeferredAdmission;

/** Copy an admission trigger at an exposure boundary. */
export function copyAdmissionTrigger<T extends AdmissionTrigger>(trigger: T): T {
  return { ...trigger };
}

/** Copy an admission at an exposure boundary (observer, return, or handoff). */
export function copyAdmission(request: SnapshotAdmission): SnapshotAdmission;
export function copyAdmission(request: DeferredAdmission): DeferredAdmission;
export function copyAdmission(request: PerceptionAdmission): PerceptionAdmission;
export function copyAdmission(request: PerceptionAdmission): PerceptionAdmission {
  if (request.kind === 'deferred') {
    return { kind: 'deferred', id: request.id, trigger: copyAdmissionTrigger(request.trigger), source: request.source, track: request.track };
  }
  return { kind: 'snapshot', id: request.id, trigger: copyAdmissionTrigger(request.trigger), source: request.source, track: request.track, snapshot: copySnapshot(request.snapshot) };
}

export interface AdmissionSuppressed {
  readonly kind: AdmissionTrigger['kind'];
  readonly atMs?: number;
  readonly source?: string;
  readonly track?: string;
  readonly reason: 'threshold' | 'cooldown' | 'noSnapshot' | 'endedTrack' | 'stale';
}

/** Copy a suppression decision at an exposure boundary. */
export function copySuppressed(decision: AdmissionSuppressed): AdmissionSuppressed {
  return { ...decision };
}

/** What a stream's trace carries for a selected admission; the full snapshot stays on the live objects. */
export interface SnapshotAdmissionRecorded {
  readonly kind: 'snapshot';
  readonly requestId: string;
  readonly trigger: UtteranceTrigger | WatchTrigger;
  readonly source: string;
  readonly track: string;
  readonly window: PerceptionSnapshot['window'];
  readonly observationIds: readonly string[];
}

export interface DeferredAdmissionRecorded {
  readonly kind: 'deferred';
  readonly requestId: string;
  readonly trigger: ChangeTrigger;
  readonly source: string;
  readonly track: string;
}

export type AdmissionRecorded = SnapshotAdmissionRecorded | DeferredAdmissionRecorded;

export type AdmissionEvent =
  | { readonly type: 'request'; readonly request: PerceptionAdmission; readonly automatic: boolean }
  | { readonly type: 'suppressed'; readonly decision: AdmissionSuppressed };

export interface UtteranceAdmissionInput {
  readonly startMs: number;
  readonly endMs: number;
  readonly utteranceId?: string;
  readonly text?: string;
  readonly source?: string;
  readonly track?: string;
}

export interface WatchAdmissionInput {
  readonly name: string;
  readonly atMs: number;
  readonly source?: string;
  readonly track?: string;
}

export interface AdmissionSuppressedDecision {
  readonly kind: 'suppressed';
  readonly decision: AdmissionSuppressed;
}

export interface AdmissionDeferredDecision {
  readonly kind: 'deferred';
  readonly track: string;
  readonly token: number;
  readonly delayMs: number;
}

export type AdmissionDecision<T extends PerceptionAdmission = PerceptionAdmission> =
  | { readonly kind: 'request'; readonly request: T; readonly automatic: boolean }
  | AdmissionDeferredDecision
  | AdmissionSuppressedDecision
  | { readonly kind: 'none' };

export interface AdmissionPolicyState {
  requestUtterance(input: UtteranceAdmissionInput): AdmissionDecision<SnapshotAdmission>;
  requestWatch(input: WatchAdmissionInput): AdmissionDecision<SnapshotAdmission>;
  observeObservation(observation: FrameObservation): AdmissionDecision<DeferredAdmission>;
  flushDeferred(track: string, token: number): AdmissionDecision<DeferredAdmission>;
  onTrackEnd(track: string): void;
}

function assertWindow(startMs: number, endMs: number, label: string): void {
  assertBoundMs(startMs, label);
  assertBoundMs(endMs, label);
  if (startMs > endMs) throw new RangeError(`${label}: need startMs <= endMs`);
}

function validateSelection(selection: AdmissionSelection | undefined, label: string, prefix?: string): void {
  if (selection?.lookbackMs !== undefined) assertNonNegative(selection.lookbackMs, label, `${prefix ? `${prefix}.` : ''}lookbackMs`);
  if (selection?.slots !== undefined) assertSlots(selection.slots, label);
}

function selectionOf(selection: AdmissionSelection | undefined): AdmissionSelection {
  return selection === undefined ? {} : { ...selection };
}

function validatePolicy(policy: AdmissionPolicy): void {
  const label = 'AdmissionPolicy';
  if (policy.kind !== 'utterance' && policy.kind !== 'change') throw new RangeError(`${label}: unknown policy kind`);
  if (policy.kind === 'utterance') validateSelection(policy, label);
  else {
    validateSelection(policy.explicit, label, 'explicit');
    for (const [source, selection] of Object.entries(policy.explicitBySource ?? {})) {
      validateSelection(selection, label, `explicitBySource.${source}`);
    }
  }
  if (policy.kind === 'change') {
    if (policy.minChangedPixels !== undefined) assertNonNegative(policy.minChangedPixels, label, 'minChangedPixels');
    if (policy.debounceMs !== undefined) assertNonNegative(policy.debounceMs, label, 'debounceMs');
    if (policy.cooldownMs !== undefined) assertNonNegative(policy.cooldownMs, label, 'cooldownMs');
  }
}

export function admissionRecord(request: PerceptionAdmission): AdmissionRecorded {
  const copied = copyAdmission(request);
  if (copied.kind === 'deferred') {
    return { kind: 'deferred', requestId: copied.id, trigger: copied.trigger, source: copied.source, track: copied.track };
  }
  return {
    kind: 'snapshot', requestId: copied.id, trigger: copied.trigger, source: copied.source, track: copied.track,
    window: copySnapshotWindow(copied.snapshot.window),
    observationIds: copied.snapshot.observations.map((observation) => observation.id),
  };
}

/**
 * Build the pure admission policy state. `select` is the perception window's one snapshot selector; the policy
 * never reads stream tracks or time itself, only observations the window has already admitted.
 */
export function createAdmissionPolicy(
  policy: AdmissionPolicy,
  select: (options: SnapshotOptions) => PerceptionSnapshot | undefined,
): AdmissionPolicyState {
  validatePolicy(policy);

  const explicitSelection = (source: string | undefined): AdmissionSelection => {
    if (policy.kind === 'utterance') return selectionOf(policy);
    const bySource = source === undefined ? undefined : policy.explicitBySource?.[source];
    return selectionOf({ ...(policy.explicit ?? {}), ...(bySource ?? {}) });
  };
  const changeOptions = policy.kind === 'change'
    ? {
        minChangedPixels: policy.minChangedPixels ?? 0,
        triggerOnTrackStart: policy.triggerOnTrackStart ?? true,
        debounceMs: policy.debounceMs ?? 0,
        cooldownMs: policy.cooldownMs ?? 0,
      }
    : undefined;

  let nextRequest = 1;
  let nextPendingToken = 1;
  const seenTracks = new Set<string>();
  const lastTrackBySource = new Map<string, string>();
  const lastTriggerAt = new Map<string, number>();
  const pending = new Map<string, { readonly request: DeferredAdmission; readonly token: number; readonly source: string; readonly track: string; readonly atMs: number }>();

  const nextId = (): string => `adm-${nextRequest++}`;
  const makeDeferredRequest = (trigger: ChangeTrigger): DeferredAdmission => ({
    kind: 'deferred', id: nextId(), trigger, source: trigger.source, track: trigger.track,
  });
  const makeSnapshotRequest = (trigger: UtteranceTrigger | WatchTrigger, snapshot: PerceptionSnapshot): SnapshotAdmission => {
    const latest = snapshot.observations[snapshot.observations.length - 1];
    const track = latest?.track ?? snapshot.current?.track;
    if (track === undefined) throw new Error('AdmissionPolicy: selected snapshot has no observation track');
    return { kind: 'snapshot', id: nextId(), trigger, source: snapshot.source, track, snapshot };
  };

  const selectSnapshot = (
    input: Pick<SnapshotOptions, 'startMs' | 'endMs' | 'source' | 'track'>,
    selected: AdmissionSelection,
  ): PerceptionSnapshot | undefined => {
    return select({
      startMs: input.startMs,
      endMs: input.endMs,
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.track !== undefined ? { track: input.track } : {}),
      ...(selected.lookbackMs !== undefined ? { lookbackMs: selected.lookbackMs } : {}),
      ...(selected.slots !== undefined ? { slots: selected.slots } : {}),
    });
  };

  const suppressed = (decision: AdmissionSuppressed): AdmissionSuppressedDecision => ({ kind: 'suppressed', decision });

  const cooldown = (track: string, atMs: number, source: string): AdmissionSuppressedDecision | undefined => {
    const last = lastTriggerAt.get(track);
    if (last === undefined) return undefined;
    if (atMs < last) return suppressed({ kind: 'change', atMs, source, track, reason: 'stale' });
    if (atMs - last < changeOptions!.cooldownMs) return suppressed({ kind: 'change', atMs, source, track, reason: 'cooldown' });
    return undefined;
  };

  return {
    requestUtterance(input) {
      assertWindow(input.startMs, input.endMs, 'AdmissionPolicy.requestUtterance');
      const snapshot = selectSnapshot({ startMs: input.startMs, endMs: input.endMs, ...(input.source !== undefined ? { source: input.source } : {}), ...(input.track !== undefined ? { track: input.track } : {}) }, explicitSelection(input.source));
      if (!snapshot || snapshot.observations.length === 0) {
        return suppressed({
          kind: 'utterance',
          atMs: input.endMs,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.track !== undefined ? { track: input.track } : {}),
          reason: 'noSnapshot',
        });
      }
      return {
        kind: 'request',
        automatic: false,
        request: makeSnapshotRequest({
          kind: 'utterance',
          atMs: input.endMs,
          ...(input.utteranceId !== undefined ? { utteranceId: input.utteranceId } : {}),
          ...(input.text !== undefined ? { text: input.text } : {}),
        }, snapshot),
      };
    },

    requestWatch(input) {
      assertBoundMs(input.atMs, 'AdmissionPolicy.requestWatch');
      const snapshot = selectSnapshot({ startMs: input.atMs, endMs: input.atMs, ...(input.source !== undefined ? { source: input.source } : {}), ...(input.track !== undefined ? { track: input.track } : {}) }, explicitSelection(input.source));
      if (!snapshot || snapshot.observations.length === 0) {
        return suppressed({
          kind: 'watch',
          atMs: input.atMs,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.track !== undefined ? { track: input.track } : {}),
          reason: 'noSnapshot',
        });
      }
      return {
        kind: 'request',
        automatic: false,
        request: makeSnapshotRequest({
          kind: 'watch',
          atMs: input.atMs,
          name: input.name,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.track !== undefined ? { track: input.track } : {}),
        }, snapshot),
      };
    },

    observeObservation(observation) {
      if (policy.kind !== 'change') return { kind: 'none' };
      const source = observation.source;
      const track = observation.track;
      if (policy.source !== undefined && policy.source !== source) return { kind: 'none' };
      const atMs = observation.endMs;
      const firstOfTrack = !seenTracks.has(track);
      let reason: 'changed' | 'trackStart' | 'sourceSwitch' = 'changed';
      if (firstOfTrack) {
        seenTracks.add(track);
        const prior = lastTrackBySource.get(source);
        reason = prior !== undefined && prior !== track ? 'sourceSwitch' : 'trackStart';
        lastTrackBySource.set(source, track);
      }
      const changedPixels = observation.changedPixels ?? 0;
      const freshBaseline = firstOfTrack
        ? changeOptions!.triggerOnTrackStart
        : observation.changedPixels === undefined;
      if (!freshBaseline && changedPixels < changeOptions!.minChangedPixels) {
        return suppressed({ kind: 'change', atMs, source, track, reason: 'threshold' });
      }
      const denied = cooldown(track, atMs, source);
      if (denied) return denied;
      const pendingForTrack = pending.get(track);
      if (pendingForTrack && atMs < pendingForTrack.atMs) {
        return suppressed({ kind: 'change', atMs, source, track, reason: 'stale' });
      }
      const request = makeDeferredRequest({
        kind: 'change',
        atMs,
        observationId: observation.id,
        source,
        track,
        ...(observation.changedPixels !== undefined ? { changedPixels: observation.changedPixels } : {}),
        ...(observation.changedAtMs !== undefined ? { changedAtMs: observation.changedAtMs } : {}),
        reason,
      });
      if (changeOptions!.debounceMs > 0) {
        const token = nextPendingToken++;
        pending.set(track, { request, token, source, track, atMs });
        return { kind: 'deferred', track, token, delayMs: changeOptions!.debounceMs };
      }
      lastTriggerAt.set(track, atMs);
      return { kind: 'request', request, automatic: true };
    },

    flushDeferred(track, token) {
      const current = pending.get(track);
      if (!current || current.token !== token) return { kind: 'none' };
      pending.delete(track);
      const denied = cooldown(track, current.atMs, current.source);
      if (denied) return denied;
      lastTriggerAt.set(track, current.atMs);
      return { kind: 'request', request: current.request, automatic: true };
    },

    onTrackEnd(track) {
      pending.delete(track);
      seenTracks.delete(track);
      lastTriggerAt.delete(track);
    },
  };
}
