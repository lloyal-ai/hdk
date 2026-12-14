/**
 * Turn detection on the ONNX runtime: a model that hears the end of a turn and says how likely it is over.
 *
 * The model arrives as a **bundle** the resolver already materialised: a directory whose `manifest.json` says which
 * family it is and which file is its model. This provider states each family's own terms once: how much sound it
 * judges, at what rate, where a shorter turn sits in that window, and what it is handed in place of sound.
 *
 * @category Rig
 */
import { resource } from 'effection';
import type { Operation } from 'effection';
import { waitUntilSettled } from '@lloyal-labs/lloyal-agents';
import { acquire } from '../acquire';
import { at, readManifest } from '../model-files';
import type { FamilyServing } from '../model-files';
import type { AddonDeps } from './addon';
import { onnxModule } from './onnx';
import { WHISPER_FEATURES, whisperFeatures } from './whisper-features';
import type { TurnDetector } from '../turn-detection';
import type { ModelBlock } from './index';

export type OnnxTurnDetectorLoadOpts = Partial<ModelBlock<'transcription-turn-detection'>>;

/** The part of `onnxruntime-node` this provider uses. Passed in, so a test needs no native addon. */
export interface OnnxModule {
  readonly InferenceSession: { create(path: string, options?: unknown): Promise<OnnxSession> };
  readonly Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown;
}

export interface OnnxSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { readonly data: ArrayLike<number | bigint> }>>;
  release(): Promise<void>;
}

/**
 * What each turn detection family is, in the engine's terms. One table, keyed on the family the manifest declares,
 * so a bundle naming a family this build does not know is refused rather than run as something else.
 */
const ENGINE_FAMILIES: Record<FamilyServing<'transcription-turn-detection'>, {
  readonly sampleRate: number;
  /** How much of a turn's end it judges, in seconds. A shorter turn sits at the end, with silence before it. */
  readonly seconds: number;
  /** What the model is handed for a window of sound, and the shape it takes it in. */
  readonly input: (window: Float32Array) => { data: Float32Array; dims: readonly number[] };
}> = {
  // Pipecat's Smart Turn: Whisper's encoder under a classifier, so it hears Whisper's features of eight seconds.
  'smart-turn': {
    sampleRate: WHISPER_FEATURES.sampleRate,
    seconds: 8,
    input: (window) => ({ data: whisperFeatures(window), dims: [1, WHISPER_FEATURES.bands, window.length / WHISPER_FEATURES.hop] }),
  },
};

/**
 * One turn detection service on the ONNX runtime.
 *
 * `modelDir` is a materialised bundle, so the family and the model's file name come from the model. A `resource()`:
 * the engine is let go when the scope that bound it ends.
 */
export function createOnnxTurnDetector(
  modelDir: string,
  _opts: OnnxTurnDetectorLoadOpts = {},
  deps: AddonDeps<OnnxModule> = {},
): Operation<TurnDetector> {
  return resource<TurnDetector>(function* (provide) {
    const manifest = readManifest(modelDir, 'transcription-turn-detection');
    if (manifest === null) throw new Error('onnx: this directory is not a materialised bundle, so there is nothing to load');
    const family = ENGINE_FAMILIES[manifest.family];
    const onnx = onnxModule(deps);
    // One turn is judged at a time and the model is small: a second pool of threads would only wait on the first.
    const session = yield* acquire(() => onnx.InferenceSession.create(at(modelDir, manifest.files, 'model'), {
      executionMode: 'sequential', interOpNumThreads: 1, graphOptimizationLevel: 'all',
    }), (made) => made.release());
    const [input, output] = [session.inputNames[0]!, session.outputNames[0]!];
    const window = family.seconds * family.sampleRate;

    yield* provide({
      sampleRate: family.sampleRate,
      window,
      *ended(sound) {
        const heard = new Float32Array(window);
        const end = sound.length > window ? sound.subarray(sound.length - window) : sound;
        heard.set(end, window - end.length);
        const { data, dims } = family.input(heard);
        const answered = yield* waitUntilSettled(session.run({ [input]: new onnx.Tensor('float32', data, dims) }));
        return Number(answered[output]!.data[0]);
      },
    });
  });
}
