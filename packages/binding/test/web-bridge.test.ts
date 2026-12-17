/**
 * The browser bridge owns a fold. A subscriber that arrives after frames were
 * delivered seeds from the bridge's snapshot — the folded state as of the last
 * frame — and folds only what comes after: a remount past any history cap is
 * a snapshot, not a replay. Commands queue until the host's `ready`; the
 * socket closing reads as `lost`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createBridge } from '../src/web';
import { connectProjection } from '../src/projection';

type Ev = { type: 'n'; n: number };
type S = { sum: number; count: number };
const reduce = (s: S, ev: Ev): S => ({ sum: s.sum + ev.n, count: s.count + 1 });

/** A WebSocket the test drives: it records sends and lets the test inject server frames. */
class FakeSocket {
  static last: FakeSocket | null = null;
  static all: FakeSocket[] = [];
  sent: unknown[] = [];
  closed = false;
  binaryType = 'blob';
  private handlers: Record<string, ((ev: { data: unknown }) => void)[]> = {};
  constructor(public url: string) { FakeSocket.last = this; FakeSocket.all.push(this); }
  removeEventListener(type: string, listener: (ev: { data: unknown }) => void): void {
    this.handlers[type] = (this.handlers[type] ?? []).filter((h) => h !== listener);
  }
  /** The host accepts the connection. */
  open(): void { for (const h of this.handlers['open'] ?? []) (h as unknown as () => void)(); }
  /** One frame from the host, as the socket hands it over: text as a string, bytes as an `ArrayBuffer`. */
  serverRaw(data: unknown): void { for (const h of [...(this.handlers['message'] ?? [])]) h({ data }); }
  addEventListener(type: string, listener: (ev: { data: unknown }) => void): void {
    (this.handlers[type] ??= []).push(listener);
  }
  send(data: unknown): void { this.sent.push(data); }
  close(): void { this.closed = true; this.serverClose(); }
  serverFrame(frame: unknown): void {
    for (const h of this.handlers['message'] ?? []) h({ data: JSON.stringify({ sessionId: 's1', frame }) });
  }
  serverClose(): void {
    for (const h of this.handlers['close'] ?? []) (h as unknown as () => void)();
  }
}

const g = globalThis as unknown as { WebSocket?: unknown };
let saved: unknown;
beforeEach(() => { saved = g.WebSocket; g.WebSocket = FakeSocket; FakeSocket.all = []; });
afterEach(() => { g.WebSocket = saved; });

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

describe('createBridge', () => {
  it('a late subscriber seeds from the folded snapshot and folds only what comes after', async () => {
    const bridge = createBridge<Ev, { type: 'x' }, S>('ws://h', { initialState: { sum: 0, count: 0 }, reduce });
    const ws = FakeSocket.last!;
    ws.serverFrame({ t: 'ready' });
    for (let i = 1; i <= 3; i++) ws.serverFrame({ t: 'event', payload: { type: 'n', n: i } });
    // Nothing subscribed yet: the frames are folded, not kept.
    const p = connectProjection(bridge, { sum: 0, count: 0 }, reduce);
    await tick();
    expect(p.getSnapshot()).toEqual({ sum: 6, count: 3 });
    ws.serverFrame({ t: 'event', payload: { type: 'n', n: 4 } });
    expect(p.getSnapshot()).toEqual({ sum: 10, count: 4 });
    // And a second view, mounted later still, agrees with the first.
    const q = connectProjection(bridge, { sum: 0, count: 0 }, reduce);
    await tick();
    expect(q.getSnapshot()).toEqual(p.getSnapshot());
  });

  it("commands queue until the host says ready, then go in order; status reads connecting → connected → lost", () => {
    const bridge = createBridge<Ev, { type: 'x'; i: number }, S>('ws://h', { initialState: { sum: 0, count: 0 }, reduce });
    const ws = FakeSocket.last!;
    const statuses: string[] = [];
    bridge.onStatus!((s) => statuses.push(s));
    bridge.send({ type: 'x', i: 1 });
    bridge.send({ type: 'x', i: 2 });
    expect(ws.sent).toEqual([]);
    ws.serverFrame({ t: 'ready' });
    expect(ws.sent.map((f) => (JSON.parse(f as string) as { frame: { payload: { i: number } } }).frame.payload.i)).toEqual([1, 2]);
    bridge.send({ type: 'x', i: 3 });
    expect(ws.sent).toHaveLength(3);
    ws.serverClose();
    expect(statuses).toEqual(['connecting', 'connected', 'lost']);
  });

  it('the bridge reads the session plane and reports it, so a waiting reader can be told', () => {
    // Today these frames arrive and are dropped unless the app passed a callback, so a browser queued
    // behind other users sits with a connected socket and nothing to show. The bridge holds the last
    // phase itself: the app gets it whether or not it thought to ask.
    const bridge = createBridge<Ev, never, S>('ws://h', { initialState: { sum: 0, count: 0 }, reduce });
    const ws = FakeSocket.last!;
    const seen: string[] = [];
    bridge.onSession!((s) => seen.push(s.phase));
    ws.serverFrame({ t: 'session', payload: { phase: 'queued', position: 1 } });
    ws.serverFrame({ t: 'ready' });
    ws.serverFrame({ t: 'session', payload: { phase: 'warming' } });
    ws.serverFrame({ t: 'session', payload: { phase: 'ready' } });
    expect(seen).toEqual(['queued', 'warming', 'ready']);
    // And a late subscriber is told where things stand, rather than waiting for the next change.
    const late: string[] = [];
    bridge.onSession!((s) => late.push(s.phase));
    expect(late).toEqual(['ready']);
  });

  it('the app still gets the session plane when it asked for it directly', () => {
    const direct: string[] = [];
    const bridge = createBridge<Ev, never, S>('ws://h', {
      initialState: { sum: 0, count: 0 }, reduce, onSession: (s) => direct.push(s.phase),
    });
    FakeSocket.last!.serverFrame({ t: 'session', payload: { phase: 'queued', position: 0 } });
    expect(direct).toEqual(['queued']);
    expect(bridge.onSession).toBeTypeOf('function');
  });

  it('the content origin is the one given, and absent when none was', () => {
    const with_ = createBridge<Ev, never, S>('ws://h', { initialState: { sum: 0, count: 0 }, reduce, contentOrigin: '' });
    expect(with_.contentOrigin?.()).toBe('');
    const without = createBridge<Ev, never, S>('ws://h', { initialState: { sum: 0, count: 0 }, reduce });
    expect(without.contentOrigin).toBeUndefined();
  });
});

describe('a live stream on the web bridge', () => {
  const AGENT = { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 };
  const bridged = (url = 'ws://host:8787') => {
    const bridge = createBridge<Ev, never, S>(url, { initialState: { sum: 0, count: 0 }, reduce });
    FakeSocket.last!.serverFrame({ t: 'ready' }); // every frame names the session: 's1'
    return bridge;
  };

  it('opens a socket of the stream\'s own, at the path that names this session and the stream', async () => {
    const bridge = bridged('ws://host:8787/app?key=k');
    const asked = bridge.live!('live://a1b2');
    const [session, stream] = FakeSocket.all;

    expect(FakeSocket.all).toHaveLength(2);
    expect(stream!.url).toBe('ws://host:8787/app/live/s1/a1b2?key=k');
    expect(stream!.binaryType).toBe('arraybuffer');
    stream!.open();
    const channel = await asked;

    channel.send({ type: 'speak', requestId: 'r1', text: 'hello' });
    expect(stream!.sent).toEqual([JSON.stringify({ type: 'speak', requestId: 'r1', text: 'hello' })]);
    expect(session!.sent).toEqual([]);
  });

  it('hears control as text and samples as bytes, including what arrived before the view was listening', async () => {
    const bridge = bridged();
    const asked = bridge.live!('live://a1b2');
    const stream = FakeSocket.last!;
    stream.open();
    const frame = new ArrayBuffer(16 + 8);
    new DataView(frame).setFloat64(8, 4800, true);
    new Float32Array(frame, 16).set([0.5, -0.5]);

    stream.serverRaw(JSON.stringify(AGENT));
    stream.serverRaw(frame);
    const channel = await asked;
    await tick();
    const heard: unknown[] = [];
    channel.onMessage((m) => heard.push(m));

    expect(heard).toEqual([AGENT, { type: 'audio', track: 'agent', startSample: 4800, pcm: new Float32Array([0.5, -0.5]) }]);
  });

  it('refuses when the host closes the socket before it opens', async () => {
    const bridge = bridged();
    const asked = bridge.live!('live://a1b2');

    FakeSocket.last!.serverClose();

    await expect(asked).rejects.toThrow('the host has no channel for this stream');
  });

  it('refuses before the host has said which session this page is', async () => {
    const bridge = createBridge<Ev, never, S>('ws://host:8787', { initialState: { sum: 0, count: 0 }, reduce });

    await expect(bridge.live!('live://a1b2')).rejects.toThrow('this page has no session yet');
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('closing the stream\'s channel closes its socket and leaves the session\'s open', async () => {
    const bridge = bridged();
    const asked = bridge.live!('live://a1b2');
    const [session, stream] = FakeSocket.all;
    stream!.open();
    const channel = await asked;
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    channel.close();

    expect(stream!.closed).toBe(true);
    expect(session!.closed).toBe(false);
    expect(closes).toBe(1);
  });
});
