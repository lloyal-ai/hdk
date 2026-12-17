/**
 * A port carrier's listeners are its own: a port that only offers removeListener still lets go of both listeners.
 */
import { describe, expect, it } from 'vitest';
import { portCarrier } from '../src/port';
import type { ListenedPort, PortMessage } from '../src/port';

class RemoveListenerOnlyPort implements ListenedPort {
  readonly listeners = new Map<string, Set<unknown>>();

  postMessage(): void {}

  on(event: 'message', listener: (ev: PortMessage) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'message' | 'close', listener: ((ev: PortMessage) => void) | (() => void)): unknown {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return undefined;
  }

  removeListener(event: 'message', listener: (ev: PortMessage) => void): unknown;
  removeListener(event: 'close', listener: () => void): unknown;
  removeListener(event: 'message' | 'close', listener: ((ev: PortMessage) => void) | (() => void)): unknown {
    this.listeners.get(event)?.delete(listener);
    return undefined;
  }
}

describe('portCarrier', () => {
  it('removes both message and close listeners on a removeListener-only port', () => {
    const port = new RemoveListenerOnlyPort();
    const carrier = portCarrier(port);

    const offMessage = carrier.listen(() => {});
    const offGone = carrier.onGone(() => {});
    expect(port.listeners.get('message')?.size).toBe(1);
    expect(port.listeners.get('close')?.size).toBe(1);

    offMessage();
    offGone();
    expect(port.listeners.get('message')?.size).toBe(0);
    expect(port.listeners.get('close')?.size).toBe(0);
  });
});
