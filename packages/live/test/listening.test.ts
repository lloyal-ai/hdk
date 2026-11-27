/**
 * A stream that listens: the view's own track reaches every listener bound to it, and what a listener finds reaches
 * the view and the harness. The transcriber is the first listener; how often it is read and how long a pause ends
 * what was being said are this package's to decide, counted in the track's own samples.
 */
import { describe, expect, it } from 'vitest';
import { each, sleep, withResolvers } from 'effection';
import type { Operation } from 'effection';
import type { Listener, LiveFact } from '../src/listening';
import { has, listeningTranscriber, quiet, session, spoken } from './harness';
import type { Session } from './harness';

const MIC = { type: 'track', track: 'mic', participant: 'you', sampleRate: 16_000 };

/** Hand a stream a track's sound a tenth of a second at a time, letting the engine act on each piece. */
function* say(view: ReturnType<Session['hand']>, pieces: readonly Float32Array[], from = 0): Operation<number> {
  let at = from;
  for (const pcm of pieces) {
    view.say({ type: 'audio', track: 'mic', startSample: at, pcm });
    at += pcm.length;
    yield* sleep(1);
  }
  return at;
}
const times = (n: number, piece: () => Float32Array): Float32Array[] => Array.from({ length: n }, piece);
/** What listening put on the timeline: when it started, each reading, and each thing said to the view about it. */
const listened = (lines: string[]): string[] => lines.filter((line) => /^listening|^reads |"hearing"|"heard"/.test(line));
const fact = (type: string, id: string, endSample: number, text: string, startSample = 3200): string =>
  JSON.stringify({ type, id, track: 'mic', startSample, endSample, text, language: 'en' });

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
      view.say(MIC);
      yield* say(view, [...times(2, quiet), ...times(9, spoken), ...times(8, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(reads).toEqual(['listening', 'reads 3200..9600', 'reads 3200..16000', 'reads 3200..17600']);
    expect(listened(lines)).toEqual([
      fact('hearing', 'mic-1', 9600, 'words 3200..9600'),
      fact('hearing', 'mic-1', 16000, 'words 3200..16000'),
      fact('heard', 'mic-1', 17600, 'words 3200..17600'),
    ]);
  });

  it('keeps one piece across a pause shorter than that, and starts another after a longer one', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      const at = yield* say(view, [...times(2, quiet), ...times(3, spoken), ...times(3, quiet), ...times(3, spoken), ...times(7, quiet)]);
      yield* s.until(has('"heard"'));
      yield* say(view, [...times(3, spoken), ...times(7, quiet)], at);
      yield* s.until((shown) => shown.filter((line) => line.includes('"heard"')).length === 2);
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([
      // The second stretch of speech stopped at 17,600: the pause inside it did not end the piece.
      fact('heard', 'mic-1', 17600, 'words 3200..17600'),
      fact('heard', 'mic-2', 33600, 'words 28800..33600', 28800),
    ]);
  });

  it('keeps one piece across a short pause however late the speech after it is said to have started', async () => {
    // An engine that says a start 0.4 s after where it places it, as one that notices speech a little late does.
    const lines = await session({ transcription: listeningTranscriber([], undefined, 6400) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      // Speech, half a second of quiet, speech again: the second start is said 0.9 s after the first stop.
      yield* say(view, [...times(2, quiet), ...times(3, spoken), ...times(5, quiet), ...times(3, spoken), ...times(20, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([fact('heard', 'mic-1', 20800, 'words 3200..20800')]);
  });

  it('starts another piece when speech starts again long after one stopped, even when both are learned of at once', async () => {
    const taken = withResolvers<void>();
    const lines = await session({
      transcription: listeningTranscriber([]),
      options: { *found(found) { if (found.endSample === 9600) yield* taken.operation; } },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      // While the harness holds the first thing found: the speech stops, a second of quiet, and speech again.
      const at = yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(10, quiet), ...times(5, spoken)]);
      taken.resolve();
      yield* say(view, times(8, quiet), at);
      yield* s.until((shown) => shown.filter((line) => line.includes('"heard"')).length === 2);
    });
    expect(listened(lines).filter((line) => line.includes('"heard"'))).toEqual([
      fact('heard', 'mic-1', 11200, 'words 3200..11200'),
      fact('heard', 'mic-2', 35200, 'words 27200..35200', 27200),
    ]);
  });

  it('reads under the harness\'s transcription policy: its bias, and its own spelling of what is being said and what was said', async () => {
    const reads: unknown[] = [];
    const lines = await session({
      transcription: listeningTranscriber(reads, (start, end) => `loyal ${end - start}`),
      options: {
        bias: () => ({ terms: ['lloyal'], strength: 'hint' }),
        transcript: function* (heard) { return { ...heard, text: heard.text.replace('loyal', 'Lloyal') }; },
      },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      yield* s.until(has('"heard"'));
    });
    expect(reads[0]).toBe('listening for lloyal');
    expect(listened(lines)).toEqual([
      fact('hearing', 'mic-1', 9600, 'Lloyal 6400'),
      fact('heard', 'mic-1', 11200, 'Lloyal 8000'),
    ]);
  });

  it('says nothing of a stretch with no words in it', async () => {
    const reads: unknown[] = [];
    const lines = await session({ transcription: listeningTranscriber(reads, () => '  ') }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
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
      options: { listeners: [counting], *found(fact) { facts.push(fact); } },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      yield* s.until(has('"mic-1"'));
      yield* s.until(() => facts.some((found) => found.type === 'heard' && found.id === 'mic-1'));
    });
    expect(got).toEqual(Array.from({ length: 14 }, () => 1600));
    expect(lines).toContain('{"type":"heard","id":"count-1","track":"mic","startSample":0,"endSample":4800,"text":"three pieces of sound"}');
    expect(facts.map((found) => `${found.type} ${found.id}`)).toEqual(['heard count-1', 'hearing mic-1', 'heard mic-1']);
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
      view.say(MIC);
      yield* say(view, [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]);
      // The other listener has said what was said, and the slow one has yet to take its first piece of sound.
      yield* s.until(has('"heard"'));
      expect(got).toEqual([]);
      ready.resolve();
      yield* s.until(() => got.length === 14);
    });
    expect(got).toEqual(Array.from({ length: 14 }, () => 1600));
    expect(listened(lines).at(-1)).toBe(fact('heard', 'mic-1', 11200, 'words 3200..11200'));
  });

  it('reads nothing more of a track until the harness has taken what was found, then reads up to the latest sound', async () => {
    const reads: unknown[] = [];
    const taken = withResolvers<void>();
    const lines = await session({
      transcription: listeningTranscriber(reads),
      options: { *found(fact) { if (fact.endSample === 9600) yield* taken.operation; } },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      const at = yield* say(view, [...times(2, quiet), ...times(14, spoken)]);
      expect(reads).toEqual(['listening', 'reads 3200..9600']);
      taken.resolve();
      yield* s.until(has(`"endSample":${at}`));
      expect(reads).toEqual(['listening', 'reads 3200..9600', `reads 3200..${at}`]);
    });
    expect(listened(lines).map((line) => (JSON.parse(line) as LiveFact).endSample)).toEqual([9600, 25600]);
  });

  it('ends a stream whose view sends a track\'s sound out of place, since a position on the track would no longer be the view\'s', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(MIC);
      const at = yield* say(view, times(2, quiet));
      yield* say(view, [spoken()], at + 1600);
      yield* s.until(has('"live:closed"'));
    });
    expect(lines.find((line) => line.includes('live:closed'))).toContain('Sound on the track \\"mic\\" arrived out of place: sample 4800, where 3200 was next.');
  });

  it('ends a stream whose view sends a track at a rate nothing here hears at, saying the rate it does', async () => {
    const lines = await session({ transcription: listeningTranscriber([]) }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ ...MIC, sampleRate: 48_000 });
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
