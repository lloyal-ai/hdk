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
