/**
 * Live streams, as a view holds them.
 *
 * A harness that offers live streams is asked what it offers once for a bridge, when the first live control
 * arrives. A stream is something a view holds: it opens when it is first used, is shared by everything that uses
 * that hold of it, and closes when the last of them leaves. One that ends under its users is opened again the
 * next time it is used. Each opening answers only for itself: one the view stopped waiting for, because its last
 * user left while it opened, is closed when it arrives, and nothing of it reaches a stream opened after it. A
 * stream the engine opened and the view cannot hold is closed on the engine. Reading aloud and listening are
 * things done on a stream, each on one of its own.
 *
 * @category UI
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { Bridge, EngineChannel, LiveCapabilities, LiveCommand, LiveEvent, LiveStreamCommand, LiveStreamEvent, LiveTrack, LiveViewEvent, LiveViewReport, LiveWrite } from '@lloyal-labs/binding';
import { useAvailability, useHarness } from './provider.js';
import { cell, perBridge, whileUsed } from './per-bridge.js';
import { onCapabilities, onReply } from './reply.js';
import { sentenceOf } from './sentence.js';

export type LiveBridge = Bridge<LiveEvent, LiveCommand, object>;

/** What a user of a stream does with each thing the engine sends on it, by kind, and with the stream ending under
 *  it: `ended` is told why when the stream could not be opened, or when the engine closed it and said why, which is
 *  how the engine's last word, `closed`, reaches a user. */
export type LiveHandlers = { [K in Exclude<LiveStreamEvent['type'], 'closed'>]?: (event: Extract<LiveStreamEvent, { type: K }>) => void } & {
  ended?(why?: string): void;
};

/** A live stream a view holds. */
export interface LiveStreamHandle {
  /** Its address, while it is open. */
  address(): string | undefined;
  /** Use the stream, for as long as the leave this answers is not called: the handlers hear what the engine sends
   *  on it. The last user to leave closes it. */
  use(handlers: LiveHandlers): () => void;
  /** Send on the stream, opening it at first use. What is sent while it opens goes in the order it was sent. */
  send(command: LiveStreamCommand): void;
  /** Begin opening the stream now, before anything is sent on it. */
  open(): void;
  /** Report something that happened on the view's side, stamped with the view's wall clock and, where given, its
   *  audio device's clock. Reports observe an existing stream and never open one. */
  report(event: LiveViewEvent, audioTime?: number): void;
  /** Send a piece of one of the view's own tracks. The track is announced on the stream before the first thing sent
   *  on it, and each piece is placed after the last; on another stream it starts again from its first sample. */
  sound(track: Omit<LiveTrack, 'type'>, pcm: Float32Array): void;
  /** Say something in writing on one of the view's own tracks, with roots in the content store handed over with it:
   *  heard there as if it had been said. The track is announced first where nothing has been sent on it. */
  write(track: Omit<LiveTrack, 'type'>, text: string, attachments?: LiveWrite['attachments']): void;
  /** End one of the view's own tracks: nothing more of it is sent, and the engine says the track's end back once it
   *  has said everything it heard on it. Answers whether there was a track to end: one never sent on this stream
   *  has none. */
  end(track: string): boolean;
  /** A track on the stream as it is, by name, with whose it is and its rate: the view's own from when it announces
   *  them, the engine's from when the engine does. Nothing is on a stream that has ended. */
  track(name: string): LiveTrack | undefined;
}

/** A stream this view opened: its address, and the view's end of its channel. */
interface Stream {
  address: string;
  channel: EngineChannel;
}

/** A stream being opened, and what was sent while it opens. */
interface Opening {
  readonly queued: (LiveStreamCommand | LiveViewReport)[];
}

/** A stream of the view's own over a bridge. `retain` asks for it to be kept when it closes, which a harness that
 *  keeps none refuses. */
export function liveStream(bridge: LiveBridge, { retain = false }: { retain?: boolean } = {}): LiveStreamHandle {
  const users = new Set<LiveHandlers>();
  let open: Stream | undefined;
  /** The opening the view waits for; undefined when it waits for none. */
  let opening: Opening | undefined;
  /** The view's own tracks on the stream as it is, from when each is announced: how many samples of each have been
   *  sent. */
  const sounded = new Map<string, number>();
  /** Every track on the stream as it is, by either end, by name. */
  const roster = new Map<string, LiveTrack>();

  const close = (stream: Stream): void => {
    stream.channel.close();
    bridge.send({ type: 'live:close', stream: stream.address });
  };

  /** The stream the view had is no longer its stream. */
  const letGo = (): void => {
    open = undefined;
    opening = undefined;
    sounded.clear();
    roster.clear();
  };

  /** The stream is not there any more: whoever was using it is told, with why when it never opened. */
  const ended = (why?: string): void => {
    letGo();
    for (const user of [...users]) user.ended?.(why);
  };

  const held = (mine: Opening, stream: Stream): void => {
    // The view stopped waiting for it: the last user went while it was opening, and whatever opened since is not it.
    if (opening !== mine) return close(stream);
    opening = undefined;
    open = stream;
    /** Why the engine closed the stream, once it has said. */
    let why: string | undefined;
    stream.channel.onMessage((message) => {
      const event = message as LiveStreamEvent;
      if (event.type === 'closed') {
        why = event.message;
        return;
      }
      if (event.type === 'track') roster.set(event.track, event);
      for (const user of [...users]) (user[event.type] as ((event: LiveStreamEvent) => void) | undefined)?.(event);
    });
    stream.channel.onClose(() => {
      if (open === stream) ended(why);
    });
    for (const command of mine.queued) stream.channel.send(command);
  };

  const begin = (): Opening => {
    const mine: Opening = { queued: [] };
    opening = mine;
    /** What becomes of this opening is said to the stream's users only while the view still waits for it. */
    const unless = (why: string): void => { if (opening === mine) ended(why); };
    const requestId = crypto.randomUUID();
    const answered = onReply(bridge, requestId, (reply) => {
      answered();
      if (reply.type === 'live:error') return unless(reply.message);
      if (reply.type !== 'live:opened') return;
      const address = reply.stream;
      /** The engine opened it and the view will not hold it: it is closed there. */
      const closeThere = (): void => bridge.send({ type: 'live:close', stream: address });
      if (opening !== mine) return closeThere();
      if (!bridge.live) {
        closeThere();
        return ended('Nothing live can be carried here.');
      }
      bridge.live(address).then((channel) => held(mine, { address, channel }), (error: unknown) => {
        closeThere();
        unless(sentenceOf(error, 'The live stream could not be opened.'));
      });
    });
    bridge.send({ type: 'live:open', requestId, ...(retain ? { retain } : {}) });
    return mine;
  };

  /** Send to the open channel, or queue on the opening one; false when neither exists. */
  const deliver = (message: LiveStreamCommand | LiveViewReport): boolean => {
    if (open) { open.channel.send(message); return true; }
    if (opening) { opening.queued.push(message); return true; }
    return false;
  };

  const send = (command: LiveStreamCommand): void => {
    if (users.size === 0) return;
    if (!deliver(command)) (opening ?? begin()).queued.push(command);
  };

  /** One of the view's own tracks is announced on the stream before the first thing sent on it. Answers where its
   *  next sample goes. */
  const announced = (track: Omit<LiveTrack, 'type'>): number => {
    const next = sounded.get(track.track);
    if (next !== undefined) return next;
    const announcement: LiveTrack = { type: 'track', ...track };
    roster.set(track.track, announcement);
    sounded.set(track.track, 0);
    send(announcement);
    return 0;
  };

  const present = whileUsed(() => () => {
    const stream = open;
    letGo();
    if (stream) close(stream);
  });

  return {
    address: () => open?.address,
    use(handlers) {
      users.add(handlers);
      const leave = present();
      return () => {
        users.delete(handlers);
        leave();
      };
    },
    send,
    open() {
      if (users.size === 0 || open || opening) return;
      begin();
    },
    report(event, audioTime) {
      deliver({ type: 'view', at: performance.timeOrigin + performance.now(), ...(audioTime !== undefined ? { audioTime } : {}), ...event } as LiveViewReport);
    },
    sound(track, pcm) {
      if (users.size === 0) return;
      const startSample = announced(track);
      send({ type: 'audio', track: track.track, startSample, pcm });
      sounded.set(track.track, startSample + pcm.length);
    },
    write(track, text, attachments) {
      if (users.size === 0) return;
      announced(track);
      send({ type: 'write', track: track.track, text, ...(attachments ? { attachments } : {}) });
    },
    end(track) {
      if (users.size === 0 || !sounded.has(track)) return false;
      sounded.delete(track);
      send({ type: 'end', track });
      return true;
    },
    track: (name) => roster.get(name),
  };
}

/** What a harness offers live over a bridge: asked once, while any live control is there to want it. */
const offerFor = perBridge((bridge: LiveBridge) => {
  const capabilities = cell<LiveCapabilities | null>(null);
  const wanted = whileUsed(() => {
    const unsubscribe = onCapabilities(bridge, { type: 'live:describe' }, 'live:capabilities', capabilities.set);
    return () => {
      unsubscribe();
      capabilities.set(null);
    };
  });
  return { subscribe: capabilities.subscribe, capabilities: capabilities.get, wanted };
});

/** Whether a stream can be had over this bridge: the harness offers one and the placement can hand over its
 *  channel. Undefined until the harness has answered. */
export const carries = (capabilities: LiveCapabilities | null, bridge: Pick<LiveBridge, 'live'>): boolean | undefined =>
  capabilities === null ? undefined : capabilities.enabled && typeof bridge.live === 'function';

/** What a harness offers live, for a control. */
export interface Live {
  /** What the harness offers; null until it has answered. */
  capabilities: LiveCapabilities | null;
  /** Whether a stream can be had here; undefined until the harness has answered, so a control can keep its place
   *  from first paint and only switch on. */
  enabled?: boolean;
  /** A stream can be had, and the harness can be asked right now. */
  available: boolean;
}

/** What the harness offers live. A control that calls this is one of those the harness is asked for. */
export function useLive(): Live {
  const { bridge } = useHarness<LiveEvent, LiveCommand>();
  const availability = useAvailability();
  const offer = offerFor(bridge);
  const capabilities = useSyncExternalStore(offer.subscribe, offer.capabilities, offer.capabilities);
  useEffect(() => (availability === 'ready' ? offer.wanted() : undefined), [offer, availability]);
  const enabled = carries(capabilities, bridge);
  return { capabilities, enabled, available: enabled === true && availability === 'ready' };
}

/** The services a harness may carry on a stream, each a part of what it offers. */
type Offered = Omit<Extract<LiveCapabilities, { enabled: true }>, 'enabled' | 'retain'>;

/** What a view keeps of one thing done on a stream: its state, which every control doing it shares, and a control
 *  being there to do it. */
export interface LiveFeature<S> {
  subscribe(listener: () => void): () => void;
  state(): S;
  /** A control is in the view. Returns what to call when it leaves. */
  attach(): () => void;
}

/**
 * One thing done on a stream, for a control: what is kept of it, in step with the view, and whether it can be done
 * here. `service` is the platform service the harness must have bound for it, by the platform's own name;
 * `capability` is what the harness says of that service.
 */
export function useLiveFeature<F extends LiveFeature<unknown>, K extends keyof Offered>(featureFor: (bridge: LiveBridge) => F, service: K): {
  feature: F;
  state: ReturnType<F['state']>;
  capability: Offered[K];
  /** Undefined until the harness has answered, so a control can keep its place from first paint and only switch on. */
  enabled?: boolean;
  available: boolean;
} {
  const { bridge } = useHarness();
  const live = useLive();
  const feature = featureFor(bridge as LiveBridge);
  const state = useSyncExternalStore(feature.subscribe, feature.state, feature.state) as ReturnType<F['state']>;
  useEffect(() => (live.available ? feature.attach() : undefined), [feature, live.available]);
  const capability = live.capabilities?.enabled ? live.capabilities[service] : undefined;
  const enabled = live.enabled === undefined ? undefined : live.enabled && capability !== undefined;
  return { feature, state, capability, enabled, available: enabled === true && live.available };
}
