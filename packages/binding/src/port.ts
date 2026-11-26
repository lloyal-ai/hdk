/**
 * A channel over a message port, as the engine holds one.
 *
 * A live stream's channel is a port pair: the shell hands the engine one port and the view the other. This is the
 * engine's end: the same four members as the channel to its shell, over the port that arrived for one stream.
 *
 * Nothing is framed. A port carries a typed array as itself, which is why samples travel here and not on the command
 * wire. The port is this channel's alone, so closing the channel closes the port, which is what tells the view's end
 * that the engine has finished with the stream.
 */
import { channelOver } from './carrier';
import type { EngineChannel } from './channel';

/** A message port, as a Node process holds one. Structural, so this package names no host. */
export interface ChannelPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (ev: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off?(event: 'message', listener: (ev: { data: unknown }) => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  start?(): void;
  close(): void;
}

/** The handle the engine holds on a port's channel. */
export function portChannel(port: ChannelPort): EngineChannel {
  return channelOver({
    post: (message) => port.postMessage(message),
    listen(listener) {
      const heard = (ev: { data: unknown }): void => listener(ev.data);
      port.on('message', heard);
      port.start?.();
      return () => void port.off?.('message', heard);
    },
    onGone(gone) {
      port.on('close', gone);
      return () => void port.off?.('close', gone);
    },
    close: () => port.close(),
  });
}
