import { describe, expect, it } from 'vitest';
import type { Attachment } from '@lloyal-labs/media';
import { HotWindow } from '../src/hot-window';
import type { FrameObservation, PerceptionSnapshot } from '../src/hot-window';
import { VisualEvidence } from '../src/evidence';

const root = (name: string): Attachment => ({
  digest: `sha256:${name.padEnd(64, '0').slice(0, 64)}`,
  mediaType: 'application/vnd.lloyal.manifest.v2+json',
  size: 1,
}) as unknown as Attachment;

const frame = (times: number[], detail = 'd'): { roots: Attachment[]; times: number[]; detail: Attachment } => ({
  roots: times.map((t) => root(`f-${t}`)),
  times,
  detail: root(detail),
});

const snapshotOf = (o: FrameObservation): PerceptionSnapshot => ({
  source: o.source,
  window: { startMs: o.timeMs, endMs: o.endMs },
  observations: [o],
  transcripts: [],
  moments: [],
});

const trigger = (id: string) => ({
  kind: 'change' as const, atMs: 0, observationId: id,
  source: 'camera', track: 'camera', reason: 'changed' as const,
});

describe('VisualEvidence', () => {
  it('resolves latest evidence plus recent triggers chronologically with explicit provenance', () => {
    const w = new HotWindow({ maxObservations: 10 });
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    w.observeFrames('camera', frame([2_000]), 0, 'camera');
    w.observeFrames('camera', frame([3_000]), 0, 'camera');
    w.observeFrames('camera', frame([4_000]), 0, 'camera');
    const evidence = new VisualEvidence(w);
    evidence.commit(snapshotOf(w.recentObservations()[0]!));
    const resolved = evidence.resolveChange({
      source: 'camera', track: 'camera',
      triggers: [trigger('obs-1'), trigger('obs-2'), trigger('obs-3'), trigger('obs-999')],
      slots: 2,
    });
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') throw new Error('expected resolved evidence');
    expect(resolved.snapshot.observations.map((o) => o.id)).toEqual(['obs-3', 'obs-4']);
    expect(resolved.through).toEqual({ source: 'camera', track: 'camera', timeMs: 4_000, endMs: 4_000, sequence: 4 });
    expect(resolved.selection).toEqual({
      included: ['obs-3', 'obs-4'],
      excludedByCursor: ['obs-1'],
      unavailable: ['obs-999'],
      omittedByBudget: ['obs-2'],
    });
  });

  it('keeps a cooldown-suppressed newest observation eligible after the visual cursor', () => {
    const w = new HotWindow({ maxObservations: 10 });
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    w.observeFrames('camera', frame([2_000]), 0, 'camera');
    w.observeFrames('camera', frame([3_000]), 0, 'camera');
    const evidence = new VisualEvidence(w);
    evidence.commit(snapshotOf(w.recentObservations()[0]!));
    const resolved = evidence.resolveChange({
      source: 'camera', track: 'camera', triggers: [trigger('obs-2')], slots: 2,
    });
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') throw new Error('expected resolved evidence');
    expect(resolved.snapshot.observations.map((o) => o.id)).toEqual(['obs-2', 'obs-3']);
    expect(resolved.selection).toEqual({ included: ['obs-2', 'obs-3'], excludedByCursor: [], unavailable: [], omittedByBudget: [] });
  });

  it('orders equal end times by observation sequence at the visual cursor', () => {
    const w = new HotWindow({ maxObservations: 10 });
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    const evidence = new VisualEvidence(w);
    evidence.commit(snapshotOf(w.recentObservations()[0]!));
    const resolved = evidence.resolveChange({
      source: 'camera', track: 'camera', triggers: [trigger('obs-1'), trigger('obs-2')], slots: 2,
    });
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') throw new Error('expected resolved evidence');
    expect(resolved.snapshot.observations.map((o) => o.id)).toEqual(['obs-2']);
    expect(resolved.selection.excludedByCursor).toEqual(['obs-1']);
    expect(resolved.selection.included).toEqual(['obs-2']);
  });

  it('prunes the cursor when a track ends', () => {
    const w = new HotWindow({ maxObservations: 10 });
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    w.observeFrames('camera', frame([2_000]), 0, 'camera');
    const evidence = new VisualEvidence(w);
    evidence.commit(snapshotOf(w.recentObservations()[0]!));
    evidence.forgetTrack('camera');
    const resolved = evidence.resolveChange({
      source: 'camera', track: 'camera', triggers: [trigger('obs-1')], slots: 2,
    });
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') throw new Error('expected resolved evidence');
    expect(resolved.selection.included).toEqual(['obs-1', 'obs-2']);
  });
});
