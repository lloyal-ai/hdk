/**
 * A harness that offers live streams, for a test to speak as: it answers what the live commands answer, and holds
 * the engine's end of every stream the page opens.
 */
import type { Bridge, EngineChannel, Frame, LiveCapabilities, LiveCommand, LiveEvent, LiveStreamCommand, LiveStreamEvent, WireStatus } from '@lloyal-labs/binding';

/** The engine's end of one stream: what the page said on it, and how the engine speaks or ends it. */
export interface HeldStream {
  address: string;
  said: LiveStreamCommand[];
  closed: boolean;
  say(event: LiveStreamEvent): void;
  end(): void;
}

/** `answer` is what it says it offers, or null to say nothing; `carries: false` is a placement with no channel
 *  for a stream; `refuses` answers every open with that sentence; `handsOver: 'when told'` holds each stream's
 *  channel until the test hands it over, or says why it cannot be had. */
export function liveHarness(opts: { answer: LiveCapabilities | null; carries?: boolean; refuses?: string; handsOver?: 'at once' | 'when told'; contentOrigin?: string | null }) {
  const events = new Set<(frame: Frame<LiveEvent>) => void>();
  const sent: LiveCommand[] = [];
  const streams: HeldStream[] = [];
  /** The channels asked for and not yet handed over, by the stream's address. */
  const asked = new Map<string, { handOver(): void; refuse(why: string): void }>();
  const push = (ev: LiveEvent): void => events.forEach((cb) => cb({ epoch: 1, seq: 1, ev }));
  const channelFor = (address: string): EngineChannel => {
    const hearing = new Set<(message: unknown) => void>();
    const closers = new Set<() => void>();
    const stream: HeldStream = {
      address,
      said: [],
      closed: false,
      say: (event) => hearing.forEach((cb) => cb(event)),
      end: () => { stream.closed = true; closers.forEach((cb) => cb()); },
    };
    streams.push(stream);
    return {
      send: (message) => { stream.said.push(message as LiveStreamCommand); },
      onMessage: (listener) => { hearing.add(listener); return () => { hearing.delete(listener); }; },
      onClose: (listener) => { closers.add(listener); return () => { closers.delete(listener); }; },
      close: () => stream.end(),
    };
  };
  const bridge: Bridge<LiveEvent, LiveCommand, object> = {
    onEvent(cb) { events.add(cb); return () => { events.delete(cb); }; },
    onStatus(cb) { cb('connected' as WireStatus); return () => {}; },
    send(command) {
      sent.push(command);
      if (command.type === 'live:describe' && opts.answer) push({ type: 'live:capabilities', capabilities: opts.answer });
      if (command.type !== 'live:open') return;
      if (opts.refuses) push({ type: 'live:error', requestId: command.requestId, message: opts.refuses });
      else push({ type: 'live:opened', requestId: command.requestId, stream: `live://s${sent.filter((c) => c.type === 'live:open').length}` });
    },
    requestSnapshot: async () => ({ state: {}, epoch: 1, seq: 0 }),
    ...(opts.contentOrigin !== undefined ? { contentOrigin: () => opts.contentOrigin! } : {}),
    ...(opts.carries === false ? {} : {
      live: (address: string) => (opts.handsOver !== 'when told' ? Promise.resolve(channelFor(address)) : new Promise<EngineChannel>((resolve, reject) => {
        asked.set(address, { handOver: () => resolve(channelFor(address)), refuse: (why) => reject(new Error(why)) });
      })),
    }),
  };
  /** Hand over a stream's channel, or say why it cannot be had. */
  const channels = {
    handOver: (address: string) => asked.get(address)!.handOver(),
    refuse: (address: string, why: string) => asked.get(address)!.refuse(why),
  };
  return { bridge, sent, streams, push, channels, listening: () => events.size };
}
