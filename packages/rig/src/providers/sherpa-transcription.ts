/**
 * Transcription on sherpa-onnx: a transducer or a whisper, both read from one bundle.
 *
 * The engine is an addon the app installs, not something this repository ships: `sherpa-onnx-node` is an optional peer
 * dependency, so a harness that keeps the default runtime pays nothing. Its absence is declared through the runtime's
 * `needs`, which the machine step asks before any download — the same gate that answers "the Cactus engine is not on
 * this machine".
 *
 * The model arrives as a **bundle** the resolver already materialised: a directory whose `manifest.json` says which
 * family it is and which file plays which role. That statement is validated where it is read, so this provider does
 * not re-check anatomy; it reads the same family table and states each family's config and its bias once. A new
 * family therefore does not compile until it has both.
 *
 * **A family's bias follows its mechanism.** A transducer biases at decode time — modified beam search with a hotword
 * score, sherpa's own default of 1.5 — which is what lets a dictionary steer a name the decoder can spell but rarely
 * chooses. A whisper biases only through a prompt this provider does not use, so it declares `'none'` rather than
 * pretending, and is never handed a hotword list it cannot honour.
 *
 * @category Rig
 */
import { join } from 'node:path';
import { call } from 'effection';
import type { Operation } from 'effection';
import { normalizeBiasTerms } from '@lloyal-labs/binding';
import type { BiasMechanism } from '@lloyal-labs/binding';
import { readManifest } from '../model-files';
import type { Manifest } from '../model-files';
import { audioFile } from './audio-file';
import { transcriberOf } from './transcriber-frame';
import type { Transcriber } from '../transcription';
import type { ModelBlock } from './index';

export type SherpaTranscriberLoadOpts = Partial<ModelBlock<'transcription'>>;

/** The part of `sherpa-onnx-node` this provider uses. Passed in, so a test needs no native addon. */
export interface SherpaModule {
  readonly OfflineRecognizer: new (config: unknown) => SherpaRecognizer;
  readonly readWave: (file: string, enableExternalBuffer?: boolean) => { readonly samples: Float32Array; readonly sampleRate: number };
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
 * What each family is, in the engine's terms: its configuration, and whether it can be biased. One table, keyed on the
 * family the manifest declares, so a bundle naming a family this build does not know is refused rather than silently
 * configured as something else.
 */
const FAMILIES: Record<Manifest['family'], {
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

/** Why this machine cannot run the sherpa runtime: the addon is a peer dependency, so someone has to install it. */
export function sherpaNeeds(of: { env: NodeJS.ProcessEnv }): string | undefined {
  try {
    resolveAddon(of.env);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * What a caller may substitute: the environment the boot was given, and a module in place of the installed addon.
 */
export interface SherpaDeps {
  /** The environment the boot was given, so the addon is resolved the way the gate answered it. */
  readonly env?: NodeJS.ProcessEnv;
  /** A module in place of the installed one — a test's fake, never a second rule for finding it. */
  readonly load?: () => SherpaModule;
}

/**
 * One transcription service on sherpa-onnx.
 *
 * `modelDir` is a materialised bundle — the resolver's answer for a `bundle` format — so the family and the file names
 * come from the model rather than from a guess about its layout.
 */
export function createSherpaTranscriber(
  modelDir: string,
  opts: SherpaTranscriberLoadOpts = {},
  deps: SherpaDeps = {},
): Operation<Transcriber> {
  const env = deps.env ?? process.env;
  return call(function* () {
    const manifest = readManifest(modelDir);
    if (manifest === null) throw new Error('sherpa: this directory is not a materialised bundle, so there is nothing to load');
    const family = FAMILIES[manifest.family];
    const sherpa = deps.load ? deps.load() : loadSherpa(env);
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
        // Samples in memory the runtime owns: the addon's default is an external buffer, which an Electron host refuses,
        // and a provider must not depend on which host runs it.
        const wave = sherpa.readWave(path, false);
        stream.acceptWaveform({ samples: wave.samples, sampleRate: wave.sampleRate });
        recognizer.decode(stream);
        const heard = recognizer.getResult(stream);
        return { text: heard.text, ...(heard.lang ? { language: heard.lang } : {}) };
      })),
    });
  });
}

/** A role's file, as an absolute path. `readManifest` has already refused a bundle that lacks a role its family
 *  requires, so there is nothing left to check here. */
function at(dir: string, files: Manifest['files'], role: string): string {
  return join(dir, files[role]!);
}

/**
 * Where the addon is: **the application's**, not this package's.
 *
 * A peer dependency is the consumer's to install, and this package may be linked or hoisted somewhere else entirely
 * (a workspace, a `link-local` checkout), so resolution starts from the working directory the harness runs in — the
 * same one its own `node_modules` sits in — and falls back to this file's own position for a hoisted install.
 * `LLOYAL_SHERPA_MODULE` names a package installed elsewhere: a packaging step, a CI image that installs it once, or a
 * developer trying a new pin before the peer range moves.
 */
function resolveAddon(env: NodeJS.ProcessEnv): string {
  const from = env.LLOYAL_SHERPA_MODULE;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return from
      ? require.resolve(from, { paths: [process.cwd()] })
      : require.resolve('sherpa-onnx-node', { paths: [process.cwd(), __dirname] });
  } catch {
    // The one place that says what is missing, and why *this* machine is missing it.
    throw new Error(
      from
        ? `sherpa: no-addon (LLOYAL_SHERPA_MODULE names ${from}, which does not resolve as sherpa-onnx-node)`
        : 'sherpa: no-addon (the sherpa runtime needs the sherpa-onnx-node addon: npm i sherpa-onnx-node, or set ' +
          'LLOYAL_SHERPA_MODULE to one installed elsewhere; or set model.transcription.runner to another runtime)',
    );
  }
}

/** Load the addon, or say what to install — the plan says so earlier, and this is the backstop. */
function loadSherpa(env: NodeJS.ProcessEnv): SherpaModule {
  // Resolution's own failure speaks for itself; this only wraps a package that resolves and will not load.
  const at = resolveAddon(env);
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(at) as SherpaModule;
  } catch (err) {
    throw new Error(`sherpa: no-addon (${at} is not loadable: ${err instanceof Error ? err.message : String(err)})`);
  }
}
