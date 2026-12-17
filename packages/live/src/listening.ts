/**
 * Listening to a track of a live stream.
 *
 * A track's sound is a stream, and every listener bound to the track has a subscription to it of its own. What a
 * listener finds is a fact about that track: which track, where on it as a count of its samples, and what was
 * found. A transcriber is one listener, and the first; anything else that hears, a detector of sounds, say, is
 * another beside it and changes nothing here.
 *
 * **The transcription listener decides when to read.** A transcriber says where speech starts and stops and reads
 * any stretch it is asked to. How often what is being said is read again, and how long a quiet ends it, are policy,
 * and they are stated here, counted in the track's own samples so nothing depends on a clock. What was said is read
 * where speech stops, so it is known by the time the quiet has lasted and is said the moment it has; speech that
 * goes on makes that reading nobody's, and the turn is read again where it next stops.
 *
 * **Where a turn detector is bound, a quiet is weighed by what came before it.** A pause does not say whether
 * someone has finished or stopped to think. So when speech stops the detector is asked about the turn so far. A
 * turn it is sure has ended is over at once; one it is not sure of stays open through a longer quiet, and speech
 * that starts again inside it goes on with the same turn, which is asked about again, whole, when it stops. How
 * patient that is with someone who speaks in several sentences is how sure the detector must be, not a second
 * wait. A detector that fails ends the stream with its reason, as a transcriber that fails does.
 * It is handed the turn as it was heard, with the quiet before its first word and the quiet since its last: where
 * a detector of speech places a start and a stop is not where a voice rises and falls away. What was said carries
 * the answer given where the turn last stopped.
 *
 * **When the track ends, so does what was being said on it**, where the track ended: it is read and weighed as at
 * any stop, and said at once, since no quiet will follow.
 *
 * @category Live
 */
import { all, createChannel, each, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { LiveHeard, LiveHearing } from '@lloyal-labs/binding';
import type { SpeechEdge, Transcriber, TranscriptionPolicy, TurnDetector } from '@lloyal-labs/rig';
import { currentTrace } from './trace';

/** Something that listens to a track. */
export interface Listener {
  /** The rate it hears at. A track is handed to the listeners that hear at its rate. */
  readonly sampleRate: number;
  /**
   * Listen to one track, for as long as its sound comes and the caller's scope lives. When its sound ends, whatever
   * the listener found of the last of it is said before it returns.
   *
   * `sound` is the track from its first sample, in order with none missing, held for this listener until it takes
   * it: one that takes its time holds up nobody else. The samples are every listener's, so none writes to them.
   * Whatever it finds it says through `found`, one thing at a time: what was found never waits in a line.
   */
  listen(track: string, sound: Subscription<Float32Array, void>, found: (fact: LiveHearing | LiveHeard) => Operation<void>): Operation<void>;
}

/** When what is being said is read and when it is over, in seconds of its track. */
const POLICY = {
  /** How much speech passes between two readings of what is being said. */
  readEverySeconds: 0.4,
  /** How long the quiet after it must be before what was being said is over. Speech that starts again within a
   *  shorter pause is part of it. */
  overAfterSeconds: 0.6,
  /** With a turn detector bound, in place of that one quiet: how likely a turn must be to have ended for it to be
   *  taken as ended, the quiet that ends one that has not, and how much of the track before a turn's first word
   *  the detector is handed with it. The bar is set for someone who speaks in several sentences: a detector half
   *  sure is not sure. */
  turns: { endedFrom: 0.7, unendedAfterSeconds: 2, heardBeforeSeconds: 0.5 },
} as const;

/** That policy in samples of one track, with how late its transcriber says a start. `asks` is set where a turn
 *  detector is bound: the quiet that ends a piece is then chosen from what the detector answered where it stopped. */
interface Timing {
  readonly readEvery: number;
  readonly overAfter: number;
  readonly lead: number;
  readonly asks?: { readonly unended: number };
}

/** The words of a stretch of a track, as the view is told them. */
type Said = Pick<LiveHeard, 'text' | 'language'>;

/** Where what is being said has stopped, and what is known of that stop once it has been read and weighed: what
 *  was said up to it, how likely the turn had ended there, where a turn detector is bound, and how long a quiet
 *  from there ends it. That quiet is settled when the next start or the next sound is weighed, whichever comes
 *  first, so a start that was already waiting when the stop was weighed is known to it. */
interface Stop {
  readonly at: number;
  readonly said?: Said;
  readonly ended?: number;
  readonly overAfter?: number;
}

/** What is being said: where it started, how far it has been read, and its stop while it is stopped. */
interface Piece {
  readonly id: string;
  readonly startSample: number;
  readonly readTo: number;
  readonly stop?: Stop;
}

/** What is being said after something happened on its track, and what is to be done because of it: what is being
 *  said read again as far as it has been heard, a piece that has just stopped read and weighed, or a piece that
 *  is over said for good. */
interface Step {
  readonly piece: Piece | undefined;
  readonly hearing?: { readonly piece: Piece; readonly endSample: number };
  readonly stopped?: boolean;
  readonly heard?: Piece;
}

/** After speech has started or stopped. A piece that stops is read and weighed where it stopped. Speech that
 *  starts again within the quiet that would have ended it goes on with the same piece, and what was known of the
 *  stop is nobody's; later than that, the piece was over where it stopped and another begins. A start that comes
 *  before the stop's quiet is settled settles it: a detector's word that the turn had ended does not stand against
 *  speech already heard to start again. */
function afterEdge(piece: Piece | undefined, edge: SpeechEdge, timing: Timing, fresh: () => string): Step {
  if (!edge.speaking) return piece ? { piece: { ...piece, stop: { at: edge.endSample } }, stopped: true } : { piece };
  const begun = (): Piece => ({ id: fresh(), startSample: edge.startSample, readTo: edge.startSample });
  if (!piece) return { piece: begun() };
  const { stop, ...speaking } = piece;
  if (!stop || edge.startSample - stop.at < quietAfter(stop, timing, { speakingAgain: true })) return { piece: speaking };
  return { piece: begun(), heard: piece };
}

/** After more of the track has been heard. While speech goes on, what is being said is read again each time
 *  enough more of it has been heard. Once it has stopped it is over when the quiet has lasted and no start placed
 *  inside that quiet can still be said, which is the transcriber's lead later. */
function afterSound(piece: Piece | undefined, heard: number, timing: Timing): Step {
  if (!piece) return { piece };
  const { stop } = piece;
  if (!stop) return heard - piece.readTo >= timing.readEvery ? { piece: { ...piece, readTo: heard }, hearing: { piece, endSample: heard } } : { piece };
  // Sound is weighed once every edge before it has been taken, so the stop's quiet is settled here.
  const overAfter = quietAfter(stop, timing);
  const settled: Piece = { ...piece, stop: { ...stop, overAfter } };
  return heard - timing.lead - stop.at >= overAfter ? { piece: undefined, heard: settled } : { piece: settled };
}

/** After the track has ended: what was being said is over where it ended. Speech still going stops there, and is
 *  read and weighed as at any stop; a piece that has stopped is over at once, since no quiet will follow. */
function afterEnd(piece: Piece, heard: number, timing: Timing, fresh: () => string): Step {
  return piece.stop ? { piece: undefined, heard: piece } : afterEdge(piece, { speaking: false, endSample: heard }, timing, fresh);
}

/** The quiet that ends a piece where it stopped, which once settled stays as it was: none after a turn the
 *  detector is sure has ended, the longer one after a turn it is not sure of or that is already being spoken
 *  again, and the plain one where no detector is bound. */
function quietAfter({ ended, overAfter: settled }: Stop, { overAfter, asks }: Timing, { speakingAgain = false } = {}): number {
  if (settled !== undefined) return settled;
  if (ended === undefined || !asks) return overAfter;
  return ended >= POLICY.turns.endedFrom && !speakingAgain ? 0 : asks.unended;
}

/**
 * A transcriber as a listener: what is being said as it is said, then what was said.
 *
 * It reads under the harness's transcription policy: the bias is read when a track starts, and the correction is
 * applied to what is being said and to what was said alike. A stretch with no words in it is not said at all.
 *
 * With `turns`, a turn detector that hears at the transcriber's rate, what was said is over when the turn is: see
 * the head of this file.
 */
export function transcriptionListener(transcriber: NonNullable<Transcriber['live']>, { bias, transcript }: TranscriptionPolicy = {}, turns?: TurnDetector): Listener {
  const { sampleRate, lead } = transcriber;
  if (turns && turns.sampleRate !== sampleRate) throw new Error(`This app's turn detection hears at ${turns.sampleRate} samples a second, and its transcription at ${sampleRate}.`);
  const timing: Timing = {
    readEvery: POLICY.readEverySeconds * sampleRate, overAfter: POLICY.overAfterSeconds * sampleRate, lead,
    ...(turns ? { asks: { unended: POLICY.turns.unendedAfterSeconds * sampleRate } } : {}),
  };
  const heardBefore = POLICY.turns.heardBeforeSeconds * sampleRate;
  return {
    sampleRate,
    *listen(track, sound, found) {
      const trace = yield* currentTrace();
      const live = yield* transcriber.listen(bias?.());
      /** How much of the track has been heard, and where speech has started and stopped since the reader last looked. */
      let heard = 0;
      const edges: SpeechEdge[] = [];
      /** Says that there is more for the reader to weigh. Subscribed to before the reader starts. */
      const more = createChannel<void>();
      const told = yield* more;

      // The reader, which alone says what is being said. Sound is heard as it comes whatever the reader is doing,
      // so each time it looks, it weighs everything heard so far: a reading covers the latest sound, and none
      // waits behind another.
      const reader = yield* spawn(function* () {
        let piece: Piece | undefined;
        let pieces = 0;
        const fresh = (): string => `${track}-${pieces += 1}`;
        /** What a stretch of the track says, in the harness's own spelling, or nothing where there are no words in it. */
        function* reading(piece: string, startSample: number, endSample: number, forKind: 'hearing' | 'stop'): Operation<Said | undefined> {
          const began = performance.now();
          const read = yield* live.read(startSample, endSample);
          const { text, language } = transcript ? yield* transcript(read) : read;
          const words = text.trim();
          trace.write({ type: 'stream:reading', track, piece, for: forKind, startSample, endSample, text: words, ms: performance.now() - began });
          return words === '' ? undefined : { text: words, ...(language ? { language } : {}) };
        }
        /** How likely the turn that began at `startSample` and has just stopped is to have ended, where a turn
         *  detector is bound. It is handed the turn so far, from a little before its first word to the quiet it
         *  has fallen into, as much of its end as it hears, from the sound the transcriber holds. */
        function* weighed(piece: string, startSample: number, sample: number): Operation<Pick<Stop, 'ended'>> {
          if (!turns) return {};
          const began = performance.now();
          const ended = yield* turns.ended(live.sound(Math.max(startSample - heardBefore, heard - turns.window, 0), heard));
          trace.write({ type: 'stream:weighed', track, piece, sample, ended, ms: performance.now() - began });
          return { ended };
        }
        /** Take a step: what is being said moves on, and what the step asks for is done. Nothing is said of a
         *  stretch with no words in it. */
        function* take({ piece: next, hearing, stopped, heard: over }: Step): Operation<void> {
          piece = next;
          if (hearing) {
            const { endSample, piece: { id, startSample } } = hearing;
            const said = yield* reading(id, startSample, endSample, 'hearing');
            if (said) yield* found({ type: 'hearing', id, track, startSample, endSample, ...said });
          }
          if (over?.stop?.said) {
            const { id, startSample, stop: { at, said, ended } } = over;
            yield* found({ type: 'heard', id, track, startSample, endSample: at, ...said, ...(ended !== undefined ? { ended } : {}) });
          }
          if (stopped && piece?.stop) {
            // Read and weighed together, where it stopped: both are known before the quiet has lasted.
            const { id, startSample, stop: { at } } = piece;
            const [said, weight] = yield* all([reading(id, startSample, at, 'stop'), weighed(id, startSample, at)]);
            piece = { ...piece, stop: { at, ...(said ? { said } : {}), ...weight } };
          }
        }
        for (const _ of yield* each(told)) {
          // Every edge waiting is taken in order, one that arrives while another is taken included, before the sound
          // is weighed: speech that started again while a stop was being weighed is known before its quiet is settled.
          for (let edge = edges.shift(); edge; edge = edges.shift()) yield* take(afterEdge(piece, edge, timing, fresh));
          yield* take(afterSound(piece, heard, timing));
          yield* each.next();
        }
        // The track has ended: what was being said is taken to its end.
        while (piece) yield* take(afterEnd(piece, heard, timing, fresh));
      });

      for (const samples of yield* each(sound)) {
        for (const edge of live.hear(samples)) {
          trace.write({ type: 'stream:speech', track, edge: edge.speaking ? 'started' : 'stopped', sample: edge.speaking ? edge.startSample : edge.endSample });
          edges.push(edge);
        }
        heard += samples.length;
        yield* more.send();
        yield* each.next();
      }
      // Nothing more will be heard: the reader takes what is left, and is done once what it found has been said.
      yield* more.close();
      yield* reader;
    },
  };
}
