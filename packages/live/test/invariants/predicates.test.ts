/**
 * Unit tests for L1-L8 predicates over the unified causal timeline (`StreamEntry[]`).
 *
 * Every predicate is proven both to accept valid runs (including requestId reuse, overlapping hush
 * calls, no-vision image refusal, and session teardown) and to catch synthetic violations.
 */
import { describe, expect, it } from 'vitest';
import type { LiveEvent, LiveStreamEvent } from '@lloyal-labs/binding';
import { asAttachment } from '@lloyal-labs/media';
import type { TraceBody, TraceEvent } from '@lloyal-labs/lloyal-agents';
import { buildStreamRun } from './harness';
import type { HarnessMark, StreamEntry } from './harness';
import {
  L1_utteranceEndsOnce,
  L2_trackAnnouncedBeforeSamples,
  L3_unbrokenSampleCountPerParticipant,
  L4_nothingFollowsCancelledOrHushed,
  L5_recordAndViewSayOneThing,
  L6_viewTrackEndOnceAfterListeners,
  L7_heardAdmittedAndRefusedRoots,
  L8_closingOrder,
} from './predicates';

const ROOT_A = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 100 })!;
const ROOT_B = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 100 })!;

let seq = 1;
const mark = (m: HarnessMark): StreamEntry => ({ kind: 'mark', mark: m });
const wire = (event: LiveEvent): StreamEntry => ({ kind: 'wire', event });
const stream = (event: LiveStreamEvent): StreamEntry => ({ kind: 'stream', event });
const trace = (body: TraceBody, parentTraceId: number | null = null, traceId = seq++): StreamEntry =>
  ({ kind: 'trace', event: { traceId, parentTraceId, ts: traceId, ...body } as TraceEvent });

const scoped = (inner: StreamEntry[], scopeId = 1000 + seq++): StreamEntry[] => [
  trace({ type: 'scope:open', name: 'live:stream', meta: { stream: 'live://1' } }, null, scopeId),
  ...inner.map((e) => (e.kind === 'trace' ? { kind: 'trace' as const, event: { ...e.event, parentTraceId: scopeId } as TraceEvent } : e)),
  trace({ type: 'scope:close', name: 'live:stream', durationMs: 1 }, scopeId),
];

describe('L1 utterance-ends-once', () => {
  it('accepts a single ending, a refused duplicate speak, and sequential requestId reuse after completion', () => {
    const withDuplicate = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      stream({ type: 'error', requestId: 'r1', message: 'duplicate' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L1_utteranceEndsOnce(withDuplicate).ok).toBe(true);

    const reusedAfterCompletion = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'first' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'first' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'first' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'second' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'second' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
    ]);
    expect(L1_utteranceEndsOnce(reusedAfterCompletion).ok).toBe(true);
  });

  it('catches double wire endings, spurious errors, missing trace ended, and cross-instance error balancing', () => {
    const doubleEnd = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
    ]);
    expect(L1_utteranceEndsOnce(doubleEnd).ok).toBe(false);

    const spuriousError = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'error', requestId: 'r1', message: 'unexpected' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L1_utteranceEndsOnce(spuriousError).ok).toBe(false);

    const missingTraceEnded = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'error', requestId: 'r1', message: 'speech failed' }),
    ]);
    expect(L1_utteranceEndsOnce(missingTraceEnded).ok).toBe(false);

    const crossInstanceMismatch = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'first' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'first' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      stream({ type: 'error', requestId: 'r1', message: 'spurious after cancel' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'second' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'second' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'failed' }),
    ]);
    expect(L1_utteranceEndsOnce(crossInstanceMismatch).ok).toBe(false);

    // One speak request cannot be both refused and accepted.
    const refusedThenAccepted = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      stream({ type: 'error', requestId: 'r1', message: 'refused' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L1_utteranceEndsOnce(refusedThenAccepted).ok).toBe(false);

    // Unanswered duplicate refusal cannot survive past ended to absorb a spurious post-end error.
    const staleDuplicateRefusal = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      stream({ type: 'error', requestId: 'r1', message: 'spurious' }),
    ]);
    expect(L1_utteranceEndsOnce(staleDuplicateRefusal).ok).toBe(false);
  });
});

describe('L2 track-announced-before-samples', () => {
  it('accepts audio and spoken after a single track announcement', () => {
    const t = { type: 'track' as const, track: 'agent', participant: 'agent', sampleRate: 24_000 };
    const s = { type: 'spoken' as const, requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' };
    const run = buildStreamRun([stream(t), stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }), stream(s)], { facts: [t, s] });
    expect(L2_trackAnnouncedBeforeSamples(run).ok).toBe(true);
  });

  it('catches audio before track announcement or duplicate announcements', () => {
    expect(L2_trackAnnouncedBeforeSamples(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
    ])).ok).toBe(false);

    const t = { type: 'track' as const, track: 'agent', participant: 'agent', sampleRate: 24_000 };
    expect(L2_trackAnnouncedBeforeSamples(buildStreamRun([stream(t), stream(t)])).ok).toBe(false);

    expect(L2_trackAnnouncedBeforeSamples(buildStreamRun(
      [stream({ type: 'hushed', track: 'ghost' })],
      { facts: [{ type: 'hushed', track: 'ghost' }, { type: 'played', track: 'ghost', sample: 5 }] },
    )).ok).toBe(false);
  });
});

describe('L3 unbroken-sample-count-per-participant', () => {
  it('accepts contiguous audio, matching spoken ranges, and empty ranges for sampleless utterances', () => {
    const run = buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'audio', track: 'narrator', startSample: 0, pcm: new Float32Array(3) }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(4) }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 6, text: 'hi' }),
      stream({ type: 'spoken', requestId: 'r2', track: 'narrator', startSample: 0, endSample: 3, text: 'yo' }),
      trace({ type: 'stream:utterance', requestId: 'r3', participant: 'agent', step: 'asked', text: '' }),
      stream({ type: 'spoken', requestId: 'r3', track: 'agent', startSample: 6, endSample: 6, text: '' }),
      trace({ type: 'stream:utterance', requestId: 'r3', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L3_unbrokenSampleCountPerParticipant(run).ok).toBe(true);

    // Untraced mid-utterance speech failure and multi-track cancellation do not false-positive.
    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'error', requestId: 'f1', message: 'tts failed' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(3) }),
      stream({ type: 'spoken', requestId: 'r2', track: 'agent', startSample: 2, endSample: 5, text: 'ok' }),
    ])).ok).toBe(true);

    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'cancelled', requestId: 'c1' }),
      stream({ type: 'audio', track: 'narrator', startSample: 0, pcm: new Float32Array(3) }),
      stream({ type: 'spoken', requestId: 'n1', track: 'narrator', startSample: 0, endSample: 3, text: 'yo' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(4) }),
      stream({ type: 'spoken', requestId: 'a2', track: 'agent', startSample: 2, endSample: 6, text: 'hi' }),
    ])).ok).toBe(true);
  });

  it('catches sample gaps, cursor mismatches, omitted first samples, and non-empty ranges for sampleless utterances', () => {
    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'audio', track: 'agent', startSample: 5, pcm: new Float32Array(2) }),
    ])).ok).toBe(false);

    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(3) }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
    ])).ok).toBe(false);

    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 1, endSample: 2, text: 'hi' }),
    ])).ok).toBe(false);

    // Sampleless traced utterance after a cancelled utterance must report [2, 2), not [1, 2).
    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'asked', text: 'cut' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'firstAudioSent', startSample: 0 }),
      stream({ type: 'cancelled', requestId: 'c1' }),
      trace({ type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: '' }),
      stream({ type: 'spoken', requestId: 'r2', track: 'agent', startSample: 1, endSample: 2, text: '' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ])).ok).toBe(false);
  });
});

describe('L4 nothing-follows-cancelled-or-hushed', () => {
  it('accepts speech released before cancelled/hushed and overlapping hush snapshots on one participant', () => {
    const basic = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      mark({ mark: 'speech:start', text: 'long' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 }),
      mark({ mark: 'speech:release', text: 'long' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      stream({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(basic).ok).toBe(true);

    // Overlapping hush calls: H1 snapshots {a}, then b is asked and H2 snapshots {a, b}.
    // H1 legitimately sends hushed once a ends while b is still pending for H2.
    const overlappingHush = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a', participant: 'agent', step: 'asked', text: 'one' }),
      mark({ mark: 'speech:start', text: 'one' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 }),
      trace({ type: 'stream:utterance', requestId: 'b', participant: 'agent', step: 'asked', text: 'two' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 2 }),
      mark({ mark: 'speech:release', text: 'one' }),
      stream({ type: 'cancelled', requestId: 'a' }),
      trace({ type: 'stream:utterance', requestId: 'a', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      stream({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
      stream({ type: 'cancelled', requestId: 'b' }),
      trace({ type: 'stream:utterance', requestId: 'b', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      stream({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(overlappingHush).ok).toBe(true);

    // Concurrent same-text peers: agent asked before narrator, narrator starts and finishes first, then agent speaks.
    const sameTextOutOfOrderStart = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'n1', track: 'narrator', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'ended', ending: 'spoken' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'a1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(sameTextOutOfOrderStart).ok).toBe(true);

    // Concurrent same-text peers where agent emits pauseAfterMs silence after voiced() releases.
    const sameTextWithPauseSilence = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(24) }),
      stream({ type: 'spoken', requestId: 'a1', track: 'agent', startSample: 0, endSample: 26, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(sameTextWithPauseSilence).ok).toBe(true);

    // Duplicate speak refusal while original utterance still holds speech does not end the original.
    const duplicateSpeakWhileHolding = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:sent', message: { type: 'error', requestId: 'r1', message: 'duplicate' } }),
      stream({ type: 'error', requestId: 'r1', message: 'duplicate' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(duplicateSpeakWhileHolding).ok).toBe(true);
  });

  it('catches unreleased cancel, already-released peer head, queued peer, post-cancel start, and failed pre-hush holding across hushed', () => {
    const unreleasedCancel = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      mark({ mark: 'speech:start', text: 'long' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:release', text: 'long' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(unreleasedCancel).ok).toBe(false);

    // Narrator released "hi" and sent spoken (not yet traced ended), then agent cancels "hi" before release.
    const releasedPeerHeadBeforeEnded = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'n1', track: 'narrator', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      stream({ type: 'cancelled', requestId: 'a1' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(releasedPeerHeadBeforeEnded).ok).toBe(false);

    // Narrator is speaking "busy" with "hi" only queued behind it.
    const queuedPeer = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'busy' }),
      mark({ mark: 'speech:start', text: 'busy' }),
      trace({ type: 'stream:utterance', requestId: 'n2', participant: 'narrator', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      stream({ type: 'cancelled', requestId: 'a1' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'busy' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(queuedPeer).ok).toBe(false);

    // Speech starting after the utterance was already cancelled (even with zero audio).
    const startAfterCancel = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'hi' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(startAfterCancel).ok).toBe(false);

    // Pre-hush failed utterance still holding speech across hushed.
    const failedHoldingAcrossHush = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'boom' }),
      mark({ mark: 'speech:start', text: 'boom' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 }),
      stream({ type: 'error', requestId: 'r1', message: 'failed' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'failed' }),
      stream({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
      mark({ mark: 'speech:release', text: 'boom' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(failedHoldingAcrossHush).ok).toBe(false);

    // Wire audio after cancelled with no new utterance asked.
    const audioAfterCancel = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(audioAfterCancel).ok).toBe(false);

    // Post-cancel leaked audio while a queued utterance r2 has not started speech yet.
    const audioBeforeQueuedStart = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'one' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: 'two' }),
      mark({ mark: 'speech:start', text: 'one' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'one' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:start', text: 'two' }),
      mark({ mark: 'speech:release', text: 'two' }),
      stream({ type: 'spoken', requestId: 'r2', track: 'agent', startSample: 2, endSample: 4, text: 'two' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(audioBeforeQueuedStart).ok).toBe(false);

    // Unsolicited hushed emitted while speaking without a matching stream:hush asked.
    const unsolicitedHush = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      mark({ mark: 'speech:start', text: 'long' }),
      stream({ type: 'hushed', track: 'agent' }),
      mark({ mark: 'speech:release', text: 'long' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'long' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(unsolicitedHush).ok).toBe(false);

    // Spurious audio emitted on an idle track after spoken & ended.
    const idleTrackAudio = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(2) }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(idleTrackAudio).ok).toBe(false);

    // Audio arriving between wire cancelled and trace ended while a second utterance is queued.
    const audioBetweenCancelAndEnded = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'one' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: 'two' }),
      mark({ mark: 'speech:start', text: 'one' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'one' }),
      stream({ type: 'cancelled', requestId: 'r1' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(audioBetweenCancelAndEnded).ok).toBe(false);
  });
});

describe('L5 record-and-view-say-one-thing', () => {
  it('accepts matching engine Said events while ignoring view-originated track and played facts', () => {
    const s = { type: 'spoken' as const, requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' };
    const run = buildStreamRun(
      [
        trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
        stream(s),
      ],
      {
        facts: [
          { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 },
          s,
          { type: 'played', track: 'agent', sample: 2 },
        ],
      },
    );
    expect(L5_recordAndViewSayOneThing(run).ok).toBe(true);
  });

  it('catches a Said event sent to the view that is missing from stream.facts', () => {
    const run = buildStreamRun([stream({ type: 'hushed', track: 'agent' })], { facts: [] });
    expect(L5_recordAndViewSayOneThing(run).ok).toBe(false);
  });
});

describe('L6 view-track-end-once-after-listeners', () => {
  it('accepts heard before a single end event on the track', () => {
    const heard = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 1600, text: 'ok' };
    const end = { type: 'end' as const, track: 'user' };
    expect(L6_viewTrackEndOnceAfterListeners(buildStreamRun([stream(heard), stream(end)], { facts: [heard, end] })).ok).toBe(true);
  });

  it('catches heard emitted after end or duplicate end events', () => {
    expect(L6_viewTrackEndOnceAfterListeners(buildStreamRun([
      stream({ type: 'end', track: 'user' }),
      stream({ type: 'heard', id: 'h1', track: 'user', startSample: 0, endSample: 1600, text: 'late' }),
    ])).ok).toBe(false);

    expect(L6_viewTrackEndOnceAfterListeners(buildStreamRun([
      stream({ type: 'end', track: 'user' }),
      stream({ type: 'end', track: 'user' }),
    ])).ok).toBe(false);
  });
});

describe('L7 heard-admitted-and-refused-roots', () => {
  it('accepts admissible roots in attachments and inadmissible roots (including held images without vision) in refused', () => {
    const heard = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_A], refused: [ROOT_B] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(heard)], { facts: [heard], admissibleDigests: [ROOT_A.digest] })).ok).toBe(true);

    // Without vision, a store-held image is inadmissible and legitimately refused alone.
    const noVision = { type: 'heard' as const, id: 'h2', track: 'user', startSample: 0, endSample: 0, text: 'look', refused: [ROOT_A] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(noVision)], { facts: [noVision], admissibleDigests: [] })).ok).toBe(true);

    // A duplicate `track` after `end` is ignored by production; the track stays ended, so a subsequent write is ignored.
    const writeAfterEndedReannouncedTrack = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'ignored', attachments: [ROOT_A] }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(writeAfterEndedReannouncedTrack).ok).toBe(true);
  });

  it('catches an inadmissible root leaked into attachments or duplicated', () => {
    const leaked = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_B] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(leaked)], { admissibleDigests: [ROOT_A.digest] })).ok).toBe(false);

    const duped = { type: 'heard' as const, id: 'h2', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_A, ROOT_A] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(duped)], { admissibleDigests: [ROOT_A.digest] })).ok).toBe(false);

    // Silently dropping roots sent on a valid write on an open view track.
    const droppedWriteRoots = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A, ROOT_B] }, valid: true }),
      stream({ type: 'heard', id: 'h3', track: 'user', startSample: 0, endSample: 0, text: 'hi' }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(droppedWriteRoots).ok).toBe(false);

    // Missing or mismatched heard for an attachment-bearing write before the next received command.
    const missingHeardBeforeEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(missingHeardBeforeEnd).ok).toBe(false);

    const mismatchedHeardBeforeEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
      stream({ type: 'heard', id: 'h4', track: 'user', startSample: 0, endSample: 0, text: 'different', attachments: [ROOT_A] }),
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(mismatchedHeardBeforeEnd).ok).toBe(false);

    const unansweredWriteAtEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(unansweredWriteAtEnd).ok).toBe(false);

    // An `end` before `track` is a no-op; the subsequent `track` still opens the track, so an unanswered write fails.
    const unansweredAfterEarlyEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(unansweredAfterEarlyEnd).ok).toBe(false);
  });
});

describe('L8 closing-order', () => {
  it('accepts normal close and session teardown (no live:closed) when channel:close and stream:closed occur in scope', () => {
    const normalClose = buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      mark({ mark: 'speech:start', text: 'long' }),
      mark({ mark: 'speech:release', text: 'long' }),
      stream({ type: 'closed', message: 'done' }),
      mark({ mark: 'channel:close' }),
      trace({ type: 'stream:closed', reason: 'done', retained: [] }),
      wire({ type: 'live:closed', stream: 'live://1', retained: [] }),
    ]));
    expect(L8_closingOrder(normalClose).ok).toBe(true);

    const sessionTeardown = buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      mark({ mark: 'speech:start', text: 'long' }),
      mark({ mark: 'speech:release', text: 'long' }),
      mark({ mark: 'channel:close' }),
      trace({ type: 'stream:closed', retained: [] }),
    ]));
    expect(L8_closingOrder(sessionTeardown).ok).toBe(true);
  });

  it('catches live:closed before channel close, speech held across close, speech started after close, and teardown missing stream:closed or channel:close', () => {
    expect(L8_closingOrder(buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      wire({ type: 'live:closed', stream: 'live://1', retained: [] }),
      mark({ mark: 'channel:close' }),
      trace({ type: 'stream:closed', retained: [] }),
    ]))).ok).toBe(false);

    expect(L8_closingOrder(buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      mark({ mark: 'speech:start', text: 'long' }),
      mark({ mark: 'channel:close' }),
      mark({ mark: 'speech:release', text: 'long' }),
      trace({ type: 'stream:closed', retained: [] }),
    ]))).ok).toBe(false);

    expect(L8_closingOrder(buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      mark({ mark: 'channel:close' }),
      mark({ mark: 'speech:start', text: 'late' }),
      mark({ mark: 'speech:release', text: 'late' }),
      trace({ type: 'stream:closed', retained: [] }),
      wire({ type: 'live:closed', stream: 'live://1', retained: [] }),
    ]))).ok).toBe(false);

    expect(L8_closingOrder(buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      mark({ mark: 'channel:close' }),
    ]))).ok).toBe(false);

    expect(L8_closingOrder(buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      trace({ type: 'stream:closed', retained: [] }),
    ]))).ok).toBe(false);

    // Post-close stream event and stream:closed emitted before channel:close.
    expect(L8_closingOrder(buildStreamRun(scoped([
      trace({ type: 'stream:connected' }),
      stream({ type: 'closed', message: 'done' }),
      mark({ mark: 'channel:close' }),
      trace({ type: 'stream:closed', reason: 'done', retained: [] }),
      wire({ type: 'live:closed', stream: 'live://1', retained: [] }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
    ]))).ok).toBe(false);

    expect(L8_closingOrder(buildStreamRun(scoped([
      wire({ type: 'live:closed', stream: 'live://1', retained: [] }),
      mark({ mark: 'channel:close' }),
      trace({ type: 'stream:closed', retained: [] }),
    ]))).ok).toBe(false);
  });
});
