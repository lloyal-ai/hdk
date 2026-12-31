import type { ToolHistoryEntry } from './Agent';
import type { SpineRefusalReason } from './state';
import type { AgentTurnRecord } from './replay';
import type { Attachment, Descriptor } from '@lloyal-labs/media';
import type { ClosedTurnMedia } from './media-spans';
import type { ModelInputEntry, ModelInputManifest } from './model-input';

/**
 * Monotonically increasing trace ID
 *
 * Allocated by {@link TraceWriter.nextId}. Cheap — just an incrementing
 * counter. Used to build parent-child relationships across scopes, agent
 * pools, and tool dispatches in the trace tree.
 *
 * @category Agents
 */
export type TraceId = number;

/** Base shape for all trace events */
interface TraceEventBase {
  traceId: TraceId;
  parentTraceId: TraceId | null;
  ts: number; // performance.now()
  /** Attribution, in the DATA rather than any envelope: the pool's dispatch
   *  tee stamps the dispatching agent onto every write made while a tool
   *  executes; write sites that know their agent (an agentSuffix
   *  `prompt:format`, the pool's intervention events) stamp it themselves.
   *  Only-if-absent semantics let an inner (nested-pool) stamp win. Readers
   *  — the file, the dev pane's writer-boundary mirror — take attribution
   *  from these fields; nothing re-derives it downstream. */
  agentId?: number;
  /** The dispatch this write belongs to, stamped alongside {@link agentId}
   *  for tool-scoped writes. */
  callId?: string;
}

/**
 * Every kind of trace event, by its `type`, with the fields it carries
 *
 * One registry for the whole trace: the runtime's own events are declared here,
 * covering the full lifecycle of agent execution (scope open/close, prompt
 * formatting, branch creation/prefill/prune, agent pool ticks, each sample and
 * grammar, tool dispatch/result, reranker passes and retrieval scoring).
 * A package that adds event variants of its own declares them in its own
 * `src/trace-types.ts`, by adding keys to this interface:
 *
 * ```ts
 * export {};
 * declare module '@lloyal-labs/lloyal-agents' {
 *   interface TraceVocabulary { 'stream:hush': { participant: string } }
 * }
 * ```
 *
 * Packages that emit variants declared here do not redeclare them. Every
 * declared variant has an emit site in the package that declares it:
 * `test/trace-vocabulary.test.ts` reads the declarations with the TypeScript
 * parser and holds each declaring file to that.
 *
 * @category Agents
 */
export interface TraceVocabulary {
  // ── Scope events ────────────────────────────
  'scope:open': { name: string; meta?: Record<string, unknown> }
  'scope:close': { name: string; durationMs: number }

  // ── Prompt events ───────────────────────────
  'prompt:format': {
    promptText: string;
    taskContent?: string;
    /** What the prompt tokenizes to, when that is knowable BEFORE the
     *  prefill it seeds. Absent on the embedding rail: mtmd owns
     *  tokenization there, and this event is written write-ahead so a
     *  failed prefill still leaves something to replay from. The cost that
     *  actually prefilled is `branch:prefill.cells`, which is written
     *  only after the KV moved. */
    tokenCount?: number;
    /** Roots for the images this seed's markers stand for, in marker
     *  order — written WRITE-AHEAD like the event itself, which is the
     *  point: the barrier commits content before any prefill, so a
     *  prefill that then fails still leaves a seed replay can rebuild
     *  from. The success-only copy rides `branch:prefill.attachments`. */
    attachments?: readonly Attachment[];
    messages: string;
    tools?: string;
    grammar?: string;
    role: 'spine' | 'agentSuffix';
  }

  /** One model call's content-addressed input manifest. */
  'model:input': { agentId: number; key?: string; input?: Descriptor; manifest?: ModelInputManifest }

  // ── Branch events ───────────────────────────
  'branch:create': {
    branchHandle: number;
    parentHandle: number | null;
    position: number;
    /** `speculativeFork`: the fork a speculative agent works on, one at its
     *  seat and one after each keep; `parentHandle` is the agent's own branch. */
    role: 'root' | 'spine' | 'agentFork' | 'speculativeFork';
  }
  'branch:prefill': {
    branchHandle: number;
    /** KV CELLS this prefill added — not tokens.
     *
     *  The two are equal on the token rail and are NOT equal on the
     *  embedding rail: M-RoPE decouples cells from positions, so one image
     *  costs hundreds of cells while advancing position far less. `cells` is
     *  the general unit (a token occupies one cell), which is why it names
     *  the field for every role rather than only the media ones. Compare it
     *  against `SegmentSource::cells()` and `DecodeSegmentsResult::cells`,
     *  which share the word so the numbers can be compared. */
    cells: number;
    /** What was placed: a tool's result, a nudge in its place, or a recovery
     *  prompt (the agent's `Outcome` vocabulary), or one of the pool's own
     *  placements — the shared header, an agent's suffix, a warm delta, a
     *  follow-up (`probe`). A nudge is announced as a nudge, never as a
     *  `toolResult`. */
    role: 'spineHeader' | 'agentSuffix' | 'toolResult' | 'nudge' | 'warmDelta' | 'probe' | 'recovery';
    /** Which conversation side a `warmDelta` belongs to — carried from the
     *  Session's own prefill call (`prefillUser` / `prefillAssistant` /
     *  tool-result / `commitTurn`'s whole exchange), never inferred from
     *  the text. Absent on non-warmDelta roles. */
    speaker?: 'user' | 'assistant' | 'tool' | 'turn';
    /** A committed exchange's halves (`speaker: 'turn'`), verbatim —
     *  structural so no reader re-splits the joined `content`. */
    query?: string;
    response?: string;
    probeText?: string;
    /** Verbatim prefilled text. Populated for `warmDelta` (session-trunk
     *  conversation turns) so the spine's accreting content is visible in
     *  the trace. Omitted for the
     *  pool-side prefills (spineHeader/toolResult/recovery), whose text is
     *  already recoverable from prompt:format / tool:result / pool:recovery*. */
    content?: string;
    /** Images that entered the cache in this prefill, in marker order.
     *  Present only when the run has an attachment store recording them;
     *  `digest` resolves to the bytes through it. The prefill's `role`
     *  names which ingress they came through, which is what replay needs
     *  to rebuild the same delta rather than a differently-shaped one.
     *
     *  Deliberately no per-image cell count: image cost is not additive.
     *  A model that pairs images temporally charges the same cells for two
     *  as for one (measured on Qwen3.5: 1 and 2 images both cost 580 cells,
     *  3 and 4 both cost 1142), so a per-image share would be a fiction.
     *  `cells` above is the whole prefill's real cost.
     *
     *  `readonly`, matching `PreparedContent.attachments` — every value that
     *  reaches this field comes from there, and the two disagreeing was the
     *  only reason three call sites cast. A trace event is a record; nothing
     *  downstream has any business mutating it. */
    attachments?: readonly Attachment[];
  }
  'branch:prune': { branchHandle: number; position: number }
  /** A speculative agent's work was kept: its branch was fast-forwarded to
   *  the fork it had been working on, which is gone without a prune, and the
   *  agent goes on working on a new one. No cells moved. */
  'branch:fastForward': {
    agentId: number;
    /** The agent's branch, which took the fork's place. */
    branchHandle: number;
    /** The fork that was kept. */
    childHandle: number;
    positionBefore: number;
    positionAfter: number;
  }

  // ── Agent pool events ───────────────────────
  'pool:open': {
    agentCount: number;
    taskSuffixTokens: number[];
    /** `remaining`/`headroom` are null when the context is unlimited
     *  (`nCtx <= 0` — they'd otherwise be Infinity, which JSON can't carry). */
    pressure: { remaining: number | null; softLimit: number; headroom: number | null };
  }
  'pool:close': {
    agents: Array<{
      agentId: number;
      tokenCount: number;
      toolCallCount: number;
      result: string | null;
      ppl: number;
    }>;
    totalTokens: number;
    steps: number;
    /** WALL-clock duration — includes paused spans (observability keeps
     *  real time; only policy budgets exclude pauses). */
    durationMs: number;
  }
  'pool:tick': {
    phase: 'PRODUCE' | 'COMMIT' | 'SETTLE' | 'DISPATCH';
    activeAgents: number;
    /** `remaining`/`headroom` are null when the context is unlimited
     *  (`nCtx <= 0` — they'd otherwise be Infinity, which JSON can't carry). */
    pressure: { remaining: number | null; cellsUsed: number; nCtx: number; headroom: number | null };
  }
  // The pause hold, in the file's pool dialect (the bus twin is
  // `run:paused`/`run:resumed`). Between a pool:pause and its pool:resume
  // there are NO native store calls — invariant I32.
  'pool:pause': {}
  'pool:resume': { pausedMs: number }
  'pool:windDown': {}
  'pool:agentDrop': {
    agentId: number;
    reason:
      | 'pressure_init'
      | 'pressure_critical'
      | 'pressure_softcut'
      | 'pressure_settle_reject'
      | 'settle_stall_break'
      | 'policy_exit'
      | 'maxTurns'
      | 'tool_error'
      | 'wind_down'
      | 'user_cancel'
      | 'terminal_cap';
  }
  'pool:agentNudge': {
    agentId: number;
    reason: 'pressure_softcut' | 'pressure_settle_reject' | 'settle_reject' | 'nudge';
    message?: string;
    /** The tool call the nudge replaced (PRODUCE nudges reject a parsed
     *  call; settle_reject nudges replace an oversized result). Absent
     *  when no call was in hand. */
    tool?: string;
    args?: string;
    /** The gate that refused the call, by its published {@link ToolGuard.name}:
     *  the framework's `auth_reject`, or a gate the tool or the harness
     *  declared. Absent for budget/pressure nudges. */
    guard?: string;
  }

  /** A speculative agent reached the end of a stretch (its policy's
   *  `shouldWait`): the token it had sampled was left unwritten, and it is
   *  not stepped again until the stretch is kept. `position` is where its
   *  fork stands. */
  'pool:agentWait': { agentId: number; position: number }

  // ── Recovery diagnostics ────────────────────
  // Emitted by the recovery path so silent failures become visible in the
  // trace. A recovery prefill is always followed by exactly one of:
  // `pool:recoveryReturn` (parsed findings captured) or
  // `pool:recoveryFailed` (produce completed but output unparseable).
  'pool:recoveryProduce': {
    agentId: number;
    tokenCount: number;
    outputLength: number;
    /** The turn's raw text as the pool parsed it: a salvage or a token-stopped
     *  report can be read back from the trace, not only measured. */
    rawOutput: string;
  }
  'pool:recoveryReturn': {
    agentId: number;
    resultLength: number;
  }
  'pool:recoveryFailed': {
    agentId: number;
    reason: string;
    /** The MODEL'S output, truncated — which is what makes this a recovery
     *  diagnostic and not a general failure event. Two admission failures
     *  used to be reported here with a native error string in this field,
     *  making its own invariant false; they now have
     *  {@link TraceEvent} `pool:settleFailed`. */
    outputExcerpt: string;
  }

  // ── Admission failure ───────────────────────
  /** A tool result could not enter the cache, on either rail, or the batched
   *  commit of sampled tokens failed for room, so the agent is DISCARDED —
   *  terminal `agent:failed`, branch pruned, never resumed.
   *
   *  Separate from `pool:recoveryFailed` because it is a different event about
   *  a different thing: nothing was recovered, nothing was produced, and the
   *  string worth recording is the failure's own, not the model's. On the
   *  embedding rail the branch is additionally POISONED — `decode_segments` is
   *  not atomic and partial-range KV ops are meaningless on recurrent layers —
   *  which is why the contract is prune and replay from content, never
   *  resume. */
  'pool:settleFailed': {
    agentId: number;
    /** `media_prefill_failed` (the embedding rail, branch poisoned),
     *  `tool_result_failed` (the result could not be processed),
     *  `tool_error` (the tool threw: the agent fails, the error is not its findings), or
     *  `commit_failed` (the batched decode of sampled tokens had no room, rc 1: every
     *  branch in the batch was left intact and gave way, so the pool went on). */
    reason: 'media_prefill_failed' | 'tool_result_failed' | 'tool_error' | 'commit_failed';
    /** Why it failed, from the failure itself — a native decode message or a
     *  thrown error. NOT the model's output. */
    detail: string;
    /** `llama_decode`'s return code when the failure carried one — the
     *  self-healing ladder's classification (docs/self-healing.md). */
    rc?: number;
  }

  /** An intact-branch capacity failure (rc 1: no KV slot, state restored)
   *  was RE-QUEUED rather than failed — the item retries when a sibling
   *  frees cells. Written instead of `branch:prefill` (nothing moved) and
   *  instead of `pool:settleFailed` (nothing died). Escalates to the
   *  terminal path after MAX_DEFER_ATTEMPTS. */
  'pool:agentDefer': {
    agentId: number;
    /** Always 1 today; carried so the record never needs re-deriving. */
    rc: number;
    attempt: number;
    /** Diagnostic, not a gate: rc 1 with headroom ≈ 0 is honest fullness;
     *  rc 1 with plenty of headroom is fragmentation wearing capacity's
     *  clothes. */
    pressure: {
      remaining: number | null; cellsUsed: number;
      nCtx: number; headroom: number | null;
    };
  }

  /** A poisoned agent was HEALED: its branch was pruned, a replacement
   *  forked from the spine, and its record (suffix + turns + tool results,
   *  media included) replayed onto the fork — docs/self-healing.md. The
   *  replacement is a NEW agent (new branch = new id); `of` is the lineage
   *  for display. The original's `agent:failed` stands. */
  'pool:agentHeal': {
    /** The poisoned original. */
    of: number;
    /** The replacement. */
    agentId: number;
    rc?: number;
    attempt: number;
    pressure: {
      remaining: number | null; cellsUsed: number;
      nCtx: number; headroom: number | null;
    };
  }

  // ── Agent lifecycle span ─────────────────────
  // Trace mirrors of the bus events: `agent:spawn` opens the agent's span
  // (`parentAgentId` = the parent BRANCH handle — the spine for pool
  // spawns), `agent:done` ends it at the drop or return. Recovery events
  // (`pool:recovery*`) may follow `agent:done` for the same agent — a span
  // consumer that wants the recovery tail extends to the last such event.
  'agent:spawn': { agentId: number; parentAgentId: number;
    /** DAG dependency edges the spec declared (`AgentTaskSpec.after`); absent when none. */
    after?: number[];
    /** The application's label for the spawn (`SpawnSpec.key`); absent when none. */
    key?: string }
  /** A spawn the pool could not seat: no fork was made. `pressure_init` — its
   *  suffix (and a heal's lineage) never fit the headroom; `no_sequence` — no
   *  sequence was free and nothing could free one. `of` names a heal's original. */
  'pool:spawnRefused': { index: number; key?: string; reason: 'pressure_init' | 'no_sequence'; cells: number; of?: number }
  'agent:done': { agentId: number }

  // ── Agent per-turn output ────────────────────
  'agent:turn': {
    agentId: number;
    turn: number;
    rawOutput: string;
    parsedContent: string | null;
    parsedToolCalls: Array<{ name: string; arguments: string }>;
  }

  // ── Agent samples and grammars, while the pool traces ──
  /** A token an agent sampled, recorded once the tick's commit has returned or the tick is abandoned. `written`:
   *  whether it was committed onto the agent's branch, which a stop token never is, nor a token left unwritten at
   *  the end of a stretch (`pool:agentWait`), nor any token of a commit that failed or of a tick abandoned before
   *  its commit returned. `position` is where the branch stood when it was sampled. */
  'agent:token': { agentId: number; token: number; text: string; stop: boolean; written: boolean; position: number }
  /** The grammar an agent samples under, each time it is seated or set going again: the template's tool-call grammar,
   *  lazy until one of its `triggers` (how many) appears; an eager one, a schema's or the terminal tool's alone; or
   *  none set, so the branch samples under whatever it was forked with. */
  'agent:grammar': { agentId: number; bound: 'lazy' | 'eager' | 'inherited'; triggers?: number; order?: 'maskFirst' | 'sampleFirst' }

  // ── Spine extension ──────────────────────────
  // Emitted by PoolContext.extendSpine whenever an orchestrator prefills
  // a user/assistant turn into the pool's spine. Carries enough to replay
  // the extension without cross-referencing other events.
  'spine:extend': {
    userContent: string;
    assistantContent: string;
    deltaTokens: number;
    positionAfter: number;
    correlationId?: string;
  }
  // A turn the spine had no room for, once nothing could free KV: nothing was prefilled.
  'spine:refused': {
    userContent: string;
    tokens: number;
  }
  /** One accepted assistant response committed as a clean continuation. */
  'spine:assistantTurn': { content: string; deltaTokens: number; positionAfter: number; correlationId?: string }
  /** A clean assistant turn was refused before commit. */
  'spine:assistantTurnRefused': { reason: string }
  /** A closed multimodal user turn appended to the spine as context (no generation prompt). */
  'spine:closedTurn': {
    cells: number;
    positionAfter: number;
    /** The closed-turn note/content the model saw. */
    content?: string;
    /** Attachment roots staged for the turn. */
    attachments?: readonly Attachment[];
    /** Serializable input shapes for replay. */
    entries?: readonly ModelInputEntry[];
    media?: readonly ClosedTurnMedia[];
    /** Wall time from request entry to prefill start (tick wait, planning, scheduler). */
    queuedMs?: number;
    /** Wall time of the multimodal prefill itself. */
    prefillMs?: number;
    correlationId?: string;
  }
  /** A note-only closed user turn appended on the token rail; replayable as text. */
  'spine:closedNote': { userContent: string; deltaTokens: number; positionAfter: number; correlationId?: string }
  /** A closed multimodal turn that could never fit once nothing could free KV; nothing was prefilled. */
  'spine:closedTurnRefused': { cells: number; reason: SpineRefusalReason }
  /** A closed multimodal turn whose carrier prefill failed after it was admitted; the carrier was pruned and the
   *  spine left untouched. */
  'spine:closedTurnFailed': { cells: number; reason: string }
  /** One exact media span evicted from the spine. */
  'spine:evict': { p0: number; p1: number; cells: number; positionAfter: number }
  /** An eviction request the pool or native contract refused; nothing was removed. */
  'spine:evictRefused': { p0: number; p1: number; reason: string } | { reason: string }

  // ── Spine fast-forward ───────────────────────
  // Emitted by PoolContext.fastForwardSpine when the spine keeps an agent's
  // branch: the agent is over and what its branch held is the spine's, with
  // nothing decoded again. Like `spine:extend` it carries what the spine took,
  // so the spine can be rebuilt without cross-referencing other events: the
  // agent's own prompt as it was formatted, then every delta its branch held
  // after it, in order, the text of a turn that had not stopped included.
  'spine:fastForward': {
    /** The agent whose branch the spine took; its id is that branch's handle. */
    agentId: number;
    positionBefore: number;
    positionAfter: number;
    prompt: string;
    /** The text its suffix closed the turn before it with, written ahead of the separator; absent when none. */
    ending?: string;
    /** How the agent's deltas were formatted, which a rebuild must repeat. */
    enableThinking: boolean;
    records: readonly AgentTurnRecord[];
  }
  // The spine did not take the branch, and nothing changed. `pruned`: the
  // branch is gone, or a prune has been asked for (a return where the pool
  // prunes on return, a drop, a failure, a cancel). `recovering`: the agent was
  // dropped and is writing its recovery report. `retained`: other work still
  // forks from the branch, a live child or a spawn waiting for a seat.
  // `spine_moved`: the spine has decoded since the agent forked from it.
  'spine:fastForwardRefused': {
    agentId: number;
    reason: 'pruned' | 'recovering' | 'retained' | 'spine_moved';
  }

  // ── Tool events ─────────────────────────────
  'tool:dispatch': {
    agentId: number;
    tool: string;
    toolIndex: number;
    toolkitSize: number;
    args: Record<string, unknown>;
    callId: string;
    explore: boolean;
    percentAvailable: number;
  }
  'tool:result': {
    agentId: number;
    tool: string;
    result: unknown;
    /** KV cells the settled result cost — tokens on the token rail, cells on
     *  the media rail (an image's cells are not tokens: M-RoPE makes the
     *  units differ), so the one unit every prefill event already speaks. */
    cells: number;
    durationMs: number;
  }
  // Fan-out determinism: the ORDERED tool results scatter-prefilled in one
  // SETTLE pass. Under inter-agent-concurrent dispatch, settle order = tool
  // completion order (network-timing dependent); recording it lets the replay
  // settle-order oracle reproduce the exact KV-prefill interleaving. On the
  // serial path it equals dispatch order; emitted uniformly either way.
  'tool:settle_order': {
    /** `cells`, not tokens — a media item's admission cost is measured, and
     *  this is the same number SETTLE spent against headroom. `kind` is what
     *  the entry placed: the call's result, a nudge in its place, or a
     *  recovery prompt — the same word the agent's ledger books. */
    batch: Array<{ agentId: number; callId: string; cells: number; kind: 'toolResult' | 'nudge' | 'recovery' }>;
  }
  // A tool threw (the agent ends with `tool_error`), or a tool-lifecycle hook
  // threw after the call's result was admitted (the admission stands; no
  // follow-up; no dispatch to parent it to).
  'tool:error': { agentId: number; tool: string; error: string }
  // Transient tool failure (ToolRetryError — e.g. provider rate-limited).
  // The agent is parked (awaiting_tool) and the call re-executes after
  // retryAfterMs; nothing is settled into the agent's KV for this attempt.
  'tool:retry': {
    agentId: number;
    tool: string;
    callId: string;
    retryAfterMs: number;
    attempt: number;
  }
  // Protected tool call rejected at DISPATCH time by the framework-
  // injected authGuard: the session held no grant
  // for a `protected` tool. Emitted alongside the ordinary
  // `pool:agentNudge` so security tooling can detect attempted privileged
  // actions by `assignedAbility` × `attemptedTool` correlation without
  // scanning nudge-message free text.
  'tool:authReject': {
    agentId: number;
    /** Non-enforcing ability label (`SpawnSpec.assignedAbility`); null for harness-internal spawns. */
    assignedAbility: string | null;
    /** The protected tool the model attempted to call without a grant. */
    attemptedTool: string;
    /**
     * Flattened tool history across the rejecting agent's lineage
     * (self → caller → …) — the forensic correlation key for prompt
     * injection. Cheap to carry: `tool:authReject` is
     * rare-by-design (it fires only on an ungranted protected attempt).
     */
    lineageHistory: readonly ToolHistoryEntry[];
  }

  // ── BM25 first-stage events (corpus ability) ─────
  'bm25:start': {
    query: string;
    candidateCount: number;
    firstStageK: number;
  }
  'bm25:end': {
    candidateCount: number;
    keptCount: number;
    durationMs: number;
  }

  // ── Reranker events (rig package) ───────────
  'rerank:start': {
    query: string;
    chunkCount: number;
    tool?: string;
    url?: string;
    chunks?: Array<{ heading: string; textLength: number; startLine: number }>;
  }
  'rerank:end': {
    topResults: Array<{ file: string; heading: string; score: number; textPreview?: string }>;
    selectedPassageCount: number;
    totalChars: number;
    durationMs: number;
    tool?: string;
    url?: string;
    /** The admission gate's own parameters — budget mode. */
    topK?: number;
    tokenBudget?: number;
    /** Sum of admitted passage tokens (budget mode). */
    admittedTokens?: number;
    /** The admission gate's score floor — threshold mode. */
    threshold?: number;
    /** Candidates actually cross-encoded (the reranker's `total`). */
    totalScored?: number;
  }

  // ── Entailment scoring events ──────────────
  'entailment:search': { tool: string; query: string; [key: string]: unknown }
  'entailment:search:reordered': { tool: string; after: Array<{ title: string; url: string }> }
  'entailment:delegate': { tool: string; callingAgentId?: number; callingAgentTaskLength?: number; callingAgentTask?: string; tasks: Array<{ text: string; score: number; kept: boolean }> }
  'entailment:delegate:echo': { tool: string; agentTask: string; tasks: Array<{ text: string; echoScore: number }>; threshold: number; rejected: boolean }
  /** Exploit-mode dual scoring at a content boundary (search/fetch_page).
   *  Emitted when policy.shouldExplore() returns false and the tool
   *  ranks by min(tool score, original-question score) to tighten focus. */
  'entailment:content:exploit': {
    tool: string;
    /** Pressure snapshot that triggered exploit mode. Only the field the
     *  ability actually observes (`ToolContext.pressurePercentAvailable`)
     *  is recorded — a value it cannot see is OMITTED, never faked. */
    pressure: { percentAvailable?: number };
    /** Top chunks with both score flavors.
     *  toolQueryScore: reranker score against this tool call's query arg.
     *  combinedScore: min(toolQueryScore, originalQueryScore). */
    chunks: Array<{ heading: string; toolQueryScore: number; combinedScore: number }>;
  }
}

/**
 * A trace event: one of the {@link TraceVocabulary}'s kinds, with its fields and the base every event carries
 *
 * Derived from the registry, so a variant another package declares is an event like any of the runtime's own.
 * Written to a {@link TraceWriter} throughout the runtime. Consumers (e.g. {@link JsonlTraceWriter}) serialize events
 * to JSONL for post-hoc analysis.
 *
 * @category Agents
 */
export type TraceEvent = {
  [K in keyof TraceVocabulary]: TraceEventBase & { type: K } & TraceVocabulary[K];
}[keyof TraceVocabulary];
