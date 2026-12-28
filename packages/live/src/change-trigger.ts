/**
 * Change-trigger policy: when a gated video observation becomes a trigger for the harness.
 *
 * This is the pure trigger state machine. LivePerception owns the stream facts, track lifecycle, and timer scope;
 * the harness owns what to say and do with a trigger, and the visual admission layer owns the spine append.
 *
 * @category Live
 */
import { assertNonNegative } from './hot-window';
import type { FrameObservation } from './hot-window';

export interface ChangeTriggerPolicy {
  /** Video source to watch; omitted watches every source. */
  readonly source?: string;
  /** Minimum changed pixels for a trigger after a track's first observation. */
  readonly minChangedPixels?: number;
  /** A track's first observation is a trigger even when the gate reports no changed pixels. Default true. */
  readonly triggerOnTrackStart?: boolean;
  /** Quiet period in arrival (wall-clock) milliseconds after the latest qualifying observation. */
  readonly debounceMs?: number;
  /** Minimum stream-time gap between emitted triggers on one track. */
  readonly cooldownMs?: number;
}

/** The session default: change-triggered speculation with a 2s cooldown. */
export const DEFAULT_CHANGE_TRIGGER_POLICY: ChangeTriggerPolicy = { cooldownMs: 2_000 };

export interface ChangeTrigger {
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

export interface ChangeTriggerRequest {
  readonly id: string;
  readonly trigger: ChangeTrigger;
}

/** Copy a change trigger at an exposure boundary. */
export function copyChangeTrigger(trigger: ChangeTrigger): ChangeTrigger {
  return { ...trigger };
}

/** Copy a change trigger request at an exposure boundary (observer, return, or handoff). */
export function copyTriggerRequest(request: ChangeTriggerRequest): ChangeTriggerRequest {
  return { id: request.id, trigger: copyChangeTrigger(request.trigger) };
}

export interface ChangeTriggerSuppressed {
  readonly atMs: number;
  readonly source: string;
  readonly track: string;
  readonly reason: 'threshold' | 'cooldown' | 'stale';
}

/** Copy a suppression decision at an exposure boundary. */
export function copyTriggerSuppressed(decision: ChangeTriggerSuppressed): ChangeTriggerSuppressed {
  return { ...decision };
}

export type ChangeTriggerEvent =
  | { readonly type: 'request'; readonly request: ChangeTriggerRequest }
  | { readonly type: 'suppressed'; readonly decision: ChangeTriggerSuppressed };

export type ChangeTriggerDecision =
  | { readonly kind: 'request'; readonly request: ChangeTriggerRequest }
  | { readonly kind: 'deferred'; readonly track: string; readonly token: number; readonly delayMs: number }
  | { readonly kind: 'suppressed'; readonly decision: ChangeTriggerSuppressed }
  | { readonly kind: 'none' };

export interface ChangeTriggerState {
  observeObservation(observation: FrameObservation): ChangeTriggerDecision;
  flushDeferred(track: string, token: number): ChangeTriggerDecision;
  onTrackEnd(track: string): void;
}

function validatePolicy(policy: ChangeTriggerPolicy): void {
  const label = 'ChangeTriggerPolicy';
  if (policy.minChangedPixels !== undefined) assertNonNegative(policy.minChangedPixels, label, 'minChangedPixels');
  if (policy.debounceMs !== undefined) assertNonNegative(policy.debounceMs, label, 'debounceMs');
  if (policy.cooldownMs !== undefined) assertNonNegative(policy.cooldownMs, label, 'cooldownMs');
}

/** Build the pure change-trigger policy state. */
export function createChangeTriggerPolicy(policy: ChangeTriggerPolicy): ChangeTriggerState {
  validatePolicy(policy);
  const options = {
    minChangedPixels: policy.minChangedPixels ?? 0,
    triggerOnTrackStart: policy.triggerOnTrackStart ?? true,
    debounceMs: policy.debounceMs ?? 0,
    cooldownMs: policy.cooldownMs ?? 0,
  };

  let nextRequest = 1;
  let nextPendingToken = 1;
  const seenTracks = new Set<string>();
  const lastTrackBySource = new Map<string, string>();
  const lastTriggerAt = new Map<string, number>();
  const pending = new Map<string, { readonly request: ChangeTriggerRequest; readonly token: number; readonly source: string; readonly track: string; readonly atMs: number }>();

  const suppressed = (decision: ChangeTriggerSuppressed): ChangeTriggerDecision => ({ kind: 'suppressed', decision });

  const cooldown = (track: string, atMs: number, source: string): ChangeTriggerDecision | undefined => {
    const last = lastTriggerAt.get(track);
    if (last === undefined) return undefined;
    if (atMs < last) return suppressed({ atMs, source, track, reason: 'stale' });
    if (atMs - last < options.cooldownMs) return suppressed({ atMs, source, track, reason: 'cooldown' });
    return undefined;
  };

  return {
    observeObservation(observation) {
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
        ? options.triggerOnTrackStart
        : observation.changedPixels === undefined;
      if (!freshBaseline && changedPixels < options.minChangedPixels) {
        return suppressed({ atMs, source, track, reason: 'threshold' });
      }
      const denied = cooldown(track, atMs, source);
      if (denied) return denied;
      const pendingForTrack = pending.get(track);
      if (pendingForTrack && atMs < pendingForTrack.atMs) {
        return suppressed({ atMs, source, track, reason: 'stale' });
      }
      const trigger: ChangeTrigger = {
        atMs,
        observationId: observation.id,
        source,
        track,
        ...(observation.changedPixels !== undefined ? { changedPixels: observation.changedPixels } : {}),
        ...(observation.changedAtMs !== undefined ? { changedAtMs: observation.changedAtMs } : {}),
        reason,
      };
      const request: ChangeTriggerRequest = { id: `adm-${nextRequest++}`, trigger };
      if (options.debounceMs > 0) {
        const token = nextPendingToken++;
        pending.set(track, { request, token, source, track, atMs });
        return { kind: 'deferred', track, token, delayMs: options.debounceMs };
      }
      lastTriggerAt.set(track, atMs);
      return { kind: 'request', request };
    },

    flushDeferred(track, token) {
      const current = pending.get(track);
      if (!current || current.token !== token) return { kind: 'none' };
      pending.delete(track);
      const denied = cooldown(track, current.atMs, current.source);
      if (denied) return denied;
      lastTriggerAt.set(track, current.atMs);
      return { kind: 'request', request: current.request };
    },

    onTrackEnd(track) {
      pending.delete(track);
      seenTracks.delete(track);
      lastTriggerAt.delete(track);
    },
  };
}
