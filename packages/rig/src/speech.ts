import type { Stream } from 'effection';
import type { Attachment } from '@lloyal-labs/media';

/**
 * The service that speaks: text in, sound out as it is made.
 *
 * Every utterance is spoken in a voice, and a voice is a recording: the model reads it and speaks as it sounds.
 * The bound model has one of its own, so a caller names a voice only to speak in another.
 *
 * @category Rig
 */
export interface Speech {
  /** The rate of every chunk this service hands over, read from the loaded model. */
  readonly sampleRate: number;
  /**
   * Speak `text`: chunks of mono samples in the order they are made, closing with how many there were.
   *
   * `voice` is a recording in the store, used for this utterance alone; absent, the model's own voice speaks.
   * Utterances are made one at a time, in the order they were asked for. A listener that leaves stops the
   * engine at its next chunk, and its leaving ends only once the engine has let go.
   */
  speak(text: string, voice?: Attachment): Stream<Float32Array, { samples: number }>;
}
