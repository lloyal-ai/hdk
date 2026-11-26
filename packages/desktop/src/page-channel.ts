/**
 * The page's end of a live stream's channel, over the DOM port the shell handed the preload.
 *
 * A port cannot cross the context bridge, so it stays in the preload and the page is handed this: the four members
 * of an `EngineChannel`, as plain functions. Nothing is framed, because a port carries a typed array as itself.
 *
 * The engine holds the other end of the same pair over a Node port. The two differ only in how a port is listened
 * to, which is all that is said here.
 *
 * Transport-free: the preload hands in the port, a test hands in a fake.
 *
 * @category Desktop
 */
import { channelOver } from '@lloyal-labs/binding';
import type { EngineChannel } from '@lloyal-labs/binding';

/** A DOM message port, as far as this reads one. */
export interface PagePort {
  postMessage(message: unknown): void;
  addEventListener(event: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(event: 'close', listener: () => void): void;
  removeEventListener(event: 'message', listener: (ev: { data: unknown }) => void): void;
  removeEventListener(event: 'close', listener: () => void): void;
  start(): void;
  close(): void;
}

/** The handle a view holds on a stream's channel. Closing it closes the port, which is what tells the engine the
 *  view has gone. */
export function pageChannel(port: PagePort): EngineChannel {
  return channelOver({
    post: (message) => port.postMessage(message),
    listen(listener) {
      const heard = (ev: { data: unknown }): void => listener(ev.data);
      port.addEventListener('message', heard);
      port.start();
      return () => port.removeEventListener('message', heard);
    },
    onGone(gone) {
      port.addEventListener('close', gone);
      return () => port.removeEventListener('close', gone);
    },
    close: () => port.close(),
  });
}
