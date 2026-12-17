/**
 * Hearing a harness answer: the replies to a request are routed by its id through one listener on the bridge, and
 * what a harness offers is asked for only once somebody is listening for the answer.
 */
import { describe, it, expect } from 'vitest';
import { onCapabilities, onReply } from '../src/reply';

type Ev =
  | { type: 'thing:done'; requestId: string; value: number }
  | { type: 'thing:capabilities'; capabilities: { enabled: boolean } }
  | { type: 'other' };

/** A bridge that says how many listeners it has, and what it was sent. */
function bridgeOf() {
  const listeners = new Set<(frame: { ev: Ev }) => void>();
  const sent: unknown[] = [];
  return {
    listeners,
    sent,
    onEvent(cb: (frame: { ev: Ev }) => void) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    send(command: unknown) { sent.push(command); },
    emit(ev: Ev) { for (const listener of [...listeners]) listener({ ev }); },
  };
}

describe('the replies to a request', () => {
  it('reach whoever asked under that id, and nobody else', () => {
    const bridge = bridgeOf();
    const one: number[] = [];
    const two: number[] = [];
    onReply<Ev>(bridge, 'a', (ev) => one.push(ev.value));
    onReply<Ev>(bridge, 'b', (ev) => two.push(ev.value));
    bridge.emit({ type: 'thing:done', requestId: 'a', value: 1 });
    bridge.emit({ type: 'thing:done', requestId: 'b', value: 2 });
    bridge.emit({ type: 'thing:done', requestId: 'nobody', value: 3 });
    bridge.emit({ type: 'other' });
    expect(one).toEqual([1]);
    expect(two).toEqual([2]);
  });

  it('are heard through one listener on the bridge however many requests are waiting, and none once they have all been answered', () => {
    const bridge = bridgeOf();
    expect(bridge.listeners.size).toBe(0);
    const stopA = onReply<Ev>(bridge, 'a', () => {});
    const stopB = onReply<Ev>(bridge, 'b', () => {});
    expect(bridge.listeners.size).toBe(1);
    stopA();
    expect(bridge.listeners.size).toBe(1);
    stopB();
    expect(bridge.listeners.size).toBe(0);
    // Stopping twice, or after another asker took the id, lets go of nothing that is not its own.
    const again = onReply<Ev>(bridge, 'a', () => {});
    stopA();
    expect(bridge.listeners.size).toBe(1);
    again();
    expect(bridge.listeners.size).toBe(0);
  });

  it('can be let go of from inside the answer', () => {
    const bridge = bridgeOf();
    const heard: number[] = [];
    const stop = onReply<Ev>(bridge, 'a', (ev) => { heard.push(ev.value); stop(); });
    bridge.emit({ type: 'thing:done', requestId: 'a', value: 1 });
    bridge.emit({ type: 'thing:done', requestId: 'a', value: 2 });
    expect(heard).toEqual([1]);
    expect(bridge.listeners.size).toBe(0);
  });
});

describe('what a harness offers', () => {
  it('is asked for once the answer is being listened for, and heard until the caller stops', () => {
    const bridge = bridgeOf();
    const heard: boolean[] = [];
    const original = bridge.send.bind(bridge);
    let listeningWhenAsked = 0;
    bridge.send = (command: unknown) => { listeningWhenAsked = bridge.listeners.size; original(command); };
    const stop = onCapabilities<Ev, unknown, 'thing:capabilities'>(bridge, { type: 'thing:describe' }, 'thing:capabilities', (c) => heard.push(c.enabled));
    expect(listeningWhenAsked).toBe(1);
    expect(bridge.sent).toEqual([{ type: 'thing:describe' }]);
    bridge.emit({ type: 'thing:capabilities', capabilities: { enabled: true } });
    bridge.emit({ type: 'other' });
    stop();
    bridge.emit({ type: 'thing:capabilities', capabilities: { enabled: false } });
    expect(heard).toEqual([true]);
    expect(bridge.listeners.size).toBe(0);
  });
});
