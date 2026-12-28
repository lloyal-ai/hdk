import { resource, ensure, call, scoped } from 'effection';
import type { Operation } from 'effection';
import { prefillBranch } from './execute';
import { Branch } from '@lloyal-labs/sdk';
import type { Session, SessionContext } from '@lloyal-labs/sdk';
import { Agent } from './Agent';
import { Ctx, Events, Trace } from './context';
import { useAgentPool } from './agent-pool';
import { createToolkit } from './toolkit';
import { useTraceScope } from './trace-scope';
import { parallel } from './orchestrators';
import { SpawnRefused } from './refusals';
import type { Tool, ToolLifecycleHooks } from './Tool';
import type { EagerGrammarBinding } from './types';
import type { AgentPolicy, Budget, GuardOverrides } from './AgentPolicy';
import type { JsonSchema, SamplingParams, AgentEvent } from './types';

/**
 * Options for {@link useAgent} and {@link agent}.
 *
 * @category Agents
 */
export interface UseAgentOpts {
  /** System prompt defining the agent's role and behavior. */
  systemPrompt: string;
  /** User message content — the agent's task. */
  content: string;
  /** Tools available to the agent. Optional — pool degenerates cleanly without tools. */
  tools?: readonly Tool[];
  /**
   * The tool that ends the agent's turn (e.g. `reportTool`), by reference.
   * Merged into the tool set so its schema reaches the model; the pool
   * intercepts its call to extract the result. Omit to end on
   * free-text/stop.
   */
  terminal?: Tool;
  /** Max tool-use turns before hard cut. Wins over the row's. @default the row's, else 100 */
  maxTurns?: number;
  /** Every number the agent's turn obeys, as one row ({@link Budget}); the policy is derived from it. Give this or `policy`. */
  budget?: Budget;
  /** The harness's overrides of declared gates ({@link GuardOverrides}), on the policy the budget derives. */
  guards?: GuardOverrides;
  /** Accept the agent's prose as its result when it makes no tool call — a passthrough answer, a settling pass. On the policy the budget derives; not with `policy`. */
  acceptFreeText?: boolean;
  /** The harness's part of the tool lifecycle, as data ({@link ToolLifecycleHooks}): walked after the
   *  called tool's own hooks and before the framework's defaults — a floor on the return, a follow-up.
   *  On the policy the budget derives; not with `policy`. */
  hooks?: readonly ToolLifecycleHooks[];
  /** JSON Schema for eager grammar constraint (deferred: Zod support). */
  schema?: JsonSchema;
  /**
   * Chat-template thinking control, forwarded to the pool and on through
   * `formatChatSync` → liblloyal `chat_in`. `true` emits the `<think>\n`
   * generation prompt for thinking models (Qwen3-family); `false` omits it.
   * Omit to inherit the pool default (currently `true`).
   *
   * Set `false` for grammar-constrained / structured-output single agents
   * (e.g. a JSON-`schema` planner or judge): a think block competes with the
   * forced structure and — over a warm conversational trunk — makes the model
   * re-reason from scratch instead of attending to the prior turns.
   */
  enableThinking?: boolean;
  /** Sampling parameters. */
  params?: SamplingParams;
  /** Explicit parent branch for warm path (Continuous Context). */
  parent?: Branch;
  /** Session for warm path via trunk. */
  session?: Session;
  /** A policy of your own, in place of the one the budget derives. Never with `budget` or `guards`. */
  policy?: AgentPolicy;
  /** Record the pool's per-token trace: every sampled token (`agent:token`), each grammar binding
   *  (`agent:grammar`), and per-token entropy/surprisal on `agent:produce`.
   *  @default the {@link PoolDefaults} context's, else false */
  trace?: boolean;
}

/**
 * Single-agent resource — delegates to {@link useAgentPool} N=1.
 *
 * One path. No conditional. Tools optional — `useAgentPool` with no tools
 * degenerates cleanly (tick loop: produce → commit → stop, no dispatch).
 *
 * Provides a completed Agent with branches alive. The resource keeps the
 * root and agent branch alive until the caller's scope exits — caller can
 * fork from the Agent's branch for verification or follow-up.
 *
 * Root managed via `ensure()` (not `withSpine`) because the resource
 * lifetime requires the root alive until the caller's scope exits.
 *
 * Events stream passively to the broadcast Channel during the inline drain.
 *
 * @param opts - Agent configuration
 * @returns Agent with result populated, branches alive
 * @throws {@link SpawnRefused} when its agent cannot be seated (`pressure_init`: no room; `no_sequence`): nothing
 *   was forked. Any other failure the pool recorded is thrown as it is.
 *
 * @example Single agent with tools
 * ```typescript
 * const agent = yield* useAgent({
 *   systemPrompt: "You answer from what your tools return.",
 *   content: "Find information about X",
 *   tools: [searchTool],
 *   terminal: reportTool,
 * });
 * // agent.result — findings
 * // agent.branch — alive, can fork from
 * ```
 *
 * @category Agents
 */
export function useAgent(opts: UseAgentOpts): Operation<Agent> {
  return resource(function*(provide) {
    const ctx: SessionContext = yield* Ctx.expect();
    const broadcast = yield* Events.expect();
    const tw = yield* Trace.expect();
    const toolkit = createToolkit(opts.tools ?? [], opts.terminal);
    const warmParent = opts.parent ?? opts.session?.trunk ?? undefined;

    const scopeId = yield* useTraceScope(tw, null, 'useAgent', {
      hasTools: toolkit.tools.length > 0,
      hasParent: !!warmParent,
    });

    // Create root — ensure() for resource lifetime (not withSpine's try/finally).
    // The root carries no chat context; the agent's suffix (formatted fresh in
    // setupAgent) is the agent's full chat. Warm path prefills a turn separator
    // so the suffix lands on a clean turn boundary.
    const root = warmParent
      ? warmParent.forkSync()
      : Branch.create(ctx, 0, opts.params ?? { temperature: 0.5 });
    yield* ensure(() => { if (!root.disposed) root.pruneSubtreeSync(); });

    const prefillTokens = warmParent ? ctx.getTurnSeparator() : [];
    if (prefillTokens.length > 0) {
      yield* prefillBranch(root, prefillTokens);
    }

    // Eager grammar from schema. Compile here, but apply it on the GENERATING
    // branch via the pool (eagerGrammar below), not on root — setting it on
    // root and relying on fork-inheritance didn't survive to the branch that
    // decodes, so the agent free-ran (e.g. the planner emitting ```json fences
    // / dropping required fields). The pool sets it in applyLazyGrammar, after
    // the suffix prefill, the same seam tool grammar uses.
    let eagerGrammar: EagerGrammarBinding | undefined;
    if (opts.schema) {
      eagerGrammar = { grammar: yield* call(() => ctx.jsonSchemaToGrammar(JSON.stringify(opts.schema))) };
    }

    // Delegate to useAgentPool N=1 via a trivial parallel orchestrator
    const hasTools = toolkit.tools.length > 0;
    const sub = yield* useAgentPool({
      spine: root,
      orchestrate: parallel([{ content: opts.content, systemPrompt: opts.systemPrompt }]),
      toolsJson: hasTools ? toolkit.toolsJson : '',
      tools: toolkit.toolMap,
      terminalToolName: toolkit.terminalName,
      maxTurns: opts.maxTurns,
      policy: opts.policy,
      budget: opts.budget,
      guards: opts.guards,
      acceptFreeText: opts.acceptFreeText,
      hooks: opts.hooks,
      trace: opts.trace,
      eagerGrammar,
      enableThinking: opts.enableThinking,
      // The resource's contract: the agent's branch is alive for the caller to
      // fork from, whatever `PoolDefaults` says about pools.
      pruneOnReturn: false,
    });

    // Drain Subscription inline — forward to broadcast
    let next = yield* sub.next();
    while (!next.done) {
      yield* broadcast.send(next.value as AgentEvent);
      next = yield* sub.next();
    }
    const pool = next.value;
    // One spawn, one seat. A pool that ended on a failure hands it on; a spawn it could not seat (no sequence, no
    // room) fails by its reason. The caller hears why, never a missing roster entry.
    // A pool that ended on a failure hands it on, whether or not a seat was taken: a fatal error
    // AFTER seating leaves a roster entry behind, and reading the roster first would return the
    // agent and swallow the reason.
    if (pool.failure) throw pool.failure;
    // One spawn, one outcome — and the outcome names the lineage's FINAL agent, so a successful
    // heal returns the replacement rather than the disposed original the roster still holds.
    const outcome = pool.outcomes[0];
    const seated = pool.agents.find(a => a.agentId === outcome?.agentId) ?? pool.agents[0];
    if (!seated) {
      // A refusal is a SpawnRefused, as it is from a pool's spawn: nothing was forked, and a caller can tell
      // "there was no room" from a failure.
      if (outcome && (outcome.failed === 'pressure_init' || outcome.failed === 'no_sequence')) {
        throw new SpawnRefused(outcome.failed, outcome, 'useAgent: the agent was not seated');
      }
      throw new Error(`useAgent: the agent was not seated (${outcome?.failed ?? 'the pool closed before it was seated'})`);
    }

    yield* provide(seated.agent);
    // Resource stays alive — branch alive for caller to fork from
    // ensure() prunes root on scope exit
  });
}

/**
 * Single-agent scoped operation — wraps {@link useAgent} in `scoped()`.
 *
 * Returns completed Agent with result populated. Branches pruned on scope exit.
 * This is the harness-level API for single-agent steps (plan, eval, bridge).
 *
 * @param opts - Agent configuration (same as {@link UseAgentOpts})
 * @returns Completed Agent with `.result`, `.rawOutput`, `.tokenCount`
 *
 * @example Plan step
 * ```typescript
 * const a = yield* agent({
 *   systemPrompt: PLAN.system,
 *   content: query,
 *   schema: planSchema,
 * });
 * const plan = JSON.parse(a.rawOutput);
 * ```
 *
 * @category Agents
 */
export function* agent(opts: UseAgentOpts): Operation<Agent> {
  return yield* scoped(function*() {
    return yield* useAgent(opts);
  });
}
