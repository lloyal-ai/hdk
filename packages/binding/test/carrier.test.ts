/**
 * A channel's lifetime, stated once: whatever carries its messages, a channel that has closed drops what is sent,
 * says so once, and hears nothing more. Every channel in the framework is this over a carrier of its own, so the
 * rule is pinned here on a fake carrier and each carrier's test pins only what is its own.
 */
import { describe, it, expect } from 'vitest';
import { channelOver, holding, owned } from '../src/carrier';
import type { Carrier } from '../src/carrier';

/** A carrier the test drives: it records what is posted and lets the test speak as the far end. */
function fakeCarrier(opts: { shared?: boolean; gone?: boolean } = {}) {
  const posted: unknown[] = [];
  const hearing = new Set<(message: unknown) => void>();
  const watching = new Set<() => void>();
  let listens = 0;
  let closes = 0;
  let failing = false;
  const carrier: Carrier = {
    post(message) {
      if (failing) throw new Error('gone');
      posted.push(message);
    },
    listen(listener) {
      listens += 1;
      hearing.add(listener);
      return () => { hearing.delete(listener); };
    },
    onGone(gone) {
      if (opts.gone) gone();
      watching.add(gone);
      return () => { watching.delete(gone); };
    },
    ...(opts.shared ? {} : { close: () => { closes += 1; } }),
  };
  return {
    carrier,
    posted,
    arrive: (message: unknown) => { for (const listener of [...hearing]) listener(message); },
    goAway: () => { for (const gone of [...watching]) gone(); },
    failPosts: () => { failing = true; },
    get hearing() { return hearing.size; },
    get watching() { return watching.size; },
    get listens() { return listens; },
    get closes() { return closes; },
  };
}

describe('a channel over a carrier', () => {
  it('posts what is sent and delivers what arrives, as it is', () => {
    const far = fakeCarrier();
    const channel = channelOver(far.carrier);
    const heard: unknown[] = [];
    const off = channel.onMessage((m) => heard.push(m));

    const pcm = new Float32Array([0.25]);
    far.arrive({ type: 'audio', pcm });
    channel.send({ type: 'speak', text: 'hello' });

    expect(heard).toEqual([{ type: 'audio', pcm }]);
    expect((heard[0] as { pcm: unknown }).pcm).toBe(pcm);
    expect(far.posted).toEqual([{ type: 'speak', text: 'hello' }]);

    off();
    far.arrive({ type: 'audio', pcm });
    expect(heard).toHaveLength(1);
    expect(far.hearing).toBe(0);
  });

  it('asks the carrier to deliver only once somebody listens, so nothing arrives unheard', () => {
    const far = fakeCarrier();
    const channel = channelOver(far.carrier);
    expect(far.listens).toBe(0);

    channel.onMessage(() => {});

    expect(far.listens).toBe(1);
  });

  it('says once when the far end goes, and drops what is sent after that', () => {
    const far = fakeCarrier();
    const channel = channelOver(far.carrier);
    const heard: unknown[] = [];
    let closes = 0;
    channel.onMessage((m) => heard.push(m));
    channel.onClose(() => { closes += 1; });

    far.goAway();
    far.goAway();

    expect(closes).toBe(1);
    channel.send({ type: 'cancel' });
    expect(far.posted).toEqual([]);
    // It has stopped listening to the carrier, and to whether the far end is there.
    expect(far.hearing).toBe(0);
    expect(far.watching).toBe(0);
    // A listener that arrives after the end is told at once, and one for messages hears nothing.
    channel.onClose(() => { closes += 1; });
    expect(closes).toBe(2);
    channel.onMessage((m) => heard.push(m));
    expect(far.hearing).toBe(0);
  });

  it('takes a post that fails as the far end going', () => {
    const far = fakeCarrier();
    const channel = channelOver(far.carrier);
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    far.failPosts();
    expect(() => channel.send({ type: 'audio' })).not.toThrow();
    channel.send({ type: 'audio' });

    expect(closes).toBe(1);
    expect(far.watching).toBe(0);
  });

  it('closing it closes a carrier that is its own, once, and says so once', () => {
    const far = fakeCarrier();
    const channel = channelOver(far.carrier);
    let closes = 0;
    channel.onMessage(() => {});
    channel.onClose(() => { closes += 1; });

    channel.close();
    channel.close();

    expect(far.closes).toBe(1);
    expect(closes).toBe(1);
    expect(far.hearing).toBe(0);
    expect(far.watching).toBe(0);
  });

  it('closing one handle on a shared carrier leaves the carrier to the others', () => {
    const far = fakeCarrier({ shared: true });
    const first = channelOver(far.carrier);
    const second = channelOver(far.carrier);
    const heard: string[] = [];
    first.onMessage(() => heard.push('first'));
    second.onMessage(() => heard.push('second'));

    first.close();
    far.arrive({});
    first.send({ from: 'first' });
    second.send({ from: 'second' });

    expect(heard).toEqual(['second']);
    expect(far.posted).toEqual([{ from: 'second' }]);
  });

  it('is closed from the start over a carrier that has already gone', () => {
    const far = fakeCarrier({ gone: true });
    const channel = channelOver(far.carrier);
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    channel.send({ type: 'audio' });

    expect(closes).toBe(1);
    expect(far.posted).toEqual([]);
    expect(far.watching).toBe(0);
  });

  it('a close listener that was taken back is not told', () => {
    const far = fakeCarrier();
    const channel = channelOver(far.carrier);
    let closes = 0;
    const off = channel.onClose(() => { closes += 1; });

    off();
    far.goAway();

    expect(closes).toBe(0);
  });
});

describe('a carrier that holds what arrives', () => {
  it('keeps what arrives before anybody listens and hands it over, in order, to the first that does', () => {
    const far = fakeCarrier();
    const channel = channelOver(holding(far.carrier));

    far.arrive('first');
    far.arrive('second');
    const heard: unknown[] = [];
    channel.onMessage((m) => heard.push(m));
    far.arrive('third');

    expect(heard).toEqual(['first', 'second', 'third']);
    // What it kept went to the first listener alone; a later one hears only what arrives after it.
    const late: unknown[] = [];
    channel.onMessage((m) => late.push(m));
    far.arrive('fourth');
    expect(late).toEqual(['fourth']);
    expect(heard).toEqual(['first', 'second', 'third', 'fourth']);
  });

  it('posts, says the far end has gone and closes as the carrier it holds for', () => {
    const far = fakeCarrier();
    const channel = channelOver(holding(far.carrier));
    let closes = 0;
    channel.onClose(() => { closes += 1; });

    channel.send('out');
    far.goAway();

    expect(far.posted).toEqual(['out']);
    expect(closes).toBe(1);
    expect(far.closes).toBe(1);
  });

  it('stops keeping when its channel closes with nobody having listened', () => {
    const far = fakeCarrier();
    const channel = channelOver(holding(far.carrier));
    expect(far.hearing).toBe(1);

    channel.close();

    expect(far.hearing).toBe(0);
    expect(far.closes).toBe(1);
  });
});

describe('a carrier that is one channel\'s alone', () => {
  it('is closed with its channel, by the close its holder gives', () => {
    const far = fakeCarrier({ shared: true });
    let closes = 0;
    const channel = channelOver(owned(far.carrier, () => { closes += 1; }));

    channel.close();
    channel.close();

    expect(closes).toBe(1);
  });
});
