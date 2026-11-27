/**
 * A live stream's messages on a socket. A port carries a typed array as itself; a socket carries text and bytes,
 * so control crosses as text and samples as a binary frame with a fixed header. Both ends frame with the same
 * code, pinned here on a pair of channels joined back to back.
 */
import { describe, it, expect } from 'vitest';
import { channelOver, framedChannel } from '../src/carrier';
import type { EngineChannel } from '../src/channel';
import { liveFraming } from '../src/live-socket';

/** Two raw channels joined back to back: what one sends, the other hears, as a socket would hand it over. */
function joined(): { near: EngineChannel; far: EngineChannel; frames: unknown[] } {
  const frames: unknown[] = [];
  const hearing = { near: new Set<(frame: unknown) => void>(), far: new Set<(frame: unknown) => void>() };
  const end = (mine: 'near' | 'far', theirs: 'near' | 'far'): EngineChannel => channelOver({
    post(frame) {
      frames.push(frame);
      for (const listener of [...hearing[theirs]]) listener(frame);
    },
    listen(listener) {
      hearing[mine].add(listener);
      return () => { hearing[mine].delete(listener); };
    },
    onGone: () => () => {},
  });
  return { near: end('near', 'far'), far: end('far', 'near'), frames };
}

/** A stream's two ends over a joined pair, each framing for itself. */
function stream() {
  const raw = joined();
  const engine = framedChannel(raw.near, liveFraming());
  const view = framedChannel(raw.far, liveFraming());
  const atView: unknown[] = [];
  const atEngine: unknown[] = [];
  view.onMessage((m) => atView.push(m));
  engine.onMessage((m) => atEngine.push(m));
  return { engine, view, atView, atEngine, frames: raw.frames, raw };
}

const AGENT = { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 } as const;

describe('a live stream\'s messages on a socket', () => {
  it('carries control as text, and it arrives as it was sent', () => {
    const s = stream();

    s.view.send({ type: 'speak', requestId: 'r1', text: 'hello' });
    s.engine.send(AGENT);
    s.engine.send({ type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 4800, text: 'Hello.' });

    expect(s.frames.every((frame) => typeof frame === 'string')).toBe(true);
    expect(s.atEngine).toEqual([{ type: 'speak', requestId: 'r1', text: 'hello' }]);
    expect(s.atView).toEqual([AGENT, { type: 'spoken', requestId: 'r1', track: 'agent', startSample: 0, endSample: 4800, text: 'Hello.' }]);
  });

  it('carries samples as one binary frame: sixteen bytes that say whose and where, then the samples', () => {
    const s = stream();
    const pcm = new Float32Array([0.25, -0.5, 1]);

    s.engine.send(AGENT);
    s.engine.send({ type: 'audio', track: 'agent', startSample: 4800, pcm });

    const frame = s.frames[1] as ArrayBuffer;
    expect(frame).toBeInstanceOf(ArrayBuffer);
    expect(frame.byteLength).toBe(16 + 3 * 4);
    const header = new DataView(frame);
    expect(header.getUint32(0, true)).toBe(0);
    expect(header.getFloat64(8, true)).toBe(4800);
    expect(s.atView[1]).toEqual({ type: 'audio', track: 'agent', startSample: 4800, pcm });
    // The samples are read where they arrived, not copied out.
    expect((s.atView[1] as { pcm: Float32Array }).pcm.buffer).toBe(frame);
  });

  it('numbers a track by its place among those announced in that direction, so each end counts its own', () => {
    const s = stream();

    s.engine.send(AGENT);
    s.engine.send({ type: 'track', track: 'chime', participant: 'agent', sampleRate: 48_000 });
    s.view.send({ type: 'track', track: 'microphone', participant: 'reader', sampleRate: 16_000 });
    s.engine.send({ type: 'audio', track: 'chime', startSample: 0, pcm: new Float32Array([1]) });
    s.view.send({ type: 'audio', track: 'microphone', startSample: 160, pcm: new Float32Array([0.5]) });

    expect(new DataView(s.frames[3] as ArrayBuffer).getUint32(0, true)).toBe(1);
    expect(new DataView(s.frames[4] as ArrayBuffer).getUint32(0, true)).toBe(0);
    expect(s.atView[2]).toEqual({ type: 'audio', track: 'chime', startSample: 0, pcm: new Float32Array([1]) });
    expect(s.atEngine[1]).toEqual({ type: 'audio', track: 'microphone', startSample: 160, pcm: new Float32Array([0.5]) });
  });

  it('keeps a position exact far past what thirty-two bits could count', () => {
    const s = stream();
    const far = 2 ** 40 + 1;

    s.engine.send(AGENT);
    s.engine.send({ type: 'audio', track: 'agent', startSample: far, pcm: new Float32Array([0]) });

    expect((s.atView[1] as { startSample: number }).startSample).toBe(far);
  });

  it('reads samples that arrive in a buffer of somebody else\'s, wherever they sit in it', () => {
    const s = stream();
    s.engine.send(AGENT);
    s.engine.send({ type: 'audio', track: 'agent', startSample: 7, pcm: new Float32Array([0.125, -0.125]) });
    const frame = new Uint8Array(s.frames[1] as ArrayBuffer);
    // A server socket hands over a view into a pooled buffer, which need not start on a four-byte boundary.
    const pooled = new Uint8Array(64);
    pooled.set(frame, 3);
    const framing = liveFraming();
    framing.decode(JSON.stringify(AGENT));

    const heard = framing.decode(pooled.subarray(3, 3 + frame.byteLength));

    expect(heard).toEqual({ type: 'audio', track: 'agent', startSample: 7, pcm: new Float32Array([0.125, -0.125]) });
  });

  it('refuses to send samples on a track that was not announced: that is the sender\'s error, and the stream stays open', () => {
    const s = stream();
    let closes = 0;
    s.engine.onClose(() => { closes += 1; });

    expect(() => s.engine.send({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array([0]) }))
      .toThrow('a track is announced before its first frame');

    expect(closes).toBe(0);
    expect(s.frames).toEqual([]);
  });

  it('drops what it cannot read: text that is not a message, bytes too short or ragged, samples for no announced track', () => {
    const framing = liveFraming();
    const lone = new ArrayBuffer(16 + 4);

    expect(framing.decode('not json')).toBeUndefined();
    expect(framing.decode('7')).toBeUndefined();
    expect(framing.decode(new ArrayBuffer(8))).toBeUndefined();
    expect(framing.decode(new ArrayBuffer(16 + 3))).toBeUndefined();
    expect(framing.decode(lone)).toBeUndefined();
    expect(framing.decode(42)).toBeUndefined();
  });

  it('a frame that is dropped is not heard, and what follows still is', () => {
    const s = stream();

    s.raw.near.send('not json');
    s.engine.send(AGENT);

    expect(s.atView).toEqual([AGENT]);
  });
});
