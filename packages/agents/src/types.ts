import type { Operation } from 'effection';
import type { Branch } from '@lloyal-labs/sdk';
import type { SessionContext, GrammarOrder } from '@lloyal-labs/sdk';
import type { AgentPolicy, Budget, GuardOverrides } from './AgentPolicy';
import type { EntailmentScorer } from './scorer';
import type { TraceEvent } from './trace-types';
import type { Attachment } from '@lloyal-labs/media';
import type { Outcome, ToolLifecycleHooks } from './Tool';

// ── Tool base class types ──────────────────────────────────────

/**
 * JSON Schema definition for tool parameter validation
 *
 * Describes the shape of arguments a {@link Tool} accepts. Passed to the
 * model via `formatChat()` so it can generate valid tool-call arguments.
 *
 * @category Agents
 */
export interface JsonSchema {
  /** JSON Schema type (e.g. `"object"`, `"string"`, `"array"`) */
  type: string;
  /** Property definitions when `type` is `"object"` */
  properties?: Record<string, unknown>;
  /** Required property names when `type` is `"object"` */
  required?: string[];
  /** Additional schema constraints (minItems, enum, etc.) */
  [key: string]: unknown;
}

/**
 * OpenAI-compatible function tool schema
 *
 * The wrapper format expected by `formatChat()` when passing tools to the
 * model. {@link Tool.schema} generates this automatically from the tool's
 * `name`, `description`, and `parameters`.
 *
 * @category Agents
 */
export interface ToolSchema {
  /** Always `"function"` for function-calling tools */
  type: 'function';
  /** Function definition containing name, description, and parameter schema */
  function: {
    /** Tool name — used as the function identifier in tool calls */
    name: string;
    /** Human-readable description shown to the model */
    description: string;
    /** JSON Schema describing the tool's arguments */
    parameters: JsonSchema;
  };
}

/**
 * Execution context passed to {@link Tool.execute} — the values of THIS call,
 * and nothing that outlives it. WHO is calling is {@link CallingAgent}; an id
 * or history slice on this port invites a tool to keep private per-agent
 * state, recording evidence before the pool has admitted it.
 *
 * @category Agents
 */
export interface ToolContext {
  /** Progress callback for long-running operations */
  onProgress?: (p: { filled: number; total: number }) => void;
  /**
   * Entailment scorer for maintaining semantic coherence with the
   * original query across recursive depths. Tools use this to score
   * results against the root intent before returning to the agent.
   */
  scorer?: EntailmentScorer;
  /**
   * When false, content-boundary tools apply dual scoring
   * (min with the original-question score) for tighter focus. Computed per-DISPATCH
   * by policy.shouldExplore(). @default true
   */
  explore?: boolean;
  /**
   * KV percent available at DISPATCH time. Always set (from
   * ContextPressure.percentAvailable). Used by tools to include the
   * pressure snapshot in exploit-mode trace events without needing
   * a SessionContext reference.
   */
  pressurePercentAvailable?: number;
  /**
   * Assets available to the run at this call: the roots the host staged the
   * pool with, every root any agent's tool result has admitted so far, and
   * every root the host has staged while the run runs (`PoolContext.stage`),
   * each once, in the order it first came. Roots only — reading one costs no
   * KV; the content store resolves it. Availability is not projection:
   * nothing here is in the model's context unless a branch admitted it.
   */
  attachments?: readonly Attachment[];
}

// ── Trace types ───────────────────────────────────────────────

/**
 * Per-token trace entry captured when {@link AgentPoolOptions.trace} is true
 *
 * Each entry corresponds to one sampled token and the distribution state
 * at the moment it was drawn. Available on {@link AgentResult.trace} after
 * pool completion.
 *
 * @category Agents
 */
export interface TraceToken {
  /** Decoded text for this token */
  text: string;
  /** Shannon entropy of the full vocabulary distribution (bits, base-2) */
  entropy: number;
  /** Surprisal of the chosen token: -log2(p) */
  surprisal: number;
}

// ── Agent pool types ───────────────────────────────────────────

/**
 * Task specification for a single agent in {@link useAgentPool}
 *
 * Each task defines the agent's system prompt, user content, available
 * tools, and parent branch to fork from. The parent branch determines
 * the agent's KV prefix — fork from a shared root to amortize system
 * prompt tokenization across agents.
 *
 * @category Agents
 */
export interface AgentTaskSpec {
  /** System prompt defining the agent's role and behavior */
  systemPrompt: string;
  /** User message content — the agent's specific sub-question or task */
  content: string;
  /** JSON-serialized tool schemas (from {@link createToolkit}) */
  tools?: string;
  /** PRNG seed for sampler diversity — pass different seeds per agent */
  seed?: number;
  /** Parent branch to fork from (required by {@link useAgentPool}) */
  parent?: Branch;
  /**
   * Agent ids whose completion gated this spawn — the DAG's dependency
   * edges, resolved by the orchestrator. Non-enforcing (the `ability`-label
   * class): carried onto `agent:spawn` for the trace and the dev pane only.
   */
  after?: number[];
  /**
   * Non-enforcing label naming the Ability this spawn nominally belongs to
   * Carried for trace attribution (`tool:authReject`) and
   * harness UI only — tool access is gated by {@link Tool.protected} +
   * session grants (the authGuard), not by ability membership. Unset for
   * harness-internal spawns.
   */
  assignedAbility?: string;
  /** The application's label for this spawn — see {@link SpawnSpec.key}. */
  key?: string;
  /** Work on a fork of its own branch, kept or discarded by the orchestrator — see {@link SpawnSpec.speculative}. */
  speculative?: boolean;
  /** The text the parent's last turn ends with: see {@link SpawnSpec.ending}. */
  ending?: string;
  /** Whether it reasons before it answers, unset for the pool's setting: see {@link SpawnSpec.enableThinking}. */
  enableThinking?: boolean;
  /** Eager GBNF grammar for this spawn alone; beats the pool's eager grammar and the lazy tool grammar. */
  eagerGrammar?: string;
  /** Grammar consultation order for this spawn's eager grammar. Defaults to mask-first. */
  eagerGrammarOrder?: GrammarOrder;
}

/**
 * Sampling parameters for generation
 *
 * Controls the sampler chain applied during token generation. Passed to
 * {@link Branch.create}, {@link useAgent}, and agent
 * pool tasks.
 *
 * @category Agents
 */
export interface SamplingParams {
  /** Temperature for softmax scaling (0 = greedy, higher = more random) */
  temperature?: number;
  /** Nucleus sampling threshold — cumulative probability cutoff */
  topP?: number;
  /** Top-K sampling — keep only the K most likely tokens */
  topK?: number;
  /** Minimum probability threshold relative to the most likely token */
  minP?: number;
  /** Additional sampler-specific parameters */
  [key: string]: unknown;
}

/**
 * KV pressure thresholds controlling agent shutdown under context exhaustion
 *
 * Two thresholds govern what happens as remaining KV shrinks:
 *
 * **softLimit** (default 1024) — remaining KV floor for new work.
 * Enforced at three points:
 * - **SETTLE**: tool results that would cross this floor are rejected and
 *   the agent is marked done. This is the primary enforcement point — tool
 *   results (search results, etc.) are the largest KV consumers.
 * - **PRODUCE (stop-token boundary)**: agents that want a non-terminal tool
 *   call are hard-cut. Terminal tools (e.g. `report()`) still pass.
 * - **INIT prefill**: agents that don't fit above this floor are dropped.
 *
 * Set to account for downstream pool needs (reporters, verification).
 *
 * **hardLimit** (default 128) — crash-prevention floor.
 * When remaining drops below this, agents are killed immediately before
 * `produceSync()`. Prevents `llama_decode` "no memory slot" failures.
 * Pure safety net — should never be the primary budget control.
 *
 * @category Agents
 */
export interface PressureThresholds {
  /**
   * Remaining KV floor for new work (tokens). When remaining drops below
   * this, SETTLE rejects tool results, PRODUCE hard-cuts non-terminal tool
   * calls, and INIT drops agents that don't fit.
   *
   * Set to account for downstream pool needs (reporters, verification).
   * Default: 1024
   */
  softLimit?: number;
  /**
   * Crash-prevention floor (tokens). When remaining drops below this,
   * `pressure.critical` is true and agents are killed before the next
   * decode. Must be >= the context's `nBatch` — otherwise native decode
   * can't allocate the next batch when the kill fires, and recovery's
   * prefill will OOM. The pool validates this at startup.
   * Default: 512 (matches llama.cpp's default `n_batch`).
   */
  hardLimit?: number;
  /** Extra cells foreground spine mutations may spend above the soft line, capped by hardLimit.
   *  Default: 0. */
  foregroundReserve?: number;
}

/**
 * Configuration for {@link useAgentPool}
 *
 * @category Agents
 */
export interface AgentPoolOptions {
  /**
   * Spine branch. Orchestrator-spawned agents fork from this by default.
   * Produced by {@link withSpine} in the {@link agentPool} wrapper.
   */
  spine: Branch;
  /**
   * Orchestrator callback — declares the execution pattern (parallel, chain,
   * fanout, dag, or a custom shape). Drives task spawning, waiting, and
   * spine extension through the provided {@link PoolContext}.
   */
  orchestrate: (ctx: import('./orchestrators').PoolContext) => Operation<void>;
  /** JSON-serialized tool schemas for chat formatting. Derived from tool map. */
  toolsJson: string;
  /**
   * Tool registry mapping tool names to {@link Tool} instances.
   *
   * This is the **execution registry** — it determines which tools can be
   * dispatched at runtime. It is distinct from the per-task `task.tools`
   * JSON schema that tells the model which tools are available.
   *
   * The registry also controls {@link AgentPoolOptions.terminalTool | terminalTool}
   * gating: if the registry contains only the terminal tool, agents are
   * allowed to call it as their first action (e.g. reporter sub-agents).
   * If the registry contains other tools, the first call must be
   * non-terminal to prevent agents from reporting without doing work.
   */
  tools: Map<string, import('./Tool').Tool>;
  /** Sampling parameters applied to all agents */
  params?: SamplingParams;
  /** Maximum tool-call turns per agent before forced termination. Wins over
   *  the budget row's `maxTurns`. @default the row's, else 100 */
  maxTurns?: number;
  /**
   * Every number an agent's turn obeys, as one row ({@link Budget}); the pool
   * derives its policy from it and the harness's `guards`, with the pool's
   * terminal. Give this or `policy`, never both.
   */
  budget?: Budget;
  /** The harness's overrides of declared gates ({@link GuardOverrides}), on the
   *  policy the budget derives. Not with `policy`, which carries its own. */
  guards?: GuardOverrides;
  /** Accept prose as an agent's result when it makes no tool call (a passthrough
   *  answer, a settling pass). On the policy the budget derives; not with `policy`. */
  acceptFreeText?: boolean;
  /** The harness's part of the tool lifecycle, as data ({@link ToolLifecycleHooks}): walked after the
   *  called tool's own hooks and before the framework's defaults — a floor on the return, a follow-up.
   *  On the policy the budget derives; not with `policy`. */
  hooks?: readonly ToolLifecycleHooks[];
  /**
   * How many agents the pool seats at once. Spawns beyond it wait, in request
   * order, and are admitted as seats free — every topology runs in waves under
   * it. Unbounded by default: the pool seats what the context and its
   * sequences can hold.
   */
  capacity?: number;
  /** Max concurrent fan-out tool executions across the pool. Fan-out tools
   *  ({@link Tool.fanout}) run off the loop fiber; this FIFO-gates how many
   *  execute at once. Inline tools are unaffected — the loop fiber already
   *  serializes them. @default 8 */
  maxConcurrentTools?: number;
  /** Tool name that signals agent completion. When the model calls this tool,
   *  the result is extracted from its arguments and the agent is marked done.
   *  The tool's execute() code-path is not reached — the framework intercepts
   *  the call at the policy layer and treats it as the agent's return. If
   *  omitted, agents complete only via stop token, free-text return, or
   *  hard-cut. */
  terminalToolName?: string;
  /** Record the pool's per-token trace: every sampled token (`agent:token`), each grammar binding
   *  (`agent:grammar`), and per-token entropy/surprisal on `agent:produce`; also populates
   *  {@link AgentResult.trace}. @default the {@link PoolDefaults} context's, else false */
  trace?: boolean;
  /** Prune agent branches immediately when they voluntarily return via the
   *  terminal tool. Frees KV for remaining agents mid-pool. Only agents
   *  that voluntarily returned are pruned — hard-cut agents keep their
   *  branches for recovery extraction. @default the {@link PoolDefaults} context's, else false */
  pruneOnReturn?: boolean;
  /** A policy of your own, in place of the one a `budget` derives: recovery,
   *  time limits, explore/exploit threshold and tool guards via
   *  {@link DefaultAgentPolicyOpts}. @default the policy an empty budget row derives */
  policy?: AgentPolicy;
  /**
   * Whether the chat template delimits `<think>` blocks for this pool's
   * agents. Captured once at pool creation, stored on each agent's
   * `fmt.enableThinking`, and threaded through every `buildToolResultDelta`
   * call so the parser's `generation_prompt` stays consistent with the
   * actual KV state. Setting `true` gives the template's generation prompt
   * the `<think>\n` prefix that thinking-capable models (Qwen3 family)
   * expect — thoughts are correctly delimited and `parseChatOutput`
   * extracts them into `reasoning_content`. Setting `false` omits think
   * tokens; if the model emits them anyway (as Qwen3.5 does) they leak
   * into visible content — so leave this `true` (the default) for thinking
   * models, and only set `false` for non-thinking `-Instruct` models or
   * deliberate agent-side suppression (shared spine, session trunk, reranker).
   * @default the {@link PoolDefaults} context's, else true
   */
  enableThinking?: boolean;
  /** Entailment scorer for semantic coherence across recursive depths.
   *  Passed to every tool via {@link ToolContext.scorer}. */
  scorer?: EntailmentScorer;
  /**
   * Assets available to the run from the start — roots the host stages the
   * pool with. Zero KV: the pool never materializes them. Every tool call
   * reads them, plus whatever the run admits, as {@link ToolContext.attachments}.
   */
  attachments?: readonly Attachment[];
  /**
   * Eager GBNF grammar applied to every spawned agent's generating branch —
   * constrains generation from the first sampled token (no trigger). Used for
   * schema-constrained single-shot agents (e.g. the planner via
   * {@link useAgent} with a `schema`). Applied at the same point as lazy tool
   * grammar — in `applyLazyGrammar`, AFTER the suffix prefill — so it
   * constrains generated tokens only, never the prompt. Unlike a lazy grammar
   * (gated on tool triggers), this is unconditional; agents with tool grammars
   * use the lazy path instead. @default undefined (unconstrained)
   */
  eagerGrammar?: string;
}

/**
 * Result for a single completed agent
 *
 * @category Agents
 */
export type AgentExitReason =
  | 'pressure_critical'
  | 'policy_exit'
  | 'pressure_softcut'
  | 'maxTurns'
  | 'terminal_cap';

export interface AgentResult {
  /** Stable agent identifier (branch handle at creation time) */
  agentId: number;
  /** Parent branch handle — shared root for top-level agents, parent agentId for sub-agents */
  parentAgentId: number;
  /** The agent's branch — still alive when returned from {@link useAgentPool} */
  branch: Branch;
  /** The Agent class instance — carries full state (tool history, format config, lineage) */
  agent: import('./Agent').Agent;
  /** Agent's result (from terminal tool or final output), or null */
  result: string | null;
  /** Number of tool calls the agent made */
  /**
   * Why the agent stopped, when it did not stop of its own accord —
   * `undefined` for a normal completion. A `result` produced under
   * `pressure_critical` is a forced recovery report written to a capped
   * budget, not a considered one, and callers that care should say so.
   */
  exitReason?: AgentExitReason;
  toolCallCount: number;
  /** Total tokens generated by this agent */
  tokenCount: number;
  /** Model-level perplexity at completion (exp of mean NLL from raw logits) */
  ppl: number;
  /** Sampling-level perplexity at completion (from filtered distribution) */
  samplingPpl: number;
  /** Per-token trace data (present only when {@link AgentPoolOptions.trace} is true) */
  trace?: TraceToken[];
  /** Results collected from recursive tool results (inner sub-agent findings) */
  nestedResults: readonly string[];
}

/**
 * One spawn's final outcome: the agent that finally carried it (a heal's
 * replacement, when there was one), what it returned, and how it ended. A
 * spawn the pool could not seat has no agent and names the refusal.
 *
 * @category Agents
 */
export interface SpawnOutcome {
  /** The application's label, when the spawn carried one. */
  key?: string;
  /** The final agent's id; `null` for a refused spawn. */
  agentId: number | null;
  /** The final agent's result, or `null`. */
  result: string | null;
  exitReason?: AgentExitReason;
  /** Why it ended without a result on its own terms. Before any agent: a refusal by name
   *  (`no_sequence`, `pressure_init`), `spawn_error` (a throw on its way to a seat that was not a
   *  refusal; the run fails with that error) or `withdrawn` (the pool closed, or a sibling's throw
   *  ended its batch, before it was seated). With an agent: the agent's terminal failure. `null` otherwise. */
  failed: string | null;
}

/**
 * Aggregate result from a completed agent pool run
 *
 * Returned by {@link useAgentPool}. Contains
 * per-agent results plus aggregate statistics for display and telemetry.
 *
 * @category Agents
 */
export interface AgentPoolResult {
  /** What ended the pool before its own close — a decode beyond the ladder, an orchestrator that threw — or `null`
   *  when it closed on its own. A pool that failed still carries every outcome it had; no `pool:close` is recorded. */
  failure: Error | null;
  /** One outcome per spawn, in spawn order, across heals — the logical roster. */
  outcomes: SpawnOutcome[];
  /** The outcome of the spawn that carried `key`, if any. */
  byKey(key: string): SpawnOutcome | undefined;
  /** Per-agent results in roster order — the physical roster, a heal's replacement beside its original. */
  agents: AgentResult[];
  /** Sum of all agent token counts */
  totalTokens: number;
  /** Sum of all agent tool calls */
  totalToolCalls: number;
  /** Number of batched commit steps in the tick loop */
  steps: number;
  /** Internal performance counters for telemetry */
  counters: {
    /** Number of batch prefill calls for tool result injection */
    warmPrefillCalls: number;
    /** Total branches across all warm prefill batches */
    warmPrefillBranches: number;
  };
}


// ── Runtime events ─────────────────────────────────────────────

/**
 * Events emitted by the runtime during agent pool execution
 *
 * Subscribe to these via the `events` channel from {@link initAgents}.
 * Harnesses can extend this union with phase-level events for display.
 *
 * @category Agents
 */
export type AgentEvent =
  /** `after`: agent ids whose completion gated this spawn (DAG dependency
   *  edges, resolved by the orchestrator — never inferred). Absent outside
   *  DAG pools. */
  | { type: 'agent:spawn'; agentId: number; parentAgentId: number; after?: number[]; key?: string }
  | { type: 'agent:produce'; agentId: number; text: string; tokenCount: number; entropy?: number; surprisal?: number }
  | { type: 'agent:tool_call'; agentId: number; tool: string; args: string }
  | { type: 'agent:tool_result'; agentId: number; tool: string; result: string; contextAvailablePercent?: number }
  | { type: 'agent:tool_progress'; agentId: number; tool: string; filled: number; total: number }
  | { type: 'agent:tool_retry'; agentId: number; tool: string; retryAfterMs: number; attempt: number }
  /** A prefill reached the agent's branch — a tool result, a recovery
   *  prompt or a probe — with the roots it admitted (`attachments`, present
   *  when the result carried any). Admission is a run-record fact the host
   *  books and shows, so it rides the bus like every other one; the trace's
   *  `branch:prefill` is the same moment written for replay. */
  | { type: 'agent:prefilled'; agentId: number; cells: number; role: Outcome | 'probe'; attachments?: readonly Attachment[] }
  | { type: 'agent:return'; agentId: number; result: string }
  | { type: 'agent:recovered'; agentId: number; result: string }
  | { type: 'agent:failed'; agentId: number; reason: string }
  /** The span ended. `reason` is the drop that ended it, so a view can say why where the text is
   *  (out of room, out of time, closed early); absent when the agent returned on its own. */
  | { type: 'agent:done'; agentId: number; reason?: Extract<TraceEvent, { type: 'pool:agentDrop' }>['reason'] }
  | { type: 'agent:tick'; cellsUsed: number; nCtx: number }
  /** The run held at a tick boundary (the {@link Pause} signal). Nothing
   *  decodes until `run:resumed`; branches stay resident. */
  | { type: 'run:paused' }
  /** The hold released. `pausedMs` = the span excluded from run time. */
  | { type: 'run:resumed'; pausedMs: number }
  /** Wind-down began (the {@link WindDown} signal fired): the orchestrator
   *  is halted and agents drain to recovery reports. Parked tool retries are
   *  abandoned rather than waited out — the drain reports with what agents
   *  HAVE. A UI's cue to show the run as finishing. */
  | { type: 'run:windingDown' }
  /** Dev-gated trace mirror: a trace event carried onto the bus, attributed.
   *  Emitted at the WRITER boundary — rig's `useTraceWriter`, when a dev
   *  boot hands it the bus — so a live consumer sees exactly what the file
   *  sees: every write, session-level `warmDelta` included. `agentId` and
   *  `callId` are read off the event's own attribution fields (stamped by
   *  the pool's dispatch tee); `-1` marks a write no agent owns. Production
   *  streams never carry it: the mirror exists only on dev boots. */
  | { type: 'agent:trace'; agentId: number; callId?: string; event: TraceEvent };

/** The `agent:trace` bus envelope — what the writer-boundary mirror sends. */
export type AgentTraceEvent = Extract<AgentEvent, { type: 'agent:trace' }>;
