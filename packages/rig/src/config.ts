/**
 * A harness's configuration, declared once as data: one entry per key, saying
 * where each rung reads it (`yml`, `env`, `cli`), what it must be (`oneOf`,
 * `integer`, `check`, `path`) and what stands when no rung supplies it
 * (`default`). rig/node layers `cli > env > harness.json > harness.yml >
 * default` from it, computes provenance as it goes, validates and resolves
 * paths (`@lloyal-labs/rig/node`: `loadYml`, `loadConfig`, `saveLocalConfig`,
 * `runnerConfig`). The `abilities` family is layered for every app and
 * declared by none; `version` is rig's.
 *
 * `modelSettings` is the model family — one block per model, each key at the
 * path `harness.yml` names it by — and `attachmentSettings` the attachments
 * family, a turn's context share and the video policy, so an app spreads them
 * and declares only its own keys. Node-free: the renderer may import the table and the types it derives.
 *
 * @category Rig
 */
import type { RerankInstruction } from '@lloyal-labs/sdk';
import type { VideoCapabilities } from '@lloyal-labs/binding';
import type { BaseHarnessConfig, ConfigOriginValue, ConfigPatch } from './runner';
import { TRANSCRIPTION_RUNNERS } from './runtimes';
import { isBag } from './config-paths';
import type { Bag } from './config-paths';
import { DEFAULT_AUDIO_ADMISSION } from '@lloyal-labs/media';

/** The shape `harness.json` is written in, and the live config carries: one block per model. A version-1
 *  file, written before alpha.10 with the model keys flat, is refused by name — nothing before the alpha is
 *  carried forward. */
export const CONFIG_VERSION = 2;

/** When a change to a key takes effect. `session`: at once, for what runs next. `reload`: it names the
 *  residency (a model, a backend), so it is saved and the next launch applies it. `boot`: it is fixed for the
 *  run, so only `harness.yml` and a restart change it. */
export type ConfigTier = 'session' | 'reload' | 'boot';

/** One key's declaration. Every field is optional; a key with none is a committed-only string. */
export interface ConfigKey {
  /** Where the committed rung reads it in `harness.yml`, dotted. Absent: never committed. */
  yml?: string;
  /** The environment variable that outranks both files. */
  env?: string;
  /** The name the boot's CLI overrides carry it under. */
  cli?: string;
  /** A path: `~` expanded and made absolute at the boundary, whichever rung supplied it. */
  path?: true;
  /** A positive integer, whichever rung sets it; anything else is refused. With `min` or `max`, a whole
   *  number within them, and `min` replaces the floor of one. */
  integer?: true;
  /** The values it may take. A committed value outside them fails the load. */
  oneOf?: readonly string[];
  /** The least and most a number may be, inclusive; with `integer`, a whole one. The refusal states them, so the
   *  constraint a reader is shown is the one the load enforces. The env rung reads a decimal, which these then
   *  judge as they judge any other rung's. */
  min?: number;
  max?: number;
  /** Any other rule. A committed value that fails it fails the load; a local one falls through. */
  check?: (value: unknown) => boolean;
  /** What stands when no rung supplies a value. Makes the key always present — inside a block, only once the
   *  block is: a default never requests a model. */
  default?: unknown;
  /** When a change takes effect, for whatever offers one: a `session` key is changed with `set_config`, a
   *  `reload` key with `reload_runtime`, a `boot` key not at all while running. @default 'session' */
  applies?: ConfigTier;
  /** What the key is, in one sentence, for whoever shows it. How a change applies is `applies`'s to say, and
   *  where it is set is `yml`'s, so this says neither. */
  describe?: string;
}

/** The table: config paths (dotted) to their declarations. */
export type ConfigTable = Record<string, ConfigKey>;

/** A default's literal type widens to its primitive: `default: 'reports'` declares a string, not the word. */
type Widen<X> = X extends string ? string : X extends number ? number : X extends boolean ? boolean : X;
type ValueOf<D> =
  D extends { oneOf: readonly (infer U)[] } ? U
  : D extends { integer: true } ? number
  : D extends { min: number } | { max: number } ? number
  : D extends { check: (value: unknown) => value is infer G } ? G
  : D extends { default: infer X } ? Widen<X>
  : string;

/** `a.b.c` → `{ a: { b?: { c: V } } }`: the top-level family always present, a block under it only when a rung
 *  requested it, the leaf optional unless the key has a default. */
type Leaf<K extends string, V, Required extends boolean> =
  K extends `${infer Head}.${infer Rest}` ? { [P in Head]: Block<Rest, V, Required> }
  : Required extends true ? { [P in K]: V } : { [P in K]?: V };
type Block<K extends string, V, Required extends boolean> =
  K extends `${infer Head}.${infer Rest}` ? { [P in Head]?: Block<Rest, V, Required> }
  : Required extends true ? { [P in K]: V } : { [P in K]?: V };
/** The committed shape: every level optional, since a manifest states only what it changes. */
type YmlLeaf<K extends string, V> =
  K extends `${infer Head}.${infer Rest}` ? { [P in Head]?: YmlLeaf<Rest, V> } : { [P in K]?: V };

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
type Merge<T> = T extends (...args: never[]) => unknown ? T : T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]: Merge<T[K]> } : T;

/** The resolved config a table describes: rig's families, then every declared key at its path. */
export type ConfigOf<T extends ConfigTable> = Merge<
  BaseHarnessConfig &
  UnionToIntersection<{ [K in keyof T & string]: Leaf<K, ValueOf<T[K]>, T[K] extends { default: unknown } ? true : false> }[keyof T & string]>
>;

/** Provenance: which rung supplied each declared key, by the key itself. */
export type OriginOf<T extends ConfigTable> = { [K in keyof T & string]: ConfigOriginValue };

/** The boot's CLI overrides: each key that declared a `cli` name, under that name. */
export type CliOf<T extends ConfigTable> = {
  [K in keyof T as T[K] extends { cli: infer N extends string } ? N : never]?: ValueOf<T[K]>;
};

/** What `harness.yml` may say: each key that declared a `yml` path, at that path, plus the abilities family. */
export type YmlOf<T extends ConfigTable> = Merge<
  UnionToIntersection<{ [K in keyof T & string]: T[K] extends { yml: infer Y extends string } ? YmlLeaf<Y, ValueOf<T[K]>> : never }[keyof T & string]>
  & { abilities?: Record<string, Record<string, unknown>> }
>;

/**
 * Declare a harness's configuration. Returns the table, typed, so `ConfigOf`,
 * `OriginOf`, `CliOf` and `YmlOf` can be read off it. Refuses the keys rig owns
 * (`version`, the `abilities` family) and a key that is both a leaf and a family.
 *
 * @category Rig
 */
export function defineConfig<const T extends ConfigTable>(table: T): T {
  const keys = Object.keys(table);
  for (const key of keys) {
    if (key === 'version') throw new Error(`defineConfig: \`version\` is rig's — it is always ${CONFIG_VERSION} and never declared`);
    if (key === 'abilities' || key.startsWith('abilities.')) {
      throw new Error('defineConfig: the `abilities` family is layered for every app and never declared');
    }
    const family = keys.find((other) => other !== key && key.startsWith(`${other}.`));
    if (family) throw new Error(`defineConfig: \`${family}\` is a family under \`${key}\` and cannot also be a key`);
  }
  return Object.freeze({ ...table }) as T;
}

/** The paths a table says hold keys — `model`, `model.llm`, `defaults` — and the `abilities` family rig layers
 *  for every app. Anything else a config carries is one value. */
export function configFamilies(table: ConfigTable): Set<string> {
  const families = new Set(['abilities']);
  for (const key of Object.keys(table)) {
    const segs = key.split('.');
    for (let depth = 1; depth < segs.length; depth++) families.add(segs.slice(0, depth).join('.'));
  }
  return families;
}

function mergeInto(families: Set<string>, base: Bag, patch: Bag, at: string): Bag {
  const out: Bag = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const here = at ? `${at}.${key}` : key;
    if (value === '' || value === null) delete out[key];
    else if (families.has(here) && isBag(value)) out[key] = mergeInto(families, isBag(base[key]) ? base[key] : {}, value, here);
    else out[key] = value;
  }
  return out;
}

/**
 * Merge a patch into a config by the table: a family takes the patch's keys one by one, however deep the table
 * declares it, and everything else is one value replaced whole — an object-valued key such as `defaults.guards`,
 * an ability's config, an array. `""` — or `null` — clears a key at any depth. Never mutates either side.
 *
 * @category Rig
 */
export function mergeConfig<C extends BaseHarnessConfig>(table: ConfigTable, base: C, patch: ConfigPatch<C>): C {
  const out = mergeInto(configFamilies(table), base as unknown as Bag, patch as unknown as Bag, '');
  out.version = CONFIG_VERSION;
  return out as unknown as C;
}

/** How an embedding model pools — rig's `EmbeddingPooling`, restated as the values the key takes. */
const EMBEDDING_POOLINGS = ['mean', 'cls', 'last'] as const;

/** The KV cache types the attention layers can take — the SDK's `KvCacheType`, restated so the table stays dependency-free. */
const KV_CACHE_TYPES = ['f32', 'f16', 'bf16', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1'] as const;

/** The scoring question with its canary, as the reranker takes it at load — a manifest that would fail there fails here. */
function isRerankInstruction(v: unknown): v is RerankInstruction {
  if (!isBag(v) || typeof v.text !== 'string') return false;
  const canary = v.smokeTest;
  if (canary === 'none') return true;
  return isBag(canary) && typeof canary.query === 'string' && typeof canary.matching === 'string' && typeof canary.nonMatching === 'string'
    && typeof canary.minGap === 'number' && Number.isFinite(canary.minGap) && canary.minGap >= 0;
}

/**
 * The model family: one block per model, its keys at the path `harness.yml`
 * names them by. Spread it into `defineConfig` and declare only your own keys;
 * framework knowledge is never restated per application.
 *
 * A block's presence is the request for that model and its keys are the
 * selection: `llm` is the reasoning model and its context; `reranker` the
 * pointwise judge the abilities score with; `vision` the projector that lets
 * the reasoning model see an image, paired from the catalog when the block
 * names no id; `embedding` the encoder a harness indexes with. An absent block is a decision: no request, nothing loaded — and
 * a `default:` on a tuning key stands only once the block is present, so a
 * default never requests a model. The CUDA backend pack is the box's, not a
 * key: `lloyal backends:install` puts it there.
 *
 * @category Rig
 */
export const modelSettings = defineConfig({
  'model.llm.id': { yml: 'model.llm.id', applies: 'reload', describe: 'The catalog id of the reasoning model, fetched and digest-verified before it loads.' },
  'model.llm.path': { yml: 'model.llm.path', cli: 'modelPath', path: true, applies: 'reload', describe: 'A local .gguf for the reasoning model; outranks the catalog id.' },
  'model.llm.context': { yml: 'model.llm.context', env: 'LLAMA_CTX_SIZE', cli: 'nCtx', integer: true, applies: 'boot', describe: 'The context window of the one shared llama_context; every branch leases its cells from this budget.' },
  'model.llm.gpu': { yml: 'model.llm.gpu', env: 'LLOYAL_GPU', cli: 'gpu', oneOf: ['default', 'cuda', 'vulkan'], applies: 'boot', describe: 'The native backend the process loaded. A configured backend fails loud when unavailable, never silently CPU.' },
  'model.llm.branches': { yml: 'model.llm.branches', integer: true, applies: 'boot', describe: 'How many sequences the context holds at once (nSeqMax); each holds its own KV lease.' },
  'model.llm.kvCache': { yml: 'model.llm.kvCache', oneOf: KV_CACHE_TYPES, applies: 'boot', describe: 'The KV cache type for the attention layers: higher precision costs memory, and the reranker needs it.' },
  'model.reranker.id': { yml: 'model.reranker.id', applies: 'reload', describe: 'The catalog id of the reranker — the pointwise judge that scores what the abilities retrieve.' },
  'model.reranker.path': { yml: 'model.reranker.path', cli: 'reranker', path: true, applies: 'reload', describe: 'A local .gguf for the reranker; outranks the catalog id.' },
  'model.reranker.context': { yml: 'model.reranker.context', integer: true, default: 16384, applies: 'boot', describe: 'The reranker context; every scoring sequence leases from it.' },
  'model.reranker.instruction': { yml: 'model.reranker.instruction', check: isRerankInstruction, applies: 'boot', describe: 'The scoring question and its canary — what relevant means for every ability sharing the reranker.' },
  'model.vision.id': { yml: 'model.vision.id', applies: 'reload', describe: 'The catalog id of the vision projector; unset, the one the catalog pairs with the reasoning model.' },
  'model.vision.path': { yml: 'model.vision.path', path: true, applies: 'reload', describe: 'A local .gguf for the vision projector; outranks the catalog id.' },
  'model.vision.minTokens': { yml: 'model.vision.minTokens', integer: true, applies: 'reload', describe: 'The floor on how many tokens one image is projected into; grounding tasks want it high.' },
  'model.vision.maxTokens': { yml: 'model.vision.maxTokens', integer: true, applies: 'reload', describe: 'The ceiling on what one image costs in context cells; lower it to fit more images.' },
  'model.embedding.id': { yml: 'model.embedding.id', applies: 'reload', describe: 'The catalog id of the embedding model — the encoder a harness indexes with, one vector per input. A block that names no model takes EmbeddingGemma 2 and its projector: one space for text, images, video and sound.' },
  'model.embedding.path': { yml: 'model.embedding.path', path: true, applies: 'reload', describe: 'A local .gguf for the embedding model; outranks the catalog id.' },
  'model.embedding.context': { yml: 'model.embedding.context', integer: true, applies: 'boot', describe: 'The most tokens one input may embed as; a longer input is refused, never truncated. Unset, a catalog model takes the context its entry gives, and a local file 2,048; a catalog model refuses more than it was trained to read.' },
  'model.embedding.pooling': { yml: 'model.embedding.pooling', oneOf: EMBEDDING_POOLINGS, applies: 'boot', describe: 'How the model folds token states into one vector — its own property; a catalog id carries it, a local file must say.' },
  'model.embedding.projector.id': { yml: 'model.embedding.projector.id', applies: 'reload', describe: 'The projector a multimodal embedding model reads images, video and sound through; otherwise paired from the embedding model in the catalog. A text-only model has none.' },
  'model.embedding.projector.path': { yml: 'model.embedding.projector.path', path: true, applies: 'reload', describe: 'A local projector for the embedding model; outranks its catalog id.' },
  'model.embedding.vision.minTokens': { yml: 'model.embedding.vision.minTokens', integer: true, applies: 'reload', describe: 'The floor on how many tokens the embedding projector reads one image or frame as: detail against cost. A catalog projector refuses a value outside the range it was trained for.' },
  'model.embedding.vision.maxTokens': { yml: 'model.embedding.vision.maxTokens', integer: true, applies: 'reload', describe: 'The ceiling on what one image or frame costs the embedding context; lower it to fit more frames in one input.' },
  'model.transcription.runner': { yml: 'model.transcription.runner', oneOf: [...TRANSCRIPTION_RUNNERS], default: TRANSCRIPTION_RUNNERS[0], applies: 'boot', describe: 'Which runtime transcribes: llama.cpp, which loads a decoder beside its audio projector; sherpa-onnx, which opens a bundle of the model\'s files and needs no projector; or the Cactus engine, which loads one .cact archive and needs no projector.' },
  'model.transcription.id': { yml: 'model.transcription.id', applies: 'reload', describe: 'The catalog id of the speech transcription model.' },
  'model.transcription.path': { yml: 'model.transcription.path', path: true, applies: 'reload', describe: 'A local transcription decoder; outranks the catalog id.' },
  'model.transcription.projector.id': { yml: 'model.transcription.projector.id', applies: 'reload', describe: 'The audio projector; otherwise paired from the transcription decoder in the catalog.' },
  'model.transcription.projector.path': { yml: 'model.transcription.projector.path', path: true, applies: 'reload', describe: 'A local audio projector; outranks its catalog id.' },
  'model.transcription.detector.id': { yml: 'model.transcription.detector.id', applies: 'reload', describe: 'The catalog id of the detector that finds speech in live sound; unset, the one a runtime that listens live pairs by itself.' },
  'model.transcription.detector.path': { yml: 'model.transcription.detector.path', path: true, applies: 'reload', describe: 'A local bundle of a speech detector; outranks its catalog id.' },
  'model.transcription.context': { yml: 'model.transcription.context', integer: true, default: 4096, applies: 'boot', describe: 'The context budget shared by one transcription and its generated text.' },
  'model.transcription.maxTokens': { yml: 'model.transcription.maxTokens', integer: true, default: 512, applies: 'boot', describe: 'The output token ceiling; an unfinished transcript is refused.' },
  'model.transcription.maxBytes': { yml: 'model.transcription.maxBytes', integer: true, default: DEFAULT_AUDIO_ADMISSION.maxBytes, applies: 'boot', describe: 'The largest encoded recording admitted for transcription.' },
  'model.transcription.maxDurationSeconds': { yml: 'model.transcription.maxDurationSeconds', integer: true, default: DEFAULT_AUDIO_ADMISSION.maxDurationSeconds, applies: 'boot', describe: 'The maximum recording duration.' },
  'model.transcription.maxChannels': { yml: 'model.transcription.maxChannels', integer: true, default: DEFAULT_AUDIO_ADMISSION.maxChannels, applies: 'boot', describe: 'The maximum number of channels in a recording.' },
  'model.transcription.maxSampleRate': { yml: 'model.transcription.maxSampleRate', integer: true, default: DEFAULT_AUDIO_ADMISSION.maxSampleRate, applies: 'boot', describe: 'The maximum input sample rate before native resampling.' },
  'model.transcription-turn-detection.id': { yml: 'model.transcription-turn-detection.id', applies: 'reload', describe: 'The catalog id of the turn detection model: what says, when someone stops speaking, whether they have finished or only paused.' },
  'model.transcription-turn-detection.path': { yml: 'model.transcription-turn-detection.path', path: true, applies: 'reload', describe: 'A local turn detection model bundle; outranks the catalog id.' },
  'model.speech.id': { yml: 'model.speech.id', applies: 'reload', describe: 'The catalog id of the speech model: what a harness answers aloud with.' },
  'model.speech.path': { yml: 'model.speech.path', path: true, applies: 'reload', describe: 'A local speech model bundle; outranks the catalog id.' },
  'model.speech.voice.path': { yml: 'model.speech.voice.path', path: true, applies: 'reload', describe: 'A recording of the voice to speak in, in place of the one the model ships with. The speaker must have agreed to it.' },
  'model.ocr.id': { yml: 'model.ocr.id', applies: 'reload', describe: 'The catalog id of the OCR model bundle: text read from a detail image beside the vision input.' },
  'model.ocr.path': { yml: 'model.ocr.path', path: true, applies: 'reload', describe: 'A local OCR model bundle; outranks the catalog id.' },
});

/** The model family as the layering resolves it: one block per model, present when a rung requested it. */
export type ModelFamily = ConfigOf<typeof modelSettings>['model'];

/**
 * How a clip is sampled when nothing says otherwise: llama.cpp's own video
 * defaults (4 fps, a timestamp every 5 s), a frame cap that keeps a clip within
 * a working context, and a longest edge that keeps each frame's projection
 * small. A clip longer than `maxFrames / fps` is sampled more sparsely.
 *
 * @category Rig
 */
export const DEFAULT_VIDEO_SAMPLING: VideoCapabilities['sampling'] = Object.freeze({
  fps: 4,
  timestampIntervalMs: 5000,
  maxFrames: 64,
  maxEdgePx: 640,
  soundtrackWindowMs: 5000,
});

/**
 * The attachments family: how much of the context a turn's attachments may
 * fill, and the policy a video is sampled and composed under. Spread it into
 * `defineConfig` beside `modelSettings`. Each bound is stated by the refusal of
 * a value outside it. The time-mark interval is not a setting: composition
 * derives it from the frames, and setting it by hand would stop them fusing.
 *
 * @category Rig
 */
export const attachmentSettings = defineConfig({
  'attachments.context': {
    yml: 'attachments.context', min: 0.1, max: 1, default: 1, applies: 'session',
    describe: 'The share of the context a turn\'s attachments may fill, which the app passes to `admitted`. A tenth is the least: in a 4,096-cell context that holds one 640-pixel frame, about 410 cells.',
  },
  // The video keys are `boot` because the page samples by the copy of the policy it was described, and nothing
  // tells it of a change. The host reads them each time it is asked (`useVideoCommands`), which is the seam for
  // a host that announces its policy to every sampler.
  'attachments.video.fps': {
    yml: 'attachments.video.fps', min: 0.1, max: 30, default: DEFAULT_VIDEO_SAMPLING.fps, applies: 'boot',
    describe: 'Frames a second a video is sampled at, up to its frame cap; a longer clip is sampled more sparsely. Past 30 a source rarely has more distinct frames, and repeats are dropped; under 0.1 a moment of speech has no picture.',
  },
  'attachments.video.maxFrames': {
    yml: 'attachments.video.maxFrames', integer: true, min: 1, max: 3600, default: DEFAULT_VIDEO_SAMPLING.maxFrames, applies: 'boot',
    describe: 'The most frames one video keeps. What a video costs is still measured when it is attached, and refused if it does not fit; 3,600 is an hour at one frame a second.',
  },
  'attachments.video.maxEdgePx': {
    yml: 'attachments.video.maxEdgePx', integer: true, min: 64, max: 1920, default: DEFAULT_VIDEO_SAMPLING.maxEdgePx, applies: 'boot',
    describe: 'The longest edge a frame is scaled to, in pixels: detail against tokens per frame. 1,920 is a full HD frame; under 64 a frame shows nothing to read.',
  },
  'attachments.video.soundtrackWindowSeconds': {
    yml: 'attachments.video.soundtrackWindowSeconds', min: 1, max: 60, default: DEFAULT_VIDEO_SAMPLING.soundtrackWindowMs / 1000, applies: 'boot',
    describe: 'How long each window a video\'s soundtrack is cut into runs, in seconds. Each window is transcribed and heard on its own and becomes one caption: shorter gives finer captions, search by sound and placement of what was said, longer gives fewer transcriptions. Cut at the quietest point near its end, and never longer than the services that hear admit. Under 1 a window holds no word; past 60 no service admits one by default.',
  },
  'attachments.video.maxDurationSeconds': {
    yml: 'attachments.video.maxDurationSeconds', integer: true, min: 1, max: 86_400, applies: 'boot',
    describe: 'The longest clip a harness takes, refused before any byte is pushed; unset, a clip of any length is taken. Length costs upload and one transcription per soundtrack window. A limit set here is at most a day.',
  },
});
