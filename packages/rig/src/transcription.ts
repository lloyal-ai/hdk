import type { Operation } from 'effection';
import type { Attachment, AudioAdmission } from '@lloyal-labs/media';
import type { BiasMechanism, Transcription, TranscriptBias } from '@lloyal-labs/binding';
export type { AppliedBias, BiasMechanism, Transcription, TranscriptBias } from '@lloyal-labs/binding';

export interface Transcriber {
  readonly limits: Readonly<AudioAdmission>;
  /** How this transcriber can honour a bias; declared once at bind time, so a view can say what the dictionary
   *  will and will not affect. */
  readonly bias: BiasMechanism;
  transcribe(audio: Attachment, bias?: TranscriptBias): Operation<Transcription>;
  /** Listening to live sound. Present only on a transcriber that can: one whose runtime has a detector of speech
   *  bound beside its model. */
  readonly live?: {
    /** The rate it hears at, known before it listens so that whoever sends it sound can send it at this rate. */
    readonly sampleRate: number;
    /** How late a start is said, in samples. Speech is noticed a little after it begins and its start is placed
     *  before that, so every start placed before a position has been said once this much more has been heard.
     *  Whoever waits for quiet waits this much longer to know that speech has not started again. */
    readonly lead: number;
    /** Listen to one track, for as long as the caller's scope lives. */
    listen(bias?: TranscriptBias): Operation<LiveTranscript>;
  };
}

/**
 * How a harness shapes what is transcribed for it, whatever is being transcribed: a clip's soundtrack, or live
 * sound. Stated once, so the reader's dictionary reaches every transcription the same way.
 */
export interface TranscriptionPolicy {
  /** The words that matter, read when a transcription starts. It reads the app's own lexicon, so dictionary words
   *  never cross the wire. Absent, the sound is transcribed unbiased. */
  bias?: () => TranscriptBias | undefined;
  /** The app's own correction of what was heard, applied before it is recorded or said. It runs on the
   *  transcriber's word and returns what is kept, so a dictionary's replacement never has to be replayed on read.
   *  Absent, the transcriber's word is what is kept. */
  transcript?: <Heard extends LiveReading>(heard: Heard) => Operation<Heard>;
}

/** Where speech starts or stops on a track of live sound. A position is a count of samples from the first heard. */
export type SpeechEdge =
  | { readonly speaking: true; readonly startSample: number }
  | { readonly speaking: false; readonly endSample: number };

/** The words read from a stretch of live sound: what any transcription says was heard, without a recording's
 *  record. */
export type LiveReading = Pick<Transcription, 'text' | 'language'>;

/**
 * A transcriber listening to one track of live sound.
 *
 * It says where speech is and reads any stretch it is asked to; it decides nothing about when to read. How often
 * what is being said is read again, and how long a silence ends it, are the listener's to choose, so a stretch may
 * be read many times as it grows. Readings are made one at a time, in the order asked, on the recogniser every
 * other transcription uses.
 */
export interface LiveTranscript {
  /** Hear more of the track. Answers where speech started and stopped in what has now been heard, in order. */
  hear(samples: Float32Array): readonly SpeechEdge[];
  /** The words between two positions on the track. Only the recent past is held; a stretch that began before it is
   *  read from where the held sound starts. */
  read(startSample: number, endSample: number): Operation<LiveReading>;
  /** The sound between two positions on the track, as it is held: the stretch `read` would read the words of. A
   *  copy, so whoever is handed it may do as they like with it. */
  sound(startSample: number, endSample: number): Float32Array;
}

/** Parse only complete output; callers must separately establish that generation reached a stop token. */
export function parseTranscription(output: string): { text: string; language: string } {
  const match = /^language ([^<>\r\n]+)<asr_text>([\s\S]*)$/.exec(output.trim());
  if (!match || !match[1].trim() || /<\|[^>]*\|>|<asr_text>/.test(match[2])) {
    throw new Error('invalid Qwen ASR output');
  }
  return { language: match[1].trim(), text: match[2].trim() };
}
