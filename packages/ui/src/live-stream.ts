/**
 * A page's live stream with its harness.
 *
 * A harness that offers live streams is asked what it offers once, when the first live control arrives. The
 * stream itself opens when it is first used, is shared by everything live on the page, and closes when the last
 * of them leaves. One that ends under the page is opened again the next time it is used.
 *
 * There is a store for each bridge, which `useLive` reads for a control and a live feature composes.
 *
 * @category UI
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { Bridge, EngineChannel, LiveCapabilities, LiveCommand, LiveEvent, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import { useAvailability, useHarness } from './provider.js';
import { cell, perBridge } from './per-bridge.js';
import { onCapabilities, onReply } from './reply.js';

export type LiveBridge = Bridge<LiveEvent, LiveCommand, object>;

/** The one live stream a page has over a bridge. */
export interface LiveStore {
  subscribe(listener: () => void): () => void;
  /** What the harness offers; null until it has answered. */
  capabilities(): LiveCapabilities | null;
  /** Something live is on the page. Returns what to call when it leaves; the last to leave closes the stream. */
  attach(): () => void;
  /** Send on the stream, opening it at first use. What is sent while it opens goes in the order it was sent. */
  send(command: LiveStreamCommand): void;
  /** Hear what the engine sends on the stream. Returns the detach. */
  onMessage(listener: (event: LiveStreamEvent) => void): () => void;
  /** Told when the stream ends under the page, and, with the reason, when it could not be opened. Returns the
   *  detach. */
  onEnded(listener: (why?: string) => void): () => void;
}

/** A stream this page opened: its address, and the view's end of its channel. */
interface Stream {
  address: string;
  channel: EngineChannel;
}

const sentence = (error: unknown): string => (error instanceof Error && error.message ? error.message : 'The live stream could not be opened.');

function liveOver(bridge: LiveBridge): LiveStore {
  const capabilities = cell<LiveCapabilities | null>(null);
  const hearers = new Set<(event: LiveStreamEvent) => void>();
  const enders = new Set<(why?: string) => void>();
  let attached = 0;
  let unsubscribe: (() => void) | undefined;
  let open: Stream | undefined;
  /** What was sent while the stream opens; undefined when none is opening. */
  let waiting: LiveStreamCommand[] | undefined;

  const close = (stream: Stream): void => {
    stream.channel.close();
    bridge.send({ type: 'live:close', stream: stream.address });
  };

  /** The stream is not there any more: whoever was using it is told, with why when it never opened. */
  const ended = (why?: string): void => {
    open = undefined;
    waiting = undefined;
    for (const ender of [...enders]) ender(why);
  };

  const held = (stream: Stream): void => {
    // Nobody is left to use it: the last user went while it was opening.
    if (waiting === undefined) return close(stream);
    const queued = waiting;
    waiting = undefined;
    open = stream;
    stream.channel.onMessage((message) => {
      for (const hearer of [...hearers]) hearer(message as LiveStreamEvent);
    });
    stream.channel.onClose(() => {
      if (open === stream) ended();
    });
    for (const command of queued) stream.channel.send(command);
  };

  const begin = (): void => {
    waiting = [];
    const requestId = crypto.randomUUID();
    const answered = onReply(bridge, requestId, (reply) => {
      answered();
      if (reply.type === 'live:error') return ended(reply.message);
      if (reply.type !== 'live:opened') return;
      if (!bridge.live) return ended('Nothing live can be carried here.');
      bridge.live(reply.stream).then((channel) => held({ address: reply.stream, channel }), (error: unknown) => ended(sentence(error)));
    });
    bridge.send({ type: 'live:open', requestId });
  };

  return {
    subscribe: capabilities.subscribe,
    capabilities: capabilities.get,
    attach() {
      attached += 1;
      if (attached === 1) {
        unsubscribe = onCapabilities(bridge, { type: 'live:describe' }, 'live:capabilities', capabilities.set);
      }
      return () => {
        attached -= 1;
        if (attached > 0) return;
        const stream = open;
        open = undefined;
        waiting = undefined;
        if (stream) close(stream);
        unsubscribe?.();
        unsubscribe = undefined;
        capabilities.set(null);
      };
    },
    send(command) {
      if (attached === 0) return;
      if (open) return open.channel.send(command);
      if (waiting === undefined) begin();
      waiting?.push(command);
    },
    onMessage(listener) {
      hearers.add(listener);
      return () => hearers.delete(listener);
    },
    onEnded(listener) {
      enders.add(listener);
      return () => enders.delete(listener);
    },
  };
}

/** One store for each bridge, so everything live on a page shares one stream. */
export const liveFor = perBridge(liveOver);

/** Whether a stream can be had over this bridge: the harness offers one and the placement can hand over its
 *  channel. Undefined until the harness has answered. */
export const carries = (capabilities: LiveCapabilities | null, bridge: Pick<LiveBridge, 'live'>): boolean | undefined =>
  capabilities === null ? undefined : capabilities.enabled && typeof bridge.live === 'function';

/** The page's live stream, for a live control. */
export interface Live {
  /** What the harness offers; null until it has answered. */
  capabilities: LiveCapabilities | null;
  /** Whether a stream can be had here; undefined until the harness has answered, so a control can keep its place
   *  from first paint and only switch on. */
  enabled?: boolean;
  /** A stream can be had, and the harness can be asked right now. */
  available: boolean;
  /** The stream itself: what a live feature sends on and hears from. */
  stream: LiveStore;
}

/** The page's live stream. A control that calls this is one of its users for as long as it is mounted. */
export function useLive(): Live {
  const { bridge } = useHarness<LiveEvent, LiveCommand>();
  const availability = useAvailability();
  const stream = liveFor(bridge);
  const capabilities = useSyncExternalStore(stream.subscribe, stream.capabilities, stream.capabilities);
  useEffect(() => (availability === 'ready' ? stream.attach() : undefined), [stream, availability]);
  const enabled = carries(capabilities, bridge);
  return { capabilities, enabled, available: enabled === true && availability === 'ready', stream };
}
