import type { Agent } from './Agent';
import type { ToolLifecycleHooks } from './Tool';
import { ContextPressure } from './pressure';
import type { ParsedToolCall } from '@lloyal-labs/sdk';
import type { AgentTaskSpec, PressureThresholds } from './types';
import { retryUpTo } from './hooks';
import { extractTerminalResult } from './capture';

// Recovery-phase accounting constants. These size the reserve a recovery turn
// needs out of the hard limit: the recovery prompt's own cost, plus room for
// the decoder's batch workspace. Used to compute the budget communicated to
// the model in its recovery prompt.
export const RECOVERY_PROMPT_OVERHEAD = 150;
/** The decode workspace: the floor on {@link ContextPressure}, by its one name. */
export const BATCH_BUFFER = ContextPressure.ASSUMED_N_BATCH;


/**
 * Convert a token budget to a conservative word count for the model-facing
 * prompt. Tokens are tokenizer-specific; words are universal and better
 * reflected in training data. Applies a 0.7 words/token ratio (vs the
 * typical ~0.75) to under-advertise the budget, rounds down to the nearest
 * 10, and floors at 10 so the model always has a non-zero target.
 *
 * Capped at 1200: these advisories shape PRESSURE reports (wrap-up nudges,
 * recovery extraction), where a huge headroom figure reads as an invitation
 * to fill it — models pad and repeat toward the number they're given. The
 * exact figure still shows whenever headroom is genuinely below the cap.
 */
export function tokenBudgetAsWords(budgetTokens: number): number {
  return Math.min(1200, Math.max(10, Math.floor(budgetTokens * 0.7 / 10) * 10));
}

// ── Action types ────────────────────────────────────────────

/**
 * Why the agent entered idle status.
 * @category Agents
 */
export type IdleReason =
  | 'pressure_softcut'
  | 'max_turns'
  | 'free_text_stop';

/**
 * Action returned by policy.onProduced — tells the pool what to do.
 * @category Agents
 */
export type ProduceAction =
  | { type: 'tool_call'; tc: ParsedToolCall }
  /** The terminal call ended the turn. `result` is the policy's capture, through the one
   *  extractor; `call` is the call itself, which the tool that ends the turn reads at `onReturn`. */
  | { type: 'return'; result: string; call?: ParsedToolCall }
  /** Replace the call with `message`, which the model reads in the result's place. */
  | { type: 'nudge'; message: string }
  | { type: 'idle'; reason: IdleReason }
  | { type: 'free_text_return'; content: string };

/**
 * A prompt as the model is given it: the system prompt and the user turn — the
 * pair every spawn carries ({@link AgentTaskSpec}), so a rendered prompt spreads
 * into a spawn spec and is never re-keyed.
 * @category Agents
 */
export type PromptText = Pick<AgentTaskSpec, 'systemPrompt' | 'content'>;

/**
 * A prompt as a function of what it is told. The framework never renders an
 * app's prompt: it hands over what it alone knows (a reaped agent's word
 * budget) and takes back the text. Where the words come from — a template
 * file, a literal — is the app's, and no framework word is in them.
 * @category Agents
 */
export type PromptOf<I> = (input: I) => PromptText;

/**
 * What the app's {@link DefaultAgentPolicyOpts.nudge} is called with: why the
 * agent must wind its work up, the tool that ends its turn, and the room its
 * last call has. The framework hands these over and writes no sentence of its own.
 * @category Agents
 */
export interface NudgeInput {
  /** `result`: a tool result will not fit the remaining context; the rest are the budget's limits. */
  reason: 'result' | 'time' | 'turns' | 'context';
  /** The tool whose call ends the turn. */
  terminal: string;
  /** The words the agent may still write (see {@link tokenBudgetAsWords}). */
  words: number;
}

/**
 * Action returned by policy.onRecovery — what to do with an agent
 * that was killed without reporting.
 * @category Agents
 */
export type RecoveryAction =
  | { type: 'extract'; prompt: PromptText }
  | { type: 'skip' };

// ── The harness's part of the tool lifecycle: data ─────────

/**
 * Whose attended calls a gate counts: the agent's own lineage (itself and, by
 * the fork, its ancestors) or the whole pool cohort.
 *
 * @category Agents
 */
export type GuardScope = 'lineage' | 'cohort';

/**
 * A harness's overrides of declared gates, by gate name: `false` skips the
 * gate, `{ scope }` re-scopes it. JSON-shaped, so it lives in harness config
 * and rides into the policy as a value. The framework's own gates are never
 * subject to it.
 *
 * @category Agents
 */
export type GuardOverrides = Readonly<Record<string, false | { scope: GuardScope }>>;

/**
 * The one runtime check of a {@link GuardOverrides} value, for the config rung
 * that reads it from YAML or JSON.
 *
 * @category Agents
 */
export function isGuardOverrides(v: unknown): v is GuardOverrides {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  return Object.values(v as Record<string, unknown>).every((o) =>
    o === false ||
    (typeof o === 'object' && o !== null && !Array.isArray(o) &&
      ((o as { scope?: unknown }).scope === 'lineage' || (o as { scope?: unknown }).scope === 'cohort')),
  );
}

// ── Policy interface ────────────────────────────────────────

/**
 * Agent lifecycle policy — the harness's per-agent decisions: what a
 * finished turn becomes, when an agent exits, how a reaped agent recovers,
 * the pressure thresholds, and its part of the tool lifecycle (as data).
 *
 * The pool consults the policy about ONE agent at a time, given a pressure
 * value; it never sees the cohort. Gates are not the policy's to run: the
 * pool runs every gate — the framework's, the called tool's, the policy's —
 * before `onProduced` is asked, so a refused call never reaches it.
 *
 * @category Agents
 */
export interface AgentPolicy {
  /**
   * PRODUCE phase: agent hit stop token — what should happen?
   *
   * Called after parseChatOutput extracts content and/or tool calls, and after
   * the gates admitted the call (if any). Policy decides based on: parsed
   * output, pressure, agent history, terminal tool config, grammar constraints.
   */
  onProduced(
    agent: Agent,
    parsed: { content: string | null; toolCalls: ParsedToolCall[] },
    pressure: ContextPressure,
    config: PolicyConfig,
  ): ProduceAction;

  /**
   * DISPATCH phase: should this tool call explore or exploit?
   *
   * When true (explore), content-boundary tools use agent-local scoring only.
   * When false (exploit), admission also scores against the original question and ranks by min().
   * Non-monotonic — flips with live pressure. Separate from lifecycle.
   * Optional — defaults to true (explore) when absent.
   */
  shouldExplore?(agent: Agent, pressure: ContextPressure): boolean;

  /**
   * PRODUCE phase (pre-produceSync): should this agent be killed immediately?
   *
   * Called before the agent generates any tokens. Returns true to kill —
   * no nudge possible here (there's no tool call to attach a message to).
   * The branch stays alive for recovery via {@link onRecovery}.
   *
   * Signatures are narrow by design: `(agent, pressure)`. The policy is a
   * class — time, cost, or other signals live on `this` (e.g. `_startTime`).
   * The pool passes what it owns; the policy combines with its own state.
   *
   * Optional — defaults to `pressure.critical` when absent.
   */
  shouldExit?(agent: Agent, pressure: ContextPressure): boolean;

  /**
   * PRODUCE phase (after the sample, before its commit): has a speculative
   * agent reached the end of a stretch of work its orchestrator should keep
   * before it writes on?
   *
   * Asked about each token a speculative agent samples, with that token's
   * text; `agent.rawOutput` is its turn so far. Return true and the token is
   * left unwritten: the agent is not stepped again until its orchestrator
   * keeps the work (`PoolContext.keep`), and then samples afresh, so what is
   * kept ends exactly where the policy said. Not asked while the agent has
   * written nothing since it was last kept, during a recovery report, or once
   * the orchestrator is done, when nobody is left to keep anything.
   *
   * Optional — absent, a speculative agent never waits, and its orchestrator
   * keeps what the agent has written whenever it chooses.
   */
  shouldWait?(agent: Agent, text: string): boolean;

  /**
   * Pressure thresholds for `ContextPressure`. The pool reads this once at
   * setup. Optional — defaults to ContextPressure.DEFAULT_SOFT_LIMIT /
   * DEFAULT_HARD_LIMIT.
   */
  readonly pressureThresholds?: PressureThresholds;

  /**
   * The harness's contribution to the tool lifecycle, as data: values of the
   * one contract every tool declares its own in ({@link ToolLifecycleHooks}).
   * At each position the pool walks the called tool's hooks, then these in
   * order, then the framework's defaults; the first concrete decision wins.
   * Optional — a policy with no opinion about tool calls contributes nothing,
   * and still gets authorization and every tool's own gates.
   */
  readonly hooks?: readonly ToolLifecycleHooks[];

  /**
   * The harness's overrides of declared gates, by name ({@link GuardOverrides}).
   * Applied to the tool's gates and to this policy's; never to the framework's.
   * Optional.
   */
  readonly guardOverrides?: GuardOverrides;

  /**
   * Reset per-tick state (e.g. trailing stop flags).
   * Called by the pool at the start of each tick iteration.
   * Optional — only needed if the policy tracks per-tick state.
   */
  resetTick?(): void;

  /**
   * Bind the pool's run clock — wall time minus paused spans. Called once at
   * pool boot when the pool has a {@link Pause} signal, so time budgets
   * measure the RUN's effort, never a pause. Optional — a policy without
   * time knobs can ignore it; absent binding, time reads `performance.now`.
   */
  bindClock?(clock: () => number): void;

  /**
   * Bind the pool's terminal tool — the one place its identity is decided.
   * Called once at pool boot; a policy that protects an agent mid-report from
   * the exit reads it here rather than being told a second time in its options.
   */
  bindTerminal?(name: string | undefined): void;

  /**
   * Recovery: should we force a report from this reaped agent (no result)?
   *
   * Called when an agent is reaped without a voluntary result. Return
   * `extract` with a recovery prompt to inject as an in-loop forced
   * terminal-tool turn; return `skip` to prune. The pool forces the native
   * terminal-tool grammar (built from the designated terminal tool's schema
   * via `formatChat`, `toolChoice:'auto'`) and extracts the result via
   * `parseChatOutput` → `toolCalls` → the terminal tool's argument — generic
   * over the designated terminal (`report`/`submit`/…), not a hand-emitted
   * `{result}` JSON. The prompt is your recovery instruction; the grammar
   * (not the prompt) shapes the output.
   *
   * Optional — defaults to skip when absent.
   *
   * `budgetTokens` (optional) overrides the pressure-derived report budget —
   * the in-loop (parallel / wind-down) recovery passes the per-recovery budget `b`
   * so the prompt's advisory word count matches the pool's token-stop. Absent →
   * the budget is derived from `pressure.remaining` (the staggered / full-headroom
   * per-agent path).
   */
  onRecovery?(agent: Agent, pressure: ContextPressure, budgetTokens?: number): RecoveryAction;

  /**
   * Recovery reap shape.
   * `'staggered'` (default) — recover one agent at a time (serial recovery),
   * pruning each before the next so every report gets the full freed headroom
   * (uncapped, lossless; the high-effort path).
   * `'parallel'` — recover killed-without-result agents IN-LOOP: the recovery turn
   * is bin-packed into the tick loop alongside live siblings, capped at a per-recovery
   * budget `b` (the prompt's word advisory + the pool's token-stop), and only as many
   * reports are admitted as fit `(prompt + b)` in the current headroom — the rest wait
   * for the next tick, once the admitted ones are pruned. Wind-down always uses this
   * shape regardless of the setting. Absent → `'staggered'`.
   */
  recoveryShape?: 'staggered' | 'parallel';

  /**
   * Explicit token cap, enforced in two places:
   * - a cohort recovery turn (`'parallel'`, and wind-down in either shape) —
   *   rendered into the recovery prompt as a word advisory AND enforced by the
   *   pool's token-stop;
   * - a voluntary terminal report, in EITHER shape — the in-flight call is cut
   *   and salvaged once it has run this many tokens.
   *
   * Serial (`'staggered'`) forced recovery has no configured cap: it ends at its
   * stop token or when the room above the floor is gone.
   *
   * Absent → adaptive for cohort turns (a fair share of the room above the
   * floor across the agents that will still hold context, clamped to a
   * [min, max]) and NO cap for a voluntary report, which runs to its stop
   * token or the hard line. A harness that sets a number should tell the
   * model the same number in its report instructions.
   */
  readonly recoveryBudget?: number;
}

/**
 * Pool-level facts handed to `onProduced`: the turn cap and the terminal tool (if any).
 * @category Agents
 */
export interface PolicyConfig {
  maxTurns: number;
  terminalToolName?: string;
}

// ── A budget row ────────────────────────────────────────────

/**
 * Every number one agent's turn obeys, as one row of data: the turn cap, the
 * context and time reserves, how a reaped agent recovers, when retrieval
 * tightens. A harness keeps its rows in one table and hands one to a pool
 * (`agentPool({ budget })`) or a single agent (`useAgent({ budget })`); the
 * framework derives the policy ({@link policyFromBudget}). Every field is
 * optional: the framework's defaults stand where a row is silent, and a row
 * may carry numbers of the harness's own beside these.
 *
 * @category Agents
 */
export interface Budget {
  /** Tool-use turns before the hard cut. @default 100 */
  maxTurns?: number;
  /** Context reserve, in tokens remaining: `softLimit` nudges, `hardLimit` kills.
   *  See {@link DefaultAgentPolicyOpts.budget} for the coupling with recovery. */
  context?: { softLimit?: number; hardLimit?: number };
  /** Wall time since the agent started, in ms: `softLimit` nudges, `hardLimit` kills. */
  time?: { softLimit?: number; hardLimit?: number };
  /** What an agent is told when it must wind up — see {@link DefaultAgentPolicyOpts.nudge}. Absent: it is not told. */
  nudge?: DefaultAgentPolicyOpts['nudge'];
  /** Recovery for an agent reaped without reporting: what it is told, and the
   *  floors below which it is not worth asking. Absent: a reaped agent is pruned. */
  recovery?: DefaultAgentPolicyOpts['recovery'];
  /** How a cohort recovers — see {@link AgentPolicy.recoveryShape}. @default 'staggered' */
  recoveryShape?: 'staggered' | 'parallel';
  /** The recovery report's token cap — see {@link AgentPolicy.recoveryBudget}. */
  recoveryBudget?: number;
  /** When retrieval tightens from explore to exploit — see {@link DefaultAgentPolicyOpts.shouldExplore}. */
  shouldExplore?: DefaultAgentPolicyOpts['shouldExplore'];
  /** Retries of a transient tool failure before the call fails. @default 1 */
  maxToolRetries?: number;
}

/**
 * The policy a budget row derives: the row's numbers on the default policy,
 * with the pool's terminal (so an agent mid-report is protected from the exit
 * the way a harness used to restate), the harness's guard overrides and its
 * tool-lifecycle contributions. The one place a row becomes a policy;
 * `maxTurns` is the pool's and is not read here.
 *
 * @category Agents
 */
export function policyFromBudget(
  budget: Budget,
  pool: { terminalToolName?: string; guardOverrides?: GuardOverrides; acceptFreeText?: boolean; hooks?: readonly ToolLifecycleHooks[] },
): DefaultAgentPolicy {
  return new DefaultAgentPolicy(budgetPolicyOpts(budget, pool));
}

/**
 * The row's numbers as the default policy's options — the one mapping, so a
 * policy that extends the default (a probe with a firm turn cap) derives from
 * a row the same way {@link policyFromBudget} does.
 *
 * @category Agents
 */
export function budgetPolicyOpts(
  budget: Budget,
  pool: { terminalToolName?: string; guardOverrides?: GuardOverrides; acceptFreeText?: boolean; hooks?: readonly ToolLifecycleHooks[] },
): DefaultAgentPolicyOpts {
  return {
    acceptFreeText: pool.acceptFreeText,
    hooks: pool.hooks,
    budget: { context: budget.context, time: budget.time },
    nudge: budget.nudge,
    recovery: budget.recovery,
    recoveryShape: budget.recoveryShape,
    recoveryBudget: budget.recoveryBudget,
    shouldExplore: budget.shouldExplore,
    maxToolRetries: budget.maxToolRetries,
    terminalToolName: pool.terminalToolName,
    guardOverrides: pool.guardOverrides,
  };
}

// ── Default policy ──────────────────────────────────────────

/**
 * Configuration for {@link DefaultAgentPolicy}.
 * @category Agents
 */
export interface DefaultAgentPolicyOpts {
  /**
   * Explore/exploit thresholds — both axes checked independently.
   * Either falling below its threshold flips the policy into exploit mode
   * (rerank tool results against the original query via the entailment
   * scorer). Explore mode preserves the agent's local-query ordering.
   */
  shouldExplore?: {
    /** Minimum fraction of context capacity (0–1) that must remain free for
     *  explore mode. Checks `pressure.percentAvailable / 100`. Below this
     *  fraction, exploit mode kicks in. @default 0.4 */
    context?: number;
    /** Maximum fraction of the time soft limit (0–1) that can be consumed
     *  before exploit mode kicks in. When `elapsed / timeSoftLimit >= time`,
     *  `shouldExplore` returns false regardless of context headroom. Only
     *  applies when `budget.time.softLimit` is set. @default 0.5 */
    time?: number;
  };
  /** What an agent is told when it must wind its work up — over a limit, or holding a result that will
   *  not fit — as a function of what the pool knows ({@link NudgeInput}). The app's words; the framework
   *  has none. Absent: no nudge is said — an agent over budget goes idle and a result that will not fit is
   *  dropped, and recovery, if the row has one, speaks. */
  nudge?: (input: NudgeInput) => string;
  /** Recovery extraction for agents killed without reporting.
   *  Policy decides per-agent via {@link AgentPolicy.onRecovery}. */
  recovery?: {
    /** What a reaped agent is told, given the one thing the policy knows: `budget`, the
     *  words its report may run to (see {@link tokenBudgetAsWords}). */
    prompt: PromptOf<{ budget: number }>;
    /** Skip extraction for agents with fewer tokens than this. @default 100 */
    minTokens?: number;
    /** Skip extraction for agents with fewer tool calls than this. @default 2 */
    minToolCalls?: number;
  };
  /** Recovery reap shape — see {@link AgentPolicy.recoveryShape}. @default 'staggered' */
  recoveryShape?: 'staggered' | 'parallel';
  /** See {@link AgentPolicy.recoveryBudget} — the one contract; the consumer
   *  sets it per Effort level. @default unset */
  recoveryBudget?: number;
  /** Budget thresholds. softLimit = nudge, hardLimit = kill.
   *  Same naming pattern for both resource types.
   *  time budget is global across nesting levels (ms since policy creation). */
  budget?: {
    /** Context budget (tokens remaining) for WORKING turns: softLimit = nudge line, hardLimit
     *  = kill line. Neither enters a recovery report's arithmetic: a report is sized, admitted
     *  and finished against `ContextPressure.room`, everything above the decode workspace, so
     *  the hard reserve is the report's to write into. `softLimit` is advisory (the wrap-up
     *  nudge and tool-result deferral, never a kill) and is reserved for downstream work on the
     *  same spine; `hardLimit` is where a working turn stops sampling. Raising either nudges or
     *  kills EARLIER and does not shorten a report. */
    context?: { softLimit?: number; hardLimit?: number };
    /** Wall-time budget (ms since policy creation). */
    time?: { softLimit?: number; hardLimit?: number };
  };
  /** Terminal tool name: agents mid-generation of this tool are protected from
   *  shouldExit — the hard limit is deferred until the tool call completes
   *  naturally or pressure forces a kill. The pool binds its own
   *  ({@link AgentPolicy.bindTerminal}); this stands only where no pool does. */
  terminalToolName?: string;
  /** Accept the agent's prose as its result with no tool calls — a passthrough
   *  answer, a settling pass. Without it, prose before any tool call is an idle
   *  stop, which keeps an agent with tools from answering without evidence. @default false */
  acceptFreeText?: boolean;
  /** How many times a transient tool failure is retried before the call fails
   *  with a directive result — this policy's `afterExecute` entry. @default 1 */
  maxToolRetries?: number;
  /** The harness's tool-lifecycle contributions — see {@link AgentPolicy.hooks}.
   *  Walked in order, before this policy's own opinions. */
  hooks?: readonly ToolLifecycleHooks[];
  /** The harness's gate overrides — see {@link AgentPolicy.guardOverrides}. */
  guardOverrides?: GuardOverrides;
}

/**
 * The default policy: routes a finished turn (no call → free text or idle;
 * the terminal tool → return; over budget → a report-now nudge, once per
 * tick; else dispatch), exits on critical pressure
 * or a time hard limit, recovers by extraction, and contributes one entry to
 * the tool lifecycle: its retry budget and its settle nudge.
 *
 * @category Agents
 */
export class DefaultAgentPolicy implements AgentPolicy {
  private _exploreContext: number;
  private _exploreTime: number;
  private _forceExploit = false;
  private _nudge: DefaultAgentPolicyOpts['nudge'] | null;
  private _recovery: DefaultAgentPolicyOpts['recovery'] | null;
  private _recoveryShape: 'staggered' | 'parallel';
  private _recoveryBudget: number | null;
  private _budget: DefaultAgentPolicyOpts['budget'] | null;
  private _terminalToolName: string | null;
  private _acceptFreeText: boolean;
  private _maxToolRetries: number;
  private _startTime: number;
  private _clock: () => number = () => performance.now();

  /**
   * The harness's hooks in order, then this policy's own opinions as one more
   * value of the same type: its retry budget (`maxToolRetries`) and its settle
   * nudge (report now, when the pool has a terminal and the agent has used a
   * tool). A harness entry therefore beats the class opinion, and the class
   * opinion beats the framework default.
   */
  readonly hooks: readonly ToolLifecycleHooks[];
  readonly guardOverrides: GuardOverrides | undefined;

  constructor(opts?: DefaultAgentPolicyOpts) {
    this._exploreContext = opts?.shouldExplore?.context ?? 0.4;
    this._exploreTime = opts?.shouldExplore?.time ?? 0.5;
    this._nudge = opts?.nudge ?? null;
    this._recovery = opts?.recovery ?? null;
    this._recoveryShape = opts?.recoveryShape ?? 'staggered';
    this._recoveryBudget = opts?.recoveryBudget ?? null;
    this._budget = opts?.budget ?? null;
    this._terminalToolName = opts?.terminalToolName ?? null;
    this._acceptFreeText = opts?.acceptFreeText ?? false;
    this._maxToolRetries = opts?.maxToolRetries ?? 1;
    this._startTime = performance.now();
    this.guardOverrides = opts?.guardOverrides;
    this.hooks = [...(opts?.hooks ?? []), this._ownHooks()];
  }

  /** This policy's opinions about a tool call's life, as data. */
  private _ownHooks(): ToolLifecycleHooks {
    return {
      afterExecute: retryUpTo(this._maxToolRetries),
      beforeAdmit: ({ agent, pressure, terminal }) => {
        // Nudge if the app has words for it — stateless, no escalation tracking.
        if (terminal && agent.toolCallCount > 0 && this._nudge) {
          const words = tokenBudgetAsWords(pressure.remaining - pressure.hardLimit);
          return { type: 'nudge', message: this._nudge({ reason: 'result', terminal, words }) };
        }
        // No terminal, or nothing to say: the agent cannot be told to wind up; drop it.
        return { type: 'drop' };
      },
    };
  }

  /**
   * Elapsed wall time for *this agent* (since its first idle→active transition),
   * falling back to the policy's own construction time when the agent hasn't
   * started yet (defensive — shouldn't normally happen).
   *
   * Per-agent timing means orchestrators that spawn agents sequentially (e.g.
   * `chain`) get the correct "how long has this task been running?" semantics
   * without the time budget leaking across iterations.
   */
  private _elapsed(agent?: Agent): number {
    const started = agent?.startedAt ?? this._startTime;
    return this._clock() - started;
  }

  /** Bind the pool's run clock (wall minus paused spans). `_startTime` was
   *  stamped pre-pool with the wall clock, when the two domains coincide —
   *  no rebasing needed; `agent.startedAt` stamps through the same clock. */
  bindClock(clock: () => number): void {
    this._clock = clock;
  }

  /** The pool's terminal, bound once at boot: the one place its identity is decided. */
  bindTerminal(name: string | undefined): void {
    this._terminalToolName = name ?? null;
  }

  /** Pressure thresholds for `ContextPressure`. The pool reads this once at setup. */
  get pressureThresholds(): PressureThresholds {
    return {
      softLimit: this._budget?.context?.softLimit
        ?? ContextPressure.DEFAULT_SOFT_LIMIT,
      hardLimit: this._budget?.context?.hardLimit
        ?? ContextPressure.DEFAULT_HARD_LIMIT,
    };
  }

  /** Recovery reap shape. The pool reads this to pick in-loop bin-packed recovery
   *  (`parallel`) vs one serial report at a time (`staggered`). */
  get recoveryShape(): 'staggered' | 'parallel' {
    return this._recoveryShape;
  }

  /** Explicit per-recovery token budget for in-loop recovery (undefined = adaptive,
   *  a headroom share across live agents). Rendered into the prompt + enforced by
   *  the pool's token-stop. */
  get recoveryBudget(): number | undefined {
    return this._recoveryBudget ?? undefined;
  }

  onProduced(
    agent: Agent,
    parsed: { content: string | null; toolCalls: ParsedToolCall[] },
    pressure: ContextPressure,
    config: PolicyConfig,
  ): ProduceAction {
    const tc = parsed.toolCalls[0];
    if (!tc) return this._handleNoToolCall(agent, parsed);
    if (this._isTerminalTool(tc, config)) return this._handleTerminalTool(tc);
    // Gates ran before this was called (the pool's applier, `hooks.ts`), so a
    // refused call never reaches the budget: its specific message beats a
    // generic "report now within N words" nudge (trace-1776819196054 agent 65539).
    if (this._isOverBudget(agent, tc, pressure, config)) return this._handleOverBudget(agent, tc, pressure, config);
    // Normal tool call
    return { type: 'tool_call', tc };
  }

  // ── onProduced decision predicates ─────────────────────

  private _handleNoToolCall(
    agent: Agent, parsed: { content: string | null },
  ): ProduceAction {
    if (parsed.content && (this._acceptFreeText || (!agent.result && agent.toolCallCount > 0))) {
      return { type: 'free_text_return', content: parsed.content };
    }
    return { type: 'idle', reason: 'free_text_stop' };
  }

  private _isTerminalTool(tc: ParsedToolCall, config: PolicyConfig): boolean {
    return !!(config.terminalToolName && tc.name === config.terminalToolName);
  }

  /** The terminal call is a return. Whether it may end the turn is decided at the return
   *  position (`onReturn`): the tool's own check, a harness's floor, the frame's bound —
   *  never a number here. The one extractor, shared with the applier's salvage and recovery paths. */
  private _handleTerminalTool(tc: ParsedToolCall): ProduceAction {
    return { type: 'return', result: extractTerminalResult(tc.arguments), call: tc };
  }

  private _isUnderPressure(agent: Agent, pressure: ContextPressure, config: PolicyConfig): boolean {
    const timeSoft = this._budget?.time?.softLimit;
    const timeNudge = timeSoft != null && this._elapsed(agent) >= timeSoft;
    return agent.turns >= config.maxTurns || pressure.headroom < 0 || timeNudge;
  }

  private _isOverBudget(agent: Agent, tc: ParsedToolCall, pressure: ContextPressure, config: PolicyConfig): boolean {
    const underPressure = this._isUnderPressure(agent, pressure, config);
    return underPressure && (!config.terminalToolName || tc.name !== config.terminalToolName);
  }

  private _handleOverBudget(
    agent: Agent, tc: ParsedToolCall, pressure: ContextPressure, config: PolicyConfig,
  ): ProduceAction {
    const timeSoft = this._budget?.time?.softLimit;
    const timeNudge = timeSoft != null && this._elapsed(agent) >= timeSoft;

    if (config.terminalToolName && agent.toolCallCount > 0 && !pressure.critical && this._nudge) {
      if (!this._nudgedThisTick) {
        this._nudgedThisTick = true;
        // Budget the model can emit before `pressure.critical` kills it.
        // Overshoot → kill → the recovery turn extracts from the hardLimit reserve.
        // Expressed in words (not tokens) because tokenizers vary across
        // models but words are universal. Under-advertised + rounded down
        // so the model has slack on the ceiling. The words are the app's.
        const words = tokenBudgetAsWords(pressure.remaining - pressure.hardLimit);
        const reason = timeNudge ? 'time' : agent.turns >= config.maxTurns ? 'turns' : 'context';
        return { type: 'nudge', message: this._nudge({ reason, terminal: config.terminalToolName, words }) };
      }
      return { type: 'tool_call', tc };
    }
    return { type: 'idle', reason: agent.turns >= config.maxTurns ? 'max_turns' : 'pressure_softcut' };
  }

  /**
   * UI-driven override. Harness calls this when the user wants agents
   * to wrap up. Overrides pressure-based logic immediately.
   */
  setExploitMode(force: boolean): void { this._forceExploit = force; }

  shouldExit(agent: Agent, pressure: ContextPressure): boolean {
    // Terminal-tool protection applies in the graceful zone only — once
    // `pressure.critical` fires, the agent must yield so the pool can
    // kill+recover before native OOM. Holding this protection through
    // critical territory was the DOJ runaway cause (trace-1776782401659).
    if (this._terminalToolName && agent.currentTool === this._terminalToolName && !pressure.critical) return false;

    if (!pressure.critical) {
      const timeHard = this._budget?.time?.hardLimit;
      if (timeHard != null && this._elapsed(agent) >= timeHard) return true;
      return false;
    }
    if (this._killedThisTick) return false;
    this._killedThisTick = true;
    return true;
  }

  shouldExplore(agent: Agent, pressure: ContextPressure): boolean {
    if (this._forceExploit) return false;
    const contextOk =
      pressure.percentAvailable / 100 > this._exploreContext;
    const timeSoftLimit = this._budget?.time?.softLimit;
    const timeOk =
      timeSoftLimit == null
        ? true
        : this._elapsed(agent) / timeSoftLimit < this._exploreTime;
    return contextOk && timeOk;
  }

  /**
   * Trailing stop: at most one agent nudged or killed per tick.
   * The sacrificed agent's findings are extracted and its context freed,
   * giving the remaining agents headroom to continue researching.
   * Both flags reset per tick via resetTick(), called by the pool.
   */
  private _killedThisTick = false;
  private _nudgedThisTick = false;

  resetTick(): void {
    this._killedThisTick = false;
    this._nudgedThisTick = false;
  }

  onRecovery(agent: Agent, pressure: ContextPressure, budgetTokensOverride?: number): RecoveryAction {
    if (!this._recovery) return { type: 'skip' };
    const minTokens = this._recovery.minTokens ?? 100;
    const minToolCalls = this._recovery.minToolCalls ?? 2;
    if (agent.tokenCount < minTokens || agent.toolCallCount < minToolCalls) {
      return { type: 'skip' };
    }
    // Budget recovery's generation can consume: the room above the floor minus
    // the recovery prompt's own cost. Expressed as words (not tokens) and
    // under-advertised so the model has slack — tokenizers vary across models
    // but words are universal. The one thing the app's prompt is given. In-loop
    // recovery overrides this with its per-recovery budget `b` (a share of the
    // room across live agents) so the advisory matches the pool's token-stop
    // (graceful self-conclusion, not a guillotine).
    const budgetTokens = budgetTokensOverride
      ?? Math.max(50, pressure.room - RECOVERY_PROMPT_OVERHEAD);
    const budget = tokenBudgetAsWords(budgetTokens);
    return { type: 'extract', prompt: this._recovery.prompt({ budget }) };
  }
}
