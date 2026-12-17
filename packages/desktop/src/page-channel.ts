/**
 * The page's end of a live stream's channel: how the shell is asked for one, and the channel over the DOM port it
 * hands the preload.
 *
 * A port cannot cross the context bridge, so it stays in the preload and the page is handed this: the four members
 * of an `EngineChannel`, as plain functions. Nothing is framed, because a port carries a typed array as itself.
 *
 * The engine holds the other end of the same pair over a Node port. The two differ only in how a port is listened
 * to, which is all that is said here.
 *
 * Transport-free: the preload hands in the shell and its ports, a test hands in fakes.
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

/** The shell, as far as a preload asks it for a stream's channel. */
export interface PortSource {
  /** Ask the shell to hand over a stream's channel. Answers whether the engine took its end. */
  request(stream: string): Promise<boolean>;
  /** Called with each port the shell posts, and the stream it is for. Returns the detach. */
  onPort(listener: (stream: string, port: PagePort) => void): () => void;
}

/**
 * How a view gets a stream's channel: the shell is asked, and the port it posts for that stream is held here.
 *
 * A stream has one channel. While one is being asked for or is open, a second request for the same stream is
 * refused, so two holders never share a port and no port arrives for nobody. A request the shell refuses, or
 * could not be asked, leaves nothing listening and the stream free to be asked for again.
 */
export function pageChannels(source: PortSource): (stream: string) => Promise<EngineChannel> {
  const taken = new Set<string>();
  return (stream) => {
    if (taken.has(stream)) return Promise.reject(new Error('this stream already has its channel'));
    taken.add(stream);
    return new Promise<EngineChannel>((resolve, reject) => {
      let held = false;
      const stop = source.onPort((address, port) => {
        if (address !== stream) return;
        stop();
        held = true;
        const channel = pageChannel(port);
        channel.onClose(() => taken.delete(stream));
        resolve(channel);
      });
      const refuse = (error: unknown): void => {
        if (held) return;
        stop();
        taken.delete(stream);
        reject(error);
      };
      source.request(stream).then((handed) => {
        if (!handed) refuse(new Error('the engine has no channel for this stream'));
      }, refuse);
    });
  };
}
