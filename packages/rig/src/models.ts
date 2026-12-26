/**
 * Model catalog + verified, project-local resolution/fetch.
 *
 * The platform's curated default models, and the one walk that turns a
 * `harness.yml` model spec + a role into a concrete archive path — fetching
 * into the project's `models/<role>/<id><ext>` slot on first use, **fail-closed
 * digest-verified** against the catalog's `sha256`. This lives in the platform
 * (a dep of the generated project), not in user-editable scaffold code, so the
 * integrity check can't be weakened downstream — the same trust bar as the
 * signed ability channel, from the opposite direction.
 *
 * Node-only (node:fs / node:crypto / streaming fetch). Import from
 * `@lloyal-labs/rig/node`.
 *
 * @packageDocumentation
 * @category Rig
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Service } from './services';
export { Stopped } from './stops';
import { openBundle } from './model-files';
import type { OpenOpts } from './model-files';
import { isStop, stopped, Stopped } from './stops';
import { stage, sweepAbandonedPartials } from './partials';
export { sweepAbandonedPartials } from './partials';
import type { modelSettings } from './config';
import type { EmbeddingFraming, EmbeddingPooling } from './retrieval';
import type { MachineClass } from './machine';

/** The model roles a harness provisions — the slot `models/<role>/` each is kept in: the reasoning model, and
 *  every service by its name. */
type SelectionRole<K> = K extends `model.${infer Role}.id` ? Role : never;
export type ModelRole = SelectionRole<keyof typeof modelSettings>;

/**
 * A curated default model. `sha256` is the platform trust root — every catalog
 * fetch is verified against it, fail-closed. It never lives in `harness.yml`; a
 * dropped or `path:`-referenced weight is trusted by possession.
 */
export interface ModelCatalogEntry {
  /** Stable id; the on-disk slot is `models/<role>/<id><ext>`, `ext` from this entry's `format`. */
  id: string;
  role: ModelRole;
  /** Human label for progress + errors. */
  label: string;
  /** Download URLs in fallback order (upstream first, lloyal mirror second). */
  urls: string[];
  /** Fail-closed digest, lowercase hex. */
  sha256: string;
  /** Approx size, for a progress ETA when Content-Length is absent. */
  sizeBytes: number;
  /** The archive this entry is. Absent means `gguf`; a runtime that opens another format refuses a mismatch
   *  rather than fetching a file it cannot read. */
  format?: ArchiveFormat;
  /** The context (nCtx) the model takes when the harness sets none: rig binds an embedding model at it, and the
   *  `lloyal-ai` CLI, from its own copy of this catalog, writes an llm's into a new project's `harness.yml`. */
  recommendedContext?: number;
  /** LLM entries only: the id of this model's vision projector (role `vision`). One vision tower serves every
   *  quant of the same model, so a `model.vision` block that names no id takes this one. */
  vision?: string;
  /** LLM entries only: the smallest machine this model runs on. The boot refuses a box under that class's
   *  floor BEFORE fetching anything. A projector and a reranker ride their llm's choice, so neither declares one. */
  machineClass?: MachineClass;
  /** Embedding entries only: how this model pools its token states — the model's own property, so the
   *  provider never has to guess and a `path:` model has to say. */
  pooling?: EmbeddingPooling;
  /** Embedding entries only: the text the model's card asks for before each task's inputs. */
  framing?: EmbeddingFraming;
  /** Embedding entries only: the widths the model was trained to be cut to, its own width first. */
  dimensions?: readonly number[];
  /** The projector a transcription decoder or a multimodal embedding model is paired with. */
  projector?: string;
  /** Embedding entries only: the most tokens the model was trained to read as one input, as its card gives it
   *  for the runtime that loads it. A file's own header can claim more than the model was trained for. */
  trainedContext?: number;
  /** Projector entries only: the range of tokens the projector reads one image as, as it was trained. The runtime
   *  takes a setting outside it as given, so the range is what refuses one. */
  imageTokens?: { min: number; max: number };
}

const USER_AGENT = '@lloyal-labs/rig model-fetch';

/**
 * A path segment safe to interpolate into `models/<role>/<id><ext>` — a plain
 * name: no path separators, no `..`, no leading dot. Guards a config `id` or
 * `role` from escaping the project's `models/` directory.
 */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function assertSafeSegment(kind: 'role' | 'id' | 'bundle name', value: string): void {
  if (!SAFE_SEGMENT.test(value) || value.includes('..')) {
    throw new Error(
      `Invalid model ${kind} "${value}": expected a plain name ` +
        `([A-Za-z0-9][A-Za-z0-9._-]*), with no path separators or "..".`,
    );
  }
}

/** The archive an id is: what its catalog entry says, GGUF when the entry names none, or — for an id this catalog
 *  does not know — the format the caller's runtime opens. The ONE owner of that fallback, so a caller that knows
 *  the runtime and one that does not still agree about where the id lives. */
export function formatOf(role: ModelRole, id: string, preferred: ArchiveFormat = 'gguf'): ArchiveFormat {
  const entry = catalogEntry(role, id);
  return entry === undefined ? preferred : entry.format ?? 'gguf';
}

/** Where a catalog id lives once fetched — ONE derivation of the slot, so a caller asking "is this here?" and the
 *  resolver deciding "must I fetch this?" can never disagree: both pass the runtime's format and read the entry's
 *  through {@link formatOf}. */
export function modelSlot(projectRoot: string, role: ModelRole, id: string, preferred: ArchiveFormat = 'gguf'): string {
  return path.join(projectRoot, slotOf(role, id, preferred));
}

/** The relative slot for an id of a given format — the one place the layout is spelled, guards included. */
function slotPath(role: ModelRole, id: string, format: ArchiveFormat): string {
  assertSafeSegment('role', role);
  assertSafeSegment('id', id);
  return path.posix.join('models', role, `${id}${ARCHIVES[format].extension}`);
}

/** The slot a catalog id fills: its entry's format decides the extension, else the runtime's. */
export function slotOf(role: ModelRole, id: string, preferred: ArchiveFormat = 'gguf'): string {
  return slotPath(role, id, formatOf(role, id, preferred));
}

/** Whether a catalog id is already on disk — what a boot asks before deciding whether there is anything to
 *  acquire at all. */
export function isModelPresent(projectRoot: string, role: ModelRole, id: string, preferred: ArchiveFormat = 'gguf'): boolean {
  return fs.existsSync(modelSlot(projectRoot, role, id, preferred));
}

/**
 * The platform's default catalog. Extend by adding an entry — no plumbing
 * change. `id`s name the model (`qwen3.5-4b`), matching the on-disk slot
 * `models/<role>/<id><ext>`, `ext` from the entry's `format`.
 */

/** nomic-embed-text v1.5's prefixes, from its card: required, and the space after each colon is part of it. */
const NOMIC_EMBED_FRAMING: EmbeddingFraming = {
  search: { query: 'search_query: ', document: 'search_document: ' },
  classification: { query: 'classification: ', document: 'classification: ' },
  clustering: { query: 'clustering: ', document: 'clustering: ' },
};

/** EmbeddingGemma 2's framing, from its card and its sentence-transformers prompts: a query names its task, a
 *  document its title, `none` without one; the symmetric tasks frame every input as a query. */
const EMBEDDINGGEMMA_2_FRAMING: EmbeddingFraming = {
  search: { query: 'task: search result | query: ', document: 'title: none | text: ', titled: 'title: {title} | text: ' },
  'question-answering': { query: 'task: question answering | query: ', document: 'title: none | text: ', titled: 'title: {title} | text: ' },
  'fact-checking': { query: 'task: fact checking | query: ', document: 'title: none | text: ', titled: 'title: {title} | text: ' },
  'code-retrieval': { query: 'task: code retrieval | query: ', document: 'title: none | text: ', titled: 'title: {title} | text: ' },
  classification: { query: 'task: classification | query: ', document: 'task: classification | query: ' },
  clustering: { query: 'task: clustering | query: ', document: 'task: clustering | query: ' },
  similarity: { query: 'task: sentence similarity | query: ', document: 'task: sentence similarity | query: ' },
};
export const MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    id: 'whistle', role: 'transcription', label: 'Whistle 60M · Cactus', format: 'cact',
    // Our mirror first: 16.9 MB, digest-pinned below, byte-identical to the upstream model card's file.
    urls: [
      'https://models.lloyal.ai/whistle.cact',
      'https://huggingface.co/Cactus-Compute/whistle/resolve/88cb00eeb8928ddbcd410b491584f938ba030b07/whistle.cact',
    ],
    sha256: 'b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb',
    sizeBytes: 16_919_407,
  },
  {
    id: 'parakeet-tdt-0.6b-v2-int8', role: 'transcription', label: 'Parakeet TDT 0.6B v2 · int8',
    // Our repack: the same weights, as one `.tar.gz` whose manifest names everything a transducer needs.
    format: 'bundle',
    // The name carries the digest's prefix: a replaced artifact must get a new URL, or a CDN edge serves the old bytes
    // to a client whose whole job is to refuse them.
    urls: ['https://models.lloyal.ai/parakeet-tdt-0.6b-v2-int8-1649a259.tar.gz'],
    sha256: '1649a259d4a7987874bf8d741d0a479efdc5fbc7fc531256da74cb8dca168cb2',
    sizeBytes: 473_136_265,
  },
  {
    id: 'silero-vad', role: 'transcription.detector', label: 'Silero VAD · v4',
    // Our repack: the detector as sherpa-onnx distributes it (16 kHz), with the MIT licence it is shared under.
    format: 'bundle',
    urls: ['https://models.lloyal.ai/silero-vad-fda1d14d.tar.gz'],
    sha256: 'fda1d14dcf77c945e746a0a24abc2be4f9d8ee459fa0b6f6fe0b00107551de17',
    sizeBytes: 510_061,
  },
  {
    id: 'smart-turn-v3.2', role: 'transcription-turn-detection', label: 'Smart Turn v3.2 · CPU',
    // Our repack: Pipecat's CPU export, byte-identical to the file on its model card, with the BSD 2-Clause licence
    // it is shared under, as one `.tar.gz` whose manifest names both.
    format: 'bundle',
    urls: ['https://models.lloyal.ai/smart-turn-v3.2-28febd52.tar.gz'],
    sha256: '28febd522282bea6df015d2df012c9a4bd21ba1e6bed70491ff8eeeda328ab2b',
    sizeBytes: 7_547_846,
  },
  {
    id: 'pocket-tts-int8', role: 'speech', label: 'Pocket TTS · int8',
    // Our repack: Kyutai's weights as sherpa-onnx distributes them, with the voice the model speaks in (Alba MacKenna,
    // "casual") and the licence both are shared under, CC BY 4.0, as one `.tar.gz` whose manifest names every file.
    format: 'bundle',
    urls: ['https://models.lloyal.ai/pocket-tts-int8-fd3891ad.tar.gz'],
    sha256: 'fd3891ad88a67783103c56c9ba23f7407a099d15f152c97b88b1d9cccb4ff4d3',
    sizeBytes: 109_094_083,
  },
  {
    id: 'pocket-tts-2026-10-int8', role: 'speech', label: 'Pocket TTS · October 2026 · int8',
    // Our own export of Kyutai's later English weights, which read years and sentence-final numbers the earlier ones
    // misread. Packed as the entry above is: Alba MacKenna's voice and the CC BY 4.0 licence inside one `.tar.gz`.
    format: 'bundle',
    urls: ['https://models.lloyal.ai/pocket-tts-2026-10-int8-b4046093.tar.gz'],
    sha256: 'b40460933030cff6da31ac19a8843f3d937d85c682c34cdcf395edb6776cd261',
    sizeBytes: 99_967_058,
  },
  {
    id: 'pp-ocrv6-small', role: 'ocr', label: 'PP-OCRv6 Small · ONNX',
    // Our repack: PaddleOCR's small detection and recognition ONNX models with the recognition dictionary and the
    // Apache-2.0 licence both are shared under, as one .tar.gz whose manifest names every file.
    format: 'bundle',
    urls: ['https://models.lloyal.ai/pp-ocrv6-small-ebd69bbb.tar.gz'],
    sha256: 'ebd69bbb8d0bcc90a14b6463d12328bcaf70a0243232fb52fd3c93ad3541e66b',
    sizeBytes: 26_103_402,
  },
  {
    id: 'qwen3-asr-0.6b-q8', role: 'transcription', label: 'Qwen3-ASR 0.6B · Q8_0',
    urls: [
      'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/928ab958557df9aa2ef1c93e0e83c7ad0933fae2/Qwen3-ASR-0.6B-Q8_0.gguf',
      'https://models.lloyal.ai/Qwen3-ASR-0.6B-Q8_0.gguf',
    ],
    sha256: 'bca259818b50ca7c4c05e9bdb35a5dc04fa039653a6d6f3f0f331f96f6aa1971',
    sizeBytes: 804_749_248, recommendedContext: 4096, projector: 'qwen3-asr-0.6b-mmproj-q8',
  },
  {
    id: 'qwen3-asr-0.6b-mmproj-q8', role: 'transcription.projector', label: 'Qwen3-ASR 0.6B audio projector · Q8_0',
    urls: [
      'https://huggingface.co/ggml-org/Qwen3-ASR-0.6B-GGUF/resolve/928ab958557df9aa2ef1c93e0e83c7ad0933fae2/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
      'https://models.lloyal.ai/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf',
    ],
    sha256: '41a342b5e4c514e968cb756de6cd1b7be39eff43c44c57a2ef5fc6522e36603d',
    sizeBytes: 214_392_480,
  },
  {
    id: 'qwen3.5-4b',
    role: 'llm',
    label: 'Qwen3.5 4B · Q4_K_M',
    urls: [
      'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf',
      'https://models.lloyal.ai/Qwen3.5-4B-Q4_K_M.gguf',
    ],
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
    sizeBytes: 2_600_000_000,
    recommendedContext: 32768,
    vision: 'qwen3.5-4b-mmproj',
    machineClass: 'edge',
  },
  {
    id: 'qwen3.8-27b-q4',
    role: 'llm',
    label: 'Qwen3.8 27B · Q4_K_M',
    urls: [
      'https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/main/Qwen3.8-27B-UD-Q4_K_M.gguf',
      'https://models.lloyal.ai/Qwen3.8-27B-UD-Q4_K_M.gguf',
    ],
    sha256: '322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482',
    sizeBytes: 16_464_440_224,
    recommendedContext: 32768,
    vision: 'qwen3.8-27b-mmproj',
    machineClass: 'appliance',
  },
  {
    id: 'qwen3.8-27b-iq1',
    role: 'llm',
    label: 'Qwen3.8 27B · UD-IQ1_S',
    urls: [
      'https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/main/Qwen3.8-27B-UD-IQ1_S.gguf',
      'https://models.lloyal.ai/Qwen3.8-27B-UD-IQ1_S.gguf',
    ],
    sha256: '3895b6eaa91e705c06ad1938d16c22e86f073c6a67df86260a1da79be3d1f887',
    sizeBytes: 6_192_222_208,
    recommendedContext: 32768,
    vision: 'qwen3.8-27b-mmproj',
    // Appliance until measured: a 27B at IQ1_S is 6.2 GB of weights, and what it needs beyond them on a
    // laptop has not been observed — the conservative floor never offers it to a box that cannot hold it.
    machineClass: 'appliance',
  },
  {
    id: 'qwen3.5-4b-mmproj',
    role: 'vision',
    label: 'Qwen3.5 4B vision projector · F16',
    // Upstream calls BOTH projectors `mmproj-F16.gguf`, in different repositories. The mirror is a
    // flat bucket, so its key names the model instead — not a mismatch to be tidied away.
    urls: [
      'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/mmproj-F16.gguf',
      'https://models.lloyal.ai/mmproj-Qwen3.5-4B-F16.gguf',
    ],
    sha256: 'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
    sizeBytes: 672_423_616,
  },
  {
    id: 'qwen3.8-27b-mmproj',
    role: 'vision',
    label: 'Qwen3.8 27B vision projector · F16',
    urls: [
      'https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/main/mmproj-F16.gguf',
      'https://models.lloyal.ai/mmproj-Qwen3.8-27B-F16.gguf',
    ],
    sha256: 'cbb841a9ee0636b2ec172f5bb8df2ea8dfeb01e90fe7c6126581d662a0b4e43e',
    sizeBytes: 927_607_488,
  },
  {
    id: 'qwen3-reranker-0.6b-q8',
    role: 'reranker',
    label: 'Qwen3 Reranker 0.6B · Q8_0',
    urls: [
      'https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/main/qwen3-reranker-0.6b-q8_0.gguf',
      'https://models.lloyal.ai/qwen3-reranker-0.6b-q8_0.gguf',
    ],
    sha256: '22c9979ce4fbcdc5acdc310c6641c32797eff1aa980b8f7a2db8a8ea23429a48',
    sizeBytes: 630_000_000,
  },
  {
    id: 'nomic-embed-text-v1.5-q4',
    role: 'embedding',
    label: 'nomic-embed-text v1.5 · Q4_K_M',
    // Text alone at the least cost, for a harness that embeds no media (eval/embedding/README.md).
    urls: [
      'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/main/nomic-embed-text-v1.5.Q4_K_M.gguf',
      'https://models.lloyal.ai/nomic-embed-text-v1.5.Q4_K_M.gguf',
    ],
    sha256: 'd4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac',
    sizeBytes: 84_106_624,
    // The card's 8,192 needs a rope scaling llama.cpp is not given here; the file's own 2,048 is what it reads.
    trainedContext: 2048,
    recommendedContext: 2048,
    pooling: 'mean',
    framing: NOMIC_EMBED_FRAMING,
    // Its card cuts a vector narrower only after a layer norm over the whole one, which the binding's pooled output
    // has not had; cut without it, the narrower vectors are not the ones it was trained to. Its full width only.
    dimensions: [768],
  },
  {
    id: 'embeddinggemma-2-q8',
    role: 'embedding',
    label: 'EmbeddingGemma 2 · Q8_0',
    // One space for text, images, video and audio; with its projector it embeds all four, without it text alone.
    urls: [
      'https://huggingface.co/unsloth/embeddinggemma-2-GGUF/resolve/031f0d4b35536f69ab3509d4893c923264fcf253/embeddinggemma-2-Q8_0.gguf',
      'https://models.lloyal.ai/embeddinggemma-2-Q8_0.gguf',
    ],
    sha256: '6f1bd4ac6c5df7444f9cca7ca36cafe6cfa34cd6f49fefb1e0b4be8143aed8bc',
    sizeBytes: 309_855_520,
    // One 8,192-token window shared by every part of an input; the file's header inherits a far longer one.
    trainedContext: 8192,
    recommendedContext: 8192,
    pooling: 'mean',
    framing: EMBEDDINGGEMMA_2_FRAMING,
    dimensions: [768, 512, 256, 128],
    projector: 'embeddinggemma-2-mmproj-bf16',
  },
  {
    id: 'embeddinggemma-2-mmproj-bf16',
    role: 'embedding.projector',
    label: 'EmbeddingGemma 2 vision and audio projector · BF16',
    // Upstream names it `mmproj-BF16.gguf`; the mirror is a flat bucket, so its key names the model.
    urls: [
      'https://huggingface.co/unsloth/embeddinggemma-2-GGUF/resolve/031f0d4b35536f69ab3509d4893c923264fcf253/mmproj-BF16.gguf',
      'https://models.lloyal.ai/mmproj-embeddinggemma-2-BF16.gguf',
    ],
    sha256: '995aaa56e88b9b631f651861d659b728a625ccc02a238be37cff56cf11dc0032',
    sizeBytes: 982_074_880,
    imageTokens: { min: 70, max: 1120 },
  },
];

/** Look up a catalog entry by role + id. */
export function catalogEntry(role: ModelRole, id: string): ModelCatalogEntry | undefined {
  return MODEL_CATALOG.find((e) => e.role === role && e.id === id);
}

export type ModelProgress = (got: number, total: number, url: string) => void;

/** A `harness.yml` model spec (one role): either a catalog `id` or an explicit `path`. */
export interface ModelSpec {
  id?: string;
  path?: string;
}

/** The archive a role's runtime opens: one file, whichever kind. `gguf` is checked by its magic, `cact` is the
 *  Cactus engine's single-file archive, and `bundle` is a gzipped tar of files that a multi-file engine asks for. */
export type ArchiveFormat = 'gguf' | 'cact' | 'bundle';

/** What a format does with a resolved slot: the identity for a single-file archive, materialise-and-answer for a
 *  bundle, into the directory the resolver owns for it under the project's role. It returns what the runtime opens,
 *  so a multi-file engine is handed a directory by the same call that gives a single-file engine a path. */
export interface OpenAs {
  (slot: string, place: Pick<ResolveModelOpts, 'projectRoot' | 'role'>, opts: OpenOpts): Promise<string>;
}

/** What a format is: the extension its slot carries, and how a file of it announces itself. One table, so the
 *  slot, the directory scan and the check cannot disagree about what a `.cact` is. */
const ARCHIVES: Record<ArchiveFormat, {
  readonly extension: string;
  /** How the format is named in a message. */
  readonly name: string;
  /** Why a file of another kind is not it — the one thing a reader can be told before the load fails. */
  readonly refusal: string;
  readonly opens: (path: string) => boolean;
  /** The last step of a resolve: what the runtime opens, from the slot that was found or fetched. */
  readonly open: OpenAs;
}> = {
  gguf: { extension: '.gguf', name: 'GGUF', refusal: 'is not a GGUF model file', opens: isGguf, open: async slot => slot },
  cact: { extension: '.cact', name: '.cact', refusal: 'is not a .cact archive', opens: isCact, open: async slot => slot },
  // A model that is several files, shipped as one artifact: still one file, one digest, one slot. Materialised
  // as part of resolving it, so the plan, the presence check and the digest stay as they are.
  bundle: {
    extension: '.tar.gz', name: 'bundle', refusal: 'is not a .tar.gz model bundle', opens: isGzip,
    open: (slot, place, opts) => openBundle(slot, materialisedDir(slot, place, 'bundle'), opts),
  },
};

export interface ResolveModelOpts {
  /** Project root (where `models/` lives). */
  projectRoot: string;
  role: ModelRole;
  /** The `harness.yml` entry for this role (may be omitted → scan the slot). */
  spec?: ModelSpec;
  /** The archive the runtime opens, and therefore what this resolve must produce: a path, a slot or a scan of
   *  another format is refused rather than returned. The slot's extension comes from the catalog entry, so this
   *  is the runtime's requirement, not a second opinion about the layout. */
  format?: ArchiveFormat;
  onProgress?: ModelProgress;
  /** Inject a non-default `fetch` (proxied network, or tests). Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Stops a download in flight: the fetch and the stream end, the partial is removed, and no
   *  other mirror is tried. */
  signal?: AbortSignal;
}

/**
 * A `.cact` announces itself with a tag in its first four bytes (little-endian): `0x05E12A83` is the Needle 2
 * format, `0x05E12A84` is Needle 3, which Whistle is. The format's own documentation calls the tag "the
 * contract"; a generation this build cannot read is the engine's refusal, not ours.
 */
const CACT_TAGS: readonly number[] = [0x05e12a83, 0x05e12a84];
function isCact(p: string): boolean {
  const head = tagOf(p);
  return head !== null && CACT_TAGS.includes(head.readUInt32LE(0));
}

/**
 * The directory the resolver owns for an artifact: where what it makes of the archive is written, and the only place
 * it ever replaces. One derivation, so the marker, the sweep and the extraction cannot disagree about it.
 *
 * It is in the role's directory, named for the archive as a slot is named for its id: beside a slot, which is already
 * there, and in the project for a file given by `path`, so nothing is written beside the reader's file. So the archive
 * is named `<name><extension>` and the name is held to an id's rule; any other name would make the directory the
 * archive itself, the role's directory or the one above it. A role selects one archive at a time, and archives of one
 * name share the directory: its marker says which one it holds, and any other is unpacked over it.
 */
function materialisedDir(slot: string, { projectRoot, role }: Pick<ResolveModelOpts, 'projectRoot' | 'role'>, format: ArchiveFormat): string {
  const extension = ARCHIVES[format].extension;
  if (!slot.endsWith(extension)) {
    throw new Error(`A model ${ARCHIVES[format].name} for role "${role}" is unpacked into a directory named for it, so it is named <name>${extension}: ${slot}`);
  }
  const name = path.basename(slot, extension);
  assertSafeSegment('bundle name', name);
  return path.join(projectRoot, 'models', role, name);
}

/** A gzip stream: what a `.tar.gz` bundle begins with, read by the same helper as every other tag. */
function isGzip(p: string): boolean {
  const tag = tagOf(p);
  return tag !== null && tag[0] === 0x1f && tag[1] === 0x8b;
}

/** The first four bytes of every GGUF file spell its name. */
function isGguf(p: string): boolean {
  const head = tagOf(p);
  return head !== null && head.toString('latin1') === 'GGUF';
}

/** A file's first four bytes, or nothing when it cannot be read as one. Every format's test reads its tag, so
 *  the read itself lives once. */
function tagOf(p: string): Buffer | null {
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const head = Buffer.alloc(4);
      return fs.readSync(fd, head, 0, 4, 0) === 4 ? head : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Why an id cannot be resolved by a runtime: its catalog entry is another archive format. Undefined when it can —
 * an id this catalog does not know takes the runtime's format, since there is no other answer to take.
 *
 * The plan asks this and so does the resolver, so a pairing mistake shows up before anything is fetched rather
 * than half-way through the walk.
 */
export function archiveMismatch(role: ModelRole, id: string, format: ArchiveFormat): string | undefined {
  const actual = formatOf(role, id, format);
  if (actual === format) return undefined;
  return (
    `Model "${id}" (role "${role}") is a ${ARCHIVES[actual].name} archive, but this runtime opens ` +
    `${ARCHIVES[format].name}: set model.${role}.runner to the runtime that reads it, or name an id of the ` +
    `right format.`
  );
}

/**
 * Resolve a `(role, spec)` to a concrete local archive path, fetching +
 * verifying if needed. The walk (dx.md §3.2):
 *
 *   explicit `path:`                  → use as-is (no copy; trusted by possession — a file, opening as the format
 *                                       the runtime opens); a bundle is unpacked under `models/<role>/`
 *   `models/<role>/<id><ext>` present → use it
 *   `id:`                             → catalog fetch + fail-closed digest → write the slot
 *   no id                             → exactly one file of the required format in the role dir → adopt; >1 →
 *                                       fail clearly
 */
export async function resolveModel(opts: ResolveModelOpts): Promise<string> {
  const { projectRoot, role, format = 'gguf' } = opts;
  // The walk finds the artifact; one step turns it into what the runtime opens. A fifth way to find a model cannot
  // forget to open it, because it does not return on its own.
  const { slot, entry } = await locate(opts);
  return ARCHIVES[format].open(slot, { projectRoot, role }, {
    signal: opts.signal, ...(entry === undefined ? {} : { from: { sha256: entry.sha256 } }),
  });
}

/** The resolver's walk: which artifact a role has, where it came from, and what it is in the catalog. */
async function locate(opts: ResolveModelOpts): Promise<{ slot: string; entry?: ModelCatalogEntry }> {
  const { projectRoot, role, spec, format = 'gguf', onProgress, fetchImpl, signal } = opts;
  assertSafeSegment('role', role);
  const roleDir = path.join(projectRoot, 'models', role);

  // 1. explicit path — trusted by possession, but must be a real file
  if (spec?.path) {
    const p = path.resolve(projectRoot, spec.path);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(p);
    } catch {
      throw new Error(`Model path not found for role "${role}": ${p}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Model path for role "${role}" is not a file: ${p}`);
    }
    if (!ARCHIVES[format].opens(p)) {
      throw new Error(`Model path for role "${role}" ${ARCHIVES[format].refusal}: ${p}`);
    }
    return { slot: p };
  }

  // 2/3. configured id → slot; fetch + verify if absent. Every resolve of a slot sweeps the partials nobody
  // owns beside it, full or not — a slot filled by the download that finally completed is never fetched
  // again, so the fetch alone would leave what earlier, killed attempts left there for good.
  if (spec?.id) {
    // A runtime opens what it declared, and the plan has already been told so; a file already sitting in a slot
    // of the wrong format would otherwise be handed to a runtime that cannot read it.
    const mismatch = archiveMismatch(role, spec.id, format);
    if (mismatch !== undefined) throw new Error(mismatch);
    const slot = modelSlot(projectRoot, role, spec.id, format);
    sweepAbandonedPartials(slot);
    const entry = catalogEntry(role, spec.id);
    if (fs.existsSync(slot)) return { slot, ...(entry === undefined ? {} : { entry }) };
    if (entry === undefined) {
      throw new Error(
        `Model "${spec.id}" (role "${role}") isn't at ${slot} and isn't in the catalog. ` +
          `Drop a ${ARCHIVES[format].extension} there, or set a known catalog id.`,
      );
    }
    return { slot: await fetchVerified(entry, slot, { onProgress, fetchImpl, signal }), entry };
  }

  // 4. no id / no path → adopt the sole file of the required format in the role dir, or fail clearly.
  // Guard for a real directory (a file at models/<role> shouldn't ENOTDIR) and
  // count only regular files of the required format (not a directory that happens to carry the extension).
  let present: string[] = [];
  try {
    if (fs.statSync(roleDir).isDirectory()) {
      present = fs
        .readdirSync(roleDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith(ARCHIVES[format].extension))
        .map((d) => d.name);
    }
  } catch {
    // roleDir absent or not statable → no local models for this role
  }
  if (present.length === 1) return { slot: path.join(roleDir, present[0]) };
  if (present.length === 0) {
    throw new Error(
      `No model configured for role "${role}" and none in models/${role}/. ` +
        `Set an id/path in harness.yml, or drop a ${ARCHIVES[format].extension} there.`,
    );
  }
  throw new Error(
    `Ambiguous model for role "${role}": ${present.length} ${ARCHIVES[format].extension} files in models/${role}/ ` +
      `(${present.join(', ')}). Set an explicit id/path in harness.yml.`,
  );
}

/** Options for {@link fetchVerified}. */
export interface FetchVerifiedOpts {
  onProgress?: ModelProgress;
  /** Inject a non-default `fetch`. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Stops the download: see {@link ResolveModelOpts.signal}. */
  signal?: AbortSignal;
}


/**
 * Stream a catalog entry into `dest`, verify sha256 fail-closed, atomic rename.
 * Walks `entry.urls` in fallback order; a truncated or tampered download is
 * deleted and errored, never renamed into place. Exposed for reuse + testing.
 */
export async function fetchVerified(
  entry: ModelCatalogEntry,
  dest: string,
  opts: FetchVerifiedOpts = {},
): Promise<string> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Per-invocation staging, so concurrent fetches of the same model never race on — or delete — each other's partial.
  const staging = stage(dest, opts.signal);

  const errors: string[] = [];
  for (const url of entry.urls) {
    // A stop is not a dead mirror: it ends the walk, never advances it.
    if (opts.signal?.aborted) throw stopped(opts.signal);
    try {
      await streamOne(entry, url, staging.partial, opts);
      staging.publish();
      return dest;
    } catch (err) {
      staging.discard();
      if (opts.signal?.aborted) throw stopped(opts.signal);
      errors.push(`  ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Failed to fetch ${entry.label} from any source:\n${errors.join('\n')}`);
}

async function streamOne(
  entry: ModelCatalogEntry,
  url: string,
  tmp: string,
  opts: FetchVerifiedOpts,
): Promise<void> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(url, { redirect: 'follow', headers: { 'User-Agent': USER_AGENT }, ...(opts.signal ? { signal: opts.signal } : {}) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);

  // Content-Length is progress-display only; fall back to the catalog size
  // unless the header is a positive finite number.
  const headerLen = Number(res.headers.get('content-length'));
  const total = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : entry.sizeBytes;

  const hash = createHash('sha256');
  let got = 0;
  let lastEmit = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb): void {
      hash.update(chunk);
      got += chunk.length;
      const now = Date.now();
      if (opts.onProgress && now - lastEmit >= 200) {
        lastEmit = now;
        opts.onProgress(got, total, url);
      }
      cb(null, chunk);
    },
  });

  // Stream (never buffer multi-GB weights) with correct backpressure via pipeline.
  await pipeline(
    Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
    meter,
    fs.createWriteStream(tmp),
    ...(opts.signal ? [{ signal: opts.signal }] : []),
  );

  const digest = hash.digest('hex');
  if (digest !== entry.sha256) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw new Error(
      `Digest mismatch for ${entry.label}: expected ${entry.sha256}, got ${digest} — refusing to load.`,
    );
  }
  opts.onProgress?.(got, total, url);
}

