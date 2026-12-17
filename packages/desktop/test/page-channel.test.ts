/**
 * The page's end of a live stream's channel: the same four members the engine's end has, over the DOM port the
 * shell handed the preload. Transport-free, so a test hands in a fake port.
 */
import { describe, it, expect } from 'vitest';
import { pageChannel, pageChannels } from '../src/page-channel';
import type { PagePort, PortSource } from '../src/page-channel';

/** A DOM port the test drives. */
function domPort() {
  const listeners: Record<string, ((ev: unknown) => void)[]> = {};
  const posted: unknown[] = [];
  let started = false;
  let closed = false;
  return {
    port: {
      postMessage(m: unknown) { if (closed) throw new Error('closed'); posted.push(m); },
      addEventListener(event: string, listener: (ev: unknown) => void) { (listeners[event] ??= []).push(listener); },
      removeEventListener(event: string, listener: (ev: unknown) => void) { listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener); },
      start() { started = true; },
      close() { closed = true; },
    } as unknown as PagePort,
    posted,
    emit: (event: string, ev?: unknown) => { for (const l of [...(listeners[event] ?? [])]) l(ev); },
    listening: (event: string) => (listeners[event] ?? []).length,
    get started() { return started; },
    get closed() { return closed; },
  };
}

describe('the page\'s end of a stream\'s channel', () => {
  it('posts what the view sends and delivers what the engine sends, samples as they are', () => {
    const dom = domPort();
    const channel = pageChannel(dom.port);
    // The port holds what the engine sends until the view listens, so the first samples are not lost.
    expect(dom.started).toBe(false);
    const heard: unknown[] = [];
    const off = channel.onMessage((m) => heard.push(m));
    expect(dom.started).toBe(true);

    const pcm = new Float32Array([0.25]);
    dom.emit('message', { data: { type: 'audio', pcm } });
    channel.send({ type: 'speak', requestId: 'r1', text: 'hello' });

    expect(heard).toEqual([{ type: 'audio', pcm }]);
    expect(dom.posted).toEqual([{ type: 'speak', requestId: 'r1', text: 'hello' }]);
    off();
    expect(dom.listening('message')).toBe(0);
  });

  it('says once when the engine\'s end goes, and drops a send after that', () => {
    const dom = domPort();
    const channel = pageChannel(dom.port);
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    dom.emit('close');
    dom.emit('close');
    expect(closes).toBe(1);
    channel.send({ type: 'cancel', requestId: 'r1' });
    expect(dom.posted).toEqual([]);
    // A listener that arrives after the end is told at once.
    channel.onClose(() => { closes += 1; });
    expect(closes).toBe(2);
  });

  it('closing it closes the port, which is what tells the engine the view has gone', () => {
    const dom = domPort();
    const channel = pageChannel(dom.port);
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    channel.close();

    expect(dom.closed).toBe(true);
    expect(closes).toBe(1);
  });
});

/** The shell, as the preload reaches it: the test answers each request and posts each port itself. */
function shell() {
  const listeners = new Set<(stream: string, port: PagePort) => void>();
  const requests: { stream: string; answer(handed: boolean): void; fail(error: Error): void }[] = [];
  const source: PortSource = {
    request: (stream) => new Promise<boolean>((answer, fail) => { requests.push({ stream, answer, fail }); }),
    onPort(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    source,
    requests,
    post: (stream: string, port: PagePort) => { for (const listener of [...listeners]) listener(stream, port); },
    get listening() { return listeners.size; },
  };
}

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('asking the shell for a stream\'s channel', () => {
  it('answers the channel over the port posted for that stream, and stops listening for ports', async () => {
    const main = shell();
    const channelFor = pageChannels(main.source);
    const asked = channelFor('live://a1');
    const other = domPort();
    const own = domPort();

    main.post('live://b2', other.port);
    main.post('live://a1', own.port);
    main.requests[0]!.answer(true);
    const channel = await asked;

    channel.send({ type: 'cancel', requestId: 'r1' });
    expect(own.posted).toEqual([{ type: 'cancel', requestId: 'r1' }]);
    expect(other.posted).toEqual([]);
    expect(main.listening).toBe(0);
  });

  it('refuses when the engine had no end to take, and stops listening for ports', async () => {
    const main = shell();
    const asked = pageChannels(main.source)('live://a1');

    main.requests[0]!.answer(false);

    await expect(asked).rejects.toThrow('the engine has no channel for this stream');
    expect(main.listening).toBe(0);
  });

  it('refuses when the shell could not be asked, and stops listening for ports', async () => {
    const main = shell();
    const asked = pageChannels(main.source)('live://a1');

    main.requests[0]!.fail(new Error('the window is closing'));

    await expect(asked).rejects.toThrow('the window is closing');
    expect(main.listening).toBe(0);
  });

  it('refuses a second request for a stream that is being asked for or has its channel, and asks the shell once', async () => {
    const main = shell();
    const channelFor = pageChannels(main.source);
    const first = channelFor('live://a1');

    await expect(channelFor('live://a1')).rejects.toThrow('this stream already has its channel');
    const own = domPort();
    main.post('live://a1', own.port);
    main.requests[0]!.answer(true);
    await first;
    await expect(channelFor('live://a1')).rejects.toThrow('this stream already has its channel');

    expect(main.requests.map((r) => r.stream)).toEqual(['live://a1']);
  });

  it('may be asked again for a stream it was refused', async () => {
    const main = shell();
    const channelFor = pageChannels(main.source);
    const refused = channelFor('live://a1');
    main.requests[0]!.answer(false);
    await expect(refused).rejects.toThrow();
    await settled();

    const again = channelFor('live://a1');
    const own = domPort();
    main.post('live://a1', own.port);
    main.requests[1]!.answer(true);

    await expect(again).resolves.toBeDefined();
  });
});
