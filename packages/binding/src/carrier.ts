/**
 * A channel over whatever carries its messages.
 *
 * Every channel in the framework has the same lifetime, whatever moves its messages: a process's link to its
 * shell, a message port, a socket. Once it closes, what is sent is dropped, every `onClose` listener has run
 * once, and nothing more is heard. A consumer therefore cannot outlive the wire it is answering on, and a far
 * end that quits cannot crash the end that was still talking to it.
 *
 * That lifetime is stated here and nowhere else. A carrier says only how its own kind posts, listens and learns
 * that the far end has gone; the channel over it is this.
 *
 * It imports nothing but the channel's shape, so a page, a preload and an engine all hold the same rule.
 */
import type { EngineChannel } from './channel';

/** What moves a channel's messages, as far as a channel needs to know one. */
export interface Carrier {
  /** Post one message. A throw means the far end has gone. */
  post(message: unknown): void;
  /** Deliver what arrives from now on. Returns the detach. A carrier that holds messages until it is started
   *  starts here, so nothing arrives before somebody is listening. */
  listen(listener: (message: unknown) => void): () => void;
  /** Call `gone` when the far end goes away. Returns the detach. */
  onGone(gone: () => void): () => void;
  /** Close the carrier itself. Present where this channel is all that uses it; absent where other handles share
   *  it, which closing one handle must leave open. */
  close?(): void;
}

/** One handle on a channel over `carrier`. */
export function channelOver(carrier: Carrier): EngineChannel {
  let closed = false;
  const closers = new Set<() => void>();
  const detachers = new Set<() => void>();

  const close = (): void => {
    if (closed) return;
    closed = true;
    for (const detach of [...detachers]) detach();
    detachers.clear();
    carrier.close?.();
    for (const listener of [...closers]) listener();
    closers.clear();
  };

  // A carrier that has already gone says so before it has handed back its detach.
  const unwatch = carrier.onGone(close);
  if (closed) unwatch();
  else detachers.add(unwatch);

  return {
    send(message: unknown): void {
      if (closed) return;
      try {
        carrier.post(message);
      } catch {
        close(); // the far end went mid-flight
      }
    },
    onMessage(listener: (message: unknown) => void): () => void {
      if (closed) return () => {};
      const detach = carrier.listen((message) => {
        if (!closed) listener(message);
      });
      detachers.add(detach);
      return () => {
        detachers.delete(detach);
        detach();
      };
    },
    onClose(listener: () => void): () => void {
      if (closed) {
        listener();
        return () => {};
      }
      closers.add(listener);
      return () => closers.delete(listener);
    },
    close,
  };
}

/** How a channel's messages are written for a carrier that cannot carry them as they are. */
export interface Framing {
  /** The frame for a message. A throw is the sender's error, and is never taken for the far end going. */
  encode(message: unknown): unknown;
  /** The message a frame holds, or `undefined` for a frame that holds none, which is dropped. */
  decode(frame: unknown): unknown;
}

/** A channel whose messages cross `over` framed. */
export function framedChannel(over: EngineChannel, framing: Framing): EngineChannel {
  return {
    ...over,
    send: (message: unknown): void => over.send(framing.encode(message)),
    onMessage: (listener) =>
      over.onMessage((frame) => {
        const message = framing.decode(frame);
        if (message !== undefined) listener(message);
      }),
  };
}

/** A carrier that is one channel's alone: closing the channel closes it, with the `close` its holder gives. */
export const owned = (carrier: Carrier, close: () => void): Carrier => ({ ...carrier, close });

/**
 * A carrier that keeps what arrives until it is first listened to, then hands it over in order. For a kind that
 * delivers whether or not anybody is listening, as a socket does, so its channel loses nothing between being made
 * and being heard. A port needs none of this: it holds its own.
 *
 * It keeps from the moment it is made until the first listener, or until its channel closes unheard, whichever
 * comes first.
 */
export function holding(carrier: Carrier): Carrier {
  let held: unknown[] | undefined = [];
  const stopKeeping = carrier.listen((message) => held?.push(message));
  /** What was kept, once: to its first listener, or to nobody when the channel closes first. */
  const release = (): unknown[] => {
    const waiting = held ?? [];
    if (held !== undefined) stopKeeping();
    held = undefined;
    return waiting;
  };
  return {
    ...carrier,
    listen(listener) {
      const detach = carrier.listen(listener);
      for (const message of release()) listener(message);
      return detach;
    },
    close() {
      release();
      carrier.close?.();
    },
  };
}
