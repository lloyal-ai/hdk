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
 * @category Rig
 */
import { call } from 'effection';
import type { Operation } from 'effection';
import { normalizeBiasTerms } from '@lloyal-labs/binding';
import type { BiasMechanism } from '@lloyal-labs/binding';
import { readManifest } from '../model-files';
import type { FamilyServing, Manifest } from '../model-files';
import { audioFile } from './audio-file';
import { at, sherpaModule } from './sherpa';
import type { SherpaDeps, SherpaReadWave } from './sherpa';
import { transcriberOf } from './transcriber-frame';
import type { Transcriber } from '../transcription';
import type { ModelBlock } from './index';

export type SherpaTranscriberLoadOpts = Partial<ModelBlock<'transcription'>>;

/** The part of `sherpa-onnx-node` this provider uses. Passed in, so a test needs no native addon. */
export interface SherpaModule {
  readonly OfflineRecognizer: new (config: unknown) => SherpaRecognizer;
  readonly readWave: SherpaReadWave;
}

export interface SherpaRecognizer {
  createStream(hotwords?: string): { acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void };
  decode(stream: unknown): void;
  getResult(stream: unknown): { text: string; lang?: string };
}

/** The engine's own numbers: 16 kHz, 80-bin features, whatever the recording was. */
const SAMPLE_RATE = 16_000;
const FEATURE_DIM = 80;
/** sherpa's documented default for the per-token hotword bonus. */
const HOTWORDS_SCORE = 1.5;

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
  deps: SherpaDeps<SherpaModule> = {},
): Operation<Transcriber> {
  return call(function* () {
    const manifest = readManifest(modelDir, 'transcription');
    if (manifest === null) throw new Error('sherpa: this directory is not a materialised bundle, so there is nothing to load');
    const family = ENGINE_FAMILIES[manifest.family];
    const sherpa = sherpaModule(deps);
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

    return transcriberOf({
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
        const terms = normalizeBiasTerms(hint);
        // Several phrases are `/`-separated, as sherpa documents; only a family that biases is offered any.
        const hotwords = family.bias === 'decode' && terms.length > 0 ? terms.join('/') : undefined;
        const stream = recognizer.createStream(hotwords);
        const wave = sherpa.readWave(path, false);
        stream.acceptWaveform({ samples: wave.samples, sampleRate: wave.sampleRate });
        recognizer.decode(stream);
        const heard = recognizer.getResult(stream);
        return { text: heard.text, ...(heard.lang ? { language: heard.lang } : {}) };
      })),
    });
  });
}
