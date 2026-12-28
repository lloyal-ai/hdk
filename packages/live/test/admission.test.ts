import { describe, expect, it } from 'vitest';
import type { Attachment } from '@lloyal-labs/media';
import { admissionRecord, copyAdmission, createAdmissionPolicy, DEFAULT_ADMISSION_POLICY } from '../src/admission';
import type { AdmissionEvent, AdmissionPolicy } from '../src/admission';
import type { FrameObservation } from '../src/hot-window';

const root = (name: string): Attachment => ({
  digest: `sha256:${name.padEnd(64, '0').slice(0, 64)}`,
  mediaType: 'application/vnd.lloyal.manifest.v2+json',
  size: 1,
}) as unknown as Attachment;

let next = 1;
const observation = (over: Partial<FrameObservation> = {}): FrameObservation => ({
  id: `obs-${next++}`,
  sequence: next,
  source: 'camera',
  track: 'camera',
  timeMs: 1_000,
  endMs: 1_000,
  timesMs: [1_000],
  roots: [root('frame')],
  detail: root('detail'),
  ...over,
});

function harness(policy: AdmissionPolicy = { cooldownMs: 0 }) {
  const policyState = createAdmissionPolicy(policy);
  const events: AdmissionEvent[] = [];
  const emit = (decision: ReturnType<typeof policyState.observeObservation>) => {
    if (decision.kind === 'request') events.push({ type: 'request', request: decision.request });
    else if (decision.kind === 'suppressed') events.push({ type: 'suppressed', decision: decision.decision });
    return decision;
  };
  const observe = (o: FrameObservation) => emit(policyState.observeObservation(o));
  const requests = () => events.flatMap((event) => event.type === 'request' ? [event.request] : []);
  return { policyState, events, observe, emit, requests };
}

describe('change trigger admission policy', () => {
  it('emits a change trigger for the first observation of a track', () => {
    const h = harness();
    const decision = h.observe(observation({ changedPixels: 100 }));
    expect(decision.kind).toBe('request');
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.trigger).toMatchObject({
      kind: 'change', atMs: 1_000, source: 'camera', track: 'camera', changedPixels: 100, reason: 'trackStart',
    });
    expect(h.requests()[0]?.trigger.observationId).toMatch(/^obs-/);
  });

  it('suppresses observations under the pixel threshold and can disable track-start triggers', () => {
    const h = harness({ minChangedPixels: 50, triggerOnTrackStart: false, cooldownMs: 0 });
    expect(h.observe(observation({ changedPixels: 10 }))).toMatchObject({ kind: 'suppressed', decision: { reason: 'threshold' } });
    expect(h.observe(observation({ changedPixels: 80, endMs: 2_000 }))).toMatchObject({ kind: 'request' });
    expect(h.requests()).toHaveLength(1);
  });

  it('suppresses within the cooldown window and emits again after it', () => {
    const h = harness({ cooldownMs: 2_000 });
    expect(h.observe(observation({ endMs: 1_000 })).kind).toBe('request');
    expect(h.observe(observation({ endMs: 2_000, changedPixels: 100 }))).toMatchObject({ kind: 'suppressed', decision: { reason: 'cooldown' } });
    expect(h.observe(observation({ endMs: 3_000, changedPixels: 100 })).kind).toBe('request');
    expect(h.requests()).toHaveLength(2);
  });

  it('suppresses out-of-order observations as stale', () => {
    const h = harness({ cooldownMs: 0 });
    h.observe(observation({ endMs: 2_000 }));
    expect(h.observe(observation({ endMs: 1_000 }))).toMatchObject({ kind: 'suppressed', decision: { reason: 'stale' } });
    expect(h.requests()).toHaveLength(1);
  });

  it('defers debounced triggers and flushes only the latest pending token', () => {
    const h = harness({ debounceMs: 50, cooldownMs: 0 });
    const first = h.observe(observation({ endMs: 1_000 }));
    expect(first).toMatchObject({ kind: 'deferred', track: 'camera' });
    if (first.kind !== 'deferred') throw new Error('expected deferred');
    const second = h.observe(observation({ endMs: 1_100 }));
    expect(second).toMatchObject({ kind: 'deferred', track: 'camera' });
    if (second.kind !== 'deferred') throw new Error('expected deferred');
    expect(h.emit(h.policyState.flushDeferred('camera', first.token))).toEqual({ kind: 'none' });
    const flushed = h.emit(h.policyState.flushDeferred('camera', second.token));
    expect(flushed.kind).toBe('request');
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.trigger).toMatchObject({ atMs: 1_100, reason: 'changed' });
  });

  it('ignores sources other than the configured one', () => {
    const h = harness({ source: 'screen', cooldownMs: 0 });
    expect(h.observe(observation({ source: 'camera', track: 'camera' }))).toEqual({ kind: 'none' });
    expect(h.observe(observation({ source: 'screen', track: 'screen' })).kind).toBe('request');
  });

  it('marks a new track generation on the same source as a source switch', () => {
    const h = harness({ cooldownMs: 0 });
    h.observe(observation({ source: 'screen', track: 'screen', endMs: 1_000 }));
    const switched = h.observe(observation({ source: 'screen', track: 'screen-2', endMs: 2_000 }));
    expect(switched.kind).toBe('request');
    expect(h.requests()[1]?.trigger).toMatchObject({ track: 'screen-2', reason: 'sourceSwitch' });
  });

  it('clears per-track state on track end', () => {
    const h = harness({ cooldownMs: 2_000 });
    h.observe(observation({ track: 'camera', endMs: 1_000 }));
    h.policyState.onTrackEnd('camera');
    const again = h.observe(observation({ track: 'camera', endMs: 1_500 }));
    expect(again.kind).toBe('request');
    expect(h.requests()[1]?.trigger).toMatchObject({ reason: 'trackStart' });
  });

  it('copies triggers and admission records at boundaries', () => {
    const h = harness();
    h.observe(observation({ endMs: 1_000 }));
    const request = h.requests()[0]!;
    const copy = copyAdmission(request);
    expect(copy).toEqual(request);
    expect(copy.trigger).not.toBe(request.trigger);
    expect(admissionRecord(request)).toEqual({ requestId: request.id, trigger: request.trigger });
  });

  it('validates policy numbers and exposes the default cooldown policy', () => {
    expect(DEFAULT_ADMISSION_POLICY).toEqual({ cooldownMs: 2_000 });
    expect(() => createAdmissionPolicy({ cooldownMs: -1 })).toThrow(RangeError);
    expect(() => createAdmissionPolicy({ debounceMs: Number.NaN })).toThrow(RangeError);
    expect(() => createAdmissionPolicy({ minChangedPixels: -1 })).toThrow(RangeError);
  });
});
