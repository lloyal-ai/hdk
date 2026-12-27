import { describe, expect, it } from 'vitest';
import { run, sleep } from 'effection';
import type { Attachment } from '@lloyal-labs/media';
import { LivePerception } from '../src/perception';
import { admissionRecord, copySuppressed } from '../src/admission';
import type {
  AdmissionEvent,
  AdmissionPolicy,
  AdmissionSuppressed,
  PerceptionAdmission,
} from '../src/admission';
import type { LiveFact, LiveStream } from '../src/stream';

const root = (name: string): Attachment => ({
  digest: `sha256:${name.padEnd(64, '0').slice(0, 64)}`,
  mediaType: 'application/vnd.lloyal.manifest.v2+json',
  size: 1,
}) as unknown as Attachment;

interface TrackInfo {
  source: string;
  startedAt: number;
  sampleRate: number;
}

function harness(
  policy?: AdmissionPolicy,
  observer: { onAdmission?(event: AdmissionEvent): void | Promise<void>; onObservation?(observation: import('../src/hot-window').FrameObservation): void; onHandoffError?(error: unknown): void } = {},
) {
  const tracks = new Map<string, TrackInfo>();
  const active = new Map<string, TrackInfo>();
  const stream = {
    tracks,
    videoTracks: () => [...active].map(([track, info]) => ({ track, ...info })),
  } as unknown as LiveStream;
  const events: AdmissionEvent[] = [];
  const perception = LivePerception.create(stream, {
    ...(policy !== undefined ? { admissionPolicy: policy } : {}),
    onAdmission: (event) => {
      events.push(event);
      return observer.onAdmission?.(event);
    },
    ...(observer.onObservation ? { onObservation: observer.onObservation } : {}),
    ...(observer.onHandoffError ? { onHandoffError: observer.onHandoffError } : {}),
  });

  const addTrack = (track: string, info: TrackInfo): void => {
    tracks.set(track, info);
    active.set(track, info);
  };
  const frames = (track: string, times: readonly number[], changedPixels?: number, changedAt?: number): void => {
    const fact: LiveFact = {
      type: 'frames',
      track,
      roots: times.map((_, i) => root(`${track}-${times[0]}-${i}`)),
      times: [...times],
      detail: root(`${track}-${times[0]}-detail`),
      ...(changedPixels !== undefined ? { changedPixels } : {}),
      ...(changedAt !== undefined ? { changedAt } : {}),
    } as LiveFact;
    perception.observeFact(fact);
  };
  const end = (track: string): void => {
    active.delete(track);
    perception.observeFact({ type: 'end', track } as LiveFact);
  };
  const requests = (): PerceptionAdmission[] => events.flatMap((event) => event.type === 'request' ? [event.request] : []);
  const suppressed = (): AdmissionSuppressed[] => events.flatMap((event) => event.type === 'suppressed' ? [event.decision] : []);

  return { stream, perception, events, requests, suppressed, addTrack, frames, end };
}

describe('admission policy', () => {
  it('selects an utterance snapshot at the utterance end and keeps it causal', () => {
    const h = harness({ kind: 'utterance' });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    h.frames('camera', [1_000, 1_100], 100);
    h.frames('camera', [2_000, 2_100], 100);
    const request = h.perception.requestUtterance({ startMs: 1_000, endMs: 2_100, utteranceId: 'user-1', text: 'what is this?' });
    expect(request).toBeDefined();
    expect(request!.trigger).toEqual({ kind: 'utterance', atMs: 2_100, utteranceId: 'user-1', text: 'what is this?' });
    expect(request!.snapshot.window.endMs).toBe(2_100);
    expect(request!.snapshot.observations.map((o) => o.endMs)).toEqual([1_100, 2_100]);
    expect(request!.source).toBe('camera');
    expect(request!.track).toBe('camera');
    expect(h.events[0]).toMatchObject({ type: 'request', automatic: false, request: { id: request!.id } });

    // A later frame cannot enter the already-selected snapshot.
    h.frames('camera', [3_000, 3_100], 100);
    expect(request!.snapshot.observations.map((o) => o.endMs)).toEqual([1_100, 2_100]);
    // An earlier cutoff excludes the later observation.
    const earlier = h.perception.requestUtterance({ startMs: 900, endMs: 1_500 });
    expect(earlier?.snapshot.observations.map((o) => o.endMs)).toEqual([1_100]);
  });

  it('returns no utterance request when no causal frame exists and keeps explicit utterance in change mode', () => {
    const empty = harness({ kind: 'utterance' });
    expect(empty.perception.requestUtterance({ startMs: 0, endMs: 1_000 })).toBeUndefined();
    expect(empty.suppressed()).toContainEqual({ kind: 'utterance', atMs: 1_000, reason: 'noSnapshot' });

    const change = harness({ kind: 'change', explicit: { slots: 2 }, slots: 1 });
    change.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    change.frames('camera', [1_000], 100);
    change.frames('camera', [2_000], 100);
    const utterance = change.perception.requestUtterance({ startMs: 1_000, endMs: 2_000 });
    expect(utterance?.snapshot.observations.map((o) => o.endMs)).toEqual([1_000, 2_000]);
    const changed = change.requests().filter((r) => r.trigger.kind === 'change');
    expect(changed.every((r) => r.snapshot.observations.length === 1)).toBe(true);
    const watch = change.perception.requestWatch({ name: 'check', atMs: 2_000 });
    expect(watch?.snapshot.observations.length).toBe(2);
  });

  it('triggers change on a track start, thresholds, cooldown and stale frames', () => {
    const h = harness({ kind: 'change', source: 'screen', minChangedPixels: 50, cooldownMs: 1_000 });
    h.addTrack('screen', { source: 'screen', startedAt: 1_000, sampleRate: 1_000 });
    h.frames('screen', [0], undefined);
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]!.trigger).toMatchObject({
      kind: 'change', atMs: 1_000, source: 'screen', track: 'screen', reason: 'trackStart',
    });
    expect(h.requests()[0]!.snapshot.observations).toHaveLength(1);
    expect(h.requests()[0]!.snapshot.observations[0]!.endMs).toBe(1_000);

    h.frames('screen', [500], 20);
    expect(h.requests()).toHaveLength(1);
    expect(h.suppressed().at(-1)).toMatchObject({ kind: 'change', atMs: 1_500, reason: 'threshold' });

    h.frames('screen', [1_200], 100, 1_200);
    expect(h.requests()).toHaveLength(2);
    expect(h.requests()[1]!.trigger).toMatchObject({ kind: 'change', atMs: 2_200, changedAtMs: 2_200, reason: 'changed' });

    h.frames('screen', [1_300], 100);
    expect(h.requests()).toHaveLength(2);
    expect(h.suppressed().at(-1)).toMatchObject({ kind: 'change', atMs: 2_300, reason: 'cooldown' });

    h.frames('screen', [100], 100);
    expect(h.requests()).toHaveLength(2);
    expect(h.suppressed().at(-1)).toMatchObject({ kind: 'change', atMs: 1_100, reason: 'stale' });
  });

  it('filters change triggers by source and isolates track generations', () => {
    const h = harness({ kind: 'change', source: 'screen', minChangedPixels: 50, cooldownMs: 0 });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 1_000 });
    h.frames('camera', [1_000], 100);
    expect(h.requests()).toHaveLength(0);
    expect(h.suppressed()).toHaveLength(0);

    h.addTrack('screen', { source: 'screen', startedAt: 10_000, sampleRate: 1_000 });
    h.frames('screen', [0], 100);
    expect(h.requests()).toHaveLength(1);
    h.end('screen');
    h.addTrack('screen-2', { source: 'screen', startedAt: 20_000, sampleRate: 1_000 });
    h.frames('screen-2', [0], 100);
    expect(h.requests()).toHaveLength(2);
    expect(h.requests()[1]!.trigger).toMatchObject({ kind: 'change', source: 'screen', track: 'screen-2', reason: 'sourceSwitch' });
    expect(h.requests()[1]!.snapshot.observations.map((o) => o.track)).toEqual(['screen-2']);
  });

  it('debounces to the latest qualifying observation and keeps the pending snapshot causal', async () => {
    await run(function* () {
      const h = harness({ kind: 'change', minChangedPixels: 50, debounceMs: 10, cooldownMs: 0 });
      yield* h.perception.start();
      h.addTrack('screen', { source: 'screen', startedAt: 1_000, sampleRate: 1_000 });
      h.frames('screen', [0], 100);
      expect(h.requests()).toHaveLength(0);

      h.frames('screen', [100], 100);
      // A non-qualifying frame after the pending one must not enter the pending snapshot.
      h.frames('screen', [200], 10);
      yield* sleep(30);
      expect(h.requests()).toHaveLength(1);
      expect(h.requests()[0]!.trigger).toMatchObject({ kind: 'change', atMs: 1_100, reason: 'changed' });
      expect(h.requests()[0]!.snapshot.observations.map((o) => o.endMs)).toEqual([1_100]);
    });
  });

  it('does not queue timer wakes before the perception starts', async () => {
    await run(function* () {
      const h = harness({ kind: 'change', debounceMs: 20 });
      h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
      h.frames('screen', [1_000], 100);
      h.end('screen');
      h.addTrack('screen-2', { source: 'screen', startedAt: 2_000, sampleRate: 1_000 });
      h.frames('screen-2', [0], 100);
      h.end('screen-2');
      yield* h.perception.start();
      yield* sleep(30);
      expect(h.requests()).toHaveLength(0);
    });
  });

  it('cancels pending debounce on track end', async () => {
    await run(function* () {
      const h = harness({ kind: 'change', debounceMs: 20 });
      yield* h.perception.start();
      h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
      h.frames('screen', [1_000], 100);
      h.end('screen');
      yield* sleep(40);
      expect(h.requests()).toHaveLength(0);
    });
  });

  it('supports an explicit watch trigger at a causal stream timestamp', () => {
    const h = harness({ kind: 'utterance' });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    h.frames('camera', [1_000], 100);
    h.frames('camera', [2_000], 100);
    const request = h.perception.requestWatch({ name: 'check', atMs: 1_500 });
    expect(request?.trigger).toEqual({ kind: 'watch', atMs: 1_500, name: 'check', source: 'camera' });
    expect(request?.snapshot.observations.map((o) => o.endMs)).toEqual([1_000]);
    expect(h.events.at(-1)).toMatchObject({ type: 'request', request: { trigger: { kind: 'watch', atMs: 1_500 } } });
  });

  it('includes the triggering observation when overlapping groups arrive out of order', () => {
    const h = harness({ kind: 'change', cooldownMs: 0 });
    h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    h.frames('screen', [1_100, 1_200], 100);
    h.frames('screen', [1_000, 1_300], 100);
    const request = h.requests().at(-1)!;
    expect(request.trigger).toMatchObject({ observationId: 'obs-2' });
    expect(request.snapshot.observations.map((o) => o.id)).toEqual(['obs-2']);
    // Equal end times are ordered by arrival sequence, not start time.
    const equal = harness({ kind: 'change', cooldownMs: 0 });
    equal.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    equal.frames('screen', [1_100, 1_200], 100);
    equal.frames('screen', [1_000, 1_200], 100);
    expect(equal.requests().at(-1)!.snapshot.observations.map((o) => o.id)).toEqual(['obs-2']);
  });

  it('rejects an older observation while a newer debounce trigger is pending', async () => {
    await run(function* () {
      const h = harness({ kind: 'change', debounceMs: 20, cooldownMs: 0 });
      yield* h.perception.start();
      h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
      h.frames('screen', [2_000], 100);
      h.frames('screen', [1_000], 100);
      yield* sleep(40);
      expect(h.requests()).toHaveLength(1);
      expect(h.requests()[0]!.trigger).toMatchObject({ kind: 'change', atMs: 2_000 });
      expect(h.suppressed()).toContainEqual(expect.objectContaining({ atMs: 1_000, reason: 'stale' }));
    });
  });

  it('routes an async admission observer rejection to onHandoffError', async () => {
    const errors: unknown[] = [];
    const h = harness({ kind: 'utterance' }, {
      onAdmission: () => Promise.reject(new Error('async observer failed')),
      onHandoffError: (error) => errors.push(error),
    });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    h.frames('camera', [1_000], 100);
    h.perception.requestUtterance({ startMs: 1_000, endMs: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toHaveLength(1);
  });

  it('keeps admission observations independent from observer mutation', () => {
    const h = harness({ kind: 'change', cooldownMs: 0 }, {
      onObservation: (observation) => {
        observation.changedPixels = 0;
        observation.endMs = Number.NaN;
      },
    });
    h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    h.frames('screen', [1_000], 100);
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]!.trigger).toMatchObject({ kind: 'change', observationId: 'obs-1' });
  });

  it('lets a missing changedPixels qualify a resized track but respects triggerOnTrackStart:false', () => {
    const h = harness({ kind: 'change', minChangedPixels: 50, cooldownMs: 0 });
    h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    h.frames('screen', [1_000], undefined);
    h.frames('screen', [2_000], 20);
    expect(h.requests()).toHaveLength(1);
    expect(h.suppressed().at(-1)).toMatchObject({ atMs: 2_000, reason: 'threshold' });
    h.frames('screen', [3_000], undefined);
    expect(h.requests()).toHaveLength(2);
    expect(h.requests().at(-1)!.trigger).toMatchObject({ kind: 'change', atMs: 3_000, reason: 'changed' });

    const off = harness({ kind: 'change', minChangedPixels: 50, triggerOnTrackStart: false, cooldownMs: 0 });
    off.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    off.frames('screen', [1_000], undefined);
    expect(off.requests()).toHaveLength(0);
    expect(off.suppressed().at(-1)).toMatchObject({ atMs: 1_000, reason: 'threshold' });
  });

  it('selects explicit snapshot width per source', () => {
    const h = harness({
      kind: 'change',
      explicit: { slots: 6 },
      explicitBySource: { screen: { slots: 2 } },
    });
    h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    h.frames('screen', [0], 100);
    h.frames('screen', [1_000], 100);
    h.frames('screen', [2_000], 100);
    const screen = h.perception.requestUtterance({ startMs: 0, endMs: 2_000, source: 'screen' });
    expect(screen?.snapshot.observations).toHaveLength(2);

    const camera = harness({ kind: 'change', explicit: { slots: 6 }, explicitBySource: { screen: { slots: 2 } } });
    camera.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 1_000 });
    camera.frames('camera', [0], 100);
    camera.frames('camera', [1_000], 100);
    camera.frames('camera', [2_000], 100);
    const utterance = camera.perception.requestUtterance({ startMs: 0, endMs: 2_000 });
    expect(utterance?.snapshot.observations).toHaveLength(3);

    const both = harness({ kind: 'change', explicit: { slots: 6 }, explicitBySource: { screen: { slots: 2 } } });
    both.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    both.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 1_000 });
    both.frames('screen', [0], 100);
    both.frames('screen', [1_000], 100);
    both.frames('screen', [2_000], 100);
    both.frames('camera', [3_000], 100);
    const byTrack = both.perception.requestUtterance({ startMs: 0, endMs: 3_000, track: 'screen' });
    expect(byTrack?.snapshot.source).toBe('screen');
    expect(byTrack?.snapshot.observations).toHaveLength(2);
  });

  it('merges partial per-source overrides over the global explicit selection', () => {
    const h = harness({
      kind: 'change',
      explicit: { lookbackMs: 10_000, slots: 6 },
      explicitBySource: { screen: { slots: 2 } },
    });
    h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    h.frames('screen', [0], 100);
    h.frames('screen', [3_000], 100);
    h.frames('screen', [6_000], 100);
    const screen = h.perception.requestUtterance({ startMs: 6_000, endMs: 6_000, source: 'screen' });
    expect(screen?.snapshot.window).toEqual({ startMs: -4_000, endMs: 6_000 });
    expect(screen?.snapshot.observations.map((o) => o.endMs)).toEqual([3_000, 6_000]);
  });

  it('keeps the returned admission independent from observer mutation', () => {
    let observed: unknown;
    const h = harness({ kind: 'utterance' }, {
      onAdmission: (event) => {
        if (event.type !== 'request') return;
        observed = event.request;
        event.request.snapshot.observations[0]!.endMs = Number.NaN;
        (event.request as { trigger: unknown }).trigger = { kind: 'watch', atMs: 0, name: 'mutated' };
      },
    });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    h.frames('camera', [1_000], 100);
    const request = h.perception.requestUtterance({ startMs: 1_000, endMs: 1_000 });
    expect(request?.trigger).toMatchObject({ kind: 'utterance', atMs: 1_000 });
    expect(request?.snapshot.observations[0]!.endMs).toBe(1_000);
    expect(request).not.toBe(observed);
  });

  it('keeps trace admission records independent from later mutation', () => {
    const h = harness({ kind: 'utterance' });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    h.frames('camera', [1_000], 100);
    const request = h.perception.requestUtterance({ startMs: 1_000, endMs: 1_000 })!;
    const record = admissionRecord(request);
    (request.trigger as { atMs: number }).atMs = 0;
    request.snapshot.window.endMs = 0;
    expect(record.trigger).toMatchObject({ kind: 'utterance', atMs: 1_000 });
    expect(record.window.endMs).toBe(1_000);
  });

  it('isolates suppression decisions from later mutation', () => {
    const decision = { kind: 'change' as const, atMs: 1_000, source: 'screen', track: 'screen', reason: 'cooldown' as const };
    const copy = copySuppressed(decision);
    (decision as { atMs: number }).atMs = 0;
    (decision as { reason: string }).reason = 'threshold';
    expect(copy).toMatchObject({ atMs: 1_000, reason: 'cooldown' });
  });

  it('isolates a throwing admission observer through the window handoff boundary', () => {
    const errors: unknown[] = [];
    const h = harness({ kind: 'utterance' }, {
      onAdmission: () => { throw new Error('observer failed'); },
      onHandoffError: (error) => errors.push(error),
    });
    h.addTrack('camera', { source: 'camera', startedAt: 0, sampleRate: 16_000 });
    h.frames('camera', [1_000], 100);
    expect(() => h.perception.requestUtterance({ startMs: 1_000, endMs: 1_000 })).not.toThrow();
    expect(errors).toHaveLength(1);
  });

  it('defaults to change admission with a bounded cooldown and explicit fallback', () => {
    const h = harness();
    h.addTrack('screen', { source: 'screen', startedAt: 0, sampleRate: 1_000 });
    h.frames('screen', [0], 100);
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]!.trigger).toMatchObject({ kind: 'change', source: 'screen', reason: 'trackStart' });
    h.frames('screen', [1_000], 100);
    expect(h.requests()).toHaveLength(1);
    expect(h.suppressed().at(-1)).toMatchObject({ kind: 'change', reason: 'cooldown' });
    const utterance = h.perception.requestUtterance({ startMs: 0, endMs: 1_000 });
    expect(utterance?.trigger).toMatchObject({ kind: 'utterance', atMs: 1_000 });
    expect(utterance?.snapshot.observations).toHaveLength(2);
  });

  it('validates policy options and trigger times at the boundary', () => {
    expect(() => harness({ kind: 'utterance', lookbackMs: -1 })).toThrow(RangeError);
    expect(() => harness({ kind: 'change', slots: 0 })).toThrow(RangeError);
    expect(() => harness({ kind: 'change', debounceMs: -1 })).toThrow(RangeError);
    expect(() => harness({ kind: 'change', explicit: { slots: 0 } })).toThrow(RangeError);
    expect(() => harness({ kind: 'change', explicitBySource: { screen: { slots: 0 } } })).toThrow(RangeError);
    const h = harness({ kind: 'utterance' });
    expect(() => h.perception.requestUtterance({ startMs: 2_000, endMs: 1_000 })).toThrow(RangeError);
    expect(() => h.perception.requestWatch({ name: 'check', atMs: -1 })).toThrow(RangeError);
  });
});
