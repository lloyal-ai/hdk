/**
 * Unit tests for L1-L8 predicates: every predicate is proven both to accept valid runs
 * and to catch synthetic violations of the contract it enforces (including ID reuse,
 * post-terminal activity, and session teardown without wire announcement).
 */
import { describe, expect, it } from 'vitest';
import { asAttachment } from '@lloyal-labs/media';
import type { TraceBody, TraceEvent } from '@lloyal-labs/lloyal-agents';
import type { StreamRun } from './harness';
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

const traceOf = (...bodies: TraceBody[]): TraceEvent[] =>
  bodies.map((body, i) => ({ traceId: i + 1, parentTraceId: null, ts: i, ...body }) as TraceEvent);

const scopedStreamTrace = (...bodies: TraceBody[]): TraceEvent[] => [
  { traceId: 1, parentTraceId: null, ts: 0, type: 'scope:open', name: 'live:stream', meta: { stream: 'live://1' } } as TraceEvent,
  ...bodies.map((body, i) => ({ traceId: i + 2, parentTraceId: 1, ts: i + 1, ...body }) as TraceEvent),
  { traceId: bodies.length + 2, parentTraceId: 1, ts: bodies.length + 1, type: 'scope:close', name: 'live:stream', durationMs: 1 } as TraceEvent,
];

const emptyRun = (patch: Partial<StreamRun> = {}): StreamRun => ({
  stream: 'live://1',
  observations: [],
  wireEvents: [],
  streamEvents: [],
  facts: [],
  traceEvents: [],
  heldDigests: new Set(),
  ...patch,
});

describe('L1 utterance-ends-once', () => {
  it('accepts a single ending, a structurally refused duplicate speak, and sequential requestId reuse after completion', () => {
    const withDuplicate = emptyRun({
      streamEvents: [
        { type: 'error', requestId: 'r1', message: 'duplicate' },
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' },
      ],
      traceEvents: traceOf(
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' },
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' },
      ),
    });
    expect(L1_utteranceEndsOnce(withDuplicate).ok).toBe(true);

    const reusedAfterCompletion = emptyRun({
      streamEvents: [
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'first' },
        { type: 'cancelled', requestId: 'r1' },
      ],
      traceEvents: traceOf(
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'first' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'first' },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' },
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'second' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'second' },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
      ),
    });
    expect(L1_utteranceEndsOnce(reusedAfterCompletion).ok).toBe(true);
  });

  it('catches double wire endings, spurious errors beside spoken, and unrefused wire errors with missing trace ended', () => {
    const doubleEnd = emptyRun({
      streamEvents: [
        { type: 'cancelled', requestId: 'r1' },
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' },
      ],
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
      ),
    });
    expect(L1_utteranceEndsOnce(doubleEnd).ok).toBe(false);

    const spuriousError = emptyRun({
      streamEvents: [
        { type: 'error', requestId: 'r1', message: 'unexpected' },
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' },
      ],
      traceEvents: traceOf(
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'spoken' },
      ),
    });
    expect(L1_utteranceEndsOnce(spuriousError).ok).toBe(false);

    const missingTraceEnded = emptyRun({
      streamEvents: [{ type: 'error', requestId: 'r1', message: 'speech failed' }],
      traceEvents: traceOf(
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'hi' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'hi' },
      ),
    });
    expect(L1_utteranceEndsOnce(missingTraceEnded).ok).toBe(false);

    // Reused requestId: spurious error after cancelled instance 1 cannot cancel out missing wire error on failed instance 2.
    const crossInstanceErrorMismatch = emptyRun({
      streamEvents: [
        { type: 'cancelled', requestId: 'r1' },
        { type: 'error', requestId: 'r1', message: 'spurious after cancel' },
      ],
      traceEvents: traceOf(
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'first' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'first' },
        { type: 'stream:sent', message: { type: 'cancelled', requestId: 'r1' } },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
        { type: 'stream:sent', message: { type: 'error', requestId: 'r1', message: 'spurious after cancel' } },
        { type: 'stream:received', message: { type: 'speak', requestId: 'r1', text: 'second' }, valid: true },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'second' },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'failed' },
      ),
    });
    expect(L1_utteranceEndsOnce(crossInstanceErrorMismatch).ok).toBe(false);
  });
});

describe('L2 track-announced-before-samples', () => {
  it('accepts audio and spoken after a single track announcement', () => {
    const track = { type: 'track' as const, track: 'agent', participant: 'agent', sampleRate: 24_000 };
    const spoken = { type: 'spoken' as const, requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' };
    const run = emptyRun({
      streamEvents: [track, { type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }, spoken],
      facts: [track, spoken],
    });
    expect(L2_trackAnnouncedBeforeSamples(run).ok).toBe(true);
  });

  it('catches audio sent before track announcement or duplicate announcements', () => {
    expect(L2_trackAnnouncedBeforeSamples(emptyRun({
      streamEvents: [{ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) }],
    })).ok).toBe(false);

    const track = { type: 'track' as const, track: 'agent', participant: 'agent', sampleRate: 24_000 };
    expect(L2_trackAnnouncedBeforeSamples(emptyRun({ streamEvents: [track, track] })).ok).toBe(false);
  });
});

describe('L3 unbroken-sample-count-per-participant', () => {
  it('accepts contiguous audio chunks and matching spoken ranges across two tracks', () => {
    const run = emptyRun({
      streamEvents: [
        { type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) },
        { type: 'audio', track: 'narrator', startSample: 0, pcm: new Float32Array(3) },
        { type: 'audio', track: 'agent', startSample: 2, pcm: new Float32Array(4) },
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 6, text: 'hi' },
        { type: 'spoken', requestId: 'r2', track: 'narrator', startSample: 0, endSample: 3, text: 'yo' },
      ],
    });
    expect(L3_unbrokenSampleCountPerParticipant(run).ok).toBe(true);
  });

  it('catches a sample gap or a spoken endSample disagreeing with the cursor', () => {
    expect(L3_unbrokenSampleCountPerParticipant(emptyRun({
      streamEvents: [
        { type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) },
        { type: 'audio', track: 'agent', startSample: 5, pcm: new Float32Array(2) },
      ],
    })).ok).toBe(false);

    expect(L3_unbrokenSampleCountPerParticipant(emptyRun({
      streamEvents: [
        { type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(3) },
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' },
      ],
    })).ok).toBe(false);

    // Omitting the utterance's first sample: audio [0, 2) followed by spoken [1, 2).
    expect(L3_unbrokenSampleCountPerParticipant(emptyRun({
      streamEvents: [
        { type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(2) },
        { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 1, endSample: 2, text: 'hi' },
      ],
    })).ok).toBe(false);

    // Traced firstAudioSent mismatch even after an earlier cancelled utterance on the same track.
    expect(L3_unbrokenSampleCountPerParticipant(emptyRun({
      streamEvents: [
        { type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array(1) },
        { type: 'cancelled', requestId: 'c1' },
        { type: 'audio', track: 'agent', startSample: 1, pcm: new Float32Array(2) },
        { type: 'spoken', requestId: 'r2', track: 'agent', startSample: 2, endSample: 3, text: 'hi' },
      ],
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'asked', text: 'cut' },
        { type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'firstAudioSent', startSample: 0 },
        { type: 'stream:utterance', requestId: 'c1', participant: 'agent', step: 'ended', ending: 'cancelled' },
        { type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'firstAudioSent', startSample: 1 },
        { type: 'stream:utterance', requestId: 'r2', participant: 'agent', step: 'ended', ending: 'spoken' },
      ),
    })).ok).toBe(false);
  });
});

describe('L4 nothing-follows-cancelled-or-hushed', () => {
  it('accepts speech released before cancelled and pre-hush utterances ended before hushed', () => {
    const run = emptyRun({
      observations: [
        { mark: 'speech:start', text: 'long' },
        { mark: 'speech:release', text: 'long' },
        { type: 'cancelled', requestId: 'r1' },
        { type: 'hushed', track: 'agent' },
      ],
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' },
        { type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 },
        { type: 'stream:sent', message: { type: 'cancelled', requestId: 'r1' } },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
        { type: 'stream:sent', message: { type: 'hushed', track: 'agent' } },
        { type: 'stream:hush', participant: 'agent', step: 'done' },
      ),
    });
    expect(L4_nothingFollowsCancelledOrHushed(run).ok).toBe(true);
  });

  it('catches cancelled emitted before speech release even if another participant previously finished the same text', () => {
    const simple = emptyRun({
      observations: [
        { mark: 'speech:start', text: 'long' },
        { type: 'cancelled', requestId: 'r1' },
        { mark: 'speech:release', text: 'long' },
      ],
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
      ),
    });
    expect(L4_nothingFollowsCancelledOrHushed(simple).ok).toBe(false);

    const priorSameTextOnOtherParticipant = emptyRun({
      observations: [
        { mark: 'speech:start', text: 'hi' },
        { mark: 'speech:release', text: 'hi' },
        { type: 'spoken', requestId: 'n1', track: 'narrator', startSample: 0, endSample: 2, text: 'hi' },
        { mark: 'speech:start', text: 'hi' },
        { type: 'cancelled', requestId: 'a1' },
        { mark: 'speech:release', text: 'hi' },
      ],
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'ended', ending: 'spoken' },
        { type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'cancelled' },
      ),
    });
    expect(L4_nothingFollowsCancelledOrHushed(priorSameTextOnOtherParticipant).ok).toBe(false);

    // Narrator is speaking "busy" with "hi" only queued behind it, so narrator does not hold "hi".
    const queuedSameTextOnOtherParticipant = emptyRun({
      observations: [
        { mark: 'speech:start', text: 'busy' },
        { mark: 'speech:start', text: 'hi' },
        { type: 'cancelled', requestId: 'a1' },
        { mark: 'speech:release', text: 'hi' },
        { mark: 'speech:release', text: 'busy' },
      ],
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'n1', participant: 'narrator', step: 'asked', text: 'busy' },
        { type: 'stream:utterance', requestId: 'n2', participant: 'narrator', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'asked', text: 'hi' },
        { type: 'stream:utterance', requestId: 'a1', participant: 'agent', step: 'ended', ending: 'cancelled' },
      ),
    });
    expect(L4_nothingFollowsCancelledOrHushed(queuedSameTextOnOtherParticipant).ok).toBe(false);
  });

  it('catches wire audio sent after cancelled or hushed sent before pre-hush utterances end', () => {
    const audioAfterCancel = emptyRun({
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' },
        { type: 'stream:sent', message: { type: 'cancelled', requestId: 'r1' } },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
        { type: 'stream:sent', message: { type: 'audio', track: 'agent', startSample: 0, samples: 2 } },
      ),
    });
    expect(L4_nothingFollowsCancelledOrHushed(audioAfterCancel).ok).toBe(false);

    const hushBeforeEnd = emptyRun({
      traceEvents: traceOf(
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'asked', text: 'long' },
        { type: 'stream:hush', participant: 'agent', step: 'asked', utterances: 1 },
        { type: 'stream:sent', message: { type: 'hushed', track: 'agent' } },
        { type: 'stream:utterance', requestId: 'r1', participant: 'agent', step: 'ended', ending: 'cancelled' },
        { type: 'stream:hush', participant: 'agent', step: 'done' },
      ),
    });
    expect(L4_nothingFollowsCancelledOrHushed(hushBeforeEnd).ok).toBe(false);
  });
});

describe('L5 record-and-view-say-one-thing', () => {
  it('accepts matching engine Said events while ignoring view-originated track and played facts', () => {
    const spoken = { type: 'spoken' as const, requestId: 'r1', track: 'agent', startSample: 0, endSample: 2, text: 'hi' };
    const run = emptyRun({
      streamEvents: [spoken],
      facts: [
        { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 },
        spoken,
        { type: 'played', track: 'agent', sample: 2 },
      ],
      traceEvents: traceOf(
        { type: 'stream:received', message: { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 }, valid: true },
      ),
    });
    expect(L5_recordAndViewSayOneThing(run).ok).toBe(true);
  });

  it('catches a Said event sent to the view that is missing from stream.facts', () => {
    const run = emptyRun({ streamEvents: [{ type: 'hushed', track: 'agent' }], facts: [] });
    expect(L5_recordAndViewSayOneThing(run).ok).toBe(false);
  });
});

describe('L6 view-track-end-once-after-listeners', () => {
  it('accepts heard before a single end event on the track', () => {
    const heard = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 1600, text: 'ok' };
    const end = { type: 'end' as const, track: 'user' };
    const run = emptyRun({ streamEvents: [heard, end], facts: [heard, end] });
    expect(L6_viewTrackEndOnceAfterListeners(run).ok).toBe(true);
  });

  it('catches heard emitted after end or duplicate end events', () => {
    expect(L6_viewTrackEndOnceAfterListeners(emptyRun({
      streamEvents: [
        { type: 'end', track: 'user' },
        { type: 'heard', id: 'h1', track: 'user', startSample: 0, endSample: 1600, text: 'late' },
      ],
    })).ok).toBe(false);

    expect(L6_viewTrackEndOnceAfterListeners(emptyRun({
      streamEvents: [{ type: 'end', track: 'user' }, { type: 'end', track: 'user' }],
    })).ok).toBe(false);
  });
});

describe('L7 heard-admitted-and-refused-roots', () => {
  it('accepts held roots in attachments and unheld roots in refused', () => {
    const heard = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_A], refused: [ROOT_B] };
    const run = emptyRun({ streamEvents: [heard], facts: [heard], heldDigests: new Set([ROOT_A.digest]) });
    expect(L7_heardAdmittedAndRefusedRoots(run).ok).toBe(true);
  });

  it('catches a missing root leaked into attachments or duplicated', () => {
    const leaked = { type: 'heard' as const, id: 'h1', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_B] };
    expect(L7_heardAdmittedAndRefusedRoots(emptyRun({ streamEvents: [leaked], heldDigests: new Set([ROOT_A.digest]) })).ok).toBe(false);

    const duped = { type: 'heard' as const, id: 'h2', track: 'user', startSample: 0, endSample: 0, text: 'hi', attachments: [ROOT_A, ROOT_A] };
    expect(L7_heardAdmittedAndRefusedRoots(emptyRun({ streamEvents: [duped], heldDigests: new Set([ROOT_A.digest]) })).ok).toBe(false);
  });
});

describe('L8 closing-order', () => {
  it('accepts normal close and session teardown (no live:closed) when stream:closed is recorded in scope', () => {
    const normalClose = emptyRun({
      observations: [
        { mark: 'speech:start', text: 'long' },
        { mark: 'speech:release', text: 'long' },
        { type: 'closed', message: 'done' },
        { mark: 'channel:close' },
        { type: 'live:closed', stream: 'live://1', retained: [] },
      ],
      traceEvents: scopedStreamTrace(
        { type: 'stream:connected' },
        { type: 'stream:closed', reason: 'done', retained: [] },
      ),
    });
    expect(L8_closingOrder(normalClose).ok).toBe(true);

    const sessionTeardown = emptyRun({
      observations: [
        { mark: 'speech:start', text: 'long' },
        { mark: 'speech:release', text: 'long' },
        { mark: 'channel:close' },
      ],
      traceEvents: scopedStreamTrace(
        { type: 'stream:connected' },
        { type: 'stream:closed', retained: [] },
      ),
    });
    expect(L8_closingOrder(sessionTeardown).ok).toBe(true);
  });

  it('catches live:closed before channel close, speech held across close, speech started after close, and teardown missing stream:closed', () => {
    expect(L8_closingOrder(emptyRun({
      observations: [
        { type: 'live:closed', stream: 'live://1', retained: [] },
        { mark: 'channel:close' },
      ],
      traceEvents: scopedStreamTrace({ type: 'stream:connected' }, { type: 'stream:closed', retained: [] }),
    })).ok).toBe(false);

    expect(L8_closingOrder(emptyRun({
      observations: [
        { mark: 'speech:start', text: 'long' },
        { mark: 'channel:close' },
        { mark: 'speech:release', text: 'long' },
      ],
      traceEvents: scopedStreamTrace({ type: 'stream:connected' }, { type: 'stream:closed', retained: [] }),
    })).ok).toBe(false);

    expect(L8_closingOrder(emptyRun({
      observations: [
        { mark: 'channel:close' },
        { mark: 'speech:start', text: 'late' },
        { mark: 'speech:release', text: 'late' },
        { type: 'live:closed', stream: 'live://1', retained: [] },
      ],
      traceEvents: scopedStreamTrace({ type: 'stream:connected' }, { type: 'stream:closed', retained: [] }),
    })).ok).toBe(false);

    expect(L8_closingOrder(emptyRun({
      observations: [{ mark: 'channel:close' }],
      traceEvents: scopedStreamTrace({ type: 'stream:connected' }),
    })).ok).toBe(false);

    // Connected session teardown with stream:closed but missing channel:close.
    expect(L8_closingOrder(emptyRun({
      observations: [],
      traceEvents: scopedStreamTrace(
        { type: 'stream:connected' },
        { type: 'stream:closed', retained: [] },
      ),
    })).ok).toBe(false);
  });
});
