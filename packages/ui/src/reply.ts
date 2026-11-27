/**
 * Hearing a harness answer.
 *
 * A view asks its harness for something under a request id, and what comes back names that id among everything
 * else on the bridge. However many requests are waiting on a bridge, one listener hears for all of them and hands
 * each answer to whoever asked: the rule that an event belongs to a request is stated here and nowhere else.
 *
 * What a harness offers is the other thing a view asks: it is asked for only once the answer is being listened
 * for, so it cannot be missed.
 *
 * Framework-free.
 *
 * @category UI
 */
import { perBridge } from './per-bridge.js';

/** The part of a bridge an asker needs to hear on. */
interface Heard<E> {
  onEvent(cb: (frame: { ev: E }) => void): () => void;
}

/** Who is waiting on a bridge, by the id they asked under. The bridge is listened to only while somebody is. */
const waitingOn = perBridge((bridge: Heard<{ type: string }>) => {
  const askers = new Map<string, (event: never) => void>();
  let deaf: (() => void) | undefined;
  return (requestId: string, heard: (event: never) => void): (() => void) => {
    askers.set(requestId, heard);
    deaf ??= bridge.onEvent(({ ev }) => {
      const id = (ev as { requestId?: unknown }).requestId;
      if (typeof id === 'string') askers.get(id)?.(ev as never);
    });
    return () => {
      if (askers.get(requestId) !== heard) return;
      askers.delete(requestId);
      if (askers.size > 0) return;
      deaf?.();
      deaf = undefined;
    };
  };
});

/** Hear every event that names `requestId`. Returns the detach, which the caller calls once it has its answer. */
export function onReply<E extends { type: string }>(
  bridge: Heard<E>,
  requestId: string,
  heard: (event: Extract<E, { requestId: string }>) => void,
): () => void {
  return waitingOn(bridge as Heard<{ type: string }>)(requestId, heard as (event: never) => void);
}

/** The events by which a harness says what it offers. */
type Offering<E> = Extract<E, { capabilities: unknown }>;

/**
 * Ask a harness what it offers of one kind, and hear each answer until the caller stops listening. A harness
 * answers again when what it offers changes, so this is a listening and not a single reply.
 */
export function onCapabilities<E extends { type: string }, C, K extends Offering<E>['type']>(
  bridge: Heard<E> & { send(command: C): void },
  ask: C,
  answer: K,
  heard: (capabilities: Extract<Offering<E>, { type: K }>['capabilities']) => void,
): () => void {
  const stop = bridge.onEvent(({ ev }) => {
    if (ev.type === answer) heard((ev as Extract<Offering<E>, { type: K }>).capabilities);
  });
  bridge.send(ask);
  return stop;
}
