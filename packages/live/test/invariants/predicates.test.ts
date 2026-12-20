/**
 * Unit tests for L1-L8 predicates over the unified traced causal timeline (`StreamEntry[]`).
 *
 * Every predicate is proven both to accept valid traced runs (including traced speak refusals,
 * requestId reuse, overlapping hush calls, no-vision image refusal, identical-text writes in order,
 * and session teardown) and to catch synthetic violations.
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
/** Mirror `sendStreamEvent`: trace `stream:sent` immediately before the wire `stream` event. */
const sent = (event: LiveStreamEvent): StreamEntry[] => [
  trace({ type: 'stream:sent', message: event }),
  stream(event),
];

const scoped = (inner: StreamEntry[], scopeId = 1000 + seq++): StreamEntry[] => [
  trace({ type: 'scope:open', name: 'live:stream', meta: { stream: 'live://1' } }, null, scopeId),
  ...inner.map((e) => (e.kind === 'trace' ? { kind: 'trace' as const, event: { ...e.event, parentTraceId: scopeId } as TraceEvent } : e)),
  trace({ type: 'scope:close', name: 'live:stream', durationMs: 1 }, scopeId),
];

describe('L1 utterance-ends-once', () => {
  it('accepts a single ending, traced speak refusals (connected or after view leave), and sequential requestId reuse', () => {
    const withDuplicate = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'refused', reason: 'duplicate' }),
      ...sent({ type: 'error', requestId: 'r1', message: 'duplicate' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L1_utteranceEndsOnce(withDuplicate).ok).toBe(true);

    // Refused speak after view.leave(): stream:sent is traced even though the wire event is dropped.
    const refusedAfterLeave = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'refused', reason: 'no voice' }),
      trace({ type: 'stream:sent', message: { type: 'error', requestId: 'r1', message: 'no voice' } }),
    ]);
    expect(L1_utteranceEndsOnce(refusedAfterLeave).ok).toBe(true);

    const reusedAfterCompletion = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'first' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'first' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'first' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'second' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'second' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
    ]);
    expect(L1_utteranceEndsOnce(reusedAfterCompletion).ok).toBe(true);
  });

  it('catches double endings, untraceable errors, missing trace ended, unanswered speak/refusal, and cross-instance mismatch', () => {
    const doubleEnd = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
    ]);
    expect(L1_utteranceEndsOnce(doubleEnd).ok).toBe(false);

    const spuriousError = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      ...sent({ type: 'error', requestId: 'r1', message: 'unexpected' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L1_utteranceEndsOnce(spuriousError).ok).toBe(false);

    const missingTraceEnded = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      ...sent({ type: 'error', requestId: 'r1', message: 'speech failed' }),
    ]);
    expect(L1_utteranceEndsOnce(missingTraceEnded).ok).toBe(false);

    const crossInstanceMismatch = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'first' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'first' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      ...sent({ type: 'error', requestId: 'r1', message: 'spurious after cancel' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'second' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'second' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'failed' }),
    ]);
    expect(L1_utteranceEndsOnce(crossInstanceMismatch).ok).toBe(false);

    // Refused without emitting stream:sent error.
    const refusedWithoutSent = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'refused', reason: 'no voice' }),
    ]);
    expect(L1_utteranceEndsOnce(refusedWithoutSent).ok).toBe(false);

    // Received speak neither asked nor refused.
    const droppedSpeak = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
    ]);
    expect(L1_utteranceEndsOnce(droppedSpeak).ok).toBe(false);

    // Wire ending bypassing sendStreamEvent (no matching stream:sent).
    const untracedWireEnding = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L1_utteranceEndsOnce(untracedWireEnding).ok).toBe(false);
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
  it('accepts contiguous audio, traced spoken ranges, empty sampleless ranges, and post-failure/cancel recovery', () => {
    const run = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'narrator', step: 'asked', text: 'yo' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'firstAudioSent', startSample: 0 }),
      stream({ type: 'audio', track: 'narrator', startSample: 0, pcm: new Float32Array(3) }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'narrator', step: 'firstAudioSent', startSample: 0 }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(4) }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 6, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      stream({ type: 'spoken', requestId: 'r2', track: 'narrator', startSample: 0, endSample: 3, text: 'yo' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'narrator', step: 'ended', ending: 'spoken' }),
      trace({ type: 'stream:utterance', requestId: 'r3', participant: 'agent', step: 'asked', text: '' }),
      stream({ type: 'spoken', requestId: 'r3', track: 'agent', startSample: 6, endSample: 6, text: '' }),
      trace({ type: 'stream:utterance', requestId: 'r3', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L3_unbrokenSampleCountPerParticipant(run).ok).toBe(true);

    const afterFailure = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'f1', participant: 'agent', step: 'asked', text: 'boom' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'f1', participant: 'agent', step: 'firstAudioSent', startSample: 0 }),
      ...sent({ type: 'error', requestId: 'f1', message: 'tts failed' }),
      trace({ type: 'stream:utterance', requestId: 'f1', participant: 'agent', step: 'ended', ending: 'failed' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: 'ok' }),
      stream({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(3) }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'firstAudioSent', startSample: 2 }),
      stream({ type: 'spoken', requestId: 'r2', track: 'agent', startSample: 2, endSample: 5, text: 'ok' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L3_unbrokenSampleCountPerParticipant(afterFailure).ok).toBe(true);
  });

  it('catches sample gaps, cursor mismatches, omitted first samples, untraced spoken, and non-empty sampleless ranges', () => {
    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'audio', track: 'agent', startSample: 5, pcm: new Float32Array(2) }),
    ])).ok).toBe(false);

    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(3) }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'firstAudioSent', startSample: 0 }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
    ])).ok).toBe(false);

    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'firstAudioSent', startSample: 0 }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 1, endSample: 2, text: 'hi' }),
    ])).ok).toBe(false);

    // Spoken without an active traced utterance fails directly instead of falling back.
    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      stream({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
    ])).ok).toBe(false);

    // Sampleless traced utterance after a cancelled utterance must report [2, 2), not [1, 2).
    expect(L3_unbrokenSampleCountPerParticipant(buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'asked', text: 'cut' }),
      stream({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'firstAudioSent', startSample: 0 }),
      ...sent({ type: 'cancelled', requestId: 'c1' }),
      trace({ type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: '' }),
      stream({ type: 'spoken', requestId: 'r2', track: 'agent', startSample: 1, endSample: 2, text: '' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ])).ok).toBe(false);
  });
});

describe('L4 nothing-follows-cancelled-or-hushed', () => {
  it('accepts speech released before cancelled/hushed, overlapping hushes, pause silence, queued same-text on one participant, and duplicate refusal while holding', () => {
    const basic = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      mark({ mark: 'speech:start', text: 'long' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 }),
      mark({ mark: 'speech:release', text: 'long' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      ...sent({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(basic).ok).toBe(true);

    // Overlapping hush calls: H1 snapshots {a}, then b is asked and H2 snapshots {a, b}.
    const overlappingHush = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a', participant: 'agent', step: 'asked', text: 'one' }),
      mark({ mark: 'speech:start', text: 'one' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 }),
      trace({ type: 'stream:utterance', requestId: 'b', participant: 'agent', step: 'asked', text: 'two' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 2 }),
      mark({ mark: 'speech:release', text: 'one' }),
      ...sent({ type: 'cancelled', requestId: 'a' }),
      trace({ type: 'stream:utterance', requestId: 'a', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      ...sent({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
      ...sent({ type: 'cancelled', requestId: 'b' }),
      trace({ type: 'stream:utterance', requestId: 'b', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      ...sent({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(overlappingHush).ok).toBe(true);

    // Pause silence after speech:release and repeated text queued sequentially on the same participant.
    const sameParticipantRepeatAndPause = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a2', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(24) }),
      ...sent({ type: 'spoken', requestId: 'a1', track: 'agent', startSample: 0, endSample: 26, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 26, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'spoken', requestId: 'a2', track: 'agent', startSample: 26, endSample: 28, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a2', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(sameParticipantRepeatAndPause).ok).toBe(true);

    // Duplicate speak refusal while original utterance still holds speech does not end the original.
    const duplicateSpeakWhileHolding = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      trace({ type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'refused', reason: 'duplicate' }),
      ...sent({ type: 'error', requestId: 'r1', message: 'duplicate' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(duplicateSpeakWhileHolding).ok).toBe(true);

    // Concurrent same-text peers across participants (out-of-order start and pause silence) are valid.
    const sameTextPeers = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'audio', track: 'narrator', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'audio', track: 'narrator', startSample: 2, pcm: new Float32Array(12) }),
      ...sent({ type: 'spoken', requestId: 'n1', track: 'narrator', startSample: 0, endSample: 14, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'ended', ending: 'spoken' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'spoken', requestId: 'a1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(sameTextPeers).ok).toBe(true);

    // Hush completing after view.leave(): stream:sent records hushed even when wire stream event is dropped.
    const hushAfterLeave = buildStreamRun([
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 0 }),
      trace({ type: 'stream:sent', message: { type: 'hushed', track: 'agent' } }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(hushAfterLeave).ok).toBe(true);
  });

  it('catches unreleased cancel/fail, released peer head before ended, post-cancel start, premature/idle/post-wire audio, and unsolicited hush', () => {
    const releasedPeerHeadBeforeEnded = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'spoken', requestId: 'n1', track: 'narrator', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'cancelled', requestId: 'a1' }),
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:release', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(releasedPeerHeadBeforeEnded).ok).toBe(false);

    // One speech:start for "hi" cannot authorize audio on both agent and narrator before a second acquisition.
    const singleStartTwoSameTextTracks = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      ...sent({ type: 'audio', track: 'narrator', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(singleStartTwoSameTextTracks).ok).toBe(false);

    const unreleasedCancel = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      mark({ mark: 'speech:start', text: 'long' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:release', text: 'long' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(unreleasedCancel).ok).toBe(false);

    const startAfterCancel = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      mark({ mark: 'speech:release', text: 'hi' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(startAfterCancel).ok).toBe(false);

    const failedHoldingAcrossHush = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'boom' }),
      mark({ mark: 'speech:start', text: 'boom' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 }),
      ...sent({ type: 'error', requestId: 'r1', message: 'failed' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'failed' }),
      ...sent({ type: 'hushed', track: 'agent' }),
      trace({ type: 'stream:hush', participant: 'agent', step: 'done' }),
      mark({ mark: 'speech:release', text: 'boom' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(failedHoldingAcrossHush).ok).toBe(false);

    const audioAfterCancel = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(audioAfterCancel).ok).toBe(false);

    const audioBeforeQueuedStart = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'one' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: 'two' }),
      mark({ mark: 'speech:start', text: 'one' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'one' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:start', text: 'two' }),
      mark({ mark: 'speech:release', text: 'two' }),
      ...sent({ type: 'spoken', requestId: 'r2', track: 'agent', startSample: 2, endSample: 4, text: 'two' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(audioBeforeQueuedStart).ok).toBe(false);

    const unsolicitedHush = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' }),
      mark({ mark: 'speech:start', text: 'long' }),
      ...sent({ type: 'hushed', track: 'agent' }),
      mark({ mark: 'speech:release', text: 'long' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'long' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(unsolicitedHush).ok).toBe(false);

    const idleTrackAudio = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' }),
      mark({ mark: 'speech:start', text: 'hi' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'hi' }),
      ...sent({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(2) }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(idleTrackAudio).ok).toBe(false);

    const audioBetweenCancelAndEnded = buildStreamRun([
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'one' }),
      trace({ type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: 'two' }),
      mark({ mark: 'speech:start', text: 'one' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }),
      mark({ mark: 'speech:release', text: 'one' }),
      ...sent({ type: 'cancelled', requestId: 'r1' }),
      ...sent({ type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(2) }),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' }),
    ]);
    expect(L4_nothingFollowsCancelledOrHushed(audioBetweenCancelAndEnded).ok).toBe(false);
  });
});

describe('L5 record-and-view-say-one-thing', () => {
  it('accepts matching engine Said events (including after view.leave()) while ignoring view-originated track and played facts', () => {
    const s = { type: 'spoken' as const, requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' };
    const run = buildStreamRun(
      [
        trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
        ...sent(s),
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

    // Post-leave report(heard): wire stream event is dropped after view:leave, while stream:sent and facts both carry heard.
    const heard = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'bye' };
    const afterLeave = buildStreamRun(
      [mark({ mark: 'view:leave' }), trace({ type: 'stream:sent', message: heard }), trace({ type: 'stream:closed', retained: [] })],
      { facts: [heard] },
    );
    expect(L5_recordAndViewSayOneThing(afterLeave).ok).toBe(true);
  });

  it('catches a Said event missing from stream.facts or dropped from streamEvents on a normal close without view:leave', () => {
    const run = buildStreamRun([...sent({ type: 'hushed', track: 'agent' })], { facts: [] });
    expect(L5_recordAndViewSayOneThing(run).ok).toBe(false);

    // Without view:leave, a missing wire suffix on normal close is caught.
    const track = { type: 'track' as const, track: 'agent', participant: 'agent', sampleRate: 24_000 };
    const hushed = { type: 'hushed' as const, track: 'agent' };
    const droppedWireOnNormalClose = buildStreamRun(
      [...sent(track), trace({ type: 'stream:sent', message: hushed }), trace({ type: 'stream:closed', retained: [] })],
      { facts: [track, hushed] },
    );
    expect(L5_recordAndViewSayOneThing(droppedWireOnNormalClose).ok).toBe(false);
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
  it('accepts admissible/refused roots, no-vision image refusal, ordered identical-text writes, and writes ignored after ended duplicate track', () => {
    const heard = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_A], refused: [ROOT_B] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(heard)], { facts: [heard], admissibleDigests: [ROOT_A.digest] })).ok).toBe(true);

    const noVision = { type: 'heard' as const, id: 'h2', track: 'user', startSample: 0, endSample: 0, text: 'look', refused: [ROOT_A] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(noVision)], { facts: [noVision], admissibleDigests: [] })).ok).toBe(true);

    // Two identical-text writes on the same track pair cleanly in order without text-key collisions.
    const identicalTextWrites = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'same', attachments: [ROOT_A] }, valid: true }),
      ...sent({ type: 'heard', id: 'h3', track: 'user', startSample: 0, endSample: 0, text: 'same', attachments: [ROOT_A] }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'same', attachments: [ROOT_B] }, valid: true }),
      ...sent({ type: 'heard', id: 'h4', track: 'user', startSample: 0, endSample: 0, text: 'same', refused: [ROOT_B] }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(identicalTextWrites).ok).toBe(true);

    const writeAfterEndedReannouncedTrack = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'ignored', attachments: [ROOT_A] }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(writeAfterEndedReannouncedTrack).ok).toBe(true);
  });

  it('catches leaked, duplicated, dropped, or unanswered write roots', () => {
    const leaked = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_B] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(leaked)], { admissibleDigests: [ROOT_A.digest] })).ok).toBe(false);

    const duped = { type: 'heard' as const, id: 'h2', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_A, ROOT_A] };
    expect(L7_heardAdmittedAndRefusedRoots(buildStreamRun([stream(duped)], { admissibleDigests: [ROOT_A.digest] })).ok).toBe(false);

    const droppedWriteRoots = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A, ROOT_B] }, valid: true }),
      ...sent({ type: 'heard', id: 'h3', track: 'user', startSample: 0, endSample: 0, text: 'hi' }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(droppedWriteRoots).ok).toBe(false);

    const missingHeardBeforeEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(missingHeardBeforeEnd).ok).toBe(false);

    const unansweredWriteAtEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(unansweredWriteAtEnd).ok).toBe(false);

    const unansweredAfterEarlyEnd = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'end', track: 'user' }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'hi', attachments: [ROOT_A] }, valid: true }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(unansweredAfterEarlyEnd).ok).toBe(false);

    // A typed heard with mismatched text does not satisfy the pending attachment-bearing write.
    const mismatchedWriteText = buildStreamRun([
      trace({ type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true }),
      trace({ type: 'stream:received', message: { type: 'write', track: 'user', text: 'expected', attachments: [ROOT_A] }, valid: true }),
      ...sent({ type: 'heard', id: 'h4', track: 'user', startSample: 0, endSample: 0, text: 'different', attachments: [ROOT_A] }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(mismatchedWriteText).ok).toBe(false);

    // A traced-only heard after view.leave() is still validated for inadmissible roots in attachments.
    const tracedOnlyInadmissible = buildStreamRun([
      trace({ type: 'stream:sent', message: { type: 'heard', id: 'h5', track: 'user', startSample: 0, endSample: 0, text: 'bye', attachments: [ROOT_B] } }),
    ], { admissibleDigests: [ROOT_A.digest] });
    expect(L7_heardAdmittedAndRefusedRoots(tracedOnlyInadmissible).ok).toBe(false);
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

    // Any stream:* trace event emitted under a live:stream scope after scope:close is caught.
    const scopeId = 9001;
    expect(L8_closingOrder(buildStreamRun([
      trace({ type: 'scope:open', name: 'live:stream', meta: { stream: 'live://1' } }, null, scopeId),
      trace({ type: 'stream:connected' }, scopeId),
      mark({ mark: 'channel:close' }),
      trace({ type: 'stream:closed', retained: [] }, scopeId),
      trace({ type: 'scope:close', name: 'live:stream', durationMs: 1 }, scopeId),
      trace({ type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'cancelAsked', by: 'asker' }, scopeId),
    ])).ok).toBe(false);
  });
});
