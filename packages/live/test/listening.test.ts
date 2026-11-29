/**
 * A stream that listens: the view's own track reaches every listener bound to it, and what a listener finds reaches
 * the view and the harness. The transcriber is the first listener; how often it is read and how long a pause ends
 * what was being said are this package's to decide, counted in the track's own samples.
 */
import { describe, expect, it } from 'vitest';
import { each, sleep, withResolvers } from 'effection';
import type { Operation } from 'effection';
import type { LiveHeard, LiveHearing } from '@lloyal-labs/binding';
import type { Listener } from '../src/listening';
import type { LiveFact } from '../src/stream';
import { fakeTurns, has, listeningTranscriber, quiet, session, spoken } from './harness';
import type { Session } from './harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 };

/** Hand a stream a track's sound a tenth of a second at a time, letting the engine act on each piece. */
function* say(view: ReturnType<Session['hand']>, pieces: readonly Float32Array[], from = 0): Operation<number> {
  let at = from;
  for (const pcm of pieces) {
    view.say({ type: 'audio', track: 'user', startSample: at, pcm });
    at += pcm.length;
    yield* sleep(1);
  }
  return at;
}
const times = (n: number, piece: () => Float32Array): Float32Array[] => Array.from({ length: n }, piece);
/** What listening put on the timeline: when it started, each reading, and each thing said to the view about it. */
const listened = (lines: string[]): string[] => lines.filter((line) => /^listening|^reads |"hearing"|"heard"/.test(line));
const fact = (type: string, id: string, endSample: number, text: string, startSample = 3200, ended?: number): string =>
  JSON.stringify({ type, id, track: 'user', startSample, endSample, text, language: 'en', ...(ended !== undefined ? { ended } : {}) });

describe('what a harness says it can hear', () => {
  const describe = (s: Session): Operation<void> => s.group.handlers['live:describe']!({ type: 'live:describe' }) as Operation<void>;

  it('names the transcription it listens with beside the speech it has, each only where it is bound', async () => {
    const timeline: unknown[] = [];
    expect(await session({ transcription: listeningTranscriber(timeline) }, describe)).toEqual([
      '{"type":"live:capabilities","capabilities":{"enabled":true,"retain":false,"speech":{"model":"Speech","sampleRate":24000,"voice":false},"transcription":{"model":"Transcription","sampleRate":16000,"bias":"decode"}}}',
    ]);
    expect(await session({ speech: false, transcription: listeningTranscriber(timeline) }, describe)).toEqual([
      '{"type":"live:capabilities","capabilities":{"enabled":true,"retain":false,"transcription":{"model":"Transcription","sampleRate":16000,"bias":"decode"}}}',
    ]);
  });

  it('says nothing of a transcriber that reads recordings and does not listen', async () => {
    const { live: _none, ...recordings } = listeningTranscriber([]);
    expect(await session({ speech: false, transcription: recordings }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
  });
});

describe('hearing what is said on a stream', () => {
  it('says what is being said every 0.4 s of speech, and what was said once it has been quiet for 0.6 s', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(9, spoken), ...times(8, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(reads).toEqual(['listening', 'reads 3200..9600', 'reads 3200..16000', 'reads 3200..17600']);
    expect(listened(lines)).toEqual([
      fact('hearing', 'user-1', 9600, 'words 3200..9600'),
      fact('hearing', 'user-1', 16000, 'words 3200..16000'),
      fact('heard', 'user-1', 17600, 'words 3200..17600'),
    ]);
  });

  it('reads what was said where speech stops, so it is said the moment the quiet has lasted, and is not read again', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Half a second of speech and two tenths of quiet: the quiet has not lasted yet.
      const at = yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(2, quiet)]);
      yield* s.until(() => reads.includes('reads 3200..11200'));
      expect(listened(s.timeline.map((event) => JSON.stringify(event))).filter((line) => line.includes('"heard"'))).toEqual([]);
      yield* say(view, times(6, quiet), at);
      yield* s.until(has('"heard"'));
    });
    // One reading of the whole of it, made at the stop.
    expect(reads.filter((line) => line === 'reads 3200..11200')).toHaveLength(1);
    expect(listened(lines).at(-1)).toBe(fact('heard', 'user-1', 11200, 'words 3200..11200'));
  });

  it('does not say a reading made at a stop when speech goes on: what was said is read again where it next stops', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Speech, three tenths of quiet, speech again, then quiet for good.
      yield* say(view, [...times(2, quiet), ...times(3, spoken), ...times(3, quiet), ...times(3, spoken), ...times(8, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(reads).toContain('reads 3200..8000');
    expect(reads).toContain('reads 3200..17600');
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([fact('heard', 'user-1', 17600, 'words 3200..17600')]);
  });

  it('keeps one piece across a pause shorter than that, and starts another after a longer one', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      const at = yield* say(view, [...times(2, quiet), ...times(3, spoken), ...times(3, quiet), ...times(3, spoken), ...times(7, quiet)]);
      yield* s.until(has('"heard"'));
      yield* say(view, [...times(3, spoken), ...times(7, quiet)], at);
      yield* s.until((shown) => shown.filter((line) => line.includes('"heard"')).length === 2);
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([
      // The second stretch of speech stopped at 17,600: the pause inside it did not end the piece.
      fact('heard', 'user-1', 17600, 'words 3200..17600'),
      fact('heard', 'user-2', 33600, 'words 28800..33600', 28800),
    ]);
  });

  it('keeps one piece across a short pause however late the speech after it is said to have started', async () => {
    // An engine that says a start 0.4 s after where it places it, as one that notices speech a little late does.
    const lines = await session({ transcription: listeningTranscriber([], { lead: 6400 }) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Speech, half a second of quiet, speech again: the second start is said 0.9 s after the first stop.
      yield* say(view, [...times(2, quiet), ...times(3, spoken), ...times(5, quiet), ...times(3, spoken), ...times(20, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([fact('heard', 'user-1', 20800, 'words 3200..20800')]);
  });

  it('starts another piece when speech starts again long after one stopped, even when both are learned of at once', async () => {
    const ready = withResolvers<void>();
    // The first reading takes its time, so the stop and the start after it are both waiting when it is done.
    const reads = (start: number, end: number) => (end === 9600 ? (function* () { yield* ready.operation; return `words ${start}..${end}`; })() : `words ${start}..${end}`);
    const lines = await session({ transcription: listeningTranscriber([], { reads }) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      const at = yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(10, quiet), ...times(5, spoken)]);
      ready.resolve();
      yield* say(view, times(8, quiet), at);
      yield* s.until((shown) => shown.filter((line) => line.includes('"heard"')).length === 2);
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([
      fact('heard', 'user-1', 11200, 'words 3200..11200'),
      fact('heard', 'user-2', 35200, 'words 27200..35200', 27200),
    ]);
  });

  it('reads under the harness\'s transcription policy: its bias, and its own spelling of what is being said and what was said', async () => {
    const reads: unknown[] = [];
    const lines = await session({
      transcription: listeningTranscriber(reads, { reads: (start, end) => `loyal ${end - start}` }),
      options: {
        bias: () => ({ terms: ['lloyal'], strength: 'hint' }),
        transcript: function* (heard) { return { ...heard, text: heard.text.replace('loyal', 'Lloyal') }; },
      },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(reads[0]).toBe('listening for lloyal');
    expect(listened(lines)).toEqual([
      fact('hearing', 'user-1', 9600, 'Lloyal 6400'),
      fact('heard', 'user-1', 11200, 'Lloyal 8000'),
    ]);
  });

  it('says nothing of a stretch with no words in it', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads, { reads: () => '  ' }) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      yield* s.until(() => reads.includes('reads 3200..11200'));
      yield* sleep(5);
    });
    expect(listened(lines)).toEqual([]);
  });

  it('gives the same sound to every listener on the track, and what each finds to the view and to the harness', async () => {
    const got: number[] = [];
    const counting: Listener = {
      sampleRate: 16_000,
      *listen(track, sound, found) {
        for (const samples of yield* each(sound)) {
          got.push(samples.length);
          if (got.length === 3) yield* found({ type: 'heard', id: 'count-1', track, startSample: 0, endSample: 4800, text: 'three pieces of sound' });
          yield* each.next();
        }
      },
    };
    const facts: LiveFact[] = [];
    const lines = await session({
      transcription: listeningTranscriber([]),
      options: {
        listeners: [counting],
        *join(stream) {
          for (const fact of yield* each(stream.facts)) {
            facts.push(fact);
            yield* each.next();
          }
        },
      },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      yield* s.until(has('"user-1"'));
      yield* s.until(() => facts.some((found) => found.type === 'heard' && (found as LiveHeard).id === 'user-1'));
    });
    expect(got).toEqual(Array.from({ length: 14 }, () => 1600));
    expect(lines).toContain('{"type":"heard","id":"count-1","track":"user","startSample":0,"endSample":4800,"text":"three pieces of sound"}');
    expect(facts.filter((found) => found.type === 'hearing' || found.type === 'heard').map((found) => `${found.type} ${(found as LiveHeard).id}`)).toEqual(['heard count-1', 'hearing user-1', 'heard user-1']);
  });

  it('lets a listener take its time: it holds up neither the stream nor another listener, and misses none of the track', async () => {
    const got: number[] = [];
    const ready = withResolvers<void>();
    const slow: Listener = {
      sampleRate: 16_000,
      *listen(_track, sound) {
        for (const samples of yield* each(sound)) {
          yield* ready.operation;
          got.push(samples.length);
          yield* each.next();
        }
      },
    };
    const lines = await session({ transcription: listeningTranscriber([]), options: { listeners: [slow] } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      // The other listener has said what was said, and the slow one has yet to take its first piece of sound.
      yield* s.until(has('"heard"'));
      expect(got).toEqual([]);
      ready.resolve();
      yield* s.until(() => got.length === 14);
    });
    expect(got).toEqual(Array.from({ length: 14 }, () => 1600));
    expect(listened(lines).at(-1)).toBe(fact('heard', 'user-1', 11200, 'words 3200..11200'));
  });

  it('when the view ends its track: says what was being said, without waiting for a quiet, then that the track has ended', async () => {
    const reads: unknown[] = [];
    const record: string[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads), options: { *join(stream) {
      for (const found of yield* each(stream.facts)) {
        record.push(found.type === 'hearing' || found.type === 'heard' ? `${found.type} ${found.endSample}` : `${found.type} ${found.track}`);
        yield* each.next();
      }
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Still speaking when the track ends.
      yield* say(view, [...times(2, quiet), ...times(5, spoken)]);
      view.say({ type: 'end', track: 'user' });
      yield* s.until(has('"end"'));
    });
    // Over where the track ended, read once more, and said before the end is.
    expect(listened(lines).at(-1)).toBe(fact('heard', 'user-1', 11200, 'words 3200..11200'));
    expect(lines.at(-1)).toBe('{"type":"end","track":"user"}');
    expect(record).toEqual(['track user', 'hearing 9600', 'heard 11200', 'end user']);
  });

  it('when the view ends its track while what was said is waiting for its quiet: says it at once', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Two tenths of quiet after the words: the quiet that ends them has not lasted.
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(2, quiet)]);
      view.say({ type: 'end', track: 'user' });
      yield* s.until(has('"end"'));
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([fact('heard', 'user-1', 11200, 'words 3200..11200')]);
    expect(lines.at(-1)).toBe('{"type":"end","track":"user"}');
  });

  it('takes nothing more of a track the view has ended, says its end once, and ends none but the view\'s own', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      const at = yield* say(view, times(2, quiet));
      view.say({ type: 'end', track: 'agent' });
      view.say({ type: 'end', track: 'nobody' });
      view.say({ type: 'end', track: 'user' });
      view.say({ type: 'end', track: 'user' });
      yield* s.until(has('"end"'));
      yield* say(view, times(5, spoken), at);
      yield* sleep(5);
    });
    expect(lines.filter((line) => line.includes('"end"'))).toEqual(['{"type":"end","track":"user"}']);
    expect(listened(lines).filter((line) => line.includes('"hearing"') || line.includes('"heard"'))).toEqual([]);
    expect(lines.some((line) => line.includes('live:closed'))).toBe(false);
  });

  it('ends a stream whose view sends a track\'s sound out of place, since a position on the track would no longer be the view\'s', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      const at = yield* say(view, times(2, quiet));
      yield* say(view, [spoken()], at + 1600);
      yield* s.until(has('"live:closed"'));
    });
    expect(lines.find((line) => line.includes('live:closed'))).toContain('Sound on the track \\"user\\" arrived out of place: sample 4800, where 3200 was next.');
  });

  it('ends a stream whose view sends a track at a rate nothing here hears at, saying the rate it does', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ ...USER, sampleRate: 48_000 });
      yield* s.until(has('"live:closed"'));
    });
    expect(lines.find((line) => line.includes('live:closed'))).toMatch(/"message":"This app hears at 16000 samples a second\."/);
  });

  it('opens a stream where it can only listen, and answers a request to speak there with a refusal', async () => {
    const lines = await session({ speech: false, transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello' });
      yield* s.until(has('"error"'));
    });
    expect(lines.slice(1)).toEqual(['{"type":"error","requestId":"say-1","message":"This app does not speak."}']);
  });
});

describe('knowing when a turn is over, with a turn detector bound', () => {
  const asked = (lines: unknown[]): string[] => lines.filter((line): line is string => typeof line === 'string' && line.startsWith('asked'));
  const heardLines = (lines: string[]): string[] => lines.filter((line) => line.includes('"heard"'));
  const heardSoFar = (s: Session): string[] => heardLines(listened(s.timeline.map((event) => JSON.stringify(event))));

  it('asks about the turn when speech stops, and a turn that has ended is over at once', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [0.9]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Half a second of speech and a tenth of quiet: nothing more is waited for.
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(1, quiet)]);
      yield* s.until(has('"heard"'));
    });
    // The turn as it was heard: the quiet before its first word, the words, and the quiet it has fallen into.
    expect(asked(reads)).toEqual(['asked of 12800 samples, 8000 of them speech']);
    // What was said carries how sure the detector was that the turn had ended.
    expect(heardLines(listened(lines))).toEqual([fact('heard', 'user-1', 11200, 'words 3200..11200', 3200, 0.9)]);
  });

  it('keeps a turn that has not ended open across a long pause, and asks again about the whole of it', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [0.1, 0.9]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // Speech, a second and a half of quiet, speech again: one turn, said with a pause to think.
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(15, quiet), ...times(3, spoken), ...times(1, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(asked(reads)).toEqual([
      'asked of 12800 samples, 8000 of them speech',
      // The second asking hears the first words, the pause and the words after it.
      'asked of 41600 samples, 12800 of them speech',
    ]);
    // The answer it carries is the one given where the turn last stopped.
    expect(heardLines(listened(lines))).toEqual([fact('heard', 'user-1', 40000, 'words 3200..40000', 3200, 0.9)]);
  });

  it('takes a turn as ended only when the detector is sure of it, and ends one that has not once it has been quiet for 2 s', async () => {
    const reads: unknown[] = [];
    // More likely ended than not, and still not sure enough.
    const lines = await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [0.6]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      const at = yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(19, quiet)]);
      // 1.9 s of quiet: someone thinking is still thinking.
      yield* sleep(5);
      expect(heardSoFar(s)).toEqual([]);
      yield* say(view, times(2, quiet), at);
      yield* s.until(has('"heard"'));
    });
    // Ended by the long quiet, and said with the answer that kept it open.
    expect(heardLines(listened(lines))).toEqual([fact('heard', 'user-1', 11200, 'words 3200..11200', 3200, 0.6)]);
  });

  it('keeps a turn open when speech has started again by the time the detector says it had ended', async () => {
    const reads: unknown[] = [];
    const ready = withResolvers<void>();
    const slow = function* (): Operation<number> { yield* ready.operation; return 0.9; };
    const lines = await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [slow, 0.9]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      // The detector is still weighing the first words when more are said.
      const at = yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(2, quiet), ...times(3, spoken)]);
      ready.resolve();
      yield* say(view, times(2, quiet), at);
      yield* s.until(has('"heard"'));
    });
    // One turn, with what was said after the pause in it.
    expect(heardLines(listened(lines))).toEqual([fact('heard', 'user-1', 19200, 'words 3200..19200', 3200, 0.9)]);
  });

  it('takes speech that starts again once a turn has been judged ended as the next turn, even before the first is said', async () => {
    const reads: unknown[] = [];
    // Starts are noticed a tenth of a second after they begin and may be placed up to four tenths back, so the
    // turn judged ended waits that long before it is said, and the next words are heard inside the wait.
    const lines = await session({ transcription: listeningTranscriber(reads, { lead: 6400, noticeAfter: 1600 }), turns: fakeTurns(reads, [0.9, 0.9]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      const at = yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(1, quiet)]);
      yield* s.until(() => asked(reads).length === 1);
      yield* sleep(5);
      yield* say(view, [...times(3, spoken), ...times(6, quiet)], at);
      yield* s.until((shown) => heardLines(shown).length === 2);
    });
    expect(heardLines(listened(lines))).toEqual([
      fact('heard', 'user-1', 11200, 'words 3200..11200', 3200, 0.9),
      fact('heard', 'user-2', 17600, 'words 12800..17600', 12800, 0.9),
    ]);
  });

  it('ends the stream with the detector\'s reason when it fails, as a listener that fails does', async () => {
    const reads: unknown[] = [];
    const broken = function* (): Operation<number> { throw new Error('the engine fell over'); };
    const lines = await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [broken]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(1, quiet)]);
      yield* s.until(has('"live:closed"'));
    });
    // No turn is said as over by a quiet nobody chose.
    expect(heardLines(listened(lines))).toEqual([]);
    expect(lines.find((line) => line.includes('live:closed'))).toContain('"message":"the engine fell over"');
  });

  it('weighs what was being said when the view ends its track, and says it with that answer at once', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [0.2]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken)]);
      view.say({ type: 'end', track: 'user' });
      yield* s.until(has('"end"'));
    });
    // Not sure the turn had ended, and said at once all the same: the track is over.
    expect(heardLines(listened(lines))).toEqual([fact('heard', 'user-1', 11200, 'words 3200..11200', 3200, 0.2)]);
  });

  it('asks about the end of a turn longer than the detector hears', async () => {
    const reads: unknown[] = [];
    await session({ transcription: listeningTranscriber(reads), turns: fakeTurns(reads, [0.9], { window: 4800 }) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(1, quiet)]);
      yield* s.until(has('"heard"'));
    });
    // The last 0.3 s it hears: 0.2 s of words and the 0.1 s of quiet after them.
    expect(asked(reads)).toEqual(['asked of 4800 samples, 3200 of them speech']);
  });

  it('refuses a turn detector that hears at another rate than the transcriber', async () => {
    await expect(session({ transcription: listeningTranscriber([]), turns: fakeTurns([], [0.9], { sampleRate: 8000 }) }, function* () { /* never served */ }))
      .rejects.toThrow(/turn detection hears at 8000 samples a second, and its transcription at 16000/);
  });
});
