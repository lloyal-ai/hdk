/**
 * The live command group, on a fake speech service and a fake shell: what a harness says it can do, how a stream
 * is opened and closed, and what travels on a stream's own channel while the agent speaks.
 *
 * Everything the view could observe, on the command wire or on a stream's channel, and everything the engine
 * does, lands on one timeline, so a test can say what happened before what.
 */
import { describe, expect, it } from 'vitest';
import { ensure, resource, run, sleep } from 'effection';
import type { Operation, Subscription } from 'effection';
import { isLiveAddress } from '@lloyal-labs/binding';
import type { EngineChannel, LiveCommand } from '@lloyal-labs/binding';
import type { LiveChannels } from '@lloyal-labs/binding/node';
import { LiveChannelsCtx, Services } from '@lloyal-labs/rig';
import type { CommandGroup, Speech } from '@lloyal-labs/rig';
import { useLiveCommands } from '../src/commands';

type Plan = readonly number[] | 'endless' | Error;

/** A speech service that makes the chunks a text is scripted to, one per turn of the event loop, and records when
 *  it is handed an utterance and when it has let go of it. Letting go takes a turn, as a native call does. */
function fakeSpeech(timeline: unknown[], script: Record<string, Plan> = {}): Speech {
  return {
    sampleRate: 24_000,
    speak: (text) => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
      timeline.push(`engine starts "${text}"`);
      yield* ensure(function* () {
        yield* sleep(0);
        timeline.push(`engine lets go of "${text}"`);
      });
      const plan = script[text] ?? [2];
      let made = 0;
      let samples = 0;
      yield* provide({
        *next() {
          yield* sleep(0);
          if (plan instanceof Error) throw plan;
          if (plan !== 'endless' && made === plan.length) return { done: true, value: { samples } };
          const size = plan === 'endless' ? 1 : plan[made]!;
          made += 1;
          samples += size;
          return { done: false, value: new Float32Array(size).fill(made) };
        },
      });
    }),
  };
}

/** The engine's end of one stream's channel, as the shell hands it over; the test speaks as the view. */
function channelToView(timeline: unknown[]) {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const gone = (): void => {
    if (closed) return;
    closed = true;
    for (const closer of [...closers]) closer();
  };
  const channel: EngineChannel = {
    send(message) { if (!closed) timeline.push(message); },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) {
      if (closed) { listener(); return () => {}; }
      closers.add(listener);
      return () => closers.delete(listener);
    },
    close() { timeline.push('the engine closes the channel'); gone(); },
  };
  return {
    channel,
    say: (message: unknown): void => { for (const listener of [...listeners]) listener(message); },
    leave: gone,
    get closed() { return closed; },
  };
}

interface Session {
  timeline: unknown[];
  group: CommandGroup<LiveCommand>;
  /** The shell handing the engine a channel for an address. */
  hand(stream: string): ReturnType<typeof channelToView>;
  /** Open a stream and answer its address. */
  open(requestId?: string): Operation<string>;
  /** Wait until the timeline shows something. */
  until(seen: (shown: string[]) => boolean): Operation<void>;
}

/** The timeline as lines a test can read: samples as where they sit on their track and how many there are. */
function shown(timeline: unknown[]): string[] {
  return timeline.map((entry) => {
    if (typeof entry === 'string') return entry;
    const event = entry as { type: string; startSample?: number; pcm?: Float32Array };
    return event.type === 'audio' ? `audio ${event.startSample}+${event.pcm!.length}` : JSON.stringify(entry);
  });
}

/** One session of a harness with the live group in it, answering what had happened when its body returned: the
 *  session ending is a further event, read off `timeline` by the test that is about it. `shell: false` is a
 *  process no shell can hand a port. */
async function session(setup: { speech?: Plan | Record<string, Plan> | false; shell?: boolean }, body: (s: Session) => Operation<void>): Promise<string[]> {
  const timeline: unknown[] = [];
  let lines: string[] = [];
  let listener: ((stream: string, channel: EngineChannel) => void) | undefined;
  const channels: LiveChannels = { onChannel(l) { listener = l; return () => { listener = undefined; }; } };
  await run(function* () {
    if (setup.speech !== false) yield* Services.set({ speech: fakeSpeech(timeline, (setup.speech ?? {}) as Record<string, Plan>) });
    // The boot says where this session's stream channels arrive; a placement that can carry none says nothing.
    if (setup.shell !== false) yield* LiveChannelsCtx.set(channels);
    const group = yield* useLiveCommands({
      wire: { *send(event) { timeline.push(event); } },
    });
    yield* body({
      timeline,
      group,
      hand(stream) {
        const view = channelToView(timeline);
        listener?.(stream, view.channel);
        return view;
      },
      *open(requestId = 'open-1') {
        yield* group.handlers['live:open']!({ type: 'live:open', requestId });
        const opened = timeline.find((e): e is { type: 'live:opened'; requestId: string; stream: string } =>
          typeof e === 'object' && e !== null && (e as { type?: unknown }).type === 'live:opened' && (e as { requestId?: unknown }).requestId === requestId);
        if (!opened) throw new Error(`no live:opened for ${requestId}`);
        return opened.stream;
      },
      *until(seen) {
        for (let turns = 0; turns < 500; turns += 1) {
          if (seen(shown(timeline))) return;
          yield* sleep(1);
        }
        throw new Error(`never seen; the timeline was:\n${shown(timeline).join('\n')}`);
      },
    });
    lines = shown(timeline);
  });
  return lines;
}

const has = (needle: string) => (lines: string[]): boolean => lines.some((line) => line.includes(needle));
const TRACK = '{"type":"track","track":"agent","participant":"agent","sampleRate":24000}';

describe('what a harness says it can do live', () => {
  it('offers nothing where no shell can hand it a channel, or where nothing is bound that a stream would carry', async () => {
    const describe = (s: Session): Operation<void> => s.group.handlers['live:describe']!({ type: 'live:describe' }) as Operation<void>;
    expect(await session({ shell: false }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
    expect(await session({ speech: false }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
  });

  it('names the speech it has, and says a view may neither ask for a stream to be kept nor bring a voice', async () => {
    const lines = await session({}, (s) => s.group.handlers['live:describe']!({ type: 'live:describe' }) as Operation<void>);
    expect(lines).toEqual([
      '{"type":"live:capabilities","capabilities":{"enabled":true,"retain":false,"speech":{"model":"Speech","sampleRate":24000,"voice":false}}}',
    ]);
  });
});

describe('opening a stream', () => {
  it('answers each open with an address of its own', async () => {
    let first = '';
    let second = '';
    await session({}, function* (s) {
      first = yield* s.open('open-1');
      second = yield* s.open('open-2');
    });
    expect(isLiveAddress(first) && isLiveAddress(second)).toBe(true);
    expect(first).not.toBe(second);
  });

  it('refuses where nothing live is offered, and refuses to keep a stream while capabilities say it keeps none', async () => {
    const open = (retain?: boolean) => (s: Session): Operation<void> =>
      s.group.handlers['live:open']!({ type: 'live:open', requestId: 'open-1', ...(retain ? { retain } : {}) }) as Operation<void>;
    expect(await session({ shell: false }, open())).toEqual(['{"type":"live:error","requestId":"open-1","message":"Nothing live is available here."}']);
    expect(await session({}, open(true))).toEqual(['{"type":"live:error","requestId":"open-1","message":"This app does not keep live streams."}']);
  });

  it('closes a channel handed over for an address nobody opened, and a second one for a stream that has its channel', async () => {
    await session({}, function* (s) {
      expect(s.hand('live://nobody-opened-this').closed).toBe(true);
      const stream = yield* s.open();
      expect(s.hand(stream).closed).toBe(false);
      expect(s.hand(stream).closed).toBe(true);
    });
  });
});

describe('the agent speaking on a stream', () => {
  it('announces its track before its first samples, then says where on the track the utterance sat', async () => {
    const lines = await session({ speech: { hello: [3, 2] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello' });
      yield* s.until(has('"spoken"'));
    });
    expect(lines.slice(1)).toEqual([
      TRACK,
      'engine starts "hello"',
      'audio 0+3',
      'audio 3+2',
      'engine lets go of "hello"',
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":5}',
    ]);
  });

  it('leaves the silence it is asked for after an utterance, as samples on the same count', async () => {
    const lines = await session({ speech: { one: [2], two: [4] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'one', pauseAfterMs: 500 });
      view.say({ type: 'speak', requestId: 'say-2', text: 'two' });
      yield* s.until(has('"requestId":"say-2","track"'));
    });
    // Half a second at 24,000 samples a second: the pause is part of the utterance's place on the track.
    expect(lines.slice(2)).toEqual([
      'engine starts "one"',
      'audio 0+2',
      'engine lets go of "one"',
      'audio 2+12000',
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":12002}',
      'engine starts "two"',
      'audio 12002+4',
      'engine lets go of "two"',
      '{"type":"spoken","requestId":"say-2","track":"agent","startSample":12002,"endSample":12006}',
    ]);
  });

  it('leaves no silence after an utterance that was cancelled', async () => {
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'long', pauseAfterMs: 500 });
      yield* s.until(has('audio 0+'));
      view.say({ type: 'cancel', requestId: 'say-1' });
      yield* s.until(has('"cancelled"'));
    });
    expect(lines.some((line) => line.endsWith('+12000'))).toBe(false);
  });

  it('speaks what it is asked in the order asked, one utterance at a time, on one count of samples', async () => {
    const lines = await session({ speech: { one: [2], two: [4] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'one' });
      view.say({ type: 'speak', requestId: 'say-2', text: 'two' });
      yield* s.until(has('"requestId":"say-2","track"'));
    });
    expect(lines.slice(2)).toEqual([
      'engine starts "one"',
      'audio 0+2',
      'engine lets go of "one"',
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":2}',
      'engine starts "two"',
      'audio 2+4',
      'engine lets go of "two"',
      '{"type":"spoken","requestId":"say-2","track":"agent","startSample":2,"endSample":6}',
    ]);
  });

  it('stops the utterance being spoken on a cancel, and says so only once the engine has let go', async () => {
    const lines = await session({ speech: { long: 'endless', next: [1] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio 1+1'));
      view.say({ type: 'cancel', requestId: 'say-1' });
      yield* s.until(has('"cancelled"'));
      view.say({ type: 'speak', requestId: 'say-2', text: 'next' });
      yield* s.until(has('"spoken"'));
    });
    const let_go = lines.indexOf('engine lets go of "long"');
    const cancelled = lines.indexOf('{"type":"cancelled","requestId":"say-1"}');
    expect(let_go).toBeGreaterThan(-1);
    expect(cancelled).toBeGreaterThan(let_go);
    // The track goes on from the samples that were sent, not from where the utterance would have ended.
    const sent = lines.slice(0, cancelled).filter((line) => line.startsWith('audio ')).length;
    expect(lines.slice(cancelled + 1)).toEqual([
      'engine starts "next"',
      `audio ${sent}+1`,
      'engine lets go of "next"',
      `{"type":"spoken","requestId":"say-2","track":"agent","startSample":${sent},"endSample":${sent + 1}}`,
    ]);
  });

  it('never hands the engine an utterance cancelled while it waited its turn', async () => {
    const lines = await session({ speech: { first: [1, 1, 1], waiting: [9] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'first' });
      view.say({ type: 'speak', requestId: 'say-2', text: 'waiting' });
      view.say({ type: 'cancel', requestId: 'say-2' });
      yield* s.until(has('"cancelled"'));
    });
    expect(lines.some((line) => line.includes('"waiting"'))).toBe(false);
    expect(lines.slice(-2)).toEqual([
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":3}',
      '{"type":"cancelled","requestId":"say-2"}',
    ]);
  });

  it('says which utterance failed and speaks the next', async () => {
    const lines = await session({ speech: { broken: new Error('the engine refused'), fine: [2] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'broken' });
      view.say({ type: 'speak', requestId: 'say-2', text: 'fine' });
      yield* s.until(has('"spoken"'));
    });
    expect(lines).toContain('{"type":"error","requestId":"say-1","message":"the engine refused"}');
    expect(lines.at(-1)).toBe('{"type":"spoken","requestId":"say-2","track":"agent","startSample":0,"endSample":2}');
  });

  it('refuses a voice from a view while capabilities say it takes none, and a second utterance under one request', async () => {
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', voice: { digest: `sha256:${'a'.repeat(64)}`, mediaType: 'audio/wav', size: 4 } });
      view.say({ type: 'speak', requestId: 'say-2', text: 'long' });
      view.say({ type: 'speak', requestId: 'say-2', text: 'again' });
      yield* s.until(has('audio 0+1'));
    });
    expect(lines).toContain('{"type":"error","requestId":"say-1","message":"This app speaks in its own voice."}');
    expect(lines).toContain('{"type":"error","requestId":"say-2","message":"That request is already being spoken."}');
    expect(lines.some((line) => line.includes('"hello"') || line.includes('"again"'))).toBe(false);
  });

  it('drops what is not a message a view may send: no request to answer, nothing to say, no such verb', async () => {
    const lines = await session({}, function* (s) {
      const view = s.hand(yield* s.open());
      for (const message of [null, 7, 'speak', { type: 'speak', text: 'no request' }, { type: 'speak', requestId: 'say-1', text: '   ' }, { type: 'speak', requestId: 'say-1' }, { type: 'shout', requestId: 'say-1' }, { type: 'cancel', requestId: 'never-asked' }]) {
        view.say(message);
      }
      yield* sleep(5);
    });
    expect(lines.slice(1)).toEqual([TRACK]);
  });
});

describe('a stream ending', () => {
  it('on live:close: the engine lets go and the channel closes, and only then is the stream said to be closed, with nothing kept', async () => {
    let stream = '';
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      stream = yield* s.open();
      const view = s.hand(stream);
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio 0+1'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
      expect(view.closed).toBe(true);
    });
    expect(lines.slice(-3).sort()).toEqual([
      'engine lets go of "long"',
      'the engine closes the channel',
      `{"type":"live:closed","stream":"${stream}"}`,
    ].sort());
    expect(lines.at(-1)).toBe(`{"type":"live:closed","stream":"${stream}"}`);
  });

  it('when the view goes away: what was being spoken is let go and the stream is said to be closed', async () => {
    let stream = '';
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      stream = yield* s.open();
      const view = s.hand(stream);
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio 0+1'));
      view.leave();
      yield* s.until(has('"live:closed"'));
    });
    expect(lines.indexOf('engine lets go of "long"')).toBeGreaterThan(-1);
    expect(lines.at(-1)).toBe(`{"type":"live:closed","stream":"${stream}"}`);
  });

  it('before its channel ever arrived: it closes, and a channel that arrives afterwards is closed', async () => {
    await session({}, function* (s) {
      const stream = yield* s.open();
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      // Even one that arrives while the stream is still ending: nobody would serve it.
      expect(s.hand(stream).closed).toBe(true);
      yield* s.until(has('"live:closed"'));
      expect(s.hand(stream).closed).toBe(true);
    });
  });

  it('ignores a close for a stream that is not open', async () => {
    const lines = await session({}, function* (s) {
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream: 'live://nobody-opened-this' });
      yield* sleep(5);
    });
    expect(lines).toEqual([]);
  });

  it('with the session: every open stream\'s channel is closed and the engine has let go', async () => {
    let view: ReturnType<typeof channelToView> | undefined;
    let timeline: unknown[] = [];
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      timeline = s.timeline;
      view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio 0+1'));
    });
    expect(lines).not.toContain('engine lets go of "long"');
    expect(view!.closed).toBe(true);
    expect(shown(timeline)).toContain('engine lets go of "long"');
    // Nobody is left to tell: a session that has ended says nothing more on its wire.
    expect(shown(timeline).some((line) => line.includes('live:closed'))).toBe(false);
  });
});
