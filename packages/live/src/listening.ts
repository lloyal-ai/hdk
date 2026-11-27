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
 * and they are stated here, counted in the track's own samples so nothing depends on a clock.
 *
 * @category Live
 */
import { createChannel, each, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { LiveHeard, LiveHearing } from '@lloyal-labs/binding';
import type { SpeechEdge, Transcriber, TranscriptionPolicy } from '@lloyal-labs/rig';

/** Something a listener found on a track. One kind for each thing that can be found. */
export type LiveFact = LiveHearing | LiveHeard;

/** Something that listens to a track. */
export interface Listener {
  /** The rate it hears at. A track is handed to the listeners that hear at its rate. */
  readonly sampleRate: number;
  /**
   * Listen to one track, for as long as its sound comes and the caller's scope lives.
   *
   * `sound` is the track from its first sample, in order with none missing, held for this listener until it takes
   * it: one that takes its time holds up nobody else. The samples are every listener's, so none writes to them.
   * Whatever it finds it says through `found`, one thing at a time: what was found never waits in a line.
   */
  listen(track: string, sound: Subscription<Float32Array, void>, found: (fact: LiveFact) => Operation<void>): Operation<void>;
}

/** When what is being said is read and when it is over, in seconds of its track. */
const POLICY = {
  /** How much speech passes between two readings of what is being said. */
  readEverySeconds: 0.4,
  /** How long the quiet after it must be before what was being said is over. Speech that starts again within a
   *  shorter pause is part of it. */
  overAfterSeconds: 0.6,
} as const;

/** That policy in samples of one track, with how late its transcriber says a start. */
interface Timing {
  readonly readEvery: number;
  readonly overAfter: number;
  readonly lead: number;
}

/** What is being said: where it started, how far it has been read, and where it stopped if it has. */
interface Piece {
  readonly id: string;
  readonly startSample: number;
  readonly readTo: number;
  readonly stoppedAt: number | undefined;
}

/** What is being said after something happened on its track, and what is to be read because of it. */
interface Step {
  readonly piece: Piece | undefined;
  readonly read?: { readonly type: LiveFact['type']; readonly piece: Piece; readonly endSample: number };
}

/** After speech has started or stopped. Speech that starts again within a short pause goes on with the piece that
 *  stopped; later than that, the piece was over where it stopped and another begins. */
function afterEdge(piece: Piece | undefined, edge: SpeechEdge, { overAfter }: Timing, fresh: () => string): Step {
  if (!edge.speaking) return { piece: piece && { ...piece, stoppedAt: edge.endSample } };
  const begun = (): Piece => ({ id: fresh(), startSample: edge.startSample, readTo: edge.startSample, stoppedAt: undefined });
  if (!piece) return { piece: begun() };
  if (piece.stoppedAt === undefined || edge.startSample - piece.stoppedAt < overAfter) return { piece: { ...piece, stoppedAt: undefined } };
  return { piece: begun(), read: { type: 'heard', piece, endSample: piece.stoppedAt } };
}

/** After more of the track has been heard. While speech goes on, what is being said is read again each time
 *  enough more of it has been heard. Once it has stopped it is over when the quiet has lasted and no start placed
 *  inside that quiet can still be said, which is the transcriber's lead later. */
function afterSound(piece: Piece | undefined, heard: number, { readEvery, overAfter, lead }: Timing): Step {
  if (!piece) return { piece };
  if (piece.stoppedAt === undefined) return heard - piece.readTo >= readEvery ? { piece: { ...piece, readTo: heard }, read: { type: 'hearing', piece, endSample: heard } } : { piece };
  return heard - lead - piece.stoppedAt >= overAfter ? { piece: undefined, read: { type: 'heard', piece, endSample: piece.stoppedAt } } : { piece };
}

/**
 * A transcriber as a listener: what is being said as it is said, then what was said.
 *
 * It reads under the harness's transcription policy: the bias is read when a track starts, and the correction is
 * applied to what is being said and to what was said alike. A stretch with no words in it is not said at all.
 */
export function transcriptionListener(transcriber: NonNullable<Transcriber['live']>, { bias, transcript }: TranscriptionPolicy = {}): Listener {
  const { sampleRate, lead } = transcriber;
  const timing: Timing = { readEvery: POLICY.readEverySeconds * sampleRate, overAfter: POLICY.overAfterSeconds * sampleRate, lead };
  return {
    sampleRate,
    *listen(track, sound, found) {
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
      yield* spawn(function* () {
        let piece: Piece | undefined;
        let pieces = 0;
        const fresh = (): string => `${track}-${pieces += 1}`;
        /** Take a step: what is being said moves on, and what the step asks to be read is read and said, unless
         *  there are no words in it. */
        function* take({ piece: next, read }: Step): Operation<void> {
          piece = next;
          if (!read) return;
          const { type, endSample, piece: { id, startSample } } = read;
          const reading = yield* live.read(startSample, endSample);
          const { text, language } = transcript ? yield* transcript(reading) : reading;
          if (text.trim() !== '') yield* found({ type, id, track, startSample, endSample, text: text.trim(), ...(language ? { language } : {}) });
        }
        for (const _ of yield* each(told)) {
          for (const edge of edges.splice(0)) yield* take(afterEdge(piece, edge, timing, fresh));
          yield* take(afterSound(piece, heard, timing));
          yield* each.next();
        }
      });

      for (const samples of yield* each(sound)) {
        edges.push(...live.hear(samples));
        heard += samples.length;
        yield* more.send();
        yield* each.next();
      }
    },
  };
}
