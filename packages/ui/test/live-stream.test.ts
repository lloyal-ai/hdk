/**
 * A page's live stream with its harness: asked about once, opened when it is first used, shared by everything
 * live on the page, and closed when the last of them leaves.
 */
import { describe, expect, it } from 'vitest';
import type { Bridge, EngineChannel, Frame, LiveCapabilities, LiveCommand, LiveEvent, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import { carries, liveFor } from '../src/live-stream';

const OFFERS: LiveCapabilities = { enabled: true, retain: false, speech: { model: 'Speech', sampleRate: 24_000, voice: false } };
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A harness the test speaks as. `refuses` answers every open with a refusal. */
function harness(opts: { answer?: LiveCapabilities | null; carries?: boolean; refuses?: string } = {}) {
  const events = new Set<(frame: Frame<LiveEvent>) => void>();
  const sent: LiveCommand[] = [];
  const streams: { address: string; said: LiveStreamCommand[]; closed: boolean; say(event: LiveStreamEvent): void; end(): void }[] = [];
  const push = (ev: LiveEvent): void => events.forEach((cb) => cb({ epoch: 1, seq: 1, ev }));
  const channelFor = (address: string): EngineChannel => {
    const hearing = new Set<(message: unknown) => void>();
    const closers = new Set<() => void>();
    const stream = {
      address, said: [] as LiveStreamCommand[], closed: false,
      say: (event: LiveStreamEvent) => hearing.forEach((cb) => cb(event)),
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
  const answer = opts.answer === undefined ? OFFERS : opts.answer;
  const bridge: Bridge<LiveEvent, LiveCommand, object> = {
    onEvent(cb) { events.add(cb); return () => { events.delete(cb); }; },
    send(command) {
      sent.push(command);
      if (command.type === 'live:describe' && answer) push({ type: 'live:capabilities', capabilities: answer });
      if (command.type !== 'live:open') return;
      if (opts.refuses) push({ type: 'live:error', requestId: command.requestId, message: opts.refuses });
      else push({ type: 'live:opened', requestId: command.requestId, stream: `live://s${sent.filter((c) => c.type === 'live:open').length}` });
    },
    requestSnapshot: async () => ({ state: {}, epoch: 1, seq: 0 }),
    ...(opts.carries === false ? {} : { live: async (address: string) => channelFor(address) }),
  };
  return { bridge, sent, streams, listening: () => events.size };
}

const speak = (text: string): LiveStreamCommand => ({ type: 'speak', requestId: `r-${text}`, text });

describe('a page\'s live stream', () => {
  it('is one for a bridge, whoever asks for it', () => {
    const { bridge } = harness();
    expect(liveFor(bridge)).toBe(liveFor(bridge));
  });

  it('asks what the harness offers when the first user arrives, and says when it has heard', () => {
    const { bridge, sent } = harness();
    const live = liveFor(bridge);
    let told = 0;
    live.subscribe(() => { told += 1; });
    expect(live.capabilities()).toBeNull();

    const leave = live.attach();
    const leaveToo = live.attach();

    expect(sent).toEqual([{ type: 'live:describe' }]);
    expect(live.capabilities()).toEqual(OFFERS);
    expect(told).toBe(1);
    leave(); leaveToo();
  });

  it('can be carried where the harness offers one and the placement\'s bridge can hand over its channel', () => {
    expect(carries(null, harness().bridge)).toBeUndefined();
    expect(carries(OFFERS, harness().bridge)).toBe(true);
    expect(carries({ enabled: false }, harness().bridge)).toBe(false);
    expect(carries(OFFERS, harness({ carries: false }).bridge)).toBe(false);
  });

  it('opens when it is first used, once, and sends what was asked meanwhile in the order asked', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveFor(bridge);
    const leave = live.attach();
    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(0);

    live.send(speak('one'));
    live.send(speak('two'));
    await turn();
    live.send(speak('three'));

    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(1);
    expect(streams).toHaveLength(1);
    expect(streams[0]!.said.map((c) => (c as { text: string }).text)).toEqual(['one', 'two', 'three']);
    leave();
  });

  it('delivers what the engine sends on it to everyone listening', async () => {
    const { bridge, streams } = harness();
    const live = liveFor(bridge);
    const leave = live.attach();
    const heard: LiveStreamEvent[] = [];
    const off = live.onMessage((event) => heard.push(event));
    live.send(speak('one'));
    await turn();

    streams[0]!.say({ type: 'cancelled', requestId: 'r-one' });
    off();
    streams[0]!.say({ type: 'cancelled', requestId: 'r-two' });

    expect(heard).toEqual([{ type: 'cancelled', requestId: 'r-one' }]);
    leave();
  });

  it('says when the stream ends under the page, and opens another the next time it is used', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveFor(bridge);
    const leave = live.attach();
    const ends: (string | undefined)[] = [];
    live.onEnded((why) => ends.push(why));
    live.send(speak('one'));
    await turn();

    streams[0]!.end();
    live.send(speak('two'));
    await turn();

    expect(ends).toEqual([undefined]);
    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(2);
    expect(streams[1]!.said.map((c) => (c as { text: string }).text)).toEqual(['two']);
    leave();
  });

  it('says why when the harness refuses the stream, and drops what was waiting for it', async () => {
    const { bridge, streams } = harness({ refuses: 'Nothing live is available here.' });
    const live = liveFor(bridge);
    const leave = live.attach();
    const ends: (string | undefined)[] = [];
    live.onEnded((why) => ends.push(why));

    live.send(speak('one'));
    await turn();

    expect(ends).toEqual(['Nothing live is available here.']);
    expect(streams).toHaveLength(0);
    leave();
  });

  it('closes the stream and stops listening when the last user leaves, and not before', async () => {
    const { bridge, sent, streams, listening } = harness();
    const live = liveFor(bridge);
    const first = live.attach();
    const second = live.attach();
    live.send(speak('one'));
    await turn();

    first();
    expect(streams[0]!.closed).toBe(false);
    second();

    expect(streams[0]!.closed).toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'live:close', stream: 'live://s1' });
    expect(listening()).toBe(0);
    expect(live.capabilities()).toBeNull();
  });

  it('closes a stream that finishes opening after the last user has left', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveFor(bridge);
    const leave = live.attach();
    live.send(speak('one'));

    leave();
    await turn();

    expect(streams[0]!.closed).toBe(true);
    expect(streams[0]!.said).toEqual([]);
    expect(sent.at(-1)).toEqual({ type: 'live:close', stream: 'live://s1' });
  });

  it('sends nothing for nobody: a command with no user on the page opens no stream', async () => {
    const { bridge, sent } = harness();
    liveFor(bridge).send(speak('one'));
    await turn();
    expect(sent).toEqual([]);
  });
});
