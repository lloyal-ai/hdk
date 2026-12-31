import { ensure } from 'effection';
import type { Operation } from 'effection';
import { prefill, prefillBranch, prefillBranchMultimodal, measureCells, spawnSuffix } from './execute';
import {
  Branch, buildAssistantDelta, buildToolResultDelta,
  buildToolResultDeltaMultimodal, buildTurnDelta, buildUserDelta, buildUserDeltaMultimodal, MEDIA_MARKER,
} from '@lloyal-labs/sdk';
import type { MultimodalDelta, MultimodalInput } from '@lloyal-labs/sdk';
import { Ctx, Store, Attachments } from './context';
import type { Attachment, AttachmentStore, PreparedContent } from '@lloyal-labs/media';
import type { ModelInputEntry, ModelInputManifest } from './model-input';
import { readModelInput } from './model-input';
import type { TraceEvent } from './trace-types';
import { materialize, materializeImages, videoInput, ContentLost } from '@lloyal-labs/media';

/**
 * One thing a spine was given after its seed: a user/assistant pair an orchestrator extended it with
 * (`PoolContext.extendSpine`), or an agent's branch it was fast-forwarded to (`PoolContext.fastForwardSpine`),
 * as the agent's own formatted prompt, the ending its suffix closed the turn before it with, if any, and every
 * delta its branch held after it.
 *
 * @category Agents
 */
export type SpineTurn =
  | { kind: 'extend'; userContent: string; assistantContent: string }
  | { kind: 'closedNote'; userContent: string }
  | { kind: 'fastForward'; prompt: string; records: readonly AgentTurnRecord[]; enableThinking: boolean; ending?: string };

/**
 * Serialized state needed to reconstruct a Branch deterministically.
 *
 * `seedPrompt` is the tokenized prompt that initialized a spine — the
 * full formatted chat template including system prompt and any tool schemas.
 * Captured from `prompt:format` events with `role: 'spine'`.
 *
 * `turns` is everything the spine was given on top of that, in order
 * ({@link SpineTurn}). Empty for pool-start replay (any orchestration shape
 * that leaves the spine as it found it, e.g. `parallel`); populated for
 * the shapes that extend it (`chain`, `fanout`, `dag`) and for an orchestrator
 * that fast-forwards it to its agents' branches.
 *
 * @category Agents
 */
export interface BranchCheckpoint {
  seedPrompt: string;
  turns: SpineTurn[];
  /** Images the spine was seeded with, in marker order — one per
   *  {@link MEDIA_MARKER} in `seedPrompt`. Absent for a text-seeded spine.
   *  These are references, not bytes: {@link reconstructBranch} resolves them
   *  through the run's attachment store. */
  seedAttachments?: readonly Attachment[];
}

/**
 * Extract the spine seed prompt from a trace, with no spine extensions.
 *
 * Useful for replaying parallel orchestrations, or for forking a fresh
 * agent off the same pool-start state for A/B experiments.
 *
 * @param events - parsed JSONL trace events, in emission order
 * @throws If no `prompt:format` event with `role: 'spine'` is found.
 *
 * @category Agents
 */
export function extractSpineSeed(events: TraceEvent[]): BranchCheckpoint {
  const seed = events.find(
    (e): e is Extract<TraceEvent, { type: 'prompt:format' }> =>
      e.type === 'prompt:format' && e.role === 'spine',
  );
  if (!seed) {
    throw new Error(
      'extractSpineSeed: no prompt:format event with role=spine found in trace',
    );
  }
  // The seed prompt and the images it marks arrive on two different events:
  // `prompt:format` carries the text, `branch:prefill` carries the
  // attachments. They are paired by scope — the spine setup emits both under
  // the same parent trace id — which is what keeps a nested pool's spine from
  // claiming an outer one's images.
  const header = events.find(
    (e): e is Extract<TraceEvent, { type: 'branch:prefill' }> =>
      e.type === 'branch:prefill' &&
      e.role === 'spineHeader' &&
      e.parentTraceId === seed.parentTraceId &&
      e.attachments !== undefined,
  );

  // Prefer the success-only copy on `branch:prefill`; fall back to the
  // seed's write-ahead roots. A spine whose multimodal prefill FAILED has
  // only the fallback — and that failure is exactly when replay is the only
  // way back, so refusing it for want of roots would defeat the write-ahead.
  const roots = header?.attachments ?? seed.attachments;
  return {
    seedPrompt: seed.promptText,
    turns: [],
    ...(roots && roots.length > 0 ? { seedAttachments: roots } : {}),
  };
}

/**
 * Extract a full spine checkpoint — spine seed prompt plus everything the
 * spine was given after it, in emission order: every `spine:extend` and
 * every `spine:fastForward`.
 *
 * When `opts.poolTraceId` is set, only what was put on the spine under that
 * pool's scope is included (useful when a trace contains multiple nested or
 * sequential pools with independent spines — a first pool and a later one
 * that consumed its findings, both extending their own spines).
 *
 * @param events - parsed JSONL trace events, in emission order
 * @param opts.poolTraceId - filter extensions to this pool's scope
 * @throws If no spine seed prompt is found.
 *
 * @category Agents
 */
export function extractSpineCheckpoint(
  events: TraceEvent[],
  opts: { poolTraceId?: number } = {},
): BranchCheckpoint {
  const seed = extractSpineSeed(events);
  const inPool = (e: TraceEvent): boolean => opts.poolTraceId == null || e.parentTraceId === opts.poolTraceId;
  if (events.some((e) => inPool(e) && (e.type === 'spine:closedTurn' || e.type === 'spine:evict'))) {
    throw new Error('extractSpineCheckpoint: the spine contains media intake or eviction; media-bearing spines cannot be rebuilt from a text checkpoint');
  }
  const turns: BranchCheckpoint['turns'] = [];
  for (const e of events) {
    if (e.type !== 'spine:extend' && e.type !== 'spine:closedNote' && e.type !== 'spine:fastForward') continue;
    if (!inPool(e)) continue;
    turns.push(e.type === 'spine:extend'
      ? { kind: 'extend', userContent: e.userContent, assistantContent: e.assistantContent }
      : e.type === 'spine:closedNote'
        ? { kind: 'closedNote', userContent: e.userContent }
        : { kind: 'fastForward', prompt: e.prompt, records: e.records, enableThinking: e.enableThinking, ...(e.ending ? { ending: e.ending } : {}) });
  }
  return {
    seedPrompt: seed.seedPrompt,
    turns,
    ...(seed.seedAttachments ? { seedAttachments: seed.seedAttachments } : {}),
  };
}

/**
 * Materialize a Branch reflecting the checkpointed state.
 *
 * Creates a fresh spine at position 0 in the active `SessionContext`, prefills
 * the tokenized seed prompt, then applies each turn delta via `buildTurnDelta`
 * + `store.prefill`. Registers an `ensure()` so the subtree is pruned when
 * the caller's scope exits — lifetime follows the enclosing `scoped()` or
 * `resource()`, matching how `withSpine` manages its own spine.
 *
 * Pass the returned branch as `parent` to `agentPool` to run a replacement
 * stage (a later pool re-run, a single-agent replay with a modified prompt) against
 * the reconstructed KV state.
 *
 * A spine seeded with images (`withSpine({ bitmaps })`) replays too, provided
 * the run's attachment store still holds them and the active context has a
 * projector loaded. Everything that cannot rebuild the ORIGINAL KV state
 * throws rather than falling back to the text path — a marker tokenized as
 * text is a different state wearing the same prompt.
 *
 * @example Replay a pool-start (parallel orchestration) with a modified task
 * ```ts
 * const events = parseTrace(tracePath);
 * const checkpoint = extractSpineSeed(events);
 * const spine = yield* reconstructBranch(checkpoint);
 * yield* agentPool({
 *   parent: spine,
 *   orchestrate: parallel([{ content: modifiedTask, systemPrompt: modifiedSys }]),
 *   ...
 * });
 * ```
 *
 * @example Replay a spine-chain state under a different prompt for the pool that follows it
 * ```ts
 * const events = parseTrace(tracePath);
 * const checkpoint = extractSpineCheckpoint(events);
 * const spine = yield* reconstructBranch(checkpoint);
 * yield* agentPool({
 *   parent: spine,
 *   orchestrate: parallel([{ content: NEXT_STAGE.user }]),
 *   systemPrompt: NEXT_STAGE.system,
 *   ...
 * });
 * ```
 *
 * @category Agents
 */
export function* reconstructBranch(checkpoint: BranchCheckpoint): Operation<Branch> {
  const ctx = yield* Ctx.expect();
  const store = yield* Store.expect();
  const attachments = yield* Attachments.expect();

  // A marker in the seed means this spine was seeded with images. Tokenizing
  // that marker as text would rebuild a DIFFERENT KV state — marker tokens
  // where the encoded image rows belong — so every path below either restores
  // the bytes or throws. Silently degrading to text is the one thing it must
  // never do, because the result looks like a successful replay.
  const markers = checkpoint.seedPrompt.split(MEDIA_MARKER).length - 1;

  let bitmaps: MultimodalInput[] = [];
  if (markers > 0) {
    const refs = checkpoint.seedAttachments ?? [];
    if (refs.length === 0) {
      throw new Error(
        `reconstructBranch: this spine was seeded with ${markers} marker(s), ` +
          'but the checkpoint carries no attachment references. The trace ' +
          'records the marker, not the pixels, so its KV state cannot be ' +
          'rebuilt. Re-run the pool with the original images via ' +
          'withSpine({ bitmaps }).',
      );
    }
    // Runtime capability, checked before any KV is touched: a replay tool that
    // built its context without `mmprojPath` would otherwise fail deep inside
    // the native prefill, after the spine exists and with a worse message.
    if (!ctx.supportsVision()) {
      throw new Error(
        'reconstructBranch: this spine was seeded with images, but the active ' +
          'context has no vision projector loaded. Pass `mmprojPath` to ' +
          'createContext() to replay it.',
      );
    }
    // One resolution path, not two: `materialize` IS this walk, and replay
    // reimplementing it by hand is how the two silently drift. A batch that
    // materializes at ingress is one that can be rebuilt here, by construction
    // rather than by assertion.
    bitmaps = [...materialize(attachments, refs).inputs];

    // The count that must match is INPUTS, one per marker: an image
    // representation is one, and a whole video is one however many frames it
    // carries. Neither attachments nor representations is that count — a
    // document root has a representation and no marker, a video has many
    // representations and one marker — so it is checked AFTER resolution,
    // because only expanding the manifests reveals how many inputs they make.
    if (bitmaps.length !== markers) {
      throw new Error(
        `reconstructBranch: the seed prompt has ${markers} media marker(s), ` +
          `but its ${refs.length} attachment(s) expand to ${bitmaps.length} ` +
          'input(s). Rebuilding would put a different number of images or ' +
          'videos into the cache than the prompt marks — a different KV state ' +
          'wearing the same prompt.',
      );
    }
  }

  const spine = Branch.create(ctx, 0, {});
  yield* ensure(() => { if (!spine.disposed) spine.pruneSubtreeSync(); });

  // Routed by how the seed was built, not by what is convenient here: the
  // multimodal path re-runs mtmd's tokenizer over the same prompt and bytes,
  // which is what makes the rebuilt cells match the originals.
  if (bitmaps.length > 0) {
    yield* prefillBranchMultimodal(spine, checkpoint.seedPrompt, bitmaps);
  } else {
    const seedTokens = ctx.tokenizeSync(checkpoint.seedPrompt, false);
    yield* prefillBranch(spine, seedTokens);
  }

  yield* replayTurns(spine, checkpoint.turns);

  return spine;
}

/**
 * Apply checkpointed turn deltas to a branch, in order.
 *
 * The delta-replay primitive under {@link reconstructBranch}, exported on its
 * own because the two halves of replay have different contracts and callers:
 * seed REBUILD verifies it can restore the recorded state or throws
 * (`reconstructBranch`, above); delta replay is provenance-blind — the branch
 * may be a fresh seed rebuild or a fork of live, resident state, and this
 * function neither knows nor checks. A caller continuing from a live fork
 * owns the prefix contract by construction: it forked the very branch whose
 * state the checkpoint's turns extend.
 *
 * Owns nothing about lifetime — no `ensure`, no prune. The workbench ties
 * the rebuilt spine to its scope; a pool ties a fork to its own bookkeeping.
 *
 * @category Agents
 */
export function* replayTurns(
  branch: Branch,
  turns: BranchCheckpoint['turns'],
): Operation<void> {
  const ctx = yield* Ctx.expect();
  const store = yield* Store.expect();
  for (const turn of turns) {
    if (turn.kind === 'fastForward') {
      // An agent's branch the spine was fast-forwarded to: its suffix as its spawn wrote it, then its own record,
      // by the replay a heal uses.
      const suffix = spawnSuffix(ctx, turn.prompt, turn.ending);
      const { steps } = yield* prepareReplay(turn.records, { enableThinking: turn.enableThinking });
      yield* runReplay(branch, [{ kind: 'tokens', tokens: suffix }, ...steps]);
      continue;
    }
    const tokens = turn.kind === 'closedNote'
      ? buildUserDelta(ctx, turn.userContent, { closed: true }).tokens
      : buildTurnDelta(ctx, turn.userContent, turn.assistantContent);
    yield* prefill(store, [[branch, tokens]]);
  }
}

/**
 * One KV delta in an AGENT's life since its spawn: what its branch holds after
 * its suffix, as one ordered, replayable list. A heal replays the attended part
 * of it onto a replacement (docs/self-healing.md); a spine that is
 * fast-forwarded to the agent's branch records all of it.
 */
export type AgentTurnRecord =
  /** What the agent wrote in one turn, as it sampled it: written into the turn that the delta before it opened (its
   *  suffix, a result, a nudge), which the delta after it closes. */
  | { kind: 'assistant'; text: string }
  | {
      kind: 'toolResult'; resultStr: string; callId: string;
      /** Roots admitted with this result — resolved through the run's
       *  attachment store at replay, exactly as the seed's are. The rail
       *  follows what they materialize to, as it did live. */
      attachments?: readonly Attachment[];
    }
  /** A nudge: the error an agent read in a call's place, built as a result is. It is on the branch, so it is on
   *  the record; a heal's lineage leaves it out, as it carries only the history that was attended. */
  | { kind: 'nudge'; resultStr: string; callId: string }
  | { kind: 'probe'; text: string };

/**
 * A heal's lineage cannot be rebuilt: the content one of its records carries
 * is gone from the store or has drifted, or the parent the original forked is
 * gone or has moved since. The ONE throw a heal stands down on — the
 * original's failure stands and nothing else goes with it. Every other throw
 * on a heal's way to its seat is a programming error or a contract mismatch,
 * and reaches the run as the error it is.
 */
export class LineageLost extends Error {
  constructor(detail: string) {
    super(`heal: the lineage cannot be rebuilt — ${detail}`);
    this.name = 'LineageLost';
  }
}

/** Resolve a record's roots through the store. Content that is gone or has drifted ({@link ContentLost}) is a
 *  lost lineage; anything else the store throws is its own error and reaches the run as such. */
function materializeLineage(store: AttachmentStore, roots: readonly Attachment[]): PreparedContent {
  try {
    return materialize(store, roots);
  } catch (err) {
    if (err instanceof ContentLost) throw new LineageLost(err.message);
    throw err;
  }
}

/** One prefill of a replayed lineage: built once, priced in cells. */
export type ReplayStep =
  | { kind: 'tokens'; tokens: number[] }
  | { kind: 'media'; delta: MultimodalDelta; cells: number };

/** A lineage ready to replay — its steps in order, and what they will cost. */
export interface PreparedReplay { steps: ReplayStep[]; cells: number }

/**
 * Build every delta of a record ONCE, as the live path put it on the branch,
 * and price them. What the pool put there is built by the builders that built
 * it; what the agent wrote is tokenized as the text it was, into the turn left
 * open for it, as its sampled tokens were committed there: formatted as an
 * assistant turn of its own, it would close the open turn empty and open
 * another. The admission that decides a heal reads `cells`;
 * {@link runReplay} prefills exactly the steps that were priced. Media-bearing
 * results resolve through `materialize()` here, so a record whose content is
 * gone fails at pricing, before any fork exists.
 */
export function* prepareReplay(
  records: readonly AgentTurnRecord[],
  opts: { enableThinking?: boolean } = {},
): Operation<PreparedReplay> {
  const ctx = yield* Ctx.expect();
  const attachments = yield* Attachments.expect();
  const steps: ReplayStep[] = [];
  let cells = 0;
  const tokenStep = (tokens: number[]): void => {
    if (tokens.length === 0) return;
    steps.push({ kind: 'tokens', tokens });
    cells += tokens.length;
  };
  for (const r of records) {
    if (r.kind === 'assistant' || r.kind === 'probe') {
      // A turn in which the agent wrote nothing committed no token: the delta after it closes the open turn empty.
      if (r.text !== '') tokenStep(ctx.tokenizeSync(r.text, false));
    } else if (r.kind === 'nudge') {
      tokenStep(buildToolResultDelta(ctx, r.resultStr, r.callId, opts));
    } else if (r.attachments && r.attachments.length > 0) {
      // Rail by what the roots MATERIALIZE to: a document root expands to no
      // inputs and replays as the tool text it was.
      const { inputs } = materializeLineage(attachments, r.attachments);
      if (inputs.length === 0) {
        tokenStep(buildToolResultDelta(ctx, r.resultStr, r.callId, opts));
        continue;
      }
      const delta = buildToolResultDeltaMultimodal(ctx, r.resultStr, r.callId, [...inputs], opts);
      const priced = yield* measureCells(ctx, delta);
      steps.push({ kind: 'media', delta, cells: priced });
      cells += priced;
    } else {
      tokenStep(buildToolResultDelta(ctx, r.resultStr, r.callId, opts));
    }
  }
  return { steps, cells };
}

/** Prefill a prepared lineage onto a branch, in order. Provenance-blind and
 *  lifetime-free, like {@link replayTurns}. */
export function* runReplay(branch: Branch, steps: readonly ReplayStep[]): Operation<void> {
  const store = yield* Store.expect();
  for (const step of steps) {
    if (step.kind === 'tokens') yield* prefill(store, [[branch, step.tokens]]);
    else yield* prefillBranchMultimodal(branch, step.delta.prompt, step.delta.bitmaps, step.delta.sep, step.delta.audioLimits);
  }
}

/**
 * Replay an agent's recorded deltas onto a branch, in order — prepare, then
 * run. The agent-shaped sibling of {@link replayTurns}: an agent's KV timeline
 * is assistant turns, tool-result deltas and probe prefills, not user/assistant
 * pairs. Same contract: provenance-blind (the branch is typically a fork of
 * the live spine, whose prefix — seed images included — rides for free),
 * lifetime-free, and a media-bearing record whose content is gone fails
 * loudly rather than replaying a marker as text.
 */
export function* replayAgentTurns(
  branch: Branch,
  records: readonly AgentTurnRecord[],
  opts: { enableThinking?: boolean } = {},
): Operation<void> {
  const { steps } = yield* prepareReplay(records, opts);
  yield* runReplay(branch, steps);
}


/** Why a model-input manifest could not be replayed. */
export class ModelInputReplayError extends Error {
  constructor(detail: string) {
    super(`model input replay: ${detail}`);
    this.name = 'ModelInputReplayError';
  }
}

/** Materialize one recorded closed-turn input from the content store. */
function materializeInputEntry(store: AttachmentStore, entry: ModelInputEntry) {
  if (entry.kind === 'image') {
    const root = entry.attachments[0];
    if (!root) throw new ModelInputReplayError('an image input has no attachment root');
    return materializeImages(store, [root])[0]!;
  }
  if (entry.kind === 'audio') {
    const inputs = materialize(store, entry.attachments).inputs;
    const audio = inputs.find((input) => !(input instanceof Uint8Array) && input.kind === 'audio');
    if (!audio) throw new ModelInputReplayError('an audio input has no materializable recording');
    return audio;
  }
  const frameCount = entry.frameCount ?? entry.attachments.length;
  const roots = entry.attachments.slice(0, frameCount);
  if (roots.length !== frameCount || frameCount === 0) {
    throw new ModelInputReplayError(`a video input has ${roots.length} frame root(s), expected ${frameCount}`);
  }
  const bytes = materializeImages(store, roots);
  const times = entry.timestampsMs ?? bytes.map((_, i) => i);
  if (times.length !== bytes.length) throw new ModelInputReplayError('video frame times do not match frame roots');
  return videoInput(bytes, times, {
    ...(entry.timestampIntervalMs !== undefined ? { timestampIntervalMs: entry.timestampIntervalMs } : {}),
    ...(entry.notes && entry.notes.length > 0 ? { notes: entry.notes } : {}),
  });
}

/**
 * Rebuild the exact model-visible branch from a content-addressed model-input manifest:
 * the spine seed, ordered turns and evictions, then the agent suffix. Deterministic replay
 * fails loudly when media or content referenced by the manifest is missing or drifted.
 */
export function* replayModelInput(manifest: ModelInputManifest): Operation<Branch> {
  const ctx = yield* Ctx.expect();
  const store = yield* Store.expect();
  const attachments = yield* Attachments.expect();
  if (!manifest.spine.historyMatchesParent) {
    throw new ModelInputReplayError('the recorded spine history does not belong to the agent parent branch');
  }
  const branch = Branch.create(ctx, 0, {});
  yield* ensure(() => { if (!branch.disposed) branch.pruneSubtreeSync(); });

  if (manifest.spine.seed) {
    const { prompt, attachments: roots = [] } = manifest.spine.seed;
    if (roots.length > 0) {
      const inputs = [...materialize(attachments, roots).inputs];
      yield* prefillBranchMultimodal(branch, prompt, inputs);
    } else {
      yield* prefillBranch(branch, ctx.tokenizeSync(prompt, false));
    }
  }
  for (const entry of manifest.spine.entries) {
    if (entry.kind === 'extend') {
      yield* prefill(store, [[branch, buildTurnDelta(ctx, entry.userContent, entry.assistantContent)]]);
    } else if (entry.kind === 'closedNote') {
      yield* prefill(store, [[branch, buildUserDelta(ctx, entry.content, { closed: true }).tokens]]);
    } else if (entry.kind === 'assistantTurn') {
      yield* prefill(store, [[branch, buildAssistantDelta(ctx, entry.content)]]);
    } else if (entry.kind === 'closedTurn') {
      if (entry.entries.length === 0) {
        yield* prefill(store, [[branch, buildUserDelta(ctx, entry.content, { closed: true }).tokens]]);
      } else {
        const inputs = entry.entries.map((input) => materializeInputEntry(attachments, input));
        const delta = buildUserDeltaMultimodal(ctx, entry.content, [...inputs], { closed: true });
        yield* prefillBranchMultimodal(branch, delta.prompt, delta.bitmaps, delta.sep, delta.audioLimits);
      }
    } else if (entry.kind === 'fastForward') {
      const suffix = spawnSuffix(ctx, entry.prompt, entry.ending);
      const { steps } = yield* prepareReplay(entry.records, { enableThinking: entry.enableThinking });
      yield* runReplay(branch, [{ kind: 'tokens', tokens: suffix }, ...steps]);
    } else {
      branch.evictSync(entry.p0, entry.p1);
    }
  }
  if (branch.position !== manifest.spine.position) {
    throw new ModelInputReplayError(`spine turns rebuilt at position ${branch.position}, manifest records ${manifest.spine.position}`);
  }
  yield* prefillBranch(branch, [...manifest.agent.suffixTokens]);
  if (branch.position !== manifest.agent.positionAfterSuffix) {
    throw new ModelInputReplayError(`agent suffix rebuilt at position ${branch.position}, manifest records ${manifest.agent.positionAfterSuffix}`);
  }
  return branch;
}


/** Find the content-addressed model-input manifest recorded for an agent (or the first recorded call). */
export function extractModelInput(
  events: readonly TraceEvent[],
  store?: { get(digest: string): Uint8Array | null },
  agentId?: number,
): ModelInputManifest {
  const event = events.find((e): e is Extract<TraceEvent, { type: 'model:input' }> =>
    e.type === 'model:input' && (agentId === undefined || e.agentId === agentId));
  if (!event) throw new ModelInputReplayError(agentId === undefined ? 'no model:input event in trace' : `no model:input event for agent ${agentId}`);
  if (event.manifest) return event.manifest;
  if (!event.input) throw new ModelInputReplayError('model:input event has neither a manifest nor a content descriptor');
  if (!store) throw new ModelInputReplayError('model:input event references a manifest but no content store was supplied');
  return readModelInput(store, event.input);
}
