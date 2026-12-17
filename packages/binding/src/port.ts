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
import { channelOver, owned } from './carrier';
import type { Carrier } from './carrier';
import type { EngineChannel } from './channel';

/** What a port hands a listener: the message, and any ports that were transferred with it. */
export interface PortMessage {
  data: unknown;
  ports?: readonly unknown[];
}

/** A message port, as a Node process listens to one. Structural, so this package names no host. */
export interface ListenedPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (ev: PortMessage) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off?(event: 'message', listener: (ev: PortMessage) => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'message', listener: (ev: PortMessage) => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
  start?(): void;
}

/** A port that is one channel's alone, so it can be closed with it. */
export interface ChannelPort extends ListenedPort {
  close(): void;
}

/** Detach one listener from a port, whichever of `off` and `removeListener` it offers. */
export function detachPort(port: ListenedPort, event: 'message', listener: (ev: PortMessage) => void): void;
export function detachPort(port: ListenedPort, event: 'close', listener: () => void): void;
export function detachPort(port: ListenedPort, event: 'message' | 'close', listener: ((ev: PortMessage) => void) | (() => void)): void {
  const detach = (port.off ?? port.removeListener) as ((event: 'message' | 'close', listener: unknown) => unknown) | undefined;
  detach?.call(port, event, listener);
}

/**
 * How a Node port carries: a listener is handed `{ data }`, the port holds what arrives until it is started, and its
 * own `close` says the far end has gone. It does not close the port, which a holder may share.
 */
export function portCarrier(port: ListenedPort): Carrier {
  return {
    post: (message) => port.postMessage(message),
    listen(listener) {
      const heard = (ev: { data: unknown }): void => listener(ev.data);
      port.on('message', heard);
      port.start?.();
      return () => detachPort(port, 'message', heard);
    },
    onGone(gone) {
      port.on('close', gone);
      return () => detachPort(port, 'close', gone);
    },
  };
}

/** The handle the engine holds on a port's channel. */
export function portChannel(port: ChannelPort): EngineChannel {
  return channelOver(owned(portCarrier(port), () => port.close()));
}
