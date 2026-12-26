/**
 * The provider table: one row per name in `ServiceMap`, each written from the contract alone. A row names the
 * runtimes that can serve it, and each runtime says how the artifact reaches the run — `bind` yields an instance
 * of its own — while a row that joins the trunk contributes options to the resident context instead. A runtime
 * also says what a block takes when it names no model.
 * Its keys live in `modelSettings` as `model.<name>.*`, and its block reaches the row typed from them. The
 * framework resolves the artifact into `models/<name>/`, binds or folds each present block in the owning
 * scope, and seeds the result into every ability scope — a contributor never sees that walk.
 *
 * Every row is here, in one screen; a binding that reaches the native runtime is its own file beside this one
 * (`reranker.ts`, `embedding.ts`). Node-only. Import from `@lloyal-labs/rig/node`.
 *
 * @category Rig
 */
import type { Operation } from 'effection';
import type { ContextOptions } from '@lloyal-labs/sdk';
import type { ModelFamily } from '../config';
import type { ArchiveFormat, ModelRole, ModelSpec } from '../models';
import type { Service, ServiceMap, Trunk } from '../services';
import type { TranscriptionRunner } from '../runtimes';
import { catalogEntry } from '../models';
import type { EmbeddingPooling } from '../retrieval';
import { sharpNeeds } from '@lloyal-labs/media/node';
import { createReranker } from './reranker';
import { createEmbedder } from './embedding';
import { createTranscriber } from './transcription';
import { createCactusTranscriber, cactusNeeds } from './cactus-transcription';
import { sherpaNeeds } from './sherpa';
import { createSherpaTranscriber } from './sherpa-transcription';
import { createSherpaSpeech } from './sherpa-speech';
import { createOnnxTurnDetector } from './onnx-turn-detection';
import { createOnnxOcr } from './onnx-ocr';
import { onnxNeeds } from './onnx';

/** A service's block as the layering resolved it — its selection and its tuning, typed from `modelSettings`. */
export type ModelBlock<K extends Service> = NonNullable<ModelFamily[K]>;

/** What a contributor writes for a service: one shape, whichever engine serves it. */
export interface ProviderRow<K extends Service> {
  /** What a reader calls the thing this row acquires — "the reranker", "the vision projector" — as the install
   *  names its step. Framework words for what the model IS, never the harness's. */
  name: string;
  /** The options the artifact contributes to the resident context — for a service that is a capability of the
   *  trunk. `service(name)` then answers the {@link Trunk} marker, and the row's runtimes carry no `bind`: what a
   *  service contributes to the context is the service's, not something an engine does differently. */
  trunk?: ServiceMap[K] extends Trunk ? (artifact: string, block: ModelBlock<K>) => Partial<ContextOptions> : never;
  /** How a block reaches the run: one entry per engine that can serve it. A block names one with
   *  `model.<name>.runner`; a row with a single entry needs no such key. The walk reads every per-runtime
   *  behaviour through {@link runtimeOf}, so it never learns an engine's name. */
  runtimes: Record<string, Runtime<K>>;
}

/** One way to bind a service, as a row declares it: what it pairs, how it reaches the run, what it refuses, which
 *  archive it opens, and which model it takes when the block names none. */
export interface Runtime<K extends Service> {
  /** The companion file this runtime pairs, if any: a second file, fetched and verified in its own slot, that the
   *  runtime needs beside its model (a decoder's projector, say). `select` answers nothing when the model chosen
   *  has none, and refuses when it needs one that nothing names. */
  companion?: {
    role: Exclude<ModelRole, 'llm' | Service>;
    name: string;
    /** The archive the companion is; `gguf` when it does not say. */
    archive?: ArchiveFormat;
    select(block: ModelBlock<K>): ModelSpec | undefined;
  };
  /** Bind the artifact — the model file in the service's slot — as the instance `service(name)` answers. A
   *  `resource()`: the instance lives as long as the scope that bound it. The environment arrives here for the
   *  same reason {@link needs} takes it: an engine that is not shipped is located from the machine the boot is
   *  running on, and the gate that judged it must be judging the same one. */
  bind?(artifact: string, block: ModelBlock<K>, companion?: string, env?: NodeJS.ProcessEnv): Operation<ServiceMap[K]>;
  /** Why a block cannot be bound, said at plan time, before a byte is fetched or the trunk loads: a tuning the row
   *  needs that neither the block nor the catalog says. Nothing to say: `undefined`. */
  refuse?(block: ModelBlock<K>): string | undefined;
  /** The archive this runtime opens; `gguf` when it does not say. */
  archive?: ArchiveFormat;
  /** The model this runtime takes when a block names none — a fixed id, or one derived from the family the block
   *  sits in. Absent, a block that names no model is refused. */
  derive?(of: ModelFamily): ModelSpec | undefined;
  /** What {@link derive} reads, in a reader's words — "the llm's id". Only a refusal uses it, to say what was
   *  tried when a derivation answered nothing; the walk never names it. */
  derivesFrom?: string;
  /** Why this machine cannot run me — an engine this project does not ship and nobody downloaded, a device that is
   *  not here. Answered at the machine step, with the environment passed in: whether a box can run something is a
   *  machine fact, and `machine.ts` states those rather than reading them. Nothing to say: `undefined`. */
  needs?(of: { env: NodeJS.ProcessEnv }): string | undefined;
}

/** The files a transcription block may name beside its model, and what a runtime that never reads one says. */
const COMPANIONS = {
  projector: { unread: 'this engine pairs no projector', runner: 'llamacpp' },
  detector: { unread: 'this engine does not listen live', runner: 'sherpa' },
} as const;

/**
 * Why a block cannot bind a runtime that never reads a companion the block names: the key would fetch a second file
 * nothing reads. Refusal is about acquisition, so tuning keys are left alone — the schema fills them into every
 * block, and the engine reports what it used in `provenance`.
 */
const unread = (...kinds: readonly (keyof typeof COMPANIONS)[]) => (block: ModelBlock<'transcription'>): string | undefined => {
  for (const kind of kinds) {
    const ignored = (['id', 'path'] as const).filter(key => block[kind]?.[key] !== undefined).map(key => `model.transcription.${kind}.${key}`);
    if (ignored.length === 0) continue;
    return `${COMPANIONS[kind].unread}, so ${ignored.join(', ')} would fetch ${ignored.length > 1 ? 'files' : 'a file'} nothing reads; remove ${ignored.length > 1 ? 'them' : 'it'}, or set model.transcription.runner: ${COMPANIONS[kind].runner}`;
  }
  return undefined;
};

/** How a block is bound: a runtime with every field answered, its companion's archive included. */
export type EffectiveRuntime<K extends Service> = Omit<Runtime<K>, 'companion'> & {
  archive: ArchiveFormat;
  companion?: NonNullable<Runtime<K>['companion']> & { archive: ArchiveFormat };
};

/** How a block is bound, in one value. A row holds a table; a block names an entry with
 *  `model.<name>.runner`, and a row with a single entry needs no such key. Every walk reads a binding through
 *  this, so no walk reads a row's own fields and adding a runtime is one entry. */
export function runtimeOf<K extends Service>(name: K, block: ModelBlock<K>): EffectiveRuntime<K> {
  const table: Record<string, Runtime<K>> = providers[name].runtimes;
  const chosen = (block as { runner?: string }).runner;
  // The table is written in the order the runtimes are declared, so its first entry is the default one.
  const key = chosen ?? Object.keys(table)[0];
  const runtime = key === undefined ? undefined : table[key];
  if (runtime === undefined) {
    throw new Error(`unknown runner "${String(key)}" for model.${name}; one of ${Object.keys(table).join(', ')}`);
  }
  const { companion, ...rest } = runtime;
  return { ...rest, archive: runtime.archive ?? 'gguf', ...(companion ? { companion: { ...companion, archive: companion.archive ?? 'gguf' } } : {}) };
}

export const providers: { [K in Service]: ProviderRow<K> } = {
  transcription: {
    name: 'transcription model',
    // Typed by the declared list, so a runtime that exists in one place and not the other does not compile.
    runtimes: {
      // A decoder needs its projector, and a file answers that, so the step refuses rather than the row.
      llamacpp: {
        companion: {
          role: 'transcription.projector', name: 'audio projector',
          select: block => pairedProjector('transcription', block)
            ?? fail('set model.transcription.projector.id or model.transcription.projector.path; no audio projector follows from this decoder'),
        },
        refuse: unread('detector'),
        bind: (artifact, block, projector) => {
          if (!projector) throw new Error('transcription requires its audio projector');
          return createTranscriber(artifact, projector, block);
        },
      },
      // A multi-file model, materialised by the resolver into a directory the engine opens. Its addon is a peer
      // dependency, so a harness that never picks it installs nothing — and the machine step says so when it is
      // missing, before a 473 MB bundle is fetched for an engine that cannot load it.
      sherpa: {
        archive: 'bundle',
        needs: sherpaNeeds,
        refuse: unread('projector'),
        // Listening live means knowing where speech is, whichever model transcribes it. The detector is the
        // runtime's, so a block that names none still gets the catalog's.
        companion: {
          role: 'transcription.detector', name: 'speech detector', archive: 'bundle',
          select: block => (block.detector?.path ? { path: block.detector.path } : { id: block.detector?.id ?? 'silero-vad' }),
        },
        bind: (artifact, block, detector, env) => createSherpaTranscriber(artifact, block, { env }, detector),
      },
      // The engine opens its own archive and decodes with its own ladder: no projector to pair, and the tuning
      // that would speak to one is refused rather than dropped.
      cactus: {
        archive: 'cact',
        needs: cactusNeeds,
        bind: (artifact, block, _companion, env) => createCactusTranscriber(artifact, block, env),
        refuse: unread('projector', 'detector'),
      },
    } satisfies Record<TranscriptionRunner, Runtime<'transcription'>>,
  },
  'transcription-turn-detection': {
    name: 'turn detection model',
    // One engine serves it: the model is published as ONNX and no other engine here loads it. Its addon is a peer
    // dependency, so the machine step says so when it is missing, before anything is fetched.
    runtimes: {
      onnx: {
        archive: 'bundle',
        needs: onnxNeeds,
        bind: (artifact, block, _companion, env) => createOnnxTurnDetector(artifact, block, { env }),
      },
    },
  },
  ocr: {
    name: 'OCR model',
    runtimes: {
      onnx: {
        archive: 'bundle',
        needs: ({ env }) => onnxNeeds({ env }) ?? sharpNeeds(),
        bind: (artifact, block, _companion, env) => createOnnxOcr(artifact, block, { env }),
      },
    },
  },
  speech: {
    name: 'speech model',
    // One engine serves it. Its bundle carries the voice it speaks in, so nothing is paired with it.
    runtimes: {
      sherpa: {
        archive: 'bundle',
        needs: sherpaNeeds,
        bind: (artifact, block, _companion, env) => createSherpaSpeech(artifact, block, { env }),
      },
    },
  },
  reranker: {
    name: 'reranker',
    // One engine serves it: `llamacpp` names the resident context it binds into.
    runtimes: {
      llamacpp: { bind: (artifact, block) => createReranker(artifact, { nCtx: block.context, instruction: block.instruction }) },
    },
  },
  vision: {
    name: 'vision projector',
    runtimes: {
      llamacpp: {
        // One vision tower serves every quant of the same model, so the catalog's pairing stands in for an id. A
        // `path:` llm is bytes the catalog knows nothing about, and a projector inferred from its id would load
        // for a model that is not running.
        derivesFrom: "the llm's id",
        derive: ({ llm }) => {
          if (llm === undefined || llm.path || !llm.id) return undefined;
          const paired = catalogEntry('llm', llm.id)?.vision;
          return paired ? { id: paired } : undefined;
        },
      },
    },
    trunk: (artifact, block) => ({ mmprojPath: artifact, imageMinTokens: block.minTokens, imageMaxTokens: block.maxTokens }),
  },
  embedding: {
    name: 'embedding model',
    runtimes: {
      llamacpp: {
        // One space for text, images, video and sound, so what a harness saw and what it heard are searched alike.
        derive: () => ({ id: 'embeddinggemma-2-q8' }),
        companion: { role: 'embedding.projector', name: 'embedding projector', select: block => pairedProjector('embedding', block) },
        refuse: (block) => {
          const binding = embeddingBinding(block);
          return 'refused' in binding ? binding.refused : undefined;
        },
        bind: (artifact, block, projector) => {
          const binding = embeddingBinding(block);
          if ('refused' in binding) throw new Error(binding.refused);
          const { framing, dimensions, recommendedContext } = catalogedEmbedding(block) ?? {};
          return createEmbedder(artifact, {
            nCtx: block.context ?? recommendedContext, pooling: binding.pooling, ...(framing ? { framing } : {}), ...(dimensions ? { dimensions } : {}),
            ...(projector ? { projector, imageMinTokens: block.vision?.minTokens, imageMaxTokens: block.vision?.maxTokens } : {}),
          });
        },
      },
    },
  },
};

const fail = (why: string): never => { throw new Error(why); };

/**
 * The projector a service's model is paired with: an explicit path; else an explicit id, which for a catalog
 * model must be the catalog's own pair, and so names none for a model the catalog pairs with nothing; else the
 * catalog's pair. Nothing when the model has none. A `path:` model is bytes the catalog knows nothing about, so it
 * is never paired from the id it shadows.
 */
function pairedProjector(service: 'transcription' | 'embedding', block: { id?: string; path?: string; projector?: ModelSpec }): ModelSpec | undefined {
  const explicit = block.projector;
  if (explicit?.path) return { path: explicit.path };
  const cataloged = block.path || !block.id ? undefined : catalogEntry(service, block.id);
  const paired = cataloged?.projector;
  if (explicit?.id) {
    if (!catalogEntry(`${service}.projector`, explicit.id) || (cataloged && paired !== explicit.id)) {
      fail(`model.${service}.projector.id does not name a compatible ${runtimeOf(service, block).companion?.name ?? `${service} projector`}; use a matching catalog pair or explicit local paths`);
    }
    return { id: explicit.id };
  }
  return paired ? { id: paired } : undefined;
}

const UNKNOWN_POOLING = '`model.embedding` names a model whose pooling the catalog does not know — set `model.embedding.pooling` (mean, cls or last) in harness.yml';

/** What the catalog knows of the embedding model a block names by id. A `path:` model is the harness's own,
 *  and the catalog knows nothing of it. */
const catalogedEmbedding = (block: ModelBlock<'embedding'>) => (block.path || !block.id ? undefined : catalogEntry('embedding', block.id));

/** The embedding block as it binds, its pooling, or the first reason it cannot: each rule is checked at plan time,
 *  before a byte is fetched, and again at bind. */
function embeddingBinding(block: ModelBlock<'embedding'>): { pooling: EmbeddingPooling } | { refused: string } {
  const pooling = embeddingPooling(block);
  if (typeof pooling !== 'string') return { refused: pooling?.refused ?? UNKNOWN_POOLING };
  const refused = contextRefusal(block) ?? imageDetailRefusal(block);
  return refused ? { refused } : { pooling };
}

/** A catalog model reads no more than it was trained to: a longer context answers vectors the model never learned
 *  to make. A `path:` model's file is the harness's to know. */
function contextRefusal(block: ModelBlock<'embedding'>): string | undefined {
  const trained = catalogedEmbedding(block)?.trainedContext;
  const context = block.context;
  if (trained === undefined || context === undefined || context <= trained) return undefined;
  return `\`model.embedding.context\` is ${context}, but ${block.id} was trained to read at most ${trained} tokens — lower it to ${trained} or less`;
}

/** Image detail is the projector's: set where no projector reads it, it would be silently ignored; outside the
 *  range a catalog projector was trained for, the runtime would take it as given. */
function imageDetailRefusal(block: ModelBlock<'embedding'>): string | undefined {
  const { minTokens, maxTokens } = block.vision ?? {};
  if (minTokens === undefined && maxTokens === undefined) return undefined;
  const projector = pairedProjector('embedding', block);
  if (!projector) return `\`model.embedding.vision\` sets image detail, but ${block.id ?? block.path} has no projector to read images — remove it, or set \`model.embedding.projector\``;
  if (minTokens !== undefined && maxTokens !== undefined && minTokens > maxTokens) {
    return `\`model.embedding.vision.minTokens\` (${minTokens}) is above \`model.embedding.vision.maxTokens\` (${maxTokens})`;
  }
  const range = projector.id ? catalogEntry('embedding.projector', projector.id)?.imageTokens : undefined;
  if (!range) return undefined;
  const outside = (['minTokens', 'maxTokens'] as const).find((key) => {
    const tokens = block.vision?.[key];
    return tokens !== undefined && (tokens < range.min || tokens > range.max);
  });
  return outside ? `\`model.embedding.vision.${outside}\` is ${block.vision?.[outside]}, but ${projector.id} reads an image as ${range.min} to ${range.max} tokens — set it within that range` : undefined;
}

/**
 * How the embedding model pools, or why the block cannot say. A catalog id pools the way the catalog says:
 * a block that says otherwise is refused naming both, since a wrong pooling answers vectors that are merely
 * wrong and neither word may silently win. A `path:` model, or an id the catalog lacks, must say for itself.
 * A string is the pooling; a refusal is `{ refused }`; `undefined` is a block with nothing to say.
 */
function embeddingPooling(block: ModelBlock<'embedding'>): EmbeddingPooling | { refused: string } | undefined {
  const known = catalogedEmbedding(block)?.pooling;
  if (known && block.pooling && block.pooling !== known) {
    return { refused: `\`model.embedding.pooling\` says ${block.pooling}, but the catalog pools ${block.id} by ${known} — remove the key, or use a \`path\` for a model that pools differently` };
  }
  return known ?? block.pooling;
}
