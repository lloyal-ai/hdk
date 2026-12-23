/**
 * The half of a transcriber every runtime shares.
 *
 * A transcriber's shape is fixed by the contract — admit the recording, hand it to the decoder, report what
 * came back — and that shape does not vary by engine. What varies is one step: how the admitted audio becomes
 * words. So the frame owns the admission limits, the resolved audio, the result skeleton, the silence short
 * circuit and the bias accounting; a runtime supplies {@link TranscriberFrame.decode} and nothing else.
 *
 * Listening live is shared the same way. Holding the recent track, cutting its sound into the windows a detector
 * judges, placing where speech starts and stops, and making readings one at a time do not vary by engine; a runtime
 * that can listen supplies a {@link LiveFrame}: its detector's verdict on a window, and a reading of samples.
 *
 * @category Rig
 */
import { call } from 'effection';
import type { Operation } from 'effection';
import { audioAdmission, quietChunks, resolveAudio } from '@lloyal-labs/media';
import type { AdmittedAudio, AudioAdmission } from '@lloyal-labs/media';
import { Attachments, makePermits } from '@lloyal-labs/lloyal-agents';
import type { Permits } from '@lloyal-labs/lloyal-agents';
import { normalizeBiasTerms } from '@lloyal-labs/binding';
import type { BiasMechanism, AppliedBias, TranscriptBias, Transcription } from '@lloyal-labs/binding';
import type { LiveTranscript, SpeechEdge, Transcriber } from '../transcription';

/** What a decode step answers. The frame adds the admitted audio, its provenance and the bias it honoured. */
export interface Decoded {
  readonly text: string;
  readonly language?: string;
}

/** What one engine contributes. */
export interface TranscriberFrame {
  /** The block's own admission tuning; absent fields take the media defaults. */
  readonly tuning: Partial<AudioAdmission>;
  readonly bias: BiasMechanism;
  readonly provenance: Transcription['provenance'];
  /** Turn the admitted recording into words. Runs inside the caller's operation, so a halt reaches it. The
   *  frame's own limits arrive here because a decoder counts what it may read against them. */
  decode(audio: AdmittedAudio, bias: TranscriptBias | undefined, limits: Readonly<AudioAdmission>): Operation<Decoded>;
  /** What the engine contributes to listening live, when it can. */
  readonly live?: LiveFrame;
}

/** What one engine contributes to listening live. */
export interface LiveFrame {
  /** The rate the engine hears at. */
  readonly sampleRate: number;
  /** How much sound its detector judges at a time, in samples. */
  readonly window: number;
  /** The longest sound one recognizer read may receive, in samples. */
  readonly maxReadSamples: number;
  /** How long quiet lasts before its detector says speech has stopped. The frame places the stop where the quiet
   *  began. */
  readonly quietSeconds: number;
  /** A detector for one track. Handed each window in order, it says whether the sound so far ends in speech. */
  detect(): (window: Float32Array) => boolean;
  /** The words in these samples, read off the event loop. It returns only once the engine has let go of the
   *  reading, so a reader that leaves has left nothing running. */
  read(samples: Float32Array, bias: TranscriptBias | undefined): Operation<Decoded>;
}

/** Speech is noticed a little after it begins. Its start is placed this far before that, so a first word is whole. */
const LEAD_SECONDS = 0.4;
/** How much of a live track is held to be read: longer than anything said in one breath. */
const HELD_SECONDS = 120;

/** The last stretch of a track, by position: sound is added at its end, and the oldest is let go to make room. */
function heldTrack(capacity: number): { add(samples: Float32Array): void; between(start: number, end: number): Float32Array } {
  const ring = new Float32Array(capacity);
  let end = 0;
  return {
    add(samples) {
      for (const sample of samples) ring[end++ % capacity] = sample;
    },
    between(start, stop) {
      const from = Math.max(start, end - capacity, 0);
      const out = new Float32Array(Math.max(0, Math.min(stop, end) - from));
      for (let i = 0; i < out.length; i += 1) out[i] = ring[(from + i) % capacity]!;
      return out;
    },
  };
}

/** Listening to one track, built from a frame. `line` is the engine's one line of work, which every reading holds. */
function liveOf(frame: LiveFrame, line: Permits): NonNullable<Transcriber['live']> {
  return {
    sampleRate: frame.sampleRate,
    // A start is placed up to the lead before the sound it was noticed at, and sound is judged a window at a time.
    lead: LEAD_SECONDS * frame.sampleRate + frame.window,
    listen: (bias) => listeningWith(frame, line, bias),
  };
}

function* listeningWith(frame: LiveFrame, line: Permits, bias: TranscriptBias | undefined): Operation<LiveTranscript> {
  const speaksAfter = frame.detect();
  const track = heldTrack(HELD_SECONDS * frame.sampleRate);
  /** Sound heard that does not yet fill a window, and how far the detector has judged. */
  let unjudged = new Float32Array(0);
  let judged = 0;
  let speaking = false;
  let lastStart = 0;
  let lastEnd = 0;
  /** The edge a window brings, when the detector's verdict changes with it. */
  const judge = (window: Float32Array): SpeechEdge | undefined => {
    const now = speaksAfter(window);
    judged += window.length;
    if (now === speaking) return undefined;
    speaking = now;
    if (speaking) {
      lastStart = Math.max(lastEnd, judged - LEAD_SECONDS * frame.sampleRate, 0);
      return { speaking: true, startSample: lastStart };
    }
    lastEnd = Math.max(lastStart, judged - frame.quietSeconds * frame.sampleRate);
    return { speaking: false, endSample: lastEnd };
  };
  return {
    hear(samples) {
      track.add(samples);
      const sound = new Float32Array(unjudged.length + samples.length);
      sound.set(unjudged);
      sound.set(samples, unjudged.length);
      const found: SpeechEdge[] = [];
      let at = 0;
      // A copy of each window: an engine is handed memory nothing else will write to.
      for (; at + frame.window <= sound.length; at += frame.window) {
        const edge = judge(sound.slice(at, at + frame.window));
        if (edge) found.push(edge);
      }
      unjudged = sound.slice(at);
      return found;
    },
    read: (startSample, endSample) => line.hold(function* () {
      const held = track.between(startSample, endSample);
      const parts: string[] = [];
      let language: string | undefined;
      const slack = Math.floor(0.5 * frame.sampleRate);
      for (const chunk of quietChunks(held, frame.sampleRate, frame.maxReadSamples, slack)) {
        const read = yield* frame.read(chunk, bias);
        const words = read.text.trim();
        if (words !== '') parts.push(words);
        if (read.language && language === undefined) language = read.language;
      }
      return { text: parts.join(' '), ...(language ? { language } : {}) };
    }),
    sound: (startSample, endSample) => track.between(startSample, endSample),
  };
}

/** A transcriber built from a frame: every runtime differs only in `decode`. */
export function transcriberOf(frame: TranscriberFrame): Transcriber {
  // The four admission keys, taken here so a provider can hand over its block without the block's own tuning
  // reaching `audioAdmission`, which validates every field it is given.
  const { maxBytes, maxDurationSeconds, maxChannels, maxSampleRate } = frame.tuning;
  const limits = Object.freeze(audioAdmission({ maxBytes, maxDurationSeconds, maxChannels, maxSampleRate }));
  // An engine that listens live reads off the event loop, so every reading on it, a recording's included, is made
  // one at a time: the engine is one, and two readings must not meet in it.
  const line = frame.live ? makePermits(1) : undefined;
  const decode: TranscriberFrame['decode'] = line ? (...asked) => line.hold(() => frame.decode(...asked)) : frame.decode;
  return {
    limits,
    bias: frame.bias,
    ...(frame.live && line ? { live: liveOf(frame.live, line) } : {}),
    transcribe: (attachment, hint) => call(function* () {
      const store = yield* Attachments.expect();
      const audio = resolveAudio(store, attachment, limits);
      const result = {
        audio: audio.attachment,
        representation: audio.representation,
        durationSeconds: audio.metadata.durationSeconds,
        silent: audio.metadata.silent,
        provenance: frame.provenance,
      };
      // A recording admitted as silent has nothing to decode; the engine would report the same.
      if (audio.metadata.silent) return { ...result, text: '' };
      const heard = yield* decode(audio, hint, limits);
      const terms = normalizeBiasTerms(hint).length;
      const applied: AppliedBias | undefined = terms > 0 ? { applied: frame.bias, terms } : undefined;
      return { ...result, ...heard, ...(applied ? { bias: applied } : {}) };
    }),
  };
}
