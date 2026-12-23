/**
 * Transcription on sherpa-onnx: a transducer or a whisper, both read from one bundle.
 *
 * The model arrives as a **bundle** the resolver already materialised: a directory whose `manifest.json` says which
 * family it is and which file plays which role. That statement is validated where it is read, so this provider does
 * not re-check anatomy; it states each transcription family's config and its bias once. A new family that serves
 * transcription therefore does not compile until it has both.
 *
 * **A family's bias follows its mechanism.** A transducer biases at decode time — modified beam search with a hotword
 * score, sherpa's own default of 1.5 — which is what lets a dictionary steer a name the decoder can spell but rarely
 * chooses. A whisper biases only through a prompt this provider does not use, so it declares `'none'` rather than
 * pretending, and is never handed a hotword list it cannot honour.
 *
 * **Listening live.** With a detector of speech bound beside the model, the same recogniser also reads stretches of
 * a live track. This provider states only what is the engine's: its detector's verdict on a window of sound, and a
 * reading made off the event loop. Everything else about listening is the frame's.
 *
 * @category Rig
 */
import { call } from 'effection';
import type { Operation } from 'effection';
import { waitUntilSettled } from '@lloyal-labs/lloyal-agents';
import { normalizeBiasTerms } from '@lloyal-labs/binding';
import type { BiasMechanism, TranscriptBias } from '@lloyal-labs/binding';
import { at, readManifest } from '../model-files';
import type { FamilyServing, Manifest } from '../model-files';
import { audioFile } from './audio-file';
import { sherpaModule } from './sherpa';
import type { AddonDeps } from './addon';
import type { SherpaReadWave } from './sherpa';
import { transcriberOf } from './transcriber-frame';
import type { LiveFrame } from './transcriber-frame';
import type { Transcriber } from '../transcription';
import type { ModelBlock } from './index';

export type SherpaTranscriberLoadOpts = Partial<ModelBlock<'transcription'>>;

/** The part of `sherpa-onnx-node` this provider uses. Passed in, so a test needs no native addon. */
export interface SherpaModule {
  readonly OfflineRecognizer: new (config: unknown) => SherpaRecognizer;
  readonly readWave: SherpaReadWave;
  /** The addon's detector of speech. Only listening live uses it. */
  readonly Vad?: new (config: unknown, bufferSizeInSeconds: number) => SherpaVad;
}

export interface SherpaRecognizer {
  createStream(hotwords?: string): { acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void };
  decode(stream: unknown): void;
  /** The same decode off the event loop, which a reading made again and again as speech goes on must be. */
  decodeAsync?(stream: unknown): Promise<{ text: string; lang?: string }>;
  getResult(stream: unknown): { text: string; lang?: string };
}

export interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  /** Whether the sound heard so far ends in speech. */
  isDetected(): boolean;
  /** The detector also keeps each finished stretch of speech until it is taken; nothing here reads them. */
  isEmpty(): boolean;
  pop(): void;
}

/** The engine's own numbers: 16 kHz, 80-bin features, whatever the recording was. */
const SAMPLE_RATE = 16_000;
const FEATURE_DIM = 80;
/** sherpa's documented default for the per-token hotword bonus. */
const HOTWORDS_SCORE = 1.5;

/** How much sound the detector judges at a time, at the engine's rate. */
const DETECTOR_WINDOW = 512;
/** How long quiet must last before the detector says speech has stopped, and how long sound must last before it
 *  says speech has started. The first is kept short: how long a pause ends what someone is saying is the
 *  listener's to decide, and it can only wait longer than this, never less. */
const QUIET_SECONDS = 0.2;
const SPEECH_SECONDS = 0.25;
/** The longest the detector lets one stretch of speech run before it cuts it, and how much sound it keeps. */
const LONGEST_SPEECH_SECONDS = 120;
/** How much sound one transducer read may receive: its encoder's memory grows with input length. */
const MAX_READ_SECONDS = 15;

/**
 * What each transcription family is, in the engine's terms: its configuration, and whether it can be biased. One
 * table, keyed on the family the manifest declares, so a bundle naming a family this build does not know is refused
 * rather than silently configured as something else.
 */
const ENGINE_FAMILIES: Record<FamilyServing<'transcription'>, {
  readonly config: (dir: string, files: Manifest['files']) => Record<string, unknown>;
  readonly bias: BiasMechanism;
}> = {
  transducer: {
    config: (dir, files) => ({
      transducer: { encoder: at(dir, files, 'encoder'), decoder: at(dir, files, 'decoder'), joiner: at(dir, files, 'joiner') },
      // A NeMo transducer biases through a bpe vocabulary, which a transducer bundle carries as one of its files.
      modelType: 'nemo_transducer',
      modelingUnit: 'bpe',
      bpeVocab: at(dir, files, 'bpeVocab'),
    }),
    bias: 'decode',
  },
  whisper: {
    config: (dir, files) => ({ whisper: { encoder: at(dir, files, 'encoder'), decoder: at(dir, files, 'decoder') } }),
    // A whisper biases through its prompt, not its decoder, and this provider does not use a prompt.
    bias: 'none',
  },
};

/**
 * One transcription service on sherpa-onnx.
 *
 * `modelDir` is a materialised bundle — the resolver's answer for a `bundle` format — so the family and the file names
 * come from the model rather than from a guess about its layout.
 */
export function createSherpaTranscriber(
  modelDir: string,
  opts: SherpaTranscriberLoadOpts = {},
  deps: AddonDeps<SherpaModule> = {},
  /** A materialised bundle of the detector that finds speech in live sound. With it, the transcriber listens live. */
  detectorDir?: string,
): Operation<Transcriber> {
  return call(function* () {
    const manifest = readManifest(modelDir, 'transcription');
    if (manifest === null) throw new Error('sherpa: this directory is not a materialised bundle, so there is nothing to load');
    const family = ENGINE_FAMILIES[manifest.family];
    const sherpa = sherpaModule(deps);
    const detector = detectorDir === undefined ? null : readManifest(detectorDir, 'transcription.detector');
    const recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: FEATURE_DIM },
      modelConfig: {
        ...family.config(modelDir, manifest.files),
        tokens: at(modelDir, manifest.files, 'tokens'),
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
      ...(family.bias === 'decode' ? { decodingMethod: 'modified_beam_search', hotwordsScore: HOTWORDS_SCORE } : {}),
    });

    /** Several phrases are `/`-separated, as sherpa documents; only a family that biases is offered any. */
    const hotwordsOf = (hint: TranscriptBias | undefined): string | undefined => {
      const terms = normalizeBiasTerms(hint);
      return family.bias === 'decode' && terms.length > 0 ? terms.join('/') : undefined;
    };

    const Vad = sherpa.Vad;
    const readAsync = recognizer.decodeAsync?.bind(recognizer);
    // A detector that was bound and cannot be used is a fault, never a transcriber that quietly does not listen.
    if (detectorDir !== undefined && detector === null) throw new Error('sherpa: the speech detector is not a materialised bundle, so there is nothing to listen with');
    if (detectorDir !== undefined && (Vad === undefined || readAsync === undefined)) throw new Error('sherpa: this sherpa-onnx-node cannot listen live (it has no detector of speech, or no decode off the event loop); install a newer one');
    const live: LiveFrame | undefined = detectorDir === undefined || detector === null || Vad === undefined || readAsync === undefined
      ? undefined
      : {
        sampleRate: SAMPLE_RATE,
        window: DETECTOR_WINDOW,
        maxReadSamples: MAX_READ_SECONDS * SAMPLE_RATE,
        quietSeconds: QUIET_SECONDS,
        detect() {
          const vad = new Vad({
            sileroVad: {
              model: at(detectorDir, detector.files, 'model'), threshold: 0.5, windowSize: DETECTOR_WINDOW,
              minSilenceDuration: QUIET_SECONDS, minSpeechDuration: SPEECH_SECONDS, maxSpeechDuration: LONGEST_SPEECH_SECONDS,
            },
            sampleRate: SAMPLE_RATE, numThreads: 1, provider: 'cpu', debug: 0,
          }, LONGEST_SPEECH_SECONDS);
          return (window) => {
            vad.acceptWaveform(window);
            // The detector also keeps each finished stretch until it is taken; nothing here reads them.
            while (!vad.isEmpty()) vad.pop();
            return vad.isDetected();
          };
        },
        *read(samples, hint) {
          const stream = recognizer.createStream(hotwordsOf(hint));
          stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
          const heard = yield* waitUntilSettled(readAsync(stream));
          return { text: heard.text, ...(heard.lang ? { language: heard.lang } : {}) };
        },
      };

    return transcriberOf({
      ...(live ? { live } : {}),
      tuning: opts,
      bias: family.bias,
      provenance: Object.freeze({
        model: opts.id ?? 'local',
        projector: 'none',
        sampleRate: SAMPLE_RATE,
        context: 0,
        maxTokens: 0,
      }),
      decode: (audio, hint) => audioFile(audio.bytes, path => call(function* () {
        const stream = recognizer.createStream(hotwordsOf(hint));
        const wave = sherpa.readWave(path, false);
        stream.acceptWaveform({ samples: wave.samples, sampleRate: wave.sampleRate });
        recognizer.decode(stream);
        const heard = recognizer.getResult(stream);
        return { text: heard.text, ...(heard.lang ? { language: heard.lang } : {}) };
      })),
    });
  });
}
