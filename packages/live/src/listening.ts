/**
 * Listening to a track of a live stream.
 *
 * A track's sound goes to every listener bound to it, and what a listener finds is a fact about that track: which
 * track, where on it as a count of its samples, and what was found. A transcriber is one listener, and the first;
 * anything else that hears, a detector of sounds, say, is another beside it and changes nothing here.
 *
 * **The transcription listener decides when to read.** A transcriber says where speech starts and stops and reads
 * any stretch it is asked to. How often what is being said is read again, and how long a quiet ends it, are policy,
 * and they are stated here, counted in the track's own samples so nothing depends on a clock.
 *
 * @category Live
 */
import { each, resource, spawn, withResolvers } from 'effection';
import type { Operation } from 'effection';
import type { LiveHeard, LiveHearing } from '@lloyal-labs/binding';
import type { SpeechEdge, Transcriber, TranscriptionPolicy } from '@lloyal-labs/rig';

/** Something a listener found on a track. One kind for each thing that can be found. */
export type LiveFact = LiveHearing | LiveHeard;

/** Something that listens to a track. */
export interface Listener {
  /** The rate it hears at. A track is handed to the listeners that hear at its rate. */
  readonly sampleRate: number;
  /**
   * Listen to one track for as long as the caller's scope lives. Answers what to hand the track's sound to, which
   * it is handed in order with none missing. Whatever it finds it says through `found`, one thing at a time: it
   * finds nothing more until that has returned, so what was found never waits in a line.
   */
  listen(track: string, found: (fact: LiveFact) => Operation<void>): Operation<(samples: Float32Array) => void>;
}

/** When what is being said is read, in samples of its track. */
interface Cadence {
  /** How much speech passes between two readings of what is being said. */
  readonly readEvery: number;
  /** How long it must have been quiet before what was being said is over. A shorter pause is part of it. */
  readonly overAfter: number;
}
const CADENCE_SECONDS: Cadence = { readEvery: 0.4, overAfter: 0.6 };

/** What is being said: where it started, how far it has been read, and where it stopped if it has. */
interface Piece {
  readonly id: string;
  readonly startSample: number;
  readonly readTo: number;
  readonly stoppedAt: number | undefined;
}

/** What is being said once speech has started or stopped. Speech that starts again before a piece is over goes on
 *  with that piece. */
function afterEdge(piece: Piece | undefined, edge: SpeechEdge, fresh: () => string): Piece | undefined {
  if (!edge.speaking) return piece && { ...piece, stoppedAt: edge.endSample };
  return piece ? { ...piece, stoppedAt: undefined } : { id: fresh(), startSample: edge.startSample, readTo: edge.startSample, stoppedAt: undefined };
}

/** What to read of a piece now that this much of its track has been heard, if anything. Once it has been quiet
 *  long enough the piece is over and is read for good; until it stops, it is read again each time enough more has
 *  been said. */
function due(piece: Piece, heard: number, { readEvery, overAfter }: Cadence): { type: LiveFact['type']; endSample: number } | undefined {
  if (piece.stoppedAt !== undefined) return heard - piece.stoppedAt >= overAfter ? { type: 'heard', endSample: piece.stoppedAt } : undefined;
  return heard - piece.readTo >= readEvery ? { type: 'hearing', endSample: heard } : undefined;
}

/**
 * A transcriber as a listener: what is being said as it is said, then what was said.
 *
 * It reads under the harness's transcription policy: the bias is read when a track starts, and the correction is
 * applied to what is being said and to what was said alike. A stretch with no words in it is not said at all.
 */
export function transcriptionListener(transcriber: NonNullable<Transcriber['live']>, { bias, transcript }: TranscriptionPolicy = {}): Listener {
  const { sampleRate } = transcriber;
  const cadence: Cadence = { readEvery: CADENCE_SECONDS.readEvery * sampleRate, overAfter: CADENCE_SECONDS.overAfter * sampleRate };
  return {
    sampleRate,
    listen: (track, found) => resource(function* (provide) {
      const live = yield* transcriber.listen(bias?.());
      /** How much of the track has been heard, and where speech has started and stopped since the reader last looked. */
      let heard = 0;
      const edges: SpeechEdge[] = [];
      /** Settled whenever there is more sound or another edge, however many of either. */
      let more = withResolvers<void>();

      yield* spawn(function* () {
        for (const edge of yield* each(live.edges)) {
          edges.push(edge);
          more.resolve();
          yield* each.next();
        }
      });

      // One reader, which alone says what is being said: a reading covers the latest sound, and none waits behind
      // another.
      yield* spawn(function* () {
        let piece: Piece | undefined;
        let pieces = 0;
        for (;;) {
          yield* more.operation;
          more = withResolvers<void>();
          for (const edge of edges.splice(0)) piece = afterEdge(piece, edge, () => `${track}-${pieces += 1}`);
          const reading = piece && due(piece, heard, cadence);
          if (!piece || !reading) continue;
          const { id, startSample } = piece;
          const { type, endSample } = reading;
          piece = type === 'heard' ? undefined : { ...piece, readTo: endSample };
          const read = yield* live.read(startSample, endSample);
          const { text, language } = transcript ? yield* transcript(read) : read;
          if (text.trim() !== '') yield* found({ type, id, track, startSample, endSample, text: text.trim(), ...(language ? { language } : {}) });
        }
      });

      yield* provide((samples) => {
        live.hear(samples);
        heard += samples.length;
        more.resolve();
      });
    }),
  };
}
