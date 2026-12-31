import type { ParsedToolCall, MultimodalDelta, MultimodalInput, AudioLimits } from '@lloyal-labs/sdk';
// `ToolRetryError` is no longer named here: a completion carries how the call
// ended; recognising a transient failure is the frame's (`hooks.ts`).
import type { Attachment } from '@lloyal-labs/media';
import type { Branch } from '@lloyal-labs/sdk';
import type { Agent, ToolHistoryEntry, FormatConfig } from './Agent';
import type { ContextPressure } from './pressure';
import type { RecoveryAction } from './AgentPolicy';
import type { Outcome, Completion } from './Tool';
import type { AgentTaskSpec, AgentExitReason } from './types';
import type { ReplayStep, AgentTurnRecord } from './replay';
import type { TraceEvent } from './trace-types';
import type { ClosedTurnMedia } from './media-spans';

/**
 * The pool's vocabulary as VALUES — what the scheduler reads, what it
 * returns, and what the loop carries between ticks. Nothing in this file
 * touches the store or the wire.
 *
 * The idiom is the continuous-batching scheduler: per tick a pure
 * `schedule(state)` returns a {@link Schedule}; `execute` runs it against the
 * store; `apply` interprets what came back. The agent's own record lives on
 * {@link Agent}; these are the records that exist BETWEEN agents.
 */

/** A `pool:agentDrop` reason — the wire union is the vocabulary. */
export type DropReason = Extract<TraceEvent, { type: 'pool:agentDrop' }>['reason'];
/** A `pool:settleFailed` reason — the ladder's terminal rung, one declaration on the wire. */
export type SettleFailure = Extract<TraceEvent, { type: 'pool:settleFailed' }>['reason'];

// ── Pending work ────────────────────────────────────────────────

/**
 * Something waiting to enter an agent's cache: a tool result, a nudge
 * standing in for one, or a recovery turn. Every item knows its cost in
 * CELLS — media included, which is why the cost was measured upstream and
 * is never re-derived here.
 */
export type PrefillItem = {
  /** What the item places: the call's result, a nudge in its place, or a
   *  recovery prompt — the same word the agent's ledger books. */
  kind: Outcome;
  agent: Agent;
  toolName: string;
  callId: string;
  args: string;
  /** What the agent receives: the tool's value, a nudge's `{ error }`, the
   *  pool's own failure text. What `afterAdmit` is shown once the item is
   *  booked. Absent only for a recovery prompt. */
  result?: unknown;
  /** The string the delta was built from: what the agent's record keeps of a
   *  result, or of a nudge in its place, to build it again. Absent for a recovery turn. */
  resultStr?: string;
} & (
  /** The token rail: the delta tokenized here and prefilled as tokens. */
  | { rail: 'token'; tokens: number[]; media?: never;
      /** Roots admitted with a token-rail result — ones that materialize to
       *  no bitmaps — booked as assets available to the run. */
      attachments?: readonly Attachment[] }
  /** The embedding rail. `llama_batch` is token-XOR-embd, so this cannot
   *  join a token batch — a separate call, not a separate strategy. */
  | { rail: 'media'; tokens?: never; media: { delta: MultimodalDelta; cells: number; attachments: readonly Attachment[] } }
);

/** What admission spends on this item — the ONE place that answers it. */
export function itemCells(item: PrefillItem): number {
  return item.rail === 'media' ? item.media.cells : item.tokens.length;
}

/** A transient tool failure parked until `notBefore` (wall clock). */
export interface RetryPark {
  agent: Agent; tc: ParsedToolCall; callId: string; notBefore: number; attempt: number;
}

/** A tool call the model made; dispatched next tick. */
export interface DispatchRequest {
  agent: Agent; tc: ParsedToolCall; retryAttempt?: number; retryCallId?: string;
}

/** An orchestrator's `spawn`, priced and waiting: its suffix is tokenized and
 *  its format fixed, but no branch exists yet. The scheduler admits it when the
 *  KV fits, a sequence is free and the pool has a seat; the executor forks it
 *  then, prefills the suffix and activates it. The orchestrator suspends on
 *  `resolve`/`reject` until then. `index` is its place in the pool's ledger of
 *  spawns, where its outcome is kept. */
export interface SpawnRequest {
  index: number; key?: string; task: AgentTaskSpec;
  suffixTokens: number[]; formattedPrompt: string; fmt: FormatConfig;
  /** The branch to fork: the spec's parent, else the spine. */
  parent: Branch;
  /** The agent whose tool call made the request, read where the request was made; null off the loop. */
  caller: Agent | null;
  resolve: (agent: Agent) => void; reject: (err: Error) => void; discarded: boolean;
  /** A heal is a spawn wearing a lineage: the original's record, replayed onto
   *  the fork once its suffix has been prefilled. Nobody awaits it (`resolve`/`reject`
   *  are no-ops); the ledger entry it belongs to is the original's. */
  replay?: SpawnReplay;
}
export interface SpawnReplay {
  /** The lineage, built once and priced — what the replacement will prefill after its suffix. */
  steps: ReplayStep[]; cells: number;
  /** The same lineage as records: what the replacement's own record starts with, since its branch holds it
   *  once the steps have been prefilled. */
  records: readonly AgentTurnRecord[];
  of: number; rc?: number; attempt: number;
  /** The original's attended tool history — re-booked onto the replacement so its
   *  receipt ledger matches the KV the steps replay. The replay restores content,
   *  not history; without this a healed read tool re-delivers what its branch holds. */
  history: readonly ToolHistoryEntry[];
  /** The parent's position and revision at the original's fork — the replacement forks there or the heal stands down. */
  forkHead: number;
  forkRevision: number;
}

/** Why a spawn was not seated. */
export type SpawnRefusal = 'pressure_init' | 'no_sequence';
/** Why a spine mutation was refused: pressure, no sequence, or topology held by live work. */
export type SpineRefusalReason = SpawnRefusal | 'spine_held';
/** Why a spine spawn was not seated this tick: a refusal, capacity, or a claim made earlier in the tick. */
export type SpawnDeferral = SpineRefusalReason | 'capacity';
/** Waiting reasons that carry to the next tick while anything can still progress. */
const RETRYABLE_SPAWN_DEFERRALS: ReadonlySet<SpawnDeferral> = new Set(['capacity', 'spine_held']);
export const isRetryableSpawnDeferral = (on: SpawnDeferral): on is 'capacity' | 'spine_held' =>
  RETRYABLE_SPAWN_DEFERRALS.has(on);
/** A spawn the scheduler refused, or one whose fork failed at admission. */
export interface RefusedSpawn { req: SpawnRequest; reason: SpawnRefusal; detail?: string }
/** A spine mutation the scheduler refused, with the reason. */
export interface RejectedSpineMutation { req: SpineMutation; reason: SpineRefusalReason }

/** What a heal hands to the pool to forge its replacement from. */
export interface Lineage {
  records: readonly AgentTurnRecord[];
  /** The parent's position and revision at the original's fork — the replacement
   *  forks the same parent (the spec's, or the spine) at exactly this state, or
   *  the heal stands down: the records carry only what came after the fork. */
  forkHead: number;
  forkRevision: number;
  /** The original's attended tool history — carried onto the replacement (see {@link SpawnReplay.history}). */
  history: readonly ToolHistoryEntry[];
  of: number; rc?: number; attempt: number;
}

/** What admission spends on a spawn — the suffix, and the lineage a heal
 *  replays. The ONE place that answers it, like {@link itemCells}. */
export function spawnCells(req: SpawnRequest): number {
  return req.suffixTokens.length + (req.replay?.cells ?? 0);
}

/**
 * One request that changes the spine, in the order the orchestrator asked:
 * an append (text extend or closed multimodal user turn) or an eviction of an
 * exact media span. One queue, one Schedule lane, one executor pass — who may
 * move the spine and how it is priced/refused is not split by mutation kind.
 */
/** How a spine mutation is admitted: foreground turns may preempt and spend the foreground reserve. */
export type SpineAdmission = 'foreground' | 'background';
/** The admission class a spine request may ask for; absence means background. */
export type RequestedSpineAdmission = Exclude<SpineAdmission, 'background'>;

/** Where a spine request is in its one lifetime: caller-owned, executor-owned, or terminal. */
export type SpineMutationPhase = 'queued' | 'accepted' | 'settled';

/** The lifecycle of one spine mutation. Withdrawal is possible only while queued; acceptance transfers ownership
 *  to the executor; settlement is terminal and once. */
export interface SpineMutationLifecycle {
  readonly phase: SpineMutationPhase;
  withdraw(): boolean;
  accept(): boolean;
  settle(): boolean;
}

export function spineMutationLifecycle(): SpineMutationLifecycle {
  let phase: SpineMutationPhase = 'queued';
  return {
    get phase() { return phase; },
    withdraw() {
      if (phase !== 'queued') return false;
      phase = 'settled';
      return true;
    },
    accept() {
      if (phase !== 'queued') return false;
      phase = 'accepted';
      return true;
    },
    settle() {
      if (phase === 'settled') return false;
      phase = 'settled';
      return true;
    },
  };
}

export function withdrawSpineMutation(lifecycle: SpineMutationLifecycle): boolean {
  return lifecycle.withdraw();
}

export function acceptSpineMutation(lifecycle: SpineMutationLifecycle): boolean {
  return lifecycle.accept();
}

export function settleSpineMutation(lifecycle: SpineMutationLifecycle, settle: () => void): boolean {
  if (!lifecycle.settle()) return false;
  settle();
  return true;
}

export function isSpineMutationQueued(mutation: SpineMutation): boolean {
  return mutation.lifecycle.phase === 'queued';
}

interface SpineRequestBase {
  /** Uniform across spine requests; absence means background. Only closed turns request foreground today. */
  admission?: RequestedSpineAdmission;
  /** The request's one lifetime, owned here rather than repeated as a flag on each mutation kind. */
  lifecycle: SpineMutationLifecycle;
  /** The application's stable label for correlating a decision with its mutation and trace. */
  correlationId?: string;
}

export type SpineAppendRequest = SpineRequestBase & {
  kind: 'append'; rail: 'token';
  tokens: number[]; userContent: string; assistantContent: string;
  /** Cells this delta costs (the token count); filled at request creation. */
  cells: number;
  resolve: (deltaTokens: number) => void; reject: (err: Error) => void;
};

/** One observation/media input in a closed visual turn. Keyed entries dedup against live placements. */
export interface ClosedTurnEntry {
  input: MultimodalInput;
  attachments?: readonly Attachment[];
  mediaKey?: string;
}

/** How the pool resolved one closed turn before scheduling it. */
export type ClosedTurnPlan =
  | { rail: 'token'; tokens: number[]; cells: number; content: string; alreadyLive: boolean }
  | { rail: 'media'; delta: MultimodalDelta; cells: number; attachments: readonly Attachment[]; entryKeys: readonly (string | undefined)[] };

/** Optional application metadata carried by any spine mutation. */
export interface SpineMutationOptions {
  /** Stable label for correlating a decision with its mutation and trace. */
  correlationId?: string;
}

export interface ClosedTurnOptions extends SpineMutationOptions {
  audioLimits?: AudioLimits;
  admission?: RequestedSpineAdmission;
}

export interface ClosedTurnRequest extends SpineRequestBase {
  kind: 'closedTurn';
  content: string;
  entries: readonly ClosedTurnEntry[];
  audioLimits?: AudioLimits;
  plan?: ClosedTurnPlan;
  /** Fresh entry indexes the plan was built from; deferred requests re-resolve only when this selection changes. */
  planEntryIndexes?: readonly number[];
  /** performance.now() when the request entered the spine lane, for queue/prefill latency telemetry. */
  requestedAt?: number;
  resolve: (outcome: ClosedTurnOutcome) => void; reject: (err: Error) => void;
}

/** Append one accepted assistant response without a user prompt or tool scaffolding. */
export interface AssistantAppendRequest extends SpineRequestBase {
  kind: 'assistant';
  content: string;
  tokens: number[];
  cells: number;
  resolve: (deltaTokens: number) => void; reject: (err: Error) => void;
}

export interface SpineEvictRequest extends SpineRequestBase {
  kind: 'evict';
  p0: number; p1: number;
  resolve: (cells: number) => void; reject: (err: Error) => void;
}

export interface SpineEvictOldRequest extends SpineRequestBase {
  kind: 'evictOld';
  keep: number;
  resolve: (outcome: MediaEvictionOutcome) => void;
  reject: (err: Error) => void;
}

export type SpineMutation = SpineAppendRequest | AssistantAppendRequest | ClosedTurnRequest | SpineEvictRequest | SpineEvictOldRequest;

/** Outcome of one ordered closed-turn append. */
export interface ClosedTurnOutcome {
  moved: number;
  alreadyLive: boolean;
  /** Media keys whose entries were actually admitted by this call. */
  admittedKeys: readonly string[];
  /** Per-key ledger spans admitted by this call; empty when every keyed entry was already live. */
  media: readonly ClosedTurnMedia[];
}

/** Outcome of one old-media cleanup lane request. */
export interface MediaEvictionOutcome {
  evicted: readonly { p0: number; p1: number; cells: number }[];
  refused: readonly { p0: number; p1: number; reason: string }[];
}

/** Whether a spine mutation is an eviction (exact or old-media cleanup). */
export function isEvictionMutation(m: SpineMutation): m is SpineEvictRequest | SpineEvictOldRequest {
  return m.kind === 'evict' || m.kind === 'evictOld';
}

/** The one rail classification for a spine mutation: eviction, token append, or media append. */
export type SpineRail = 'evict' | 'token' | 'media';

export function mutationRail(m: SpineMutation): SpineRail | undefined {
  if (isEvictionMutation(m)) return 'evict';
  if (m.kind === 'append' || m.kind === 'assistant') return 'token';
  return m.plan?.rail;
}

/** What admission spends on a spine mutation: an append's cells, or nothing for an eviction. */
export function mutationCells(m: SpineMutation): number {
  const rail = mutationRail(m);
  if (rail === 'evict') return 0;
  if (m.kind === 'closedTurn') return m.plan?.cells ?? Infinity;
  return m.kind === 'append' || m.kind === 'assistant' ? m.tokens.length : Infinity;
}

/** Why the spine did not take an agent's branch: the wire union is the vocabulary. */
export type FastForwardRefusal = Extract<TraceEvent, { type: 'spine:fastForwardRefused' }>['reason'];

/**
 * An orchestrator's request that work on a fork be kept: `fastForwardSpine` (the spine is to keep this agent's
 * branch) or `keep` (a speculative agent's branch is to keep its fork). It asks for no cells, no sequence and
 * no seat, so there is nothing to admit and the scheduler never sees it: the loop takes it in at the next
 * observe outside a hold, with the tool completions and in the order it was asked, and the tick's one sample
 * already holds the outcome. The orchestrator suspends on `resolve`, which answers with how far the kept-into branch moved,
 * or on `reject`.
 */
export interface FastForwardRequest {
  fate: 'keep';
  agent: Agent;
  /** What is fast-forwarded: the agent's own `branch`, to its fork, or the `spine`, to the agent's branch. */
  into: 'branch' | 'spine';
  resolve: (positions: number) => void; reject: (err: Error) => void; discarded: boolean;
}

/**
 * An orchestrator's request that an agent's work be pruned (`prune`): the other fate of work on a fork. Taken in
 * with the fast-forwards, in the order it was asked, and like them it asks for nothing the scheduler admits. The
 * orchestrator suspends on `resolve`.
 */
export interface PruneRequest {
  fate: 'prune';
  agent: Agent;
  resolve: () => void; reject: (err: Error) => void; discarded: boolean;
}

/** What an orchestrator has decided for an agent's work on a fork: kept, or pruned. */
export type FateRequest = FastForwardRequest | PruneRequest;

/** A fate decided already (`Executor.decided`), in the words a refused fast-forward is traced with. */
export type DecidedFate = Extract<FastForwardRefusal, 'pruned' | 'recovering'>;


/** Everything that is waiting, by kind. ONE record the loop owns; the
 *  scheduler reads it and returns what remains after this tick's admissions. */
export interface Pending {
  items: PrefillItem[];
  retries: RetryPark[];
  dispatches: DispatchRequest[];
  spawns: SpawnRequest[];
  /** Spine appends and evictions, in request order. */
  spine: SpineMutation[];
}

export function emptyPending(): Pending {
  return { items: [], retries: [], dispatches: [], spawns: [], spine: [] };
}

// ── The tick's inputs and outputs ───────────────────────────────

/** Everything `schedule()` may read. Built once per tick. */
export interface TickState {
  tick: number;
  /** The run clock — wall time minus paused spans (policy budgets). */
  now: number;
  /** The wall clock, sampled with the pressure: what retry parks are due against. */
  wall: number;
  /** ONE sample, taken after the previous tick's effects were applied. */
  pressure: ContextPressure;
  agents: readonly Agent[];
  pending: Pending;
  signals: {
    paused: boolean;
    windDown: boolean;
    /** User cancels queued since the last tick. */
    cancelled: readonly number[];
    orchestratorDone: boolean;
  };
  /** Agents with a fan-out tool child still running. */
  inflight: ReadonlySet<number>;
  /** Vacant sequences in the store, sampled with the pressure: what a fork needs one of. */
  sequences: number;
}

/**
 * How a dropped agent gets its findings out, decided with the drop:
 * - `salvage`: it was mid-terminal-call; parse what it already emitted.
 * - `extract`: prefill the recovery prompt; the report decodes in-loop under
 *   `budget` (Infinity = serial, uncapped).
 * - `skip`: the policy declined; the agent fails cleanly.
 * - `none`: nothing to recover (a cancel).
 */
export type Recovery =
  | { type: 'salvage' }
  | { type: 'extract'; action: Extract<RecoveryAction, { type: 'extract' }>; budget: number; serial: boolean }
  | { type: 'skip' }
  | { type: 'none' };

/** A decision to stop an agent, with everything the enactment needs. */
export interface Drop {
  agent: Agent;
  /** `null` = the agent stopped on its own terms (free text, no call): the
   *  span still ends, but no `pool:agentDrop` record is written. */
  reason: DropReason | null;
  /** Whether this drop ends the agent's span (`agent:done`). Cancels and a
   *  re-drop of an already-extracting agent do not. */
  done: boolean;
  exitReason?: AgentExitReason;
  recovery: Recovery;
}

/** One deferred item's fate at the stall-break, in the order it is announced:
 *  the policy's nudge (recorded whether or not it fit), then the drop the item
 *  fell into when it did not. */
export interface StallOutcome {
  agent: Agent;
  nudge: { message: string; tool: string; args: string; replacement: PrefillItem | null } | null;
  drop: Drop | null;
}

/**
 * What runs this tick — the scheduler's output. The phases are FIELDS;
 * `execute` runs them in one fixed order.
 */
export interface Schedule {
  /** Paused: only cancels' halts run; nothing decodes. */
  hold: boolean;
  /** Agents whose in-flight fan-out tool is halted (cancels). */
  halts: Agent[];
  /** Schedule-time drops, in decision order. */
  drops: Drop[];
  /** Extracting agents whose report hit its token-stop: finish without sampling. */
  finishes: Agent[];
  /** Spawns admitted this tick: the executor forks, prefills and activates them. */
  spawns: SpawnRequest[];
  /** Spawns that can never be seated: nothing alive or prunable is left to free what they need. */
  refusedSpawns: RefusedSpawn[];
  /** Spine appends and evictions admitted this tick, in request order. */
  spine: SpineMutation[];
  /** Spine mutations that can never be admitted, with why. */
  rejectedSpine: RejectedSpineMutation[];
  /** Admitted items, in admission order. */
  prefills: PrefillItem[];
  /** Stall-break outcomes for items that could not be admitted, in item order. */
  stall: StallOutcome[];
  /** Wind-down: parked retries settled as an honest failure instead of waited out. */
  abandoned: RetryPark[];
  dispatch: DispatchRequest[];
  /** Agents that sample this tick: active now, not dropped, and not waiting
   *  for a stretch of speculative work to be kept. Agents the execute step
   *  itself re-activates (admitted items, spawns) join the decode set as
   *  they land. */
  decode: Agent[];
  /** The agents in `decode` that work in stretches their orchestrator keeps
   *  ({@link keepsStretches}): each waits where its policy says a stretch
   *  ends. */
  waits: Agent[];
  /** The post-admission pressure — what produce-phase and dispatch decisions read. */
  pressure: ContextPressure;
  /** Agents that could still need recovery this tick (`active`|`awaiting`
   *  plus this tick's spawns) — the divisor of the cohort report budget. */
  alive: number;
  /** What is still waiting after this tick's admissions. */
  remaining: Pending;
  /** The recovery mode this tick decided under (wind-down forces `cohort`). */
  mode: 'serial' | 'cohort';
  /** The roster the decisions were made over. */
  roster: readonly Agent[];
  /** Nothing left to do: the pool closes after this tick. */
  close: boolean;
}

/** A tool's completion, carried from wherever it ran to the intake: how the
 *  call completed, and which attempt this was (1 for the first execution, one
 *  more per retry — `DispatchRequest.retryAttempt` counts the retries before
 *  it, so the two are offset by one). What it means — an attempt, a park, a
 *  failure — is the frame's to decide at intake, not the runner's. */
export interface ToolCompletion {
  agent: Agent; tc: ParsedToolCall; callId: string; dispatchTraceId: number; toolT0: number;
  attempt: number;
  completion: Completion;
}

/** One admitted prefill's fate, as the store reported it. */
export type PrefillOutcome =
  | { ok: true }
  /** `rc`, `partial` and `message` are the ladder's reading of the failure; `err` is the store's own throw, as
   *  thrown, rethrown as the run's when the ladder calls the failure fatal. */
  | { ok: false; rc?: number; partial?: boolean; message: string; err: unknown };

/** What the store gave back for one tick. */
export interface Outputs {
  /** The token-rail cohort's outcome (one prefill call, one outcome). */
  tokenRail: { items: PrefillItem[]; outcome: PrefillOutcome } | null;
  /** The media rail's per-entry outcomes. */
  mediaRail: { item: PrefillItem; outcome: PrefillOutcome }[];
  /** What each sampled agent produced; only the stops need interpreting.
   *  `parsed` is the strict parse taken at the sample (null for an extracting
   *  agent, whose report is parsed by the recovery path). */
  produced: { agent: Agent; token: number; text: string; isStop: boolean; parsed: import('@lloyal-labs/sdk').ParseChatOutputResult | null }[];
  /** Admitted spawns whose fork failed at admission — the store said a sequence was
   *  vacant and the fork found none. Refused like a scheduler refusal. */
  spawnRefused: RefusedSpawn[];
  /** The batched commit of every sampled token: the agents whose tokens rode
   *  in it (`S.decode` minus those that sampled a stop) and its one outcome.
   *  On success `pressure` is the reading taken as it landed and `steps`
   *  counts it; on failure the ladder decides, as it does for a prefill. Null
   *  when nothing was sampled. */
  commit: {
    agents: Agent[];
    outcome: PrefillOutcome;
    pressure: ContextPressure | null;
  } | null;
  /** A prefill failed beyond the ladder (a fatal rc). The pool closes partial. */
  fatal: { err: unknown } | null;
}

// ── Terminal helpers ────────────────────────────────────────────

/** An agent whose branch still holds cells nothing will read again. */
export function prunable(a: Agent): boolean {
  return a.pruneRequested && !a.branch.disposed;
}

/**
 * The branches pending spawns still need. A request carries a priced suffix and NO branch — that is
 * what lets admission weigh it before any lease is taken — so nothing else records that a parent is
 * still owed to someone. Derived where it is read, so admission (the request leaves the queue),
 * withdrawal (`discarded`) and refusal (it leaves too) each release it with no second bookkeeping
 * path to keep in step.
 */
export function owedParents(spawns: readonly SpawnRequest[]): Set<number> {
  const owed = new Set<number>();
  for (const req of spawns) if (!req.discarded) owed.add(req.parent.handle);
  return owed;
}

/**
 * Whether the next prune pass will actually take this agent: a childless leaf owed a prune that no
 * pending spawn retains.
 *
 * ONE definition, because the executor's retention and the scheduler's idea of reclamation-to-come
 * have to be the same sentence. When they drifted apart, a scheduler counting a retained parent as
 * progress waited for a prune the executor would refuse — and the spawn it was waiting for was the
 * one holding the pin, so a queued child was neither seated nor refused.
 */
export function reclaimable(a: Agent, owed: ReadonlySet<number>): boolean {
  return prunable(a) && !retained(a, owed);
}

/** Whether other work holds an agent's branches, so neither can be freed nor its branch taken by the spine: a branch
 *  forked from its branch besides its own fork, a spawn waiting to fork from its branch, or work its fork holds. */
export function retained(a: Agent, owed: ReadonlySet<number>): boolean {
  return dependents(a) > 0 || owed.has(a.branch.handle) || forkHeld(a, owed);
}

/** Whether other work holds a speculative agent's fork: a branch forked from it, or a spawn waiting to fork from it.
 *  While it does, the fork can neither be freed nor take its branch's place. */
export function forkHeld(a: Agent, owed: ReadonlySet<number>): boolean {
  const fork = a.fork;
  return fork !== null && !fork.disposed && (fork.children.length > 0 || owed.has(fork.handle));
}

/** Branches that still fork from the agent's branch and are not its own: a speculative agent's fork is the
 *  agent's, freed with it, and retains nothing. */
export function dependents(a: Agent): number {
  return a.branch.children.filter((handle) => handle !== a.fork?.handle).length;
}

/** Whether the parent moved from the fork point a request/heal was made at. */
export function parentChanged(parent: { position: number; revision: number }, forkHead: number, forkRevision: number): boolean {
  return parent.position !== forkHead || parent.revision !== forkRevision;
}

/**
 * Whether live work still holds the spine for a topology-changing mutation
 * (multimodal append via carrier fast-forward, or media eviction): a keepable
 * agent branch forked from the spine (at any status — an idle branch can still
 * be fast-forwarded), or an active heal. Token extends write a direct suffix
 * on the spine and are not held by this rule; they share the mutation queue
 * but not the topology gate.
 */
export function spineHeld(agents: readonly Agent[], spineHandle: number | undefined): boolean {
  if (spineHandle === undefined) return false;
  return agents.some((a) => a.parentId === spineHandle && !a.branch.disposed && !a.pruneRequested)
    || agents.some((a) => a.heal !== null);
}

/** Whether the spine is still held for a commit-safe point: live forks/heals or spawns owed to the spine. */
export function spineCommitHeld(agents: readonly Agent[], spawning: readonly SpawnRequest[], spineHandle: number | undefined): boolean {
  return spineHeld(agents, spineHandle) || (spineHandle !== undefined && owedParents(spawning).has(spineHandle));
}

export function alive(a: Agent): boolean {
  return a.status === 'active' || a.status === 'awaiting_tool';
}

/** Sequences an admitted spawn takes at its fork: one, or two for a speculative agent, its branch and the fork it
 *  works on. Admission counts them and the fork takes them, so both read this. */
export function leases(req: SpawnRequest): number {
  return req.task.speculative ? 2 : 1;
}

/**
 * Whether an agent works in stretches its orchestrator keeps, as things stand: it is speculative, it is working
 * its turn and not writing a recovery report, which is the pool's own turn, and its orchestrator is still there to
 * keep what it writes. Such an agent waits where its policy says a stretch ends, and is not stepped while it waits.
 */
export function keepsStretches(a: Agent, orchestratorDone: boolean): boolean {
  return a.speculative && !a.extracting && !orchestratorDone;
}

/**
 * The self-healing ladder's one classification (docs/self-healing.md):
 * rc 1 restored the failing call and nothing before it was prefilled → the
 * branch is INTACT and the item may re-queue; rc 1 with an earlier chunk
 * prefilled → the cohort cannot be re-queued whole (it would decode those chunks
 * twice) → fail; rc 2 / < −1 / no rc / tripwire up → fatal.
 */
export function classifyRc(rc: number | undefined, partial: boolean | undefined, backendSuspect: boolean): 'defer' | 'fail' | 'fatal' {
  if (backendSuspect || rc !== 1) return 'fatal';
  return partial ? 'fail' : 'defer';
}

/** A fatal rc as the ladder counts it: 2, or below −1. */
export function isFatalRc(rc: number | undefined): boolean {
  return rc === 2 || (rc !== undefined && rc < -1);
}

/** Self-healing ladder state shared by the interpreter and the executor. */
export interface Ladder { consecutiveFatalRc: number; backendSuspect: boolean }
export const MAX_DEFER_ATTEMPTS = 3;
export const BACKEND_TRIPWIRE_N = 3;
export const MAX_HEAL_ATTEMPTS = 1;
/** Returns that may be rejected for one agent — by the terminal tool, a harness floor, anyone at `onReturn` — before the next is accepted as it stands. */
export const MAX_RETURNS_REJECTED = 1;
