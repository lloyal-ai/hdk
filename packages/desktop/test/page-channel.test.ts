/**
 * The page's end of a live stream's channel: the same four members the engine's end has, over the DOM port the
 * shell handed the preload. Transport-free, so a test hands in a fake port.
 */
import { describe, it, expect } from 'vitest';
import { pageChannel } from '../src/page-channel';
import type { PagePort } from '../src/page-channel';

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
