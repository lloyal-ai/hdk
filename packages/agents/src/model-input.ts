import { createContext } from 'effection';
import type { Branch, VideoNote } from '@lloyal-labs/sdk';
import type { Attachment, Descriptor } from '@lloyal-labs/media';
import type { Agent } from './Agent';
import type { ClosedTurnEntry, SpawnRequest } from './state';
import type { ClosedTurnMedia } from './media-spans';
import type { AgentTurnRecord } from './replay';

/** Media type of a content-addressed model-input manifest blob. */
export const MODEL_INPUT_MEDIA_TYPE = 'application/vnd.lloyal.model-input.v1+json';

/** The one versioned manifest schema. */
export const MODEL_INPUT_SCHEMA = 'lloyal.model-input.v1';

/** A serializable reference to one multimodal input, with its roots in the content store. */
export interface ModelInputEntry {
  /** What the projector receives. */
  kind: 'image' | 'audio' | 'video';
  /** Frame count for a video input. */
  frameCount?: number;
  /** Video frame times, on the same clock the input was built with. */
  timestampsMs?: readonly number[];
  /** Video mark interval. */
  timestampIntervalMs?: number;
  /** Video transcript/time notes. */
  notes?: readonly VideoNote[];
  /** Attachment roots that carry the bytes. For video, the first `frameCount` roots are the frames. */
  attachments: readonly Attachment[];
}

/** One ordered spine entry: a committed turn or an exact media eviction. */
export type ModelInputSpineEntry =
  | { kind: 'extend'; userContent: string; assistantContent: string; positionAfter: number }
  | { kind: 'closedNote'; content: string; positionAfter: number }
  | { kind: 'closedTurn'; content: string; entries: readonly ModelInputEntry[]; positionAfter: number; media?: readonly ClosedTurnMedia[] }
  | { kind: 'assistantTurn'; content: string; positionAfter: number }
  | {
      kind: 'fastForward';
      prompt: string;
      ending?: string;
      enableThinking: boolean;
      records: readonly AgentTurnRecord[];
      positionAfter: number;
    }
  | { kind: 'evict'; p0: number; p1: number; positionAfter?: number };

/** The spine prefix the model attends when a call begins. */
export interface ModelInputSpine {
  /** Branch handle of the pool spine at the call. */
  handle: number;
  /** Position and revision of the parent branch at the fork. */
  position: number;
  revision: number;
  /** The branch the agent forked from. */
  parentHandle: number;
  /** Whether the recorded spine history belongs to the parent branch. */
  historyMatchesParent: boolean;
  /** Seed prompt and its attachments, when the spine has a formatted header. */
  seed: { prompt: string; attachments?: readonly Attachment[] } | null;
  /** Ordered turns and evictions after the seed. */
  entries: readonly ModelInputSpineEntry[];
}

/** The agent's own model-call input, independent of the shared spine prefix. */
export interface ModelInputAgent {
  agentId: number;
  key?: string;
  parentId: number;
  parentHandle: number;
  forkHead: number;
  forkRevision: number;
  /** The formatted suffix prompt and its exact token ids. */
  prompt: string;
  suffixTokens: readonly number[];
  tokenCount: number;
  /** Position of the agent branch after the suffix prefill. */
  positionAfterSuffix: number;
  /** The task that produced the suffix. */
  task: {
    content: string;
    systemPrompt: string;
    tools?: string;
    seed?: number;
    assignedAbility?: string;
    enableThinking?: boolean;
    eagerGrammar?: string;
    eagerGrammarOrder?: string;
    ending?: string;
  };
  /** The format/grammar the suffix and generation use. */
  format: {
    format: number;
    generationPrompt: string;
    grammar: string;
    grammarLazy: boolean;
    enableThinking: boolean;
    thinkingEndTags: readonly string[];
  };
  /** Context dimensions that affect the call. */
  context: { nCtx: number; nBatch: number };
}

/** Content-addressed model-input manifest. The trace carries its descriptor; media/text remain referenced. */
export interface ModelInputManifest {
  schema: typeof MODEL_INPUT_SCHEMA;
  agent: ModelInputAgent;
  spine: ModelInputSpine;
}

/** The runtime-owned ordered spine history that manifests are built from. */
export class SpineHistory {
  private seed: { prompt: string; attachments?: readonly Attachment[] } | null = null;
  private entries: ModelInputSpineEntry[] = [];

  setSeed(prompt: string, attachments?: readonly Attachment[]): void {
    this.seed = { prompt, ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}) };
  }

  add(entry: ModelInputSpineEntry): void {
    this.entries.push(entry);
  }

  snapshot(): { seed: ModelInputSpine['seed']; entries: ModelInputSpineEntry[] } {
    return {
      seed: this.seed,
      entries: [...this.entries],
    };
  }

  clone(): SpineHistory {
    const copy = new SpineHistory();
    const snap = this.snapshot();
    copy.seed = snap.seed;
    copy.entries = snap.entries;
    return copy;
  }
}

/** The current spine history for the scope. A pool clones it so siblings do not share mutable history. */
export const SpineHistoryCtx = createContext<SpineHistory | null>('lloyal.spineHistory', null);

/** Describe one closed-turn entry for replay without copying bytes. */
export function modelInputOfEntry(entry: ClosedTurnEntry): ModelInputEntry {
  const input = entry.input;
  const attachments = entry.attachments ?? [];
  if (input instanceof Uint8Array) {
    return { kind: 'image', attachments };
  }
  if (input.kind === 'image') return { kind: 'image', attachments };
  if (input.kind === 'audio') return { kind: 'audio', attachments };
  const video = input as { kind: 'video'; frames: Uint8Array[]; timestampsMs: number[]; timestampIntervalMs?: number; notes?: VideoNote[] };
  return {
    kind: 'video',
    frameCount: video.frames.length,
    timestampsMs: [...video.timestampsMs],
    ...(video.timestampIntervalMs !== undefined ? { timestampIntervalMs: video.timestampIntervalMs } : {}),
    ...(video.notes && video.notes.length > 0 ? { notes: video.notes.map((note) => ({ ...note })) } : {}),
    attachments,
  };
}

/** Build the manifest for one agent at the point its model input is fixed. */
export function createModelInputManifest(
  req: SpawnRequest,
  agent: Agent,
  spine: Branch,
  history: SpineHistory | null,
  context: { nCtx: number; nBatch: number },
): ModelInputManifest {
  const snap = history?.snapshot();
  const historyMatchesParent = req.parent.handle === spine.handle;
  return {
    schema: MODEL_INPUT_SCHEMA,
    agent: {
      agentId: agent.id,
      ...(req.key !== undefined ? { key: req.key } : {}),
      parentId: agent.parentId,
      parentHandle: req.parent.handle,
      forkHead: agent.forkHead,
      forkRevision: agent.forkRevision,
      prompt: req.formattedPrompt,
      suffixTokens: [...req.suffixTokens],
      tokenCount: req.suffixTokens.length,
      positionAfterSuffix: agent.branch.position,
      task: {
        content: req.task.content,
        systemPrompt: req.task.systemPrompt,
        ...(req.task.tools !== undefined ? { tools: req.task.tools } : {}),
        ...(req.task.seed !== undefined ? { seed: req.task.seed } : {}),
        ...(req.task.assignedAbility !== undefined ? { assignedAbility: req.task.assignedAbility } : {}),
        ...(req.task.enableThinking !== undefined ? { enableThinking: req.task.enableThinking } : {}),
        ...(req.task.eagerGrammar !== undefined ? { eagerGrammar: req.task.eagerGrammar } : {}),
        ...(req.task.eagerGrammarOrder !== undefined ? { eagerGrammarOrder: req.task.eagerGrammarOrder } : {}),
        ...(req.task.ending !== undefined ? { ending: req.task.ending } : {}),
      },
      format: {
        format: agent.fmt.format,
        generationPrompt: agent.fmt.generationPrompt,
        grammar: agent.fmt.grammar,
        grammarLazy: agent.fmt.grammarLazy,
        enableThinking: agent.fmt.enableThinking,
        thinkingEndTags: [...agent.fmt.thinkingEndTags],
      },
      context,
    },
    spine: {
      handle: spine.handle,
      position: req.parent.position,
      revision: req.parent.revision,
      parentHandle: req.parent.handle,
      historyMatchesParent,
      seed: snap?.seed ?? null,
      entries: historyMatchesParent && snap ? snap.entries : [],
    },
  };
}

/** Encode a manifest deterministically as UTF-8 JSON. */
export function encodeModelInput(manifest: ModelInputManifest): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/** Store a manifest as a content-addressed blob. */
export function storeModelInput(store: { putBlob(bytes: Uint8Array, mediaType: string): Descriptor }, manifest: ModelInputManifest): Descriptor {
  return store.putBlob(encodeModelInput(manifest), MODEL_INPUT_MEDIA_TYPE);
}

/** Read and verify a manifest from the content store. */
export function readModelInput(store: { get(digest: string): Uint8Array | null }, descriptor: Pick<Descriptor, 'digest'>): ModelInputManifest {
  const bytes = store.get(descriptor.digest);
  if (!bytes) throw new Error(`model input manifest ${descriptor.digest} is missing or no longer hashes to its digest`);
  return JSON.parse(new TextDecoder().decode(bytes)) as ModelInputManifest;
}
