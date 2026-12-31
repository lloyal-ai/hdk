import { call, ensure, spawn, scoped } from 'effection';
import type { Operation, Task, Signal, Queue } from 'effection';
import type { Branch, BranchStore, SessionContext, ParsedToolCall, MultimodalDelta, MultimodalInput, AudioLimits, MultimodalPrefillResult, MultimodalMediaSpan } from '@lloyal-labs/sdk';
import {
  CHAT_FORMAT_CONTENT_ONLY, CHAT_FORMAT_GENERIC, GrammarTriggerType,
  buildToolResultDelta, buildToolResultDeltaMultimodal, decodeErrorOf, deltaCells, evictableMediaSpans, mediaLiveness,
} from '@lloyal-labs/sdk';
import type { Attachment, AttachmentStore, ContentIngress, PreparedContent } from '@lloyal-labs/media';
import { waitUntilSettled } from './combinators';
import type { Permits } from './combinators';
import { Trace, TraceParent, CallingAgent, SpineFmt } from './context';
import { Agent, formatConfigOf, parseHistoryArgs, type FormatConfig } from './Agent';
import type { MediaPlacements } from './placements';
import type { AgentPolicy } from './AgentPolicy';
import { Tool, takeToolMedia, TOOL_CONTEXT_KEY, TOOL_IMAGE_ERROR_KEY } from './Tool';
import type { Completion, AfterAdmitDecision } from './Tool';
import { decideAfterExecute, decideAfterAdmit, type Frame, type Resolved } from './hooks';
import type { Emitter, Transition, SettleBatch, SampledToken, GrammarSet } from './emit';
import { ContextPressure } from './pressure';
import { prepareBatch } from './prepare-content';
import type { AvailableAssets } from './available';
import { runReplay, LineageLost } from './replay';
import { createModelInputManifest, modelInputOfEntry, SpineHistory, storeModelInput } from './model-input';
import { failSettled, endInProse } from './apply';
import { captured } from './capture';
import { EvictionRefused, FastForwardRefused } from './spawns';
import type { SpawnLedger } from './spawns';
import type { EntailmentScorer } from './scorer';
import type { TraceWriter } from './trace-writer';
import type { TraceEvent } from './trace-types';
import {
  type Schedule, type Outputs, type Pending, type PrefillItem, type ToolCompletion, type DispatchRequest,
  type Ladder, type SpawnRequest, type SpawnReplay, type SpineMutation, type SpineAppendRequest, type ClosedTurnRequest, type ClosedTurnPlan, type SpineEvictRequest, type SpineEvictOldRequest, type FastForwardRequest, type FastForwardRefusal, type PruneRequest, type FateRequest, type DecidedFate,
  classifyRc, prunable, reclaimable, retained, forkHeld, owedParents, alive, leases, parentChanged, mutationRail, acceptSpineMutation, isSpineMutationQueued, settleSpineMutation } from './state';
import type { AgentTaskSpec, AgentEvent, ToolContext, PressureThresholds } from './types';

/**
 * The one module that issues decodes.
 *
 * `prefill`, `prefillMultimodal` and `commit` are the three ways cells enter
 * the cache; every caller in the package — the pool's executor, the spine's
 * header, replay, the single-agent root — goes through them, so the
 * settle-before-exit discipline (`waitUntilSettled`) is kept in one place and
 * the single-fiber invariant is a property of the module, not of vigilance.
 *
 * {@link Executor.run} runs a {@link Schedule} in one fixed order:
 * halts → admitted prefills → tool dispatch → spawns → spine mutations → sampling
 * → the batched commit. Prefills complete before any agent samples.
 */

// ── The decode primitives ──────────────────────────────────────

export function* prefill(store: BranchStore, pairs: [Branch, number[]][]): Operation<void> {
  yield* waitUntilSettled(store.prefill(pairs));
}

export function* prefillMultimodal(store: BranchStore, pairs: [Branch, MultimodalDelta][]) {
  return yield* waitUntilSettled(store.prefillMultimodal(pairs));
}

export function* commit(store: BranchStore, entries: [Branch, number][]): Operation<void> {
  yield* waitUntilSettled(store.commit(entries));
}

/** A branch's own prefill (the spine header, a single-branch replay). */
export function* prefillBranch(branch: Branch, tokens: number[]): Operation<void> {
  yield* waitUntilSettled(branch.prefill(tokens));
}

export function* prefillBranchMultimodal(branch: Branch, prompt: string, inputs: MultimodalInput[], sep?: number[], audioLimits?: AudioLimits) {
  return yield* waitUntilSettled(branch.prefillMultimodal(prompt, inputs, sep, audioLimits));
}

/** The cells a multimodal delta will cost — measured, never estimated. */
export function* measureCells(ctx: SessionContext, delta: MultimodalDelta): Operation<number> {
  return yield* waitUntilSettled(deltaCells(ctx, delta));
}

// ── Concurrency gate for fan-out tools ─────────────────────────

/** Default cap on concurrent fan-out tool children. */
export const DEFAULT_MAX_CONCURRENT_TOOLS = 8;

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Validate the native multimodal result before anything is committed to the spine. */
function landedMediaSpans(result: MultimodalPrefillResult | undefined, inputCount: number): readonly MultimodalMediaSpan[] {
  if (!result || !Array.isArray(result.media)) {
    throw new Error('closedTurn: multimodal prefill did not report landed media spans; @lloyal-labs/lloyal.node >= 4.6.0 is required');
  }
  const covered = new Set<number>();
  for (const span of result.media) {
    if (!Number.isSafeInteger(span.input) || span.input < 0 || span.input >= inputCount ||
        !Number.isSafeInteger(span.p0) || !Number.isSafeInteger(span.p1) || span.p0 < 0 || span.p1 <= span.p0) {
      throw new Error('closedTurn: multimodal prefill returned an invalid landed media span');
    }
    covered.add(span.input);
  }
  for (let input = 0; input < inputCount; input += 1) {
    if (!covered.has(input)) {
      throw new Error('closedTurn: multimodal prefill did not report landed media spans for every input; @lloyal-labs/lloyal.node >= 4.6.0 is required');
    }
  }
  return result.media;
}

// ── Pricing and forking an agent ────────────────────────────────

/** What a spawn request carries from its pricing: the suffix, and the format the fork will keep. */
export interface PricedSpawn { suffixTokens: number[]; formattedPrompt: string; fmt: FormatConfig }

/**
 * What a spawn writes onto its parent: the text the parent's last turn ends with, when the spawn was given one, the
 * separator that closes that turn, then the spawn's own prompt. A rebuild writes the same from what the trace kept.
 */
export function spawnSuffix(ctx: SessionContext, prompt: string, ending?: string): number[] {
  return [...(ending ? ctx.tokenizeSync(ending, false) : []), ...ctx.getTurnSeparator(), ...ctx.tokenizeSync(prompt, false)];
}

/**
 * Price a spawn: format its chat, refuse a model without tool calling, and
 * tokenize the suffix. No branch, no decode — the request the orchestrator
 * posts carries this and nothing more, so admission can weigh it before any
 * lease is taken.
 */
export function* priceSpawn(task: AgentTaskSpec, ctx: SessionContext, enableThinking: boolean): Operation<PricedSpawn> {
  // Shared mode: the spine already carries the [system + tools] header; the
  // agent inherits parser/grammar/format/triggers, as one that reasons as it
  // does reads them, and contributes a user turn. Outside it there is none. A
  // header that cannot be formatted for its setting is the spawn's failure: a
  // format of its own would write the tools the spine already holds again.
  const sharedFmt: FormatConfig | null = (yield* SpineFmt.get())?.(enableThinking) ?? null;

  // An empty system prompt is NO system message: in shared mode the spine carries the header; outside
  // it, a turn on a fork of the trunk (a passthrough answer) reads as the trunk's own next turn would.
  const messages = task.systemPrompt === ''
    ? [{ role: 'user', content: task.content }]
    : [
        { role: 'system', content: task.systemPrompt },
        { role: 'user', content: task.content },
      ];
  const fmtOpts: Record<string, unknown> = { enableThinking };
  if (task.tools && !sharedFmt) fmtOpts.tools = task.tools;
  const fmt = ctx.formatChatSync(JSON.stringify(messages), fmtOpts);
  if (task.tools && !sharedFmt
      && (fmt.format === CHAT_FORMAT_CONTENT_ONLY || fmt.format === CHAT_FORMAT_GENERIC)) {
    throw new Error('Model does not support tool calling. Please use a model with native tool support (e.g. Qwen3, Llama 3.x, Mistral).');
  }
  const suffixTokens = spawnSuffix(ctx, fmt.prompt, task.ending);
  const src = sharedFmt ?? fmt;
  const fmtConfig: FormatConfig = {
    ...formatConfigOf(src, enableThinking),
    // The reasoning tag describes the MODEL'S TEMPLATE, not the shared header. A spine is
    // formatted from a system turn alone, which a template may refuse (Qwen does) — and the
    // retry that rescues it can report no declaration at all, leaving a format that claims not
    // to think beside a generation prompt that opens a reasoning block. The agent's own suffix
    // is formatted from a conversation the template accepts, so it carries the declaration.
    thinkingEndTags: src.thinkingEndTags.length > 0 ? src.thinkingEndTags : fmt.thinkingEndTags,
  };
  return { suffixTokens, formattedPrompt: fmt.prompt, fmt: fmtConfig };
}

/**
 * Fork an admitted spawn from its parent: metadata only, no decode — the
 * suffix prefill is the batch's. The one fallible step after admission, and
 * the one native call after it gives the lease back on failure. A heal's
 * parent must still stand exactly where the original forked it, or the heal
 * stands down ({@link LineageLost}): its replay carries only what came after
 * the fork.
 */
export function forkSpawn(req: SpawnRequest, clock: () => number): Agent {
  const { parent, task } = req;
  if (req.replay && (parent.disposed || parentChanged(parent, req.replay.forkHead, req.replay.forkRevision))) {
    throw new LineageLost(parent.disposed
      ? 'the original\'s parent is gone'
      : `the original's parent has moved (forked at ${req.replay.forkHead} rev ${req.replay.forkRevision}, now at ${parent.position} rev ${parent.revision})`);
  }
  const branch = parent.forkSync();
  let fork: Branch | null = null;
  try {
    if (task.seed != null) branch.reseedSampler(task.seed);
    // A speculative agent's fork is made now, before anything is decoded for it: its suffix lands on the fork
    // with everything after it, so its branch is written only by fast-forward from the start.
    if (task.speculative) fork = branch.forkSync();
  } catch (e) {
    branch.pruneSync();
    throw e;
  }
  const agent = new Agent({
    id: branch.handle, parentId: parent.handle, branch, parent: req.caller,
    task: task.content, prompt: req.formattedPrompt, fmt: req.fmt, assignedAbility: task.assignedAbility ?? null,
    ...(task.eagerGrammar !== undefined ? { eagerGrammar: task.eagerGrammar } : {}),
    ...(task.eagerGrammarOrder !== undefined ? { eagerGrammarOrder: task.eagerGrammarOrder } : {}), clock,
    forkRevision: parent.revision,
  });
  agent.fork = fork;
  return agent;
}

/** Free a speculative agent's fork, the one child of its branch that is its own. `emit` records the prune. */
function releaseFork(a: Agent, emit?: Emitter): void {
  if (a.fork && !a.fork.disposed) {
    emit?.trace({ kind: 'pruned', agent: a, position: a.fork.position, fork: a.fork.handle });
    a.fork.pruneSync();
  }
  a.fork = null;
}

/**
 * Free an agent's branches: its speculative fork first, since a branch with a child is not pruned. The ONE
 * place an agent's branches are pruned, whatever asked for it; `emit` records each prune of a branch that
 * entered the roster. The spine taking an agent's branch frees its fork the same way.
 */
function release(a: Agent, emit?: Emitter): void {
  releaseFork(a, emit);
  if (a.branch.disposed) return;
  emit?.trace({ kind: 'pruned', agent: a, position: a.branch.position });
  a.branch.pruneSync();
}

/** Give back a fork that never entered the roster: its lease with it. */
export function discardFork(forged: Set<Agent>, agent: Agent): void {
  forged.delete(agent);
  release(agent);
  agent.dispose();
}

// ── The executor ───────────────────────────────────────────────

export interface ExecDeps {
  ctx: SessionContext;
  store: BranchStore;
  tools: Map<string, Tool>;
  emit: Emitter;
  tw: TraceWriter;
  pending: Pending;
  agents: Agent[];
  /** Forks made at admission and not yet in the roster: the pool's for that
   *  window. The executor removes a fork when it enters the roster, or gives it
   *  back (`discardFork`); the pool releases what is left at every close and at
   *  teardown. */
  forged: Set<Agent>;
  /** The ledger of spawns: where an admitted fork is recorded against its request's entry. */
  spawns: SpawnLedger;
  inflight: Map<number, Task<void>>;
  permits: Permits;
  completed: ToolCompletion[];
  wake: Queue<void, never>;
  progress: Signal<AgentEvent, void>;
  scorer?: EntailmentScorer;
  toolIndexMap: Map<string, number>;
  toolkitSize: number;
  terminalGrammar: string | null;
  /** The tool whose call ends an agent's work; an extracting agent is given its grammar alone. */
  terminalToolName: string | null;
  eagerGrammar?: string;
  enableThinking: boolean;
  spine: Branch;
  runNow: () => number;
  counters: { warmPrefillCalls: number; warmPrefillBranches: number };
  totals: { toolCalls: number; steps: number };
  policy: AgentPolicy;
  /** The framework's contributor to a call's lifecycle. With the called tool
   *  and the policy, what the intake and the booking consult. */
  frame: Frame;
  pressureOpts: PressureThresholds;
  ingress: ContentIngress;
  attachments: AttachmentStore;
  /** Assets available to the run: a root a tool result admits joins it in `book()`, and every tool call is
   *  handed what it holds. Roots only — the pool never materializes an entry. */
  available: AvailableAssets;
  ladder: Ladder;
  trace: boolean;
  mediaPlacements: MediaPlacements;
  history?: SpineHistory;
}

export class Executor {
  constructor(private readonly d: ExecDeps) {}

  *run(S: Schedule): Operation<Outputs> {
    const out: Outputs = { tokenRail: null, mediaRail: [], produced: [], spawnRefused: [], commit: null, fatal: null };
    const d = this.d;

    // 0. Halts — a cancelled agent's in-flight tool is aborted.
    for (const a of S.halts) yield* this.halt(a);
    if (S.hold) return out;

    // 1. Admitted prefills: the token rail, the media rail, follow-ups, re-activation.
    const admitted = yield* this.settle(S.prefills, out);
    if (out.fatal) return out;

    // 2. Tool dispatch — inline on this fiber, fan-out on a child.
    for (const req of S.dispatch) yield* this.dispatch(req);

    // 3. Spawns (heals among them), then the one ordered spine-mutation pass.
    const born = yield* this.spawn(S, out);
    if (out.fatal) return out;
    yield* this.spineMutations(S.spine, out);
    if (out.fatal) return out;

    // 4. Sampling — the scheduled decode set, in roster order. Agents that
    //    became active in THIS step (admitted items, spawns) sample next
    //    tick, after the scheduler has had its say on them.
    void admitted; void born;
    const set = new Set<Agent>(S.decode);
    const waits = new Set<Agent>(S.waits);
    const entries: [Branch, number][] = [];
    const batch: Agent[] = [];
    // While the pool traces, each sample as it was taken: recorded once the commit below has returned or the tick
    // is abandoned, so no write stands between the samples and their decode, and a cancellation still records
    // every sample already taken (as unwritten).
    const samples: { agent: Agent; sample: Omit<SampledToken, 'written'> }[] = [];
    const written = new Set<Agent>();
    try {
      for (const a of d.agents) {
        if (!set.has(a) || a.status !== 'active') continue;
        a.waiting = false;
        const position = a.working.position;
        const { token, text, isStop } = a.working.produceSync();
        if (d.trace) samples.push({ agent: a, sample: { token, text, stop: isStop, position } });
        if (isStop) {
          // The strict parse belongs to the sample: it reads the parser state the
          // sample left behind, before any sibling samples.
          const parsed = a.extracting ? null : a.finalize(d.ctx);
          out.produced.push({ agent: a, token, text, isStop, parsed });
          continue;
        }
        // A speculative agent whose policy says a stretch ends at this token leaves it unwritten, a sample being an
        // observation, and is not stepped again until its orchestrator keeps the stretch. Like the stop token's
        // parse above, it is about the token just sampled: the one thing decided here rather than in the schedule.
        if (waits.has(a) && a.unkept && d.policy.shouldWait?.(a, text)) {
          a.waiting = true;
          d.emit.trace({ kind: 'waited', agent: a, position: a.working.position });
          continue;
        }
        entries.push([a.working, token]);
        batch.push(a);
        if (d.trace) {
          const entropy = a.working.modelEntropy();
          const surprisal = a.working.modelSurprisal(token);
          a.accumulateTokenWithTrace(text, entropy, surprisal);
          this.observe(a);
          yield* d.emit.emit({ kind: 'produced', agent: a, text, entropy, surprisal });
        } else {
          a.accumulateToken(text);
          this.observe(a);
          yield* d.emit.emit({ kind: 'produced', agent: a, text });
        }
      }

      // 5. One batched decode for every produced token. Its outcome is recorded
      //    like a prefill's and the interpreter's ladder reads it: a failure for
      //    room leaves every branch in the batch intact, so it is theirs to give
      //    way, not the pool's to end.
      if (entries.length > 0) {
        try {
          yield* commit(d.store, entries);
          for (const a of batch) written.add(a);
          out.commit = { agents: batch, outcome: { ok: true }, pressure: new ContextPressure(d.ctx, d.pressureOpts) };
        } catch (err) {
          const de = decodeErrorOf(err);
          out.commit = { agents: batch, outcome: { ok: false, rc: de?.rc, partial: de?.partial, message: toError(err).message, err }, pressure: null };
        }
      }
    } finally {
      // An agent samples once a tick, so its sample was written when the agent is in a batch whose commit succeeded.
      for (const { agent, sample } of samples) d.emit.trace({ kind: 'sampled', agent, ...sample, written: written.has(agent) });
    }
    return out;
  }

  /** Install every admitted spine mutation in request order: token appends on the spine directly, media
   *  appends through an isolated carrier fork, and exact evictions through the typed native contract. */
  private *spineMutations(reqs: readonly SpineMutation[], out: Outputs): Operation<void> {
    const d = this.d;
    let i = 0;
    while (i < reqs.length) {
      const req = reqs[i]!;
      if (!isSpineMutationQueued(req)) { i++; continue; }
      if (req.kind === 'evict') {
        if (acceptSpineMutation(req.lifecycle)) {
          try { yield* this.evictMutation(req); }
          catch (err) { settleSpineMutation(req.lifecycle, () => req.reject(toError(err))); }
        }
        i++;
        continue;
      }
      if (req.kind === 'evictOld') {
        if (acceptSpineMutation(req.lifecycle)) {
          try { yield* this.evictOldMutation(req); }
          catch (err) { settleSpineMutation(req.lifecycle, () => req.reject(toError(err))); }
        }
        i++;
        continue;
      }
      const rail = mutationRail(req);
      if (rail === 'media' && req.kind === 'closedTurn') {
        if (acceptSpineMutation(req.lifecycle)) {
          try { yield* this.appendSpineMedia(req); }
          catch (err) { settleSpineMutation(req.lifecycle, () => req.reject(toError(err))); }
        }
        i++;
        continue;
      }
      if (req.kind === 'closedTurn' && !req.plan) {
        settleSpineMutation(req.lifecycle, () => req.reject(new Error('closedTurn: request was scheduled without a plan')));
        i++;
        continue;
      }
      type TokenBatchItem =
        | { kind: 'append'; req: Extract<SpineAppendRequest, { rail: 'token' }>; tokens: number[] }
        | { kind: 'assistant'; req: Extract<SpineMutation, { kind: 'assistant' }>; tokens: number[] }
        | { kind: 'closedTurn'; req: ClosedTurnRequest; plan: Extract<ClosedTurnPlan, { rail: 'token' }>; tokens: number[] };
      // Consecutive token appends ride one prefill on the spine; their resolutions carry their own delta.
      const batch: TokenBatchItem[] = [];
      while (i < reqs.length) {
        const next = reqs[i]!;
        if (next.kind === 'append') {
          if (isSpineMutationQueued(next)) batch.push({ kind: 'append', req: next, tokens: next.tokens });
          i++;
          continue;
        }
        if (next.kind === 'assistant') {
          if (isSpineMutationQueued(next)) batch.push({ kind: 'assistant', req: next, tokens: next.tokens });
          i++;
          continue;
        }
        if (next.kind === 'closedTurn' && next.plan?.rail === 'token') {
          if (isSpineMutationQueued(next)) batch.push({ kind: 'closedTurn', req: next, plan: next.plan, tokens: next.plan.tokens });
          i++;
          continue;
        }
        break;
      }
      const accepted = batch.filter((m) => acceptSpineMutation(m.req.lifecycle));
      if (accepted.length === 0) continue;
      const tokens = accepted.flatMap((m) => m.tokens);
      const before = d.spine.position;
      if (tokens.length > 0) {
        try {
          yield* prefill(d.store, [[d.spine, tokens]]);
        } catch (err) {
          const e = toError(err);
          for (const m of accepted) settleSpineMutation(m.req.lifecycle, () => m.req.reject(e));
          out.fatal = { err };
          return;
        }
      }
      let positionAfter = before;
      for (const m of accepted) {
        positionAfter += m.tokens.length;
        if (m.kind === 'append') {
          const settled = settleSpineMutation(m.req.lifecycle, () => {
            d.emit.trace({ kind: 'extended', userContent: m.req.userContent, assistantContent: m.req.assistantContent,
              deltaTokens: m.tokens.length, positionAfter, ...(m.req.correlationId !== undefined ? { correlationId: m.req.correlationId } : {}) });
            m.req.resolve(m.tokens.length);
          });
          if (settled) d.history?.add({ kind: 'extend', userContent: m.req.userContent, assistantContent: m.req.assistantContent, positionAfter });
        } else if (m.kind === 'assistant') {
          const settled = settleSpineMutation(m.req.lifecycle, () => {
            d.emit.trace({ kind: 'assistantTurn', content: m.req.content, deltaTokens: m.tokens.length, positionAfter,
              ...(m.req.correlationId !== undefined ? { correlationId: m.req.correlationId } : {}) });
            m.req.resolve(m.tokens.length);
          });
          if (settled) d.history?.add({ kind: 'assistantTurn', content: m.req.content, positionAfter });
        } else if (m.plan.alreadyLive) {
          settleSpineMutation(m.req.lifecycle, () => m.req.resolve({ moved: 0, alreadyLive: true, admittedKeys: [], media: [] }));
        } else {
          const settled = settleSpineMutation(m.req.lifecycle, () => {
            d.emit.trace({ kind: 'closedNote', userContent: m.plan.content, deltaTokens: m.tokens.length, positionAfter,
              ...(m.req.correlationId !== undefined ? { correlationId: m.req.correlationId } : {}) });
            m.req.resolve({ moved: m.tokens.length, alreadyLive: false, admittedKeys: [], media: [] });
          });
          if (settled) d.history?.add({ kind: 'closedNote', content: m.plan.content, positionAfter });
        }
      }
    }
  }

  /** Media append: fork a carrier so a failed multimodal prefill never poisons the spine, prefill it, then
   *  fast-forward onto the spine; a failed carrier is pruned and reported without touching the spine. */
  private *appendSpineMedia(req: ClosedTurnRequest): Operation<void> {
    const d = this.d;
    const plan = req.plan;
    if (!plan || plan.rail !== 'media') {
      req.reject(new Error('closedTurn: request was scheduled without a media plan'));
      return;
    }
    yield* scoped(function* () {
      let carrier: Branch | null = null;
      try {
        carrier = d.spine.forkSync();
        yield* ensure(() => {
          if (carrier && !carrier.disposed) carrier.pruneSync();
        });
        const prefillStarted = performance.now();
        const [result] = yield* prefillMultimodal(d.store, [[carrier, plan.delta]]);
        const prefillMs = performance.now() - prefillStarted;
        if (result?.error) {
          const err = new Error(result.error);
          if (result.rc !== undefined) Object.assign(err, { rc: result.rc, partial: result.partial === true });
          throw err;
        }
        const landed = landedMediaSpans(result, plan.delta.bitmaps.length);
        const before = d.spine.position;
        d.spine.fastForwardSync(carrier);
        const moved = d.spine.position - before;
        if (plan.attachments.length > 0) d.available.admit(plan.attachments);
        const byKey = new Map<string, { p0: number; p1: number }[]>();
        for (const span of landed) {
          const key = plan.entryKeys[span.input];
          if (key === undefined) continue;
          const spans = byKey.get(key) ?? [];
          spans.push({ p0: span.p0, p1: span.p1 });
          byKey.set(key, spans);
        }
        const admittedKeys = [...byKey.keys()];
        const media = [...byKey].map(([key, spans]) => ({ key, spans }));
        if (media.length > 0) d.mediaPlacements.record(media);
        const queuedMs = req.requestedAt !== undefined ? prefillStarted - req.requestedAt : undefined;
        const entries = req.entries.map(modelInputOfEntry);
        const settled = settleSpineMutation(req.lifecycle, () => {
          req.resolve({ moved, alreadyLive: false, admittedKeys, media });
          d.emit.trace({
            kind: 'closedTurn', cells: plan.cells ?? result.tokensDecoded, positionAfter: d.spine.position,
            content: req.content,
            ...(plan.attachments.length > 0 ? { attachments: plan.attachments } : {}),
            ...(entries.length > 0 ? { entries } : {}),
            ...(req.correlationId !== undefined ? { correlationId: req.correlationId } : {}),
            ...(media.length > 0 ? { media } : {}),
            ...(queuedMs !== undefined ? { queuedMs } : {}),
            prefillMs,
          });
        });
        if (settled) d.history?.add({
          kind: 'closedTurn', content: req.content, entries, positionAfter: d.spine.position,
          ...(media.length > 0 ? { media } : {}),
        });
      } catch (err) {
        const e = toError(err);
        settleSpineMutation(req.lifecycle, () => {
          req.reject(e);
          d.emit.trace({ kind: 'closedTurnFailed', cells: plan.cells ?? 0, reason: e.message });
        });
      }
    });
  }

  /** Evict one exact live span and report its cells, or the native refusal reason. */
  private *evictSpan(p0: number, p1: number): Operation<{ ok: true; cells: number } | { ok: false; reason: string }> {
    const d = this.d;
    const before = new ContextPressure(d.ctx, d.pressureOpts).cellsUsed;
    try {
      d.spine.evictSync(p0, p1);
    } catch (err) {
      const reason = toError(err).message;
      d.emit.trace({ kind: 'spineEvictRefused', p0, p1, reason });
      return { ok: false, reason };
    }
    const after = new ContextPressure(d.ctx, d.pressureOpts).cellsUsed;
    const cells = Math.max(0, before - after);
    d.emit.trace({ kind: 'spineEvicted', p0, p1, cells, positionAfter: d.spine.position });
    d.history?.add({ kind: 'evict', p0, p1, positionAfter: d.spine.position });
    return { ok: true, cells };
  }

  /** Exact media-span eviction; the native contract owns the refusal reason. */
  private *evictMutation(req: SpineEvictRequest): Operation<void> {
    const result = yield* this.evictSpan(req.p0, req.p1);
    if (result.ok) {
      this.d.mediaPlacements.prune(mediaLiveness(this.d.spine.ledger, this.d.spine.floor));
      settleSpineMutation(req.lifecycle, () => req.resolve(result.cells));
    } else settleSpineMutation(req.lifecycle, () => req.reject(new EvictionRefused(result.reason, result.reason)));
  }

  /** Ring cleanup in the ordered lane: select from the ledger after earlier mutations land, then evict. */
  private *evictOldMutation(req: SpineEvictOldRequest): Operation<void> {
    const d = this.d;
    const spans = evictableMediaSpans(d.spine.ledger, req.keep, {
      ownedFrom: Math.max(d.spine.forkHead, d.spine.floor),
      tail: d.spine.maxPosition,
    });
    const evicted: { p0: number; p1: number; cells: number }[] = [];
    const refused: { p0: number; p1: number; reason: string }[] = [];
    for (const span of spans) {
      const result = yield* this.evictSpan(span.p0, span.p1);
      if (result.ok) evicted.push({ ...span, cells: result.cells });
      else refused.push({ ...span, reason: result.reason });
    }
    if (evicted.length > 0) d.mediaPlacements.prune(mediaLiveness(d.spine.ledger, d.spine.floor));
    settleSpineMutation(req.lifecycle, () => req.resolve({ evicted, refused }));
  }

  /** Abort an agent's in-flight fan-out tool. Its in-flight mark goes with the halt: a child halted before its
   *  body has run has no cleanup of its own to clear it. */
  private *halt(a: Agent): Operation<void> {
    const t = this.d.inflight.get(a.id);
    if (t) yield* t.halt();
    this.d.inflight.delete(a.id);
  }

  /** Prefill the admitted items; book and re-activate what was admitted. */
  private *settle(items: PrefillItem[], out: Outputs): Operation<Agent[]> {
    const d = this.d;
    const admitted: Agent[] = [];
    const order: SettleBatch = [];
    // What afterAdmit decided at booking, and who decided it, by agent: a
    // follow-up, prefilled after the rails (the wire's word for the placement is
    // `probe`), or the end of the turn, which is then not stepped again.
    const decided = new Map<number, Resolved<AfterAdmitDecision>>();
    // Admissions to announce once the rails are done: `prefilled` rides the
    // bus as well as the trace, and a bus send may suspend, so it leaves the
    // synchronous bookkeeping below and is emitted from this generator.
    const admissions: Transition[] = [];
    const tokenItems = items.filter((it): it is PrefillItem & { rail: 'token' } => it.rail === 'token');
    const mediaItems = items.filter((it): it is PrefillItem & { rail: 'media' } => it.rail === 'media');

    /** Success-only bookkeeping: the record, the tool history, the trace. */
    const book = (it: PrefillItem, cells: number, refs?: readonly Attachment[]): void => {
      const a = it.agent;
      // What the branch now holds goes on the agent's record as what it was: a result, or a nudge in its place.
      if (it.kind === 'nudge' && it.resultStr) {
        a.records.push({ kind: 'nudge', resultStr: it.resultStr, callId: it.callId });
      } else if (it.resultStr) {
        a.records.push({ kind: 'toolResult', resultStr: it.resultStr, callId: it.callId,
          ...(refs && refs.length > 0 ? { attachments: refs } : {}) });
      }
      // Admitted roots become assets available to the whole run, so they outlive the agent that admitted them.
      d.available.admit(refs ?? []);
      admitted.push(a);
      order.push({ agentId: a.id, callId: it.callId, cells, kind: it.kind });
      a.deferAttempts = 0;
      const after = new ContextPressure(d.ctx, d.pressureOpts);
      a.recordToolResult({ name: it.toolName, args: it.args, resultCells: cells,
        contextAfterPercent: after.percentAvailable, timestamp: performance.now(), outcome: it.kind });
      admissions.push({ kind: 'prefilled', agent: a, cells, role: it.kind, attachments: refs });
      // The item is on the ledger: the one moment `afterAdmit` is asked, once
      // per admitted item (a deferred item asks when it finally books, a
      // dropped one never). A recovery prompt is the pool's own turn, not a
      // tool's outcome, and asks nothing. A hook that throws yields no
      // follow-up and cannot touch the admission above.
      if (it.kind === 'recovery') return;
      try {
        decided.set(a.id, decideAfterAdmit(
          { agent: a, tool: it.toolName, args: parseHistoryArgs(it.args), outcome: it.kind, result: it.result },
          { frame: d.frame, tool: d.tools.get(it.toolName), policy: d.policy },
        ));
      } catch (err) {
        d.emit.trace({ kind: 'toolError', agent: a, tool: it.toolName, error: `afterAdmit: ${toError(err).message}` });
      }
    };

    if (tokenItems.length > 0) {
      try {
        yield* prefill(d.store, tokenItems.map(t => [t.agent.working, t.tokens] as [Branch, number[]]));
        d.counters.warmPrefillCalls++;
        d.counters.warmPrefillBranches += tokenItems.length;
        d.ladder.consecutiveFatalRc = 0;
        for (const t of tokenItems) book(t, t.tokens.length, t.attachments);
        out.tokenRail = { items: tokenItems, outcome: { ok: true } };
      } catch (err) {
        const de = decodeErrorOf(err);
        out.tokenRail = { items: tokenItems, outcome: { ok: false, rc: de?.rc, partial: de?.partial, message: toError(err).message, err } };
        // A fatal rc ends the tick here, as it always did; the interpreter
        // records it and the pool closes partial.
        if (classifyRc(de?.rc, de?.partial, d.ladder.backendSuspect) === 'fatal') {
          out.fatal = { err };
          return admitted;
        }
      }
    }
    if (mediaItems.length > 0) {
      const results = yield* prefillMultimodal(d.store, mediaItems.map(m => [m.agent.working, m.media.delta] as [Branch, MultimodalDelta]));
      d.counters.warmPrefillCalls++;
      d.counters.warmPrefillBranches += mediaItems.length;
      for (let i = 0; i < mediaItems.length; i++) {
        const m = mediaItems[i];
        const r = results[i];
        if (!r?.error) {
          d.ladder.consecutiveFatalRc = 0;
          book(m, m.media.cells, m.media.attachments);
          out.mediaRail.push({ item: m, outcome: { ok: true } });
        } else {
          // The store answers a media entry with a result, not a throw; the error the ladder may rethrow is made here, once.
          out.mediaRail.push({ item: m, outcome: { ok: false, rc: r.rc, partial: r.partial, message: r.error, err: Object.assign(new Error(r.error), { rc: r.rc, partial: r.partial }) } });
        }
      }
    }

    for (const t of admissions) yield* d.emit.emit(t);

    if (admitted.length > 0) {
      d.emit.trace({ kind: 'settleOrder', batch: order });
      const followUpPairs: [Branch, number[]][] = [];
      const followUpMeta: { agent: Agent; cells: number; text: string }[] = [];
      for (const a of admitted) {
        const decision = decided.get(a.id)?.decision;
        if (decision?.type !== 'followUp' || !decision.message) continue;
        const text = decision.message;
        const tokens = d.ctx.tokenizeSync(text, false);
        followUpPairs.push([a.working, tokens]);
        followUpMeta.push({ agent: a, cells: tokens.length, text });
      }
      if (followUpPairs.length > 0) {
        yield* prefill(d.store, followUpPairs);
        for (const m of followUpMeta) {
          yield* d.emit.emit({ kind: 'prefilled', agent: m.agent, cells: m.cells, role: 'probe', probeText: m.text });
          m.agent.records.push({ kind: 'probe', text: m.text });
        }
      }
      // Re-activate. An extracting agent gets the eager terminal-tool grammar
      // (the grammar-swap); everyone else the lazy tool-call grammar. A turn
      // ended at booking is not: it ends with its result, unless the agent is
      // writing its recovery report, which goes on.
      for (const a of admitted) {
        const resolved = decided.get(a.id);
        if (resolved?.decision.type === 'end' && !a.extracting) {
          yield* d.emit.emit(endInProse(a, captured(resolved.decision.result, resolved.by, a.fmt.thinkingEndTags)));
          continue;
        }
        a.transition('active');
        a.resetTurn();
        if (a.extracting && d.terminalGrammar) {
          this.bindGrammar(a, { bound: 'eager', grammar: d.terminalGrammar });
          const terminal = d.terminalToolName === null ? undefined : d.tools.get(d.terminalToolName);
          if (terminal?.grammarOrder === 'sampleFirst') a.working.setGrammarOrder('sampleFirst');
        } else this.applyLazyGrammar(a);
      }
    }
    return admitted;
  }

  /** Spawns (heals among them) are forked now that they are admitted, and land
   *  with the extends as one prefill; the new agents activate. */
  private *spawn(S: Schedule, out: Outputs): Operation<Agent[]> {
    const d = this.d;
    const born: Agent[] = [];
    if (S.spawns.length === 0) return born;

    // Fork the admitted requests. Every fork made here is the pool's (`d.forged`)
    // until it enters the roster: the prefill is a native call the loop suspends
    // on, and everything that can happen during a yield can happen here — the
    // orchestrator halted (its requests are withdrawn or discarded), the pool halted
    // (teardown), a throw after the prefill. A fork still in `d.forged` is
    // released by the pool at its next close or at teardown, after the native
    // work has settled (`waitUntilSettled`), never before.
    const requests = S.spawns.filter(req => !req.discarded);   // nobody awaits a discarded one: no fork is made
    const forked = new Map<SpawnRequest, Agent>();
    /** Requests that left the batch before its prefill: refused by name, or a heal that stood down. */
    const left = new Set<SpawnRequest>();
    const batch = () => requests.filter(req => !left.has(req));
    for (const req of requests) {
      // The scheduler admitted this batch against the vacancies it sampled; a fork made since
      // outside the pool (an orchestrator's own, a nested pool's) can have taken the last one.
      // Refused by name, before the fork, like the scheduler refuses.
      if (d.store.available < leases(req)) { out.spawnRefused.push({ req, reason: 'no_sequence' }); left.add(req); continue; }
      try {
        const agent = forkSpawn(req, d.runNow);
        d.forged.add(agent);
        forked.set(req, agent);
      } catch (err) {
        // A heal whose parent is gone or has moved stands down: the original's failure stands.
        if (req.replay && err instanceof LineageLost) { d.spawns.healStoodDown(d.spawns.at(req.index)); left.add(req); continue; }
        // Any other throw is the run's, and this request's own.
        this.failSpawnBatch(batch(), forked, err, new Set([req]));
        out.fatal = { err };
        return born;
      }
    }

    // One batch never carries a handle twice (`require_distinct_handles`), so one pair per admitted fork.
    const pairs: [Branch, number[]][] = [...forked].map(([req, a]) => [a.working, req.suffixTokens] as [Branch, number[]]);
    try {
      if (pairs.length > 0) yield* prefill(d.store, pairs);
    } catch (err) {
      // The batch's own prefill failed: every request in it was being seated by that call.
      this.failSpawnBatch(batch(), forked, err, new Set(batch()));
      out.fatal = { err };
      return born;
    }

    const landing = [...forked];
    for (const [i, [req, a]] of landing.entries()) {
      const entry = d.spawns.at(req.index);
      // Discarded while the batch was in flight: its suffix was prefilled, but nobody
      // awaits it and the pool is draining or its orchestrator is gone. The
      // fork goes back rather than into a roster that would only reap it.
      if (req.discarded) {
        discardFork(d.forged, a);
        if (req.replay) d.spawns.healStoodDown(entry);
        continue;
      }
      a.spec = req.task;
      d.forged.delete(a);
      d.agents.push(a);   // in the roster: teardown owns it from here
      d.emit.trace({ kind: 'created', agent: a });
      if (a.fork) d.emit.trace({ kind: 'forked', agent: a });
      d.emit.trace({ kind: 'formatted', agent: a, promptText: req.formattedPrompt, taskContent: req.task.content,
        tokenCount: req.suffixTokens.length, systemPrompt: req.task.systemPrompt, tools: req.task.tools });
      {
        const manifest = createModelInputManifest(req, a, d.spine, d.history ?? null, { nCtx: new ContextPressure(d.ctx, d.pressureOpts).nCtx, nBatch: d.ctx.nBatch });
        let input: { digest: string; mediaType: string; size: number } | undefined;
        try { input = storeModelInput(d.attachments, manifest); } catch { /* no store: keep the manifest inline so the trace stays replayable */ }
        d.emit.trace({ kind: 'modelInput', agent: a, ...(req.key !== undefined ? { key: req.key } : {}), manifest, ...(input ? { input } : {}) });
      }
      if (req.replay) {
        let landed: boolean;
        try {
          landed = yield* this.replay(req.replay, a);
        } catch (err) {
          // A fatal failure in the replay is the run's: the pool closes partial, and the forks
          // not yet landed go back with their requests told why. The replacement itself stays in
          // the roster for teardown; it has no entry of its own.
          this.failSpawnBatch(landing.slice(i + 1).map(([r]) => r), forked, err, new Set());
          out.fatal = { err };
          return born;
        }
        if (!landed) { d.spawns.healStoodDown(entry); continue; }
      }
      // The entry follows the fork only once the fork is live: a replacement whose lineage did
      // not land leaves the entry on the original, whose failure stands.
      d.spawns.admitted(entry, a);
      yield* this.activate(req, a);
      req.resolve(a);
      born.push(a);
    }
    return born;
  }

  /**
   * The batch did not seat, and nothing in it may outlive the throw: the forks go back (their KV
   * leases with them), the waiters hear why, heals stand down, and the ledger reads
   * `spawn_error` for a request whose own seating threw and `withdrawn` for a sibling it took down.
   */
  private failSpawnBatch(
    requests: readonly SpawnRequest[], forked: ReadonlyMap<SpawnRequest, Agent>,
    err: unknown, errored: ReadonlySet<SpawnRequest>,
  ): void {
    const d = this.d;
    const e = toError(err);
    for (const req of requests) {
      const agent = forked.get(req);
      if (agent) discardFork(d.forged, agent);
      const entry = d.spawns.at(req.index);
      if (req.replay) { d.spawns.healStoodDown(entry); continue; }
      d.spawns.fail(entry, errored.has(req) ? 'spawn_error' : 'withdrawn');
      if (!req.discarded) req.reject(e);
    }
  }

  /** Replay a heal's lineage onto its fork. False when the lineage did not fit (rc 1: the fork
   *  is intact, or holds a prefix it will not finish): the half-built replacement is discarded
   *  and the original's failure stands. A fatal failure throws: it is the run's. */
  private *replay(r: SpawnReplay, a: Agent): Operation<boolean> {
    const d = this.d;
    a.healAttempt = r.attempt;
    try {
      yield* runReplay(a.branch, r.steps);
    } catch (err) {
      const de = decodeErrorOf(err);
      if (classifyRc(de?.rc, de?.partial, d.ladder.backendSuspect) === 'fatal') throw err;
      d.emit.trace({ kind: 'drop', agent: a, reason: 'pressure_init', done: false });
      a.failed = 'pressure_init';
      a.pruneRequested = true;
      return false;
    }
    // The replay restored the KV; restore the receipt ledger to match, so the
    // read tools see what the branch now holds instead of re-delivering it, and
    // the agent's record, which is of everything its branch holds.
    for (const h of r.history) a.recordToolResult(h);
    a.records.push(...r.records);
    d.emit.trace({ kind: 'healed', of: r.of, agent: a, rc: r.rc, attempt: r.attempt,
      pressure: new ContextPressure(d.ctx, d.pressureOpts) });
    return true;
  }

  /** Activate a landed fork: its grammar, then the move into `active` and the announcement. */
  private *activate(s: SpawnRequest, a: Agent): Operation<void> {
    this.applyLazyGrammar(a);
    // A later move into a final status resolves the agent's `final` future — a waiting orchestrator resumes there.
    a.transition('active');
    yield* this.d.emit.emit({ kind: 'spawned', agent: a, after: s.task.after, key: s.key });
  }

  /** Read the turn so far. The moment the call is identified as a tool that samples first, the branch
   *  does: the envelope and the name were masked, the arguments are not. */
  private observe(a: Agent): void {
    const known = a.currentTool !== null;
    a.observe(this.d.ctx);
    if (known || a.currentTool === null) return;
    if (this.d.tools.get(a.currentTool)?.grammarOrder === 'sampleFirst') a.working.setGrammarOrder('sampleFirst');
  }

  /** Eager grammar (schema agents) beats the lazy tool-call grammar; with no
   *  tools the template's tool grammar is deliberately NOT installed, so a
   *  no-tool agent is free to wander back to prose, under whatever its branch
   *  was forked with. */
  applyLazyGrammar(a: Agent): void {
    const d = this.d;
    const eager = a.eagerGrammar ?? d.eagerGrammar;
    if (eager) {
      this.bindGrammar(a, {
        bound: 'eager', grammar: eager,
        ...(a.eagerGrammarOrder !== undefined ? { order: a.eagerGrammarOrder } : {}),
      });
    } else if (d.tools.size > 0 && a.fmt.grammar && a.fmt.grammarLazy && a.fmt.grammarTriggers.length > 0) {
      const triggers = a.fmt.grammarTriggers.map(t => {
        if (t.type === GrammarTriggerType.WORD) {
          const nlIdx = t.value.indexOf('\n');
          if (nlIdx >= 0 && nlIdx < t.value.length - 1) return { ...t, value: t.value.slice(0, nlIdx + 1) };
        }
        return t;
      });
      this.bindGrammar(a, { bound: 'lazy', grammar: a.fmt.grammar, triggers });
    } else this.bindGrammar(a, { bound: 'inherited' });
  }

  /** Bind an agent's grammar and record the binding, when the pool traces: one operation, so no binding path
   *  can omit the trace. */
  private bindGrammar(a: Agent, binding:
    | { bound: 'eager'; grammar: string; order?: 'maskFirst' | 'sampleFirst' }
    | { bound: 'lazy'; grammar: string; triggers: Parameters<Branch['setGrammarLazy']>[1] }
    | { bound: 'inherited' }): void {
    if (binding.bound === 'eager') {
      a.working.setGrammar(binding.grammar);
      if (binding.order !== undefined) a.working.setGrammarOrder(binding.order);
    }
    else if (binding.bound === 'lazy') a.working.setGrammarLazy(binding.grammar, binding.triggers);
    if (!this.d.trace) return;
    const payload: GrammarSet = binding.bound === 'lazy'
      ? { bound: 'lazy', triggers: binding.triggers.length }
      : binding.bound === 'eager'
        ? { bound: 'eager', ...(binding.order !== undefined ? { order: binding.order } : {}) }
        : { bound: binding.bound };
    this.d.emit.trace({ kind: 'grammarSet', agent: a, ...payload });
  }

  // ── Tools ────────────────────────────────────────────────────

  /** Attribution tee: stamps the dispatching agent + call INTO the event data,
   *  only if absent, so a nested pool's inner stamp wins. */
  private tee(agentId: number, callId: string, dispatchTraceId: number): TraceWriter {
    const tw = this.d.tw;
    return {
      nextId: () => tw.nextId(),
      flush: () => tw.flush(),
      write: (event: TraceEvent) => tw.write({
        ...event,
        agentId: event.agentId ?? agentId,
        callId: event.callId ?? callId,
        parentTraceId: event.parentTraceId ?? dispatchTraceId,
      }),
    };
  }

  private *dispatch(req: DispatchRequest): Operation<void> {
    const d = this.d;
    const { agent, tc, retryAttempt, retryCallId } = req;
    let toolArgs: Record<string, unknown>;
    try { toolArgs = JSON.parse(tc.arguments); } catch { toolArgs = {}; }
    const callId = retryCallId ?? (tc.id || `call_${agent.toolCallCount}`);

    // Retries re-execute the SAME call — counters and the bus event belong to the first attempt.
    if (retryAttempt === undefined) {
      agent.incrementToolCalls();
      d.totals.toolCalls++;
      agent.incrementTurns();
      yield* d.emit.emit({ kind: 'toolCalled', agent, tool: tc.name, args: tc.arguments });
    }

    const tool = d.tools.get(tc.name);
    const tee = this.tee.bind(this);
    const reading = new ContextPressure(d.ctx, d.pressureOpts);
    const explore = d.policy.shouldExplore?.(agent, reading) ?? true;
    const dispatchTraceId = d.emit.nextId();
    const toolT0 = performance.now();
    d.emit.trace({ kind: 'dispatched', traceId: dispatchTraceId, ts: toolT0, agent, tool: tc.name,
      toolIndex: d.toolIndexMap.get(tc.name) ?? -1, toolkitSize: d.toolkitSize, args: toolArgs, callId,
      explore, percentAvailable: reading.percentAvailable });
    const toolContext: ToolContext = {
      onProgress: (p: { filled: number; total: number }) => {
        d.progress.send({ type: 'agent:tool_progress', agentId: agent.id, tool: tc.name, filled: p.filled, total: p.total });
      },
      scorer: d.scorer, explore,
      pressurePercentAvailable: reading.percentAvailable,
      attachments: d.available.snapshot(),
    };

    // How the call ended, and which attempt this was — what the intake hands
    // the frame. The runner records; it does not interpret.
    const attempt = (retryAttempt ?? 0) + 1;
    const completed = (completion: Completion): ToolCompletion =>
      ({ agent, tc, callId, dispatchTraceId, toolT0, attempt, completion });

    if (tool?.fanout) {
      // Off the loop fiber. The child runs ONLY execute(); its completion is
      // interpreted on this fiber when the loop next observes. The in-flight mark
      // is the loop's own: set here, cleared where the loop learns the call is over
      // (`intake`, or `halt`), never by the child.
      const fanoutTool = tool;
      d.inflight.set(agent.id, yield* spawn(function*() {
        try {
          const result: unknown = yield* d.permits.hold(function*() {
            yield* TraceParent.set(dispatchTraceId);
            yield* CallingAgent.set(agent);
            yield* Trace.set(tee(agent.id, callId, dispatchTraceId));
            return yield* call(() => fanoutTool.execute(toolArgs, toolContext));
          });
          d.completed.push(completed({ kind: 'returned', value: result }));
        } catch (err) {
          // A halt runs `finally`, never `catch`: a halted child pushes nothing.
          d.completed.push(completed({ kind: 'threw', error: toError(err) }));
        } finally {
          d.wake.add();
        }
      }));
      return;
    }

    // Inline: run and interpret now, on this fiber. Required for any tool
    // that decodes on the main context (delegate, plan).
    let c: ToolCompletion;
    try {
      yield* TraceParent.set(dispatchTraceId);
      yield* Trace.set(tee(agent.id, callId, dispatchTraceId));
      const result: unknown = yield* scoped(function*() {
        // Scoped to the call: CallingAgent is "who is calling THIS tool", so it
        // must revert when the call ends. Left set on the loop fiber it lingers,
        // and a later spawn off the loop (a heal's forge) reads a stale agent.
        yield* CallingAgent.set(agent);
        return yield* call(() =>
          tool ? tool.execute(toolArgs, toolContext) : Promise.resolve({
            error: d.tools.size === 0
              ? 'No tools are available to this agent. Do not emit tool calls — write your answer directly as plain text.'
              : `Unknown tool: ${tc.name}`,
          }),
        );
      });
      c = completed({ kind: 'returned', value: result });
    } catch (err) {
      c = completed({ kind: 'threw', error: toError(err) });
    }
    yield* this.intake(c);
  }

  /**
   * Interpret one tool completion ON THE LOOP FIBER. The frame says what it
   * was: an attempt whose result becomes a pending item (tokenized here, or
   * measured on the embedding rail) or, having thrown, ends the agent; a
   * retry, parked; a failure, settled in the tool's place. Shared by the
   * inline path and the fan-out drain.
   */
  *intake(c: ToolCompletion): Operation<void> {
    // The call is over, however it ended and whatever has become of its agent: its in-flight mark goes first.
    this.d.inflight.delete(c.agent.id);
    try {
      yield* this.intakeInner(c);
    } catch (err) {
      // The media barrier is the live case. One agent's failure must not take
      // the tick — or its siblings — with it.
      yield* failSettled(this.d.emit, c.agent, 'tool_result_failed', toError(err).message, undefined, c.dispatchTraceId);
    }
  }

  private *intakeInner(c: ToolCompletion): Operation<void> {
    const d = this.d;
    const { agent, tc, callId, dispatchTraceId, completion } = c;
    // Its span ended while the tool ran, by a cancel or because the spine took its branch: a late event would
    // contradict its terminal one.
    if (!alive(agent)) return;

    const tool = d.tools.get(tc.name);
    const { decision } = decideAfterExecute(
      { agent, tool: tc.name, args: parseHistoryArgs(tc.arguments), attempt: c.attempt, completion },
      { frame: d.frame, tool, policy: d.policy },
    );
    if (decision.type === 'retry') {
      d.pending.retries.push({ agent, tc, callId, notBefore: performance.now() + decision.afterMs, attempt: c.attempt });
      yield* d.emit.emit({ kind: 'toolRetry', agent, tool: tc.name, callId, retryAfterMs: decision.afterMs, attempt: c.attempt, parentTraceId: dispatchTraceId });
      return;
    }
    if (decision.type === 'fail') {
      // A contributor that knows why says so (`retryUpTo` names the rate
      // limit); the fallback diagnoses nothing.
      const exhausted = {
        error: decision.message
          ?? `${tc.name} failed and will not be retried.`,
      };
      const resultStr = JSON.stringify(exhausted);
      yield* d.emit.emit({ kind: 'toolTold', agent, tool: tc.name, resultStr });
      const tokens = buildToolResultDelta(d.ctx, resultStr, callId, { enableThinking: agent.fmt.enableThinking });
      d.emit.trace({ kind: 'toolResult', agent, tool: tc.name, result: exhausted, cells: tokens.length,
        durationMs: performance.now() - c.toolT0, parentTraceId: dispatchTraceId });
      d.pending.items.push({ kind: 'toolResult', rail: 'token', agent, tokens, toolName: tc.name, callId, args: tc.arguments, resultStr, result: exhausted });
      return;
    }
    // An attempt: one that threw fails the agent — the error is a failure, not
    // its findings; one that returned is admitted.
    if (completion.kind === 'threw') {
      d.emit.trace({ kind: 'toolError', agent, tool: tc.name, error: completion.error.message, parentTraceId: dispatchTraceId });
      yield* failSettled(d.emit, agent, 'tool_error', completion.error.message, undefined, dispatchTraceId);
      return;
    }

    const result = completion.value;
    const contextAvailablePercent = new ContextPressure(d.ctx, d.pressureOpts).percentAvailable;
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const obj = result as Record<string, unknown>;
      obj[TOOL_CONTEXT_KEY] = contextAvailablePercent;
      if (Array.isArray(obj.results)) agent.addNestedResults((obj.results as unknown[]).filter((f): f is string => typeof f === 'string'));
      if (Array.isArray(obj.nestedResults)) agent.addNestedResults((obj.nestedResults as unknown[]).filter((f): f is string => typeof f === 'string'));
    }
    // Media comes OUT before serializing. Bytes go through the ingress door;
    // roots resolve through the store. The rail follows what the batch
    // MATERIALIZES to, never the fact that media was there.
    const { media, result: told } = takeToolMedia(result);
    const vision = d.ctx.supportsVision();
    const hasBytes = media.some((m) => m instanceof Uint8Array);
    // THE BARRIER: normalized and committed before a marker exists, before
    // admission, before any KV moves. A failure here is not a tool retry.
    // A model with no projector never ingests bytes; it still resolves roots,
    // because a root that expands to no inputs — a document — asks nothing
    // of sight and is admitted on the token rail.
    let prepared: PreparedContent | null = null;
    if (media.length > 0 && (vision || !hasBytes)) {
      prepared = yield* prepareBatch(d.ingress, d.attachments, media);
    }
    if (media.length > 0 && !vision && (hasBytes || (prepared?.inputs.length ?? 0) > 0)) {
      (told as Record<string, unknown>)[TOOL_IMAGE_ERROR_KEY] =
        `${tc.name} returned ${media.length} media attachment(s), but this model cannot see images or video. ` +
        `Work from the text, or use a different source.`;
      prepared = null;
    }
    const resultStr = JSON.stringify(told);
    yield* d.emit.emit({ kind: 'toolTold', agent, tool: tc.name, resultStr, contextAvailablePercent });
    // The item carries what the agent was shown: the serialized text, read
    // back. Not `told` itself — a tool may return one mutable object for every
    // call (a cache), and the hook runs a tick later, after that object may
    // have changed under it.
    const common = { agent, toolName: tc.name, callId, args: tc.arguments, resultStr, result: JSON.parse(resultStr) as unknown };
    let item: PrefillItem;
    if (prepared && prepared.inputs.length > 0) {
      const delta = buildToolResultDeltaMultimodal(d.ctx, resultStr, callId, [...prepared.inputs], { enableThinking: agent.fmt.enableThinking });
      const cells = yield* measureCells(d.ctx, delta);
      item = { kind: 'toolResult', rail: 'media', ...common, media: { delta, cells, attachments: prepared.attachments } };
    } else {
      const tokens = buildToolResultDelta(d.ctx, resultStr, callId, { enableThinking: agent.fmt.enableThinking });
      item = { kind: 'toolResult', rail: 'token', ...common, tokens,
        ...(prepared && prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}) };
    }
    d.emit.trace({ kind: 'toolResult', agent, tool: tc.name, result: told,
      cells: item.rail === 'media' ? item.media.cells : item.tokens.length,
      durationMs: performance.now() - c.toolT0, parentTraceId: dispatchTraceId });
    d.pending.items.push(item);
  }

  // ── What an orchestrator decides for work on a fork ──────────

  /** Whether an agent's fate is decided already, so no orchestrator's decision can be carried out for it: its branch
   *  is gone or owed a prune, or the pool is recovering it, which ends in a prune once its report is written. */
  private decided(a: Agent): DecidedFate | null {
    if (a.branch.disposed || a.pruneRequested) return 'pruned';
    if (a.extracting) return 'recovering';
    return null;
  }

  /** Why the fast-forward asked for may not be carried out as things stand, or null. */
  private fastForwardRefusal({ agent: a, into }: FastForwardRequest): FastForwardRefusal | null {
    const decided = this.decided(a);
    if (decided) return decided;
    const owed = owedParents(this.d.pending.spawns);
    // A keep takes the fork into the branch, so only what forks from the fork holds it; the spine takes both.
    if (into === 'branch') return forkHeld(a, owed) ? 'retained' : null;
    if (retained(a, owed)) return 'retained';
    if (parentChanged(this.d.spine, a.forkHead, a.forkRevision)) return 'spine_moved';
    return null;
  }


  /** Carry out what an orchestrator decided for an agent's work: keep it, or prune it. Both are carried out where the
   *  prune pass runs, at observe, where no decode is in flight. */
  *decide(req: FateRequest): Operation<void> {
    if (req.discarded) return;
    yield* (req.fate === 'keep' ? this.fastForward(req) : this.prune(req));
  }

  /**
   * Carry out a fast-forward an orchestrator asked for: `keep` (a speculative agent's branch takes its fork) or
   * `fastForwardSpine` (the spine takes an agent's branch, and the agent is over).
   *
   * Run at observe, where no decode is in flight, which the kernel requires of a fast-forward and only this fiber
   * knows. From the check to its end it is one synchronous step, so a refusal changes nothing and nothing can come
   * between. No cells move and nothing is decoded: the cells were counted as the agent wrote them.
   *
   * Past the checks here the kernel refuses only a branch that something outside the loop has touched since
   * the fork was made, which is the run's failure, as any throw that is not a named refusal is for a spawn or
   * a spine extension.
   */
  private *fastForward(req: FastForwardRequest): Operation<void> {
    const refusal = this.fastForwardRefusal(req);
    if (refusal) {
      this.d.emit.trace({ kind: 'fastForwardRefused', agent: req.agent, reason: refusal });
      req.reject(new FastForwardRefused(refusal, req.agent.id));
      return;
    }
    if (req.into === 'branch') this.keep(req);
    else yield* this.fastForwardSpine(req);
  }

  /**
   * Keep a speculative agent's work: its branch is fast-forwarded to its fork, and a new fork is made at once,
   * so the agent holds two sequences before and after. The fork inherits everything the agent was sampling
   * with, and the agent, if it was waiting at the end of the stretch, is stepped again from this tick. The asker
   * hears how far its branch moved.
   */
  private keep(req: FastForwardRequest): void {
    const d = this.d;
    const a = req.agent;
    const kept = a.fork!;
    const positionBefore = a.branch.position;
    try {
      a.branch.fastForwardSync(kept);
      a.fork = a.branch.forkSync();
    } catch (err) {
      req.reject(toError(err));
      throw err;
    }
    a.markKept();
    a.waiting = false;
    d.emit.trace({ kind: 'kept', agent: a, childHandle: kept.handle, positionBefore, positionAfter: a.branch.position });
    d.emit.trace({ kind: 'forked', agent: a });
    req.resolve(a.branch.position - positionBefore);
  }

  /**
   * The spine takes an agent's branch, and the agent is over. A speculative agent's unkept fork is freed first,
   * as `release` frees it, since the spine takes what the branch holds. An agent still running ends as a return
   * of what its turn had written there, and its fan-out tool is halted; one that had returned is only disposed.
   * The asker hears how far the spine moved. A branch that holds nothing past where it forked (a speculative agent
   * never kept) has nothing to give: the spine is left as it was, so what forked from it where it stands can still
   * be kept, and the agent is pruned.
   */
  private *fastForwardSpine(req: FastForwardRequest): Operation<void> {
    const d = this.d;
    const a = req.agent;
    if (a.uniqueCells === 0) {
      yield* this.pruneAgent(a);
      req.resolve(0);
      return;
    }
    const positionBefore = d.spine.position;
    const { records, said } = a.held();
    const running = alive(a);
    a.harvestMetrics();
    try {
      releaseFork(a, d.emit);
      d.spine.fastForwardSync(a.branch);
    } catch (err) {
      req.reject(toError(err));
      throw err;
    }
    const positions = d.spine.position - positionBefore;
    yield* this.endWhereItStands(a, said, running, function* () {
      a.transition('disposed');
      d.emit.trace({ kind: 'fastForwarded', agent: a, positionBefore, positionAfter: positionBefore + positions, records });
      d.history?.add({
        kind: 'fastForward', prompt: a.prompt, ...(a.spec?.ending !== undefined ? { ending: a.spec.ending } : {}),
        enableThinking: a.fmt.enableThinking, records, positionAfter: positionBefore + positions,
      });
    });
    req.resolve(positions);
  }

  /** An agent whose work its orchestrator kept or pruned ends where it stands. One still running ends as a return of
   *  `said`, what its branch held before that branch was given its fate; `record` then records the fate, so the
   *  agent is over from there; and only then is a tool call it was waiting on halted, and its return said. */
  private *endWhereItStands(a: Agent, said: string, running: boolean, record: () => Operation<void>): Operation<void> {
    const returned = running ? endInProse(a, captured(said, 'frame', a.fmt.thinkingEndTags)) : null;
    yield* record();
    yield* this.halt(a);
    if (returned) yield* this.d.emit.emit(returned);
  }

  /**
   * Prune an agent's work, as its orchestrator decided: the agent is over and nothing it wrote is kept. It ends
   * where it stands, its branch owed a prune, which is reclaimed at once, a speculative agent's fork first, or once
   * the work that forks from it has gone. An agent whose fate is decided already needs nothing more: one being
   * recovered writes its report, and is pruned as its recovery ends.
   */
  private *prune(req: PruneRequest): Operation<void> {
    yield* this.pruneAgent(req.agent);
    req.resolve();
  }

  /** The agent ends where it stands, its branches owed a prune, reclaimed at once or once nothing holds them. */
  private *pruneAgent(a: Agent): Operation<void> {
    if (this.decided(a)) return;
    const reclaim = (): Operation<void> => this.reclaim();
    yield* this.endWhereItStands(a, a.held().said, alive(a), function* () {
      a.pruneRequested = true;
      yield* reclaim();
    });
  }

  // ── Reclamation ──────────────────────────────────────────────

  /** Reclaim every branch owed a prune that can be (`prunePass`), and say how the context stands when anything was
   *  given back. */
  *reclaim(): Operation<void> {
    if (this.prunePass() > 0) yield* this.d.emit.emit({ kind: 'kvTick', pressure: new ContextPressure(this.d.ctx, this.d.pressureOpts) });
  }

  /** Prune every branch that is owed a prune and is a childless leaf, until
   *  nothing reclaimable is left. Returns how many were freed.
   *
   *  A branch with live children keeps its prefix and the request stands until
   *  the children go — and pruning a child can be exactly what frees its
   *  parent, in this same pass. The pass therefore runs to a fixpoint: three
   *  readers take it as complete — the pressure sample taken right after it,
   *  the stall-break's rule that an outstanding prune is not progress, and
   *  the close, which cannot free anything — and all three are true only if
   *  no reclaimable leaf survives an observe. Registration order would reach
   *  the same fixpoint walked in reverse; the loop states the invariant
   *  instead of relying on the order. */
  private prunePass(): number {
    let total = 0;
    // A request that has not forked yet holds nothing native — that is what lets admission weigh
    // it before any lease is taken — so nothing else tells this pass that a branch is still owed
    // to someone, and a childless leaf can be exactly the parent a queued spawn named. Pending
    // work retains what it will need: the parent stands until its request is admitted (it leaves
    // this queue), withdrawn (`discarded`) or refused (it leaves too). Recomputed per pass, so
    // each of those three releases it without a second bookkeeping path to keep in step.
    const owed = owedParents(this.d.pending.spawns);
    for (;;) {
      let n = 0;
      for (const a of this.d.agents) {
        if (!prunable(a)) { if (a.pruneRequested && a.branch.disposed) a.pruneRequested = false; continue; }
        a.harvestMetrics();
        if (!reclaimable(a, owed)) continue;   // live children, or a pending spawn named it as parent
        release(a, this.d.emit);
        a.pruneRequested = false;
        // The status mirrors the branch. Through the table: only an idle agent
        // is ever pruned here, and a live one reaching this line is a bug that
        // should fail loud, not a state that reads plausibly.
        a.transition('disposed');
        n++;
      }
      total += n;
      if (n === 0) return total;
    }
  }
}

/** At teardown no spawn waits: what was never admitted has been given back first. */
const NOTHING_OWED: ReadonlySet<number> = new Set();

/** Teardown: free every agent branch that is still a leaf, children first. */
export function pruneAll(agents: readonly Agent[], emit: Emitter): void {
  for (let i = agents.length - 1; i >= 0; i--) {
    const a = agents[i];
    a.harvestMetrics();
    if (!a.branch.disposed && !retained(a, NOTHING_OWED)) release(a, emit);
    // Teardown may find an agent mid-flight (a partial close); the pool is
    // ending, so the status is forced rather than transitioned.
    if (a.branch.disposed && a.status !== 'disposed') a.dispose();
  }
}
