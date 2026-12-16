/**
 * Playing a live stream's tracks as they arrive: each chunk sounds directly after the one before it on its track,
 * the position that has sounded on a track is known at any moment, two tracks sound together, and stopping is
 * immediate. Pinned on a clock the test turns by hand.
 */
import { describe, expect, it } from 'vitest';
import { livePlayback } from '../src/live-playback';
import type { PlaybackContext } from '../src/live-playback';

const RATE = 24_000;
const AGENT = 'agent';

/** An audio device the test drives: it records when each chunk was asked to start and lets the test end one. */
function device() {
  const started: { at: number; length: number; rate: number; stopped: boolean; ended(): void }[] = [];
  let closed = false;
  let resumed = 0;
  const context = {
    currentTime: 0,
    destination: {},
    createBuffer: (_channels: number, length: number, sampleRate: number) => ({ length, sampleRate, copyToChannel() {} }),
    createBufferSource() {
      let mine: (typeof started)[number] | undefined;
      const source = {
        buffer: null as { length: number; sampleRate: number } | null,
        onended: null as (() => void) | null,
        connect() {},
        start(at: number) {
          mine = { at, length: source.buffer!.length, rate: source.buffer!.sampleRate, stopped: false, ended: () => source.onended?.() };
          started.push(mine);
        },
        // A real source that is stopped says it has ended, as one that ran out does.
        stop() {
          if (mine) mine.stopped = true;
          source.onended?.();
        },
      };
      return source;
    },
    resume: async () => { resumed += 1; },
    close: async () => { closed = true; },
  };
  return { context: context as unknown as PlaybackContext & { currentTime: number }, started, get closed() { return closed; }, get resumed() { return resumed; } };
}

const chunk = (startSample: number, seconds: number) => ({ startSample, pcm: new Float32Array(Math.round(seconds * RATE)) });

describe('playing a live stream\'s tracks', () => {
  it('sounds each chunk directly after the one before, with no gap and no overlap', () => {
    const audio = device();
    const playback = livePlayback(audio.context);

    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play(AGENT, chunk(12_000, 0.25), RATE);

    expect(audio.resumed).toBe(1);
    expect(audio.started).toHaveLength(2);
    expect(audio.started[1]!.at).toBeCloseTo(audio.started[0]!.at + 0.5, 6);
    expect(audio.started[0]!.rate).toBe(RATE);
  });

  it('sounds a chunk that arrives just before the one before it ends directly after it, with no gap', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, chunk(0, 0.5), RATE);
    // Ten milliseconds before the first chunk ends: in time, though less than the lead a quiet track starts with.
    audio.context.currentTime = audio.started[0]!.at + 0.49;
    playback.play(AGENT, chunk(12_000, 0.25), RATE);
    expect(audio.started[1]!.at).toBeCloseTo(audio.started[0]!.at + 0.5, 6);
  });

  it('sounds two tracks together, each from its own place, and knows how far each has sounded', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play('guide', chunk(0, 0.25), RATE);
    playback.play('guide', chunk(6_000, 0.25), RATE);

    // The second track does not wait for the first: it starts beside it, and its own chunks follow one another.
    expect(audio.started[1]!.at).toBeCloseTo(audio.started[0]!.at, 6);
    expect(audio.started[2]!.at).toBeCloseTo(audio.started[1]!.at + 0.25, 6);
    audio.context.currentTime = audio.started[0]!.at + 0.375;
    expect(playback.played(AGENT)).toBe(9_000);
    expect(playback.played('guide')).toBe(9_000);
    expect(playback.played('nobody')).toBe(0);
  });

  it('says it has gone quiet only once nothing is left on any track', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    let quiet = 0;
    playback.onIdle(() => { quiet += 1; });
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play('guide', chunk(0, 0.5), RATE);

    audio.started[0]!.ended();
    expect(quiet).toBe(0);
    audio.started[1]!.ended();
    expect(quiet).toBe(1);
  });

  it('starts a chunk that arrives after the sound ran out a moment from now, never in the past', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, chunk(0, 0.5), RATE);

    audio.context.currentTime = 3;
    playback.play(AGENT, chunk(12_000, 0.5), RATE);

    expect(audio.started[1]!.at).toBeGreaterThan(3);
    expect(audio.started[1]!.at).toBeLessThan(3.1);
  });

  it('knows the position that has sounded: inside a chunk, at its end, and not moving while nothing sounds', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    expect(playback.played(AGENT)).toBe(0);
    playback.play(AGENT, chunk(0, 0.5), RATE);
    const began = audio.started[0]!.at;

    audio.context.currentTime = began + 0.25;
    expect(playback.played(AGENT)).toBe(6_000);
    audio.context.currentTime = began + 2;
    expect(playback.played(AGENT)).toBe(12_000);
    // The next chunk starts late; the silence before it is no part of the track.
    playback.play(AGENT, chunk(12_000, 0.5), RATE);
    expect(playback.played(AGENT)).toBe(12_000);
    audio.context.currentTime = audio.started[1]!.at + 0.1;
    expect(playback.played(AGENT)).toBe(12_000 + 2_400);
  });

  it('stops at once, drops what was queued, and keeps the position it had reached', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play(AGENT, chunk(12_000, 0.5), RATE);
    audio.context.currentTime = audio.started[0]!.at + 0.25;

    playback.stop();

    expect(audio.started.every((s) => s.stopped)).toBe(true);
    audio.context.currentTime += 5;
    expect(playback.played(AGENT)).toBe(6_000);
    // What comes next sounds from where the track says it is.
    playback.play(AGENT, chunk(48_000, 0.5), RATE);
    audio.context.currentTime = audio.started[2]!.at + 0.25;
    expect(playback.played(AGENT)).toBe(48_000 + 6_000);
  });

  it('stops one track at once and lets the others sound on', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play('guide', chunk(0, 0.5), RATE);
    audio.context.currentTime = audio.started[0]!.at + 0.25;

    playback.stop(AGENT);

    expect(audio.started.map((s) => s.stopped)).toEqual([true, false]);
    expect(playback.played(AGENT)).toBe(6_000);
    expect(playback.sounding()).toBe(true);
    audio.started[1]!.ended();
    expect(playback.sounding()).toBe(false);
  });

  it('says how far a track has sounded as each of its chunks ends', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    const heard: [string, number][] = [];
    playback.onPlayed((track, sample) => heard.push([track, sample]));
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play('guide', chunk(0, 0.25), RATE);
    playback.play(AGENT, chunk(12_000, 0.5), RATE);

    audio.started[1]!.ended();
    audio.started[0]!.ended();
    audio.started[2]!.ended();
    expect(heard).toEqual([['guide', 6_000], [AGENT, 12_000], [AGENT, 24_000]]);
  });

  it('knows whether anything given to it is yet to sound', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    expect(playback.sounding()).toBe(false);
    playback.play(AGENT, chunk(0, 0.5), RATE);
    expect(playback.sounding()).toBe(true);
    playback.stop();
    expect(playback.sounding()).toBe(false);
  });

  it('says it has gone quiet when the last queued chunk ends, and not between chunks', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    let quiet = 0;
    playback.onIdle(() => { quiet += 1; });
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play(AGENT, chunk(12_000, 0.5), RATE);

    audio.started[0]!.ended();
    expect(quiet).toBe(0);
    audio.started[1]!.ended();
    expect(quiet).toBe(1);
  });

  it('does not say it has gone quiet for a stop: whoever stopped it knows', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    let quiet = 0;
    playback.onIdle(() => { quiet += 1; });
    playback.play(AGENT, chunk(0, 0.5), RATE);

    playback.stop();

    expect(quiet).toBe(0);
  });

  /** A chunk of `seconds` at `quiet`, loud at `loud` for the stretch from `from` to `to` seconds into it. */
  const voiced = (startSample: number, seconds: number, quiet: number, loud: number, from: number, to: number) => {
    const pcm = new Float32Array(Math.round(seconds * RATE)).fill(quiet);
    pcm.fill(loud, Math.round(from * RATE), Math.round(to * RATE));
    return { startSample, pcm };
  };

  it('knows how loud a track is sounding at this moment, by the loudest of its samples then, on each track apart', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, voiced(0, 0.5, 0.1, -0.8, 0.2, 0.3), RATE);
    playback.play('guide', chunk(0, 0.5), RATE);
    const began = audio.started[0]!.at;

    audio.context.currentTime = began + 0.05;
    expect(playback.level(AGENT)).toBeCloseTo(0.1, 6);
    // A sample below zero is as loud as the same above it.
    audio.context.currentTime = began + 0.25;
    expect(playback.level(AGENT)).toBeCloseTo(0.8, 6);
    expect(playback.level('guide')).toBe(0);
    expect(playback.level('nobody')).toBe(0);
  });

  it('is silent before a chunk starts, once it has run out, and once its track is stopped', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, voiced(0, 0.5, 0.5, 0.5, 0, 0), RATE);
    const began = audio.started[0]!.at;

    expect(playback.level(AGENT)).toBe(0);
    audio.context.currentTime = began + 0.6;
    expect(playback.level(AGENT)).toBe(0);
    playback.play(AGENT, voiced(12_000, 0.5, 0.5, 0.5, 0, 0), RATE);
    audio.context.currentTime = audio.started[1]!.at + 0.1;
    expect(playback.level(AGENT)).toBeCloseTo(0.5, 6);
    playback.stop(AGENT);
    expect(playback.level(AGENT)).toBe(0);
  });

  it('lets go of the audio device when it is closed', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    playback.play(AGENT, chunk(0, 0.5), RATE);

    playback.close();

    expect(audio.closed).toBe(true);
    expect(audio.started[0]!.stopped).toBe(true);
  });

  it('reports each scheduled chunk and each dropped chunk with counts and the audio clock', () => {
    const audio = device();
    const playback = livePlayback(audio.context);
    const scheduled: unknown[] = [];
    const dropped: unknown[] = [];
    playback.onScheduled((chunk) => scheduled.push(chunk));
    playback.onDropped((chunk) => dropped.push(chunk));
    playback.play(AGENT, chunk(0, 0.5), RATE);
    playback.play(AGENT, chunk(12_000, 0.5), RATE);
    expect(scheduled).toEqual([
      expect.objectContaining({ track: AGENT, startSample: 0, samples: 12_000, startsIn: 0.03, queuedAhead: 0.5, audioTime: 0 }),
      expect.objectContaining({ track: AGENT, startSample: 12_000, samples: 12_000, startsIn: 0.53, queuedAhead: 1, audioTime: 0 }),
    ]);
    playback.stop(AGENT);
    expect(dropped).toEqual([expect.objectContaining({ track: AGENT, playedTo: 0, samples: 24_000, queuedAhead: 1, audioTime: 0 })]);
  });
});
