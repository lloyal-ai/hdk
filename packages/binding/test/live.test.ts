/**
 * A live stream's own channel: how a stream is addressed, how the shell hands the engine one end of its channel,
 * and what the engine holds once it has it.
 *
 * Samples never ride the command wire, so a stream has a channel of its own. On an Electron shell that is a port
 * pair; this pins both ends of the hand-off to one frame and one rule, on fakes of the two carriers.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { isLiveAddress, isLiveStreamCommand, liveAddress, liveSocketPath, readLiveSocketPath } from '../src/live';
import { isLiveViewReport } from '../src/view';
import { engineChildOf, liveSocketChannel, tryLiveChannels } from '../src/node';
import type { EngineChannel, UtilityChild } from '../src/node';

describe('a live stream\'s address', () => {
  it('is `live://` and an id, and only that', () => {
    expect(liveAddress('a1b2')).toBe('live://a1b2');
    expect(isLiveAddress(liveAddress('a1b2'))).toBe(true);
    for (const other of ['', 'live://', 'attachment://a1b2', 'live://a/b', 'live://../x', `live://${'x'.repeat(129)}`, 7, null]) {
      expect(isLiveAddress(other), String(other)).toBe(false);
    }
  });
});

/** A port, as either end holds one: it records what is posted and lets the test speak as the other end. */
function fakePort() {
  const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  const posted: unknown[] = [];
  let started = false;
  let closed = false;
  return {
    port: {
      postMessage(m: unknown) { posted.push(m); },
      on(event: string, listener: (...args: unknown[]) => void) { (listeners[event] ??= []).push(listener); },
      off(event: string, listener: (...args: unknown[]) => void) { listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener); },
      start() { started = true; },
      close() { closed = true; },
    },
    posted,
    emit: (event: string, ...args: unknown[]) => { for (const l of [...(listeners[event] ?? [])]) l(...args); },
    get started() { return started; },
    get closed() { return closed; },
  };
}

describe('the engine\'s end: a stream\'s channel arriving', () => {
  const holder = process as unknown as { parentPort?: unknown };
  afterEach(() => { delete holder.parentPort; });

  it('is not offered where the shell cannot hand over a port', () => {
    // A forked child and a terminal run have no parent port, and a fork's channel carries no ports.
    expect(tryLiveChannels()).toBeUndefined();
  });

  it('hands over the address and a channel on the port that came with it', () => {
    const parent = fakePort();
    holder.parentPort = parent.port;
    const arrived: { stream: string; channel: EngineChannel }[] = [];
    tryLiveChannels()!.onChannel((stream, channel) => arrived.push({ stream, channel }));

    const stream = fakePort();
    parent.emit('message', { data: { t: 'live', stream: 'live://a1' }, ports: [stream.port] });

    expect(arrived.map((a) => a.stream)).toEqual(['live://a1']);
    // The port holds what the view sends until the stream's channel is listened to, so nothing arrives unheard.
    expect(stream.started).toBe(false);
    arrived[0]!.channel.onMessage(() => {});
    expect(stream.started).toBe(true);
    // Samples cross as they are: a port carries a typed array itself, so nothing frames it.
    const pcm = new Float32Array([0.5, -0.5]);
    arrived[0]!.channel.send({ type: 'audio', pcm });
    expect(stream.posted).toEqual([{ type: 'audio', pcm }]);
    expect((stream.posted[0] as { pcm: unknown }).pcm).toBe(pcm);
  });

  it('delivers what the view sends, says once when the port closes, and closes the port when it is done with', () => {
    const parent = fakePort();
    holder.parentPort = parent.port;
    let channel: EngineChannel | undefined;
    tryLiveChannels()!.onChannel((_stream, arrived) => { channel = arrived; });
    const stream = fakePort();
    parent.emit('message', { data: { t: 'live', stream: 'live://a1' }, ports: [stream.port] });

    const heard: unknown[] = [];
    let closes = 0;
    channel!.onMessage((m) => heard.push(m));
    channel!.onClose(() => { closes += 1; });
    stream.emit('message', { data: { type: 'speak', requestId: 'r1', text: 'hello' } });
    expect(heard).toEqual([{ type: 'speak', requestId: 'r1', text: 'hello' }]);

    stream.emit('close');
    stream.emit('close');
    expect(closes).toBe(1);
    // A closed channel drops a send rather than throwing into whoever was still speaking.
    channel!.send({ type: 'audio' });
    expect(stream.posted).toEqual([]);

    channel!.close();
    expect(stream.closed).toBe(true);
  });

  it('ignores a frame that is not a stream\'s channel: no port, or no address it could be for', () => {
    const parent = fakePort();
    holder.parentPort = parent.port;
    const arrived: string[] = [];
    tryLiveChannels()!.onChannel((stream) => arrived.push(stream));

    parent.emit('message', { data: { t: 'live', stream: 'live://a1' }, ports: [] });
    parent.emit('message', { data: { t: 'live', stream: 'attachment://a1' }, ports: [fakePort().port] });
    parent.emit('message', { data: { t: 'command', payload: {} }, ports: [fakePort().port] });

    expect(arrived).toEqual([]);
  });
});

describe('the shell\'s end: handing the engine a stream\'s channel', () => {
  it('posts the address with the port transferred, on a utility process', () => {
    const posted: unknown[][] = [];
    const utility = {
      postMessage: (...args: unknown[]) => { posted.push(args); },
      on() { return utility; },
      off() { return utility; },
      kill: () => true,
      stdout: null,
      stderr: null,
    } as unknown as UtilityChild;
    const port = { a: 'port' };

    expect(engineChildOf(utility).live?.('live://a1', port)).toBe(true);

    expect(posted).toEqual([[{ t: 'live', stream: 'live://a1' }, [port]]]);
  });

  it('has no such verb on a forked child, whose channel carries no ports', () => {
    const forked = { send: () => true, on() { return forked; }, off() { return forked; }, kill: () => true, connected: true, killed: false };
    expect(engineChildOf(forked as never).live).toBeUndefined();
  });
});

describe('where a stream\'s socket connects on a served host', () => {
  const SESSION = '0b5c1d6e-1111-4222-8333-444455556666';

  it('is a path that names the session and the stream, read back as the same two', () => {
    const path = liveSocketPath(SESSION, 'live://a1b2');
    expect(path).toBe(`/live/${SESSION}/a1b2`);
    expect(readLiveSocketPath(path)).toEqual({ session: SESSION, stream: 'live://a1b2' });
    // The address a request carries may have a query, or be a whole URL: the path in it is what is read.
    expect(readLiveSocketPath(`${path}?x=1`)).toEqual({ session: SESSION, stream: 'live://a1b2' });
    expect(readLiveSocketPath(`ws://host:8787${path}?x=1`)).toEqual({ session: SESSION, stream: 'live://a1b2' });
    // A host mounted under a path of its own is reached at that path, and the stream's follows it.
    expect(readLiveSocketPath(`/app${path}`)).toEqual({ session: SESSION, stream: 'live://a1b2' });
  });

  it('reads nothing from a path that is not one', () => {
    for (const other of [undefined, '', '/', '/live', `/x?at=/live/${SESSION}/a1`, `/live/${SESSION}`, `/live/${SESSION}/a1/b2`, '/live//a1', `/live/${SESSION}/a..b`, `/other/${SESSION}/a1`]) {
      expect(readLiveSocketPath(other), String(other)).toBeUndefined();
    }
  });
});

describe('the engine\'s end of a stream over a socket', () => {
  /** A server socket the test drives, as the `ws` library hands one over: text and bytes alike arrive as bytes,
   *  with a flag that says which. */
  function fakeSocket() {
    const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
    const sent: unknown[] = [];
    let closes = 0;
    return {
      socket: {
        send(data: unknown) { sent.push(data); },
        on(event: string, listener: (...args: unknown[]) => void) { (listeners[event] ??= []).push(listener); },
        off(event: string, listener: (...args: unknown[]) => void) { listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener); },
        close() { closes += 1; for (const l of [...(listeners['close'] ?? [])]) l(); },
      },
      sent,
      text: (message: unknown) => { for (const l of [...(listeners['message'] ?? [])]) l(Buffer.from(JSON.stringify(message)), false); },
      get closes() { return closes; },
    };
  }

  it('frames what the engine sends for a socket, and hears what the view sends', () => {
    const far = fakeSocket();
    const channel = liveSocketChannel(far.socket as never);
    const heard: unknown[] = [];
    channel.onMessage((m) => heard.push(m));

    far.text({ type: 'speak', requestId: 'r1', text: 'hello' });
    channel.send({ type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 });
    channel.send({ type: 'audio', track: 'agent', startSample: 0, pcm: new Float32Array([0.5]) });

    expect(heard).toEqual([{ type: 'speak', requestId: 'r1', text: 'hello' }]);
    expect(typeof far.sent[0]).toBe('string');
    expect(far.sent[1]).toBeInstanceOf(ArrayBuffer);
    expect((far.sent[1] as ArrayBuffer).byteLength).toBe(16 + 4);
  });

  it('closing it closes the socket, which is the stream\'s alone, and tells the view the engine has finished', () => {
    const far = fakeSocket();
    const channel = liveSocketChannel(far.socket as never);
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    channel.close();

    expect(far.closes).toBe(1);
    expect(closes).toBe(1);
  });
});

describe('what a view may send on a stream', () => {
  it('is a verb the stream knows, under a request to answer, with what the verb needs', () => {
    expect(isLiveStreamCommand({ type: 'speak', requestId: 'r1', text: 'hello' })).toBe(true);
    expect(isLiveStreamCommand({ type: 'cancel', requestId: 'r1' })).toBe(true);
    expect(isLiveStreamCommand({ type: 'speak', requestId: 'r1', text: 'hello', pauseAfterMs: 600 })).toBe(true);
    expect(isLiveStreamCommand({ type: 'speak', requestId: 'r1', text: 'hello', pauseAfterMs: 0 })).toBe(true);
  });

  it('is also the sound of the view\'s own track: announced with whose it is and its rate, then its samples by position', () => {
    expect(isLiveStreamCommand({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 })).toBe(true);
    expect(isLiveStreamCommand({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array(4) })).toBe(true);
    expect(isLiveStreamCommand({ type: 'audio', track: 'user', startSample: 6400, pcm: new Float32Array(0) })).toBe(true);
    for (const other of [
      { type: 'track', track: 'user', participant: 'user' },
      { type: 'track', track: 'user', participant: 'user', sampleRate: 0 },
      { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000.5 },
      { type: 'track', track: '', participant: 'user', sampleRate: 16_000 },
      { type: 'track', track: 'a track', participant: 'user', sampleRate: 16_000 },
      { type: 'track', track: 'user', sampleRate: 16_000 },
      { type: 'audio', track: 'user', startSample: -1, pcm: new Float32Array(4) },
      { type: 'audio', track: 'user', startSample: 1.5, pcm: new Float32Array(4) },
      { type: 'audio', track: 'user', startSample: 0, pcm: [0, 0, 0, 0] },
      { type: 'audio', startSample: 0, pcm: new Float32Array(4) },
    ]) {
      expect(isLiveStreamCommand(other), JSON.stringify(other)).toBe(false);
    }
  });

  it('is a video track by its kind and source, with a millisecond clock, and audio takes no source', () => {
    expect(isLiveStreamCommand({ type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' })).toBe(true);
    expect(isLiveStreamCommand({ type: 'track', track: 'screen', participant: 'user', sampleRate: 1000, kind: 'video', source: 'screen' })).toBe(true);
    expect(isLiveStreamCommand({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000, kind: 'audio' })).toBe(true);
    for (const other of [
      { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000, source: 'camera' },
      { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video' },
      { type: 'track', track: 'camera', participant: 'user', sampleRate: 16_000, kind: 'video', source: 'camera' },
      { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'audio', source: 'camera' },
      { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'window' },
      { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'sensor', source: 'camera' },
    ]) expect(isLiveStreamCommand(other), JSON.stringify(other)).toBe(false);
  });

  it('is frames of a video track: a non-empty group of roots with their times, a detail frame, and optional telemetry', () => {
    const root = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 };
    const detail = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 20 };
    const sparseRoots = (root: unknown): unknown[] => { const roots: unknown[] = [root]; roots.length = 2; return roots; };
    expect(isLiveStreamCommand({ type: 'frames', track: 'camera', roots: [root], times: [0], detail })).toBe(true);
    expect(isLiveStreamCommand({ type: 'frames', track: 'screen', roots: [root, root], times: [0, 1000], detail, changedPixels: 73 })).toBe(true);
    expect(isLiveStreamCommand({ type: 'frames', track: 'screen', roots: [root], times: [1000], detail, changedPixels: 0, changedAt: 1000 })).toBe(true);
    for (const other of [
      { type: 'frames', track: 'camera', roots: [], times: [], detail },
      { type: 'frames', track: 'camera', roots: [root], times: [], detail },
      { type: 'frames', track: 'camera', roots: [root, root], times: [0], detail },
      { type: 'frames', track: 'camera', roots: [root], times: [1000, 0], detail },
      { type: 'frames', track: 'camera', roots: [root, root], times: [0, 0], detail },
      { type: 'frames', track: 'camera', roots: [root], times: [-1], detail },
      { type: 'frames', track: 'camera', roots: [root], times: [1.5], detail },
      { type: 'frames', track: 'camera', roots: ['sha256:abc'], times: [0], detail },
      { type: 'frames', track: 'camera', roots: [root], times: [0], detail: { ...detail, mediaType: 'image/png' } },
      { type: 'frames', track: 'camera', roots: [root], times: [0], detail, changedPixels: -1 },
      { type: 'frames', track: 'camera', roots: [root], times: [0], detail, changedPixels: 1.5 },
      { type: 'frames', track: 'camera', roots: [root], times: [0], detail, changedAt: -1 },
      { type: 'frames', track: 'camera', roots: [root], times: [1000], detail, changedAt: 2000 },
      { type: 'frames', track: 'a track', roots: [root], times: [0], detail },
      { type: 'frames', roots: [root], times: [0], detail },
      { type: 'frames', track: 'camera', roots: [root], times: [0] },
      { type: 'frames', track: 'camera', roots: sparseRoots(root), times: [0, 1000], detail },
    ]) expect(isLiveStreamCommand(other), JSON.stringify(other)).toBe(false);
  });

  it('is also words typed on the view\'s own track, with what was handed over, or something handed over alone', () => {
    const root = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 };
    expect(isLiveStreamCommand({ type: 'write', track: 'user', text: 'take a look at this' })).toBe(true);
    expect(isLiveStreamCommand({ type: 'write', track: 'user', text: 'here', attachments: [root] })).toBe(true);
    expect(isLiveStreamCommand({ type: 'write', track: 'user', text: '', attachments: [root] })).toBe(true);
    for (const other of [
      { type: 'write', track: 'user', text: '   ' },
      { type: 'write', track: 'user', text: '', attachments: [] },
      { type: 'write', track: 'user', text: 'here', attachments: root },
      { type: 'write', track: 'user', text: 'here', attachments: ['sha256:abc'] },
      { type: 'write', track: 'user', text: 'here', attachments: [{ ...root, mediaType: 'image/png' }] },
      { type: 'write', track: 'a track', text: 'here' },
      { type: 'write', text: 'here' },
      { type: 'write', track: 'user' },
    ]) {
      expect(isLiveStreamCommand(other), JSON.stringify(other)).toBe(false);
    }
  });

  it('is nothing else: no request, nothing to say, no such verb, not a message', () => {
    for (const other of [
      { type: 'speak', text: 'hello' },
      { type: 'speak', requestId: 'r1', text: '   ' },
      { type: 'speak', requestId: 'r1' },
      { type: 'speak', requestId: 'r1', text: 'hello', pauseAfterMs: -1 },
      { type: 'speak', requestId: 'r1', text: 'hello', pauseAfterMs: 60_001 },
      { type: 'speak', requestId: 'r1', text: 'hello', pauseAfterMs: '600' },
      { type: 'speak', requestId: 'r1', text: 'hello', pauseAfterMs: Number.NaN },
      { type: 'sing', requestId: 'r1', text: 'hello' },
      { type: 'toString', requestId: 'r1' },
      { requestId: 'r1' },
      'speak',
      null,
    ]) {
      expect(isLiveStreamCommand(other), JSON.stringify(other)).toBe(false);
    }
  });
});

describe('what the view reports', () => {
  const base = { type: 'view', at: 1000 };
  it('accepts each kind with its fields and the view clocks', () => {
    for (const report of [
      { ...base, kind: 'phase', phase: 'starting' },
      { ...base, kind: 'phase', phase: 'error', detail: 'No microphone.', audioTime: 12.5 },
      { ...base, kind: 'microphone', state: 'opening' },
      { ...base, kind: 'microphone', state: 'refused', detail: 'No microphone.' },
      { ...base, kind: 'mute', muted: true, by: 'ringing' },
      { ...base, kind: 'output', state: 'opened', sampleRate: 48_000, baseLatency: 0.01, outputLatency: 0.02 },
      { ...base, kind: 'scheduled', track: 'agent', startSample: 0, samples: 1024, startsIn: 0.03, queuedAhead: 0.4 },
      { ...base, kind: 'dropped', track: 'agent', playedTo: 512, samples: 1024, queuedAhead: 0.2 },
      { ...base, kind: 'capture', track: 'screen', sampled: 2, rejected: 1, lastSampleAt: 1000 },
      { ...base, kind: 'capture', track: 'screen', sampled: 2, rejected: 1, lastSampleAt: 1000, lastEmitAt: 900, lastChangedPixels: 160, lastChangedAt: 900 },
      { ...base, kind: 'idle' },
    ]) expect(isLiveViewReport(report), JSON.stringify(report)).toBe(true);
  });
  it('refuses an unknown kind and missing or mistaking fields', () => {
    for (const other of [
      { ...base, kind: 'sing' },
      { type: 'view', kind: 'idle' },
      { type: 'view', at: Number.NaN, kind: 'idle' },
      { ...base, kind: 'phase', phase: 'paused' },
      { ...base, kind: 'microphone', state: 'closed' },
      { ...base, kind: 'mute', muted: true },
      { ...base, kind: 'mute', muted: true, by: '   ' },
      { ...base, kind: 'output', state: 'opened', sampleRate: 0 },
      { ...base, kind: 'output', state: 'closed', baseLatency: -1 },
      { ...base, kind: 'scheduled', track: 'agent', startSample: -1, samples: 1, startsIn: 0, queuedAhead: 0 },
      { ...base, kind: 'dropped', track: 'agent', playedTo: 0, samples: 1, queuedAhead: -1 },
      { ...base, kind: 'capture', track: 'screen', sampled: -1, rejected: 0, lastSampleAt: 0 },
      { ...base, kind: 'capture', track: 'screen', sampled: 1, rejected: 0, lastSampleAt: -1 },
      { ...base, kind: 'capture', track: 'a track', sampled: 1, rejected: 0, lastSampleAt: 0 },
      { ...base, kind: 'capture', track: 'screen', sampled: 1, rejected: 0, lastSampleAt: 0, lastChangedPixels: -1 },
      { ...base, kind: 'capture', track: 'screen', sampled: 1, rejected: 0, lastSampleAt: 0, lastChangedAt: -1 },
    ]) expect(isLiveViewReport(other), JSON.stringify(other)).toBe(false);
  });
});
