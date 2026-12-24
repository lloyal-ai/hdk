/**
 * The live command group, on a fake speech service and a fake shell: what a harness says it can do, how a stream
 * is opened and closed, and what travels on a stream's own channel while the agent speaks.
 *
 * Everything the view could observe, on the command wire or on a stream's channel, and everything the engine
 * does, lands on one timeline, so a test can say what happened before what.
 */
import { describe, expect, it } from 'vitest';
import { sleep } from 'effection';
import type { Operation } from 'effection';
import { isLiveAddress } from '@lloyal-labs/binding';
import { TRACK, channelToView, has, session, shown } from './harness';
import type { Session } from './harness';

describe('what a harness says it can do live', () => {
  it('offers nothing where no shell can hand it a channel, or where nothing is bound that a stream would carry', async () => {
    const describe = (s: Session): Operation<void> => s.group.handlers['live:describe']!({ type: 'live:describe' }) as Operation<void>;
    expect(await session({ shell: false }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
    expect(await session({ speech: false }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
    expect(await session({ speech: false, options: { perception: {} } }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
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
  it('says nothing of its track before it first speaks', async () => {
    const lines = await session({}, function* (s) {
      s.hand(yield* s.open());
      yield* sleep(5);
    });
    expect(lines.slice(1)).toEqual([]);
  });

  it('announces its track before its first samples, then says where on the track the utterance sat', async () => {
    const lines = await session({ speech: { hello: [3, 2] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello' });
      yield* s.until(has('"spoken"'));
    });
    expect(lines.slice(1)).toEqual([
      TRACK,
      'engine starts "hello"',
      'audio agent 0+3',
      'audio agent 3+2',
      'engine lets go of "hello"',
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":5,"text":"hello"}',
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
      'audio agent 0+2',
      'engine lets go of "one"',
      'audio agent 2+12000',
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":12002,"text":"one"}',
      'engine starts "two"',
      'audio agent 12002+4',
      'engine lets go of "two"',
      '{"type":"spoken","requestId":"say-2","track":"agent","startSample":12002,"endSample":12006,"text":"two"}',
    ]);
  });

  it('leaves no silence after an utterance that was cancelled', async () => {
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'long', pauseAfterMs: 500 });
      yield* s.until(has('audio agent 0+'));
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
      'audio agent 0+2',
      'engine lets go of "one"',
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":2,"text":"one"}',
      'engine starts "two"',
      'audio agent 2+4',
      'engine lets go of "two"',
      '{"type":"spoken","requestId":"say-2","track":"agent","startSample":2,"endSample":6,"text":"two"}',
    ]);
  });

  it('speaks as the participant a view names, on that participant\'s own track', async () => {
    const lines = await session({ speech: { hello: [2] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', participant: 'guide' });
      yield* s.until(has('"spoken"'));
    });
    expect(lines.slice(1)).toEqual([
      '{"type":"track","track":"guide","participant":"guide","sampleRate":24000}',
      'engine starts "hello"',
      'audio guide 0+2',
      'engine lets go of "hello"',
      '{"type":"spoken","requestId":"say-1","track":"guide","startSample":0,"endSample":2,"text":"hello"}',
    ]);
  });

  it('refuses to speak on a track of the view\'s own', async () => {
    const lines = await session({ speech: { hello: [2] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 });
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', participant: 'user' });
      yield* s.until(has('"error"'));
    });
    expect(lines).toContain('{"type":"error","requestId":"say-1","message":"\\"user\\" is a track of the view\'s, and nothing is spoken on it."}');
    expect(lines.some((line) => line.includes('engine starts'))).toBe(false);
  });

  it('ends a stream whose view announces a track under a name this app speaks as: its own voice, or one it has spoken as', async () => {
    const own = await session({ speech: { hello: [1] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'track', track: 'agent', participant: 'user', sampleRate: 16_000 });
      yield* s.until(has('"live:closed"'));
    });
    expect(own.find((line) => line.includes('"type":"closed"'))).toContain('"message":"\\"agent\\" is a track this app speaks on, and a view\'s track cannot take its name."');
    const spokenAs = await session({ speech: { hello: [1] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', participant: 'guide' });
      yield* s.until(has('"spoken"'));
      view.say({ type: 'track', track: 'guide', participant: 'user', sampleRate: 16_000 });
      yield* s.until(has('"live:closed"'));
    });
    expect(spokenAs.find((line) => line.includes('"type":"closed"'))).toContain('"message":"\\"guide\\" is a track this app speaks on, and a view\'s track cannot take its name."');
  });

  it('stops the utterance being spoken on a cancel, and says so only once the engine has let go', async () => {
    const lines = await session({ speech: { long: 'endless', next: [1] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio agent 1+1'));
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
      `audio agent ${sent}+1`,
      'engine lets go of "next"',
      `{"type":"spoken","requestId":"say-2","track":"agent","startSample":${sent},"endSample":${sent + 1},"text":"next"}`,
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
      '{"type":"spoken","requestId":"say-1","track":"agent","startSample":0,"endSample":3,"text":"first"}',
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
    expect(lines.at(-1)).toBe('{"type":"spoken","requestId":"say-2","track":"agent","startSample":0,"endSample":2,"text":"fine"}');
  });

  it('refuses a voice from a view while capabilities say it takes none, and a second utterance under one request', async () => {
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', voice: { digest: `sha256:${'a'.repeat(64)}`, mediaType: 'audio/wav', size: 4 } });
      view.say({ type: 'speak', requestId: 'say-2', text: 'long' });
      view.say({ type: 'speak', requestId: 'say-2', text: 'again' });
      yield* s.until(has('audio agent 0+1'));
    });
    expect(lines).toContain('{"type":"error","requestId":"say-1","message":"This app speaks in its own voice."}');
    expect(lines).toContain('{"type":"error","requestId":"say-2","message":"That request is already being spoken."}');
    expect(lines.some((line) => line.includes('"hello"') || line.includes('"again"'))).toBe(false);
  });

  it('drops what is not a message a view may send: no request to answer, nothing to say, no such verb', async () => {
    const lines = await session({}, function* (s) {
      const view = s.hand(yield* s.open());
      for (const message of [null, 7, 'speak', { type: 'speak', text: 'no request' }, { type: 'speak', requestId: 'say-1', text: '   ' }, { type: 'speak', requestId: 'say-1' }, { type: 'speak', requestId: 'say-1', text: 'hi', participant: 'not a name' }, { type: 'shout', requestId: 'say-1' }, { type: 'cancel', requestId: 'never-asked' }, { type: 'end' }, { type: 'end', track: 'not a name' }, { type: 'played', track: 'agent' }, { type: 'played', track: 'agent', sample: -1 }]) {
        view.say(message);
      }
      yield* sleep(5);
    });
    expect(lines.slice(1)).toEqual([]);
  });
});

describe('a stream ending', () => {
  it('on live:close: the engine lets go and the channel closes, and only then is the stream said to be closed, with nothing kept', async () => {
    let stream = '';
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      stream = yield* s.open();
      const view = s.hand(stream);
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio agent 0+1'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
      expect(view.closed).toBe(true);
    });
    expect(lines.slice(-3).sort()).toEqual([
      'engine lets go of "long"',
      'the engine closes the channel',
      `{"type":"live:closed","stream":"${stream}","retained":[]}`,
    ].sort());
    expect(lines.at(-1)).toBe(`{"type":"live:closed","stream":"${stream}","retained":[]}`);
  });

  it('when the view goes away: what was being spoken is let go and the stream is said to be closed', async () => {
    let stream = '';
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      stream = yield* s.open();
      const view = s.hand(stream);
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio agent 0+1'));
      view.leave();
      yield* s.until(has('"live:closed"'));
    });
    expect(lines.indexOf('engine lets go of "long"')).toBeGreaterThan(-1);
    expect(lines.at(-1)).toBe(`{"type":"live:closed","stream":"${stream}","retained":[]}`);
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

  it('with the session, in the very turn its channel arrived: the channel is closed all the same', async () => {
    let view: ReturnType<typeof channelToView> | undefined;
    await session({}, function* (s) {
      // Handed over the moment the address is known, and the session ends before anything else gets a turn.
      view = s.hand(yield* s.open());
    });
    expect(view!.closed).toBe(true);
  });

  it('with the session: every open stream\'s channel is closed and the engine has let go', async () => {
    let view: ReturnType<typeof channelToView> | undefined;
    let timeline: unknown[] = [];
    const lines = await session({ speech: { long: 'endless' } }, function* (s) {
      timeline = s.timeline;
      view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio agent 0+1'));
    });
    expect(lines).not.toContain('engine lets go of "long"');
    expect(view!.closed).toBe(true);
    expect(shown(timeline)).toContain('engine lets go of "long"');
    // Nobody is left to tell: a session that has ended says nothing more on its wire.
    expect(shown(timeline).some((line) => line.includes('live:closed'))).toBe(false);
  });
});
