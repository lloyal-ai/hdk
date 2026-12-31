/**
 * The stream's trace: one scope per stream, the view's messages and the engine's, the utterances and hushes, and the
 * listener's speech edges, readings and weighings.
 */
import { describe, expect, it } from 'vitest';
import { sleep, spawn } from 'effection';
import { CapturingTrace, has, listeningTranscriber, fakeTurns, quiet, session, spoken } from './harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 };

describe('the stream trace', () => {
  it('opens one stream scope and records every message both ways, by count for audio, with a refused message kept', async () => {
    const trace = new CapturingTrace();
    let stream = '';
    await session({ speech: { hello: [2] }, trace }, function* (s) {
      stream = yield* s.open();
      const view = s.hand(stream);
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array([0.5]) });
      view.say({ type: 'played', track: 'agent', sample: 0 });
      view.say({ type: 'shout' });
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello' });
      yield* s.until(has('"spoken"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });

    const scope = trace.ofType('scope:open').find((e) => e.name === 'live:stream');
    expect(scope?.meta).toEqual({ stream });
    const close = trace.ofType('scope:close').find((e) => e.parentTraceId === scope!.traceId);
    expect(close).toBeDefined();
    for (const event of trace.events.filter((e) => e.type.startsWith('stream:'))) {
      expect(event.parentTraceId, event.type).toBe(scope!.traceId);
    }

    expect(trace.ofType('stream:opened')).toEqual([expect.objectContaining({ requestId: 'open-1', retained: false })]);
    expect(trace.ofType('stream:connected')).toHaveLength(1);
    const received = trace.ofType('stream:received').map((e) => e.message);
    expect(received).toContainEqual({ type: 'audio', track: 'user', startSample: 0, samples: 1 });
    expect(received).toContainEqual({ type: 'played', track: 'agent', sample: 0 });
    expect(received).toContainEqual({ type: 'shout' });
    expect(trace.ofType('stream:received').find((e) => (e.message as { type?: string }).type === 'shout')?.valid).toBe(false);
    expect(JSON.stringify(trace.ofType('stream:received').map((e) => e.message))).not.toContain('pcm');

    const sent = trace.ofType('stream:sent').map((e) => e.message);
    expect(sent).toContainEqual({ type: 'audio', track: 'agent', startSample: 0, samples: 2 });
    expect(sent).toContainEqual(expect.objectContaining({ type: 'spoken', requestId: 'say-1' }));
    expect(JSON.stringify(sent)).not.toContain('pcm');

    expect(trace.ofType('stream:utterance').map((e) => [e.step, e.step === 'asked' ? e.text : e.step === 'refused' ? e.reason : e.step === 'firstAudioSent' ? e.startSample : e.step === 'ended' ? e.ending : e.by]))
      .toEqual([['asked', 'hello'], ['firstAudioSent', 0], ['ended', 'spoken']]);
    expect(trace.ofType('stream:closed')[0]).toMatchObject({ retained: [] });
    expect(trace.ofType('stream:closed')[0]?.reason).toBeUndefined();
  });

  it('records speech edges, empty readings, weighings, and hush around hushed', async () => {
    const trace = new CapturingTrace();
    const reads: unknown[] = [];
    await session({
      transcription: listeningTranscriber(reads, { reads: (start, end) => (end === 9600 ? '   ' : `words ${start}..${end}`) }),
      turns: fakeTurns(reads, [0.9, 0.9]),
      trace,
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      let at = 0;
      for (const pcm of [quiet(), quiet(), spoken(), spoken(), spoken(), spoken(), spoken(), quiet(), quiet(), quiet(), quiet(), quiet(), quiet(), quiet()]) {
        view.say({ type: 'audio', track: 'user', startSample: at, pcm });
        at += pcm.length;
        yield* sleep(1);
      }
      yield* s.until(has('"heard"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream: (s.timeline.find((e) => typeof e === 'object' && (e as { type?: string }).type === 'live:opened') as { stream: string }).stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(trace.ofType('stream:speech').map((e) => [e.edge, e.sample])).toEqual(expect.arrayContaining([['started', 3200], ['stopped', 11200]]));
    expect(trace.ofType('stream:reading').some((e) => e.for === 'hearing' && e.text === '')).toBe(true);
    expect(trace.ofType('stream:reading').some((e) => e.for === 'stop')).toBe(true);
    expect(trace.ofType('stream:weighed').length).toBeGreaterThan(0);
    expect(trace.ofType('stream:weighed')[0]).toMatchObject({ track: 'user', sample: 11200 });
  });

  it('records an utterance cancelled by the view with its cause', async () => {
    const trace = new CapturingTrace();
    await session({ speech: { long: 'endless' }, trace }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio agent 0+'));
      view.say({ type: 'cancel', requestId: 'say-1' });
      yield* s.until(has('"cancelled"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(trace.ofType('stream:utterance').map((e) => e.step)).toEqual(['asked', 'firstAudioSent', 'cancelAsked', 'ended']);
    expect(trace.ofType('stream:utterance').find((e) => e.step === 'cancelAsked')).toMatchObject({ by: 'view' });
    expect(trace.ofType('stream:utterance').at(-1)).toMatchObject({ step: 'ended', ending: 'cancelled' });
  });

  it('records a hush asked and done around hushed', async () => {
    const trace = new CapturingTrace();
    await session({ speech: { long: 'endless' }, trace, options: { *join(stream) {
      yield* spawn(function* () { yield* stream.speak('long'); });
      yield* sleep(5);
      yield* stream.hush();
    } } }, function* (s) {
      const stream = yield* s.open();
      s.hand(stream);
      yield* s.until(has('"hushed"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    const events = trace.events.filter((e) => e.type === 'stream:hush' || e.type === 'stream:sent').map((e) => e.type === 'stream:hush' ? (e.step === 'asked' ? `asked:${e.utterances}` : 'done') : (e.message as { type?: string }).type);
    expect(events).toEqual(expect.arrayContaining(['asked:1', 'done', 'hushed']));
    expect(events.indexOf('asked:1')).toBeLessThan(events.indexOf('hushed'));
    expect(events.indexOf('hushed')).toBeLessThan(events.indexOf('done'));
  });

  it('records a refused speak with its reason before sending the wire error', async () => {
    const trace = new CapturingTrace();
    await session({ speech: { long: 'endless' }, trace }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say({ type: 'speak', requestId: 'say-1', text: 'long' });
      yield* s.until(has('audio agent 0+'));
      view.say({ type: 'speak', requestId: 'say-1', text: 'dup' });
      yield* s.until(has('"error"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    const refused = trace.ofType('stream:utterance').filter((e) => e.step === 'refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ requestId: 'say-1', participant: 'agent', step: 'refused' });
    expect(refused[0]!.reason.length).toBeGreaterThan(0);
    const refusedIdx = trace.events.indexOf(refused[0]!);
    expect(trace.events[refusedIdx + 1]).toMatchObject({ type: 'stream:sent', message: { type: 'error', requestId: 'say-1', message: refused[0]!.reason } });
  });

  it('carries a harness correlation id through every step of its utterance', async () => {
    const trace = new CapturingTrace();
    let said: unknown;
    await session({ speech: { hello: [2] }, trace, options: { *join(stream) {
      said = yield* stream.speak('hello', { correlationId: 'proactive-7' });
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(() => said !== undefined);
    });
    expect(said).toMatchObject({ type: 'spoken', text: 'hello' });
    const steps = trace.ofType('stream:utterance').filter((e) => e.participant === 'agent');
    expect(steps.map((e) => e.step)).toEqual(['asked', 'firstAudioSent', 'ended']);
    for (const step of steps) expect(step.correlationId).toBe('proactive-7');
  });
});
