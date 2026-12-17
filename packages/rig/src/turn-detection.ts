import type { Operation } from 'effection';

/**
 * The service that says whether someone has finished their turn, from how the turn sounded.
 *
 * A detector of speech says where sound stops. It cannot say whether what stopped was a turn or a pause in the
 * middle of one, and someone who pauses to think is not done. This hears the turn itself, its words and how they
 * were said, and answers that one question. It decides nothing: how sure is sure enough, and how long to wait for
 * someone who has not finished, are the listener's to choose.
 *
 * @category Rig
 */
export interface TurnDetector {
  /** The rate of the sound it judges. */
  readonly sampleRate: number;
  /** The most sound it judges, in samples. Of a longer turn it hears the end. */
  readonly window: number;
  /**
   * How likely it is that the turn has ended, from 0 to 1.
   *
   * `sound` is the turn so far, mono at {@link sampleRate}, ending where speech stopped: everything said since the
   * turn began, whatever pauses are in it.
   */
  ended(sound: Float32Array): Operation<number>;
}
