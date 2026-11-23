/**
 * What the engine prints, and how it fails. Node-free: the shapes only, so a caller can be typed
 * without importing the child-process half.
 *
 * @packageDocumentation
 * @category Cactus
 */
import type { Transcription } from '@lloyal-labs/binding';

/** One word of a transcript, as the engine times it from its own attention. */
export interface CactusWord {
  readonly word: string;
  /** Seconds from the start of the clip. */
  readonly start: number;
  readonly end: number;
  /** The decoder's own probability for this word. The engine is honest about a name it guessed. */
  readonly probability: number;
}

/** One transcription, as `cactus --audio` prints it: the contract's text and language, plus what only this
 *  engine reports. The rest of {@link Transcription} — the admitted audio, its descriptor, provenance — is the
 *  provider's to fill, so it is deliberately not here. */
export type CactusTranscript = Pick<Transcription, 'text' | 'language'> & {
  /** Present only when word timestamps were asked for. */
  readonly words?: readonly CactusWord[];
  /** Milliseconds to the first token, as the engine measured it. */
  readonly ttftMs?: number;
  /** Tokens a second after the first, as the engine measured it. */
  readonly decodeTps?: number;
};

/**
 * Why a transcription did not happen. Codes, never text: the child's output can hold a transcript, and
 * a transcript must not reach a log.
 */
export type CactusFailure =
  /** `LLOYAL_CACTUS_BIN` is unset, or names nothing on this machine. The HDK ships no engine. */
  | 'no-binary'
  /** The engine refused the model: not a `.cact`, a weights directory, or a format it cannot read. */
  | 'no-model'
  /** The child could not be started. */
  | 'start'
  /** The child exited non-zero without a transcript. */
  | 'exit'
  /** The child printed something that is not the transcript JSON. */
  | 'parse'
  /** The child did not finish inside the deadline. */
  | 'timeout';

export class CactusError extends Error {
  readonly code: CactusFailure;
  /** Where to look next, said in the message. Never content: a code plus a pointer, nothing the engine printed. */
  constructor(code: CactusFailure, hint?: string) {
    super(hint === undefined ? `cactus: ${code}` : `cactus: ${code} (${hint})`);
    this.name = 'CactusError';
    this.code = code;
  }
}
