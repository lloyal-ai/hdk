import { all, withResolvers } from 'effection';
import type { Operation } from 'effection';
import type { AudioLimits, Branch, GrammarOrder } from '@lloyal-labs/sdk';
import type { Attachment } from '@lloyal-labs/media';
import type { MediaEvictionOutcome, ClosedTurnOutcome, ClosedTurnEntry, ClosedTurnOptions, SpineMutationOptions } from './state';
import type { Agent } from './Agent';
import { ExtensionRefused, SpawnRefused, outcomeOfAgent } from './spawns';
import type { SpawnOutcome } from './types';

/**
 * Spec for spawning a single agent under a {@link PoolContext}.
 * `parent` defaults to `ctx.spine`.
 *
 * @category Agents
 */
export interface SpawnSpec {
  /** User message content — the agent's task. */
  content: string;
  /** Per-agent system prompt. */
  systemPrompt: string;
  /** PRNG seed for sampler diversity. */
  seed?: number;
  /**
   * Agent ids whose completion gated this spawn — the DAG's dependency
   * edges, resolved at spawn time. The `ability`-label class: non-enforcing,
   * carried on `agent:spawn` for the trace and the dev pane only.
   */
  after?: number[];
  /** Parent branch to fork from. Falls back to ctx.spine. */
  parent?: Branch;
  /**
   * Non-enforcing label naming the Ability this spawn nominally belongs to
   * Carried for trace attribution (`tool:authReject`) and
   * harness UI only — tool access is gated by {@link Tool.protected} +
   * session grants (the authGuard), not by ability membership.
   */
  assignedAbility?: string;
  /**
   * The application's label for this spawn — a row, a task index — carried on
   * `agent:spawn` and read back through `AgentPoolResult.byKey`. Optional and
   * non-enforcing; refused when repeated within one pool.
   */
  key?: string;
  /**
   * Work on a fork of the agent's own branch. Everything the pool writes for the agent lands on that fork, and
   * its branch takes it only when the orchestrator keeps it ({@link PoolContext.keep}), so the branch never
   * holds more than was accepted: fork, work on the fork, then keep the work or discard it, one stretch at a
   * time. Where a stretch ends is the policy's to say ({@link AgentPolicy.shouldWait}). The agent holds two
   * sequences for as long as it lives and is seated only when two are vacant.
   */
  speculative?: boolean;
  /**
   * The text the parent's last turn ends with, written ahead of the separator that closes it, and so the last thing
   * that turn says: an orchestrator that kept a turn it cut short closes it this way, and the conversation does not
   * show the cut turn as a finished one. It is part of this spawn's suffix, so it reaches the parent only if this
   * spawn's branch is kept, and it is recorded on this spawn's `spine:fastForward`. An extend writes no ending.
   */
  ending?: string;
  /**
   * Whether this agent reasons before it answers; unset, it does as the pool does. One pool can hold agents that
   * answer at once beside agents that reason: a conversation's turns, say, and the work they hand on. Its reply is
   * read as it was written: under a shared header, with the header's format for an agent that reasons, or does not.
   * A template that writes the shared header itself differently with reasoning admits only the spine's setting:
   * a spawn with the other cannot be priced, and fails as the caller's error, as any spawn that cannot be priced does.
   */
  enableThinking?: boolean;
  /** Eager GBNF grammar for this spawn alone; beats the pool's eager grammar and the lazy tool grammar. */
  eagerGrammar?: string;
  /** Grammar consultation order for this spawn's eager grammar. Defaults to mask-first. */
  eagerGrammarOrder?: GrammarOrder;
}


/**
 * Orchestrator-facing API surface exposed by {@link useAgentPool}.
 *
 * The orchestrator drives task spawning, waiting, and spine extension
 * through this object. The pool's tick loop runs concurrently and batches
 * decode across whatever agents are currently active.
 *
 * @category Agents
 */
export interface PoolContext {
  /** The pool's spine branch. Orchestrator-provided spawns fork from here by default. */
  readonly spine: Branch;

  /**
   * Request an agent: priced now, forked and activated when the pool seats it
   * (KV, a vacant sequence, `capacity`), which may be several ticks later.
   * Throws {@link SpawnRefused} when it can never be seated.
   */
  spawn(spec: SpawnSpec): Operation<Agent>;

  /** Suspend until the spawn is final, across heals; returns the lineage's final agent — a replacement when there was one. */
  waitFor(agent: Agent): Operation<Agent>;

  /**
   * Serialize a user+assistant turn and prefill it into the spine, advancing spine.position.
   * No-op (returns 0) when assistantContent is empty. Admitted against headroom like
   * every other prefill: it waits for room while agents can still free KV, and throws
   * {@link ExtensionRefused} once nothing can — the spine is never handed a delta that does not fit.
   */
  extendSpine(userContent: string, assistantContent: string, opts?: SpineMutationOptions): Operation<number>;

  /**
   * Append one accepted assistant response to the spine as a clean assistant turn, without the prompt or
   * tool scaffolding that produced it.
   */
  appendAssistantTurnToSpine(content: string, opts?: SpineMutationOptions): Operation<number>;

  /**
   * Append one closed user turn to the spine, on the pool's one spine-mutation lane. Entries are the turn's
   * media inputs; keyed entries whose media is already live are skipped. When every keyed entry is already live,
   * nothing is appended and the outcome reports `alreadyLive: true`, `moved: 0`. The pool prices the resolved
   * turn (token vs media), stages only fresh attachments, takes a sequence only for media, and defers background
   * work while spine topology is held. A foreground closed turn is refused immediately while the spine is held so
   * its caller can coalesce and retry the newest observation at the next commit-safe point. `audioLimits` is
   * required when inputs include audio. Refused with `ClosedTurnRefused` when nothing can free it; a failed carrier
   * prefill leaves the spine untouched.
   */
  appendClosedTurnToSpine(
    content: string,
    entries: readonly ClosedTurnEntry[],
    opts?: ClosedTurnOptions,
  ): Operation<ClosedTurnOutcome>;

  /**
   * Evict one exact media span from the spine, on the same ordered spine-mutation lane. Deferred while spine
   * topology is held; refused with `EvictionRefused` when it can never be admitted, or with the native branch
   * error when the native contract refuses the span. Nothing is removed on refusal.
   */
  evictMedia(p0: number, p1: number, opts?: SpineMutationOptions): Operation<number>;

  /**
   * Wait for the pool's next commit-safe point, where no keepable child, heal or pending spine spawn holds the
   * spine. A caller that keeps a rolling visual observation outside the spine mutation lane waits here before
   * retrying it, so a visual turn cannot sit ahead of a foreground assistant-turn commit. Resolves when the pool
   * closes.
   */
  whenSpineCommitSafe(): Operation<void>;

  /**
   * Evict the oldest live media spans on the spine, leaving the newest `keep` media records. The sdk ledger
   * rule selects still-live residual spans within the branch-owned range; each goes through the same ordered
   * eviction lane. Per-span refusals are returned as outcomes; a held spine rejects with `EvictionRefused`,
   * and pool-closed errors propagate.
   */
  evictOldMedia(keep: number, opts?: SpineMutationOptions): Operation<MediaEvictionOutcome>;

  /**
   * Keep an agent's branch as the spine: the agent is over and the spine is fast-forwarded to its branch, so
   * what the branch holds is what every later agent forks from, with nothing decoded again. It is one fate of an
   * agent's work, and {@link prune} is the other: fork, work on the fork, then fast-forward to it or prune it.
   * The loop carries it out between decodes.
   *
   * An agent still running ends where it stands, as a return of what its turn had written, and a tool call it
   * was waiting on is halted. The agent must have been forked from the spine. Returns how far the spine moved,
   * in positions. Throws {@link FastForwardRefused}, with nothing changed, when the branch is gone or owed a
   * prune, when other work still forks from it, or when the spine has decoded since the agent forked, so one
   * branch can be kept for each place the spine has stood. An agent whose branch holds nothing past where it forked
   * (a speculative agent never kept) has nothing to give: the spine is left as it was, the agent is pruned, and the
   * call answers 0. A paused pool carries the request until it resumes.
   */
  fastForwardSpine(agent: Agent): Operation<number>;

  /**
   * Keep what a speculative agent ({@link SpawnSpec.speculative}) has written since it was last kept: its
   * branch is fast-forwarded to its fork and it goes on working on a new one, so the two sequences it holds
   * stay two. An agent that was waiting at the end of a stretch is stepped again. Returns how far its branch
   * moved, in positions. Throws {@link FastForwardRefused}, with nothing changed, when the pool has pruned the
   * agent's branch or is recovering the agent, or while other work forks from its fork or waits to (`retained`).
   * The loop carries it out between decodes, and a paused pool carries the request until it resumes.
   */
  keep(agent: Agent): Operation<number>;

  /**
   * Prune an agent's work: the agent is over and nothing it wrote is kept, the other fate of work on a fork beside
   * {@link fastForwardSpine}. A drop, a recovery and a return through the terminal tool ask for the prune
   * themselves; an agent that returned in prose is left to its orchestrator, to keep or to prune. An agent still
   * running ends where it stands, as a return of what its branch holds, and a tool call it was waiting on is
   * halted. Its branch is pruned, a speculative agent's fork first, once no other work forks from either or waits
   * to. An agent whose branch is gone, or owed a prune already, needs nothing more, and one the pool is recovering writes its
   * report and is pruned as its recovery ends. The loop carries it out between decodes, and a paused pool carries
   * the request until it resumes.
   */
  prune(agent: Agent): Operation<void>;

  /** Whether another spawn with this suffix size would fit under current pressure. */
  canFit(estimatedSuffixTokens: number): boolean;

  /**
   * Make more assets available to the run while it runs, as the pool's `attachments` option makes some available
   * from the start: every tool call dispatched from now on reads them in `ToolContext.attachments`. Roots
   * only, and no KV: nothing is in any agent's context until a branch admits it. A root already available is not
   * added again.
   */
  stage(attachments: readonly Attachment[]): void;
}

/**
 * An orchestrator is a generator that drives a pool via {@link PoolContext}.
 * Returned by the factory functions in this module.
 *
 * @category Agents
 */
export type Orchestrator = (ctx: PoolContext) => Operation<void>;

export type { MediaEvictionOutcome };

// ── Factories ──────────────────────────────────────────────────

/**
 * What {@link parallel} takes beside its specs.
 *
 * @category Agents
 */
export interface ParallelOptions {
  /**
   * Fires once per spec, as its spawn settles — the final outcome across heals,
   * a refused spawn included as a failed outcome carrying the pool's reason.
   * The hook `ChainStep.beforeSpawn` and `afterExtend` already are: a caller
   * instruments each item without dropping down to an inline orchestrator.
   */
  afterDone?: (index: number, outcome: SpawnOutcome) => Operation<void>;
}

/**
 * Parallel orchestrator — every task requested at once, all siblings off the
 * spine; the pool seats them as it can, so a wide list runs in waves. A spawn
 * the pool refuses is one failed outcome, not the end of its siblings.
 *
 * @example
 * ```ts
 * yield* agentPool({
 *   tools: [...],
 *   orchestrate: parallel(questions.map(q => ({ content: q, systemPrompt: WORKER }))),
 * });
 * ```
 *
 * @category Agents
 */
export const parallel = (tasks: SpawnSpec[], opts: ParallelOptions = {}): Orchestrator =>
  function* (ctx) {
    yield* all(tasks.map((t, i) => (function* (): Operation<void> {
      let agent: Agent;
      try {
        agent = yield* ctx.spawn({ ...t, parent: t.parent ?? ctx.spine });
      } catch (e) {
        if (!(e instanceof SpawnRefused)) throw e;
        if (opts.afterDone) yield* opts.afterDone(i, e.outcome);
        return;
      }
      const final = yield* ctx.waitFor(agent);
      if (opts.afterDone) yield* opts.afterDone(i, outcomeOfAgent(final, t.key));
    })()));
  };

/**
 * One step of a {@link chain} orchestrator. Declares the task, optional user
 * content for spine extension after the task reports, and optional observability
 * hooks that fire before the spawn and after the spine extension.
 *
 * The hooks let harnesses emit streaming events (per-task progress, completion
 * telemetry) without dropping down to an inline orchestrator — the factory
 * stays declarative while the hook bodies stay co-located with the step they
 * instrument.
 *
 * @category Agents
 */
export interface ChainStep {
  task: SpawnSpec;
  /** User content recorded on the spine — the step's task, as the spine will remember it. Omit to skip extension. */
  userContent?: string;
  /** Fires BEFORE `ctx.spawn` for this step. Use for "task starting" events. */
  beforeSpawn?: () => Operation<void>;
  /**
   * Fires AFTER `ctx.extendSpine` for this step (or immediately after waitFor
   * if no extension happened). Receives the number of tokens added to the
   * spine (0 when no extension) and the root's position after any extension.
   * Use for "task done" events with spine telemetry.
   */
  afterExtend?: (delta: number, position: number) => Operation<void>;
}

/**
 * Chain orchestrator — sequential execution. Each step may extend the shared
 * root with its findings before the next step forks from the extended position.
 *
 * The second argument maps each item to a ChainStep, so callers can compute
 * per-task prompts and spine labels from their own data model without
 * coupling the factory to a particular task type.
 *
 * @example
 * ```ts
 * yield* agentPool({
 *   tools: [...],
 *   parent: querySpine,
 *   orchestrate: chain(steps, (step, i) => ({
 *     task: { content: step.description, systemPrompt: renderWorker({ taskIndex: i }) },
 *     userContent: `Task: ${step.description}`,
 *   })),
 * });
 * ```
 *
 * @category Agents
 */
export const chain = <T>(
  items: T[],
  toStep: (item: T, index: number) => ChainStep,
): Orchestrator =>
  function* (ctx) {
    for (const [i, item] of items.entries()) {
      const step = toStep(item, i);
      if (step.beforeSpawn) yield* step.beforeSpawn();
      // A step the pool refuses contributes nothing to the spine; the chain goes on.
      let requested: Agent | null = null;
      try {
        requested = yield* ctx.spawn({ ...step.task, parent: step.task.parent ?? ctx.spine });
      } catch (e) {
        if (!(e instanceof SpawnRefused)) throw e;
      }
      const agent = requested ? yield* ctx.waitFor(requested) : null;
      // A report the spine has no room for stays off it, as a refused step does; the chain goes on.
      let delta = 0;
      if (agent?.result && step.userContent) {
        try {
          delta = yield* ctx.extendSpine(step.userContent, agent.result);
        } catch (e) {
          if (!(e instanceof ExtensionRefused)) throw e;
        }
      }
      if (step.afterExtend) yield* step.afterExtend(delta, ctx.spine.position);
    }
  };

/**
 * Fanout orchestrator — landscape task first (optionally extending the spine),
 * then N independent domain tasks in parallel. Domain tasks fork from the
 * post-landscape root and do NOT see each other's findings.
 *
 * The canonical shape for multi-domain queries: one landscape survey that
 * loads vocabulary into the spine, then one task per independent domain.
 *
 * @example
 * ```ts
 * yield* agentPool({
 *   orchestrate: fanout(
 *     { task: { content: landscapeQuery, systemPrompt: WORKER }, userContent: 'Landscape survey' },
 *     domainQueries.map(q => ({ content: q, systemPrompt: WORKER })),
 *   ),
 * });
 * ```
 *
 * @category Agents
 */
export const fanout = (landscape: ChainStep, domains: SpawnSpec[]): Orchestrator =>
  function* (ctx) {
    // A refused landscape extends nothing; the domains fork from the spine as it is.
    let l: Agent | null = null;
    try {
      l = yield* ctx.waitFor(yield* ctx.spawn({ ...landscape.task, parent: landscape.task.parent ?? ctx.spine }));
    } catch (e) {
      if (!(e instanceof SpawnRefused)) throw e;
    }
    // A landscape the spine has no room for extends nothing either.
    if (l?.result && landscape.userContent) {
      try {
        yield* ctx.extendSpine(landscape.userContent, l.result);
      } catch (e) {
        if (!(e instanceof ExtensionRefused)) throw e;
      }
    }
    yield* parallel(domains)(ctx);
  };

/**
 * A node in a {@link dag} orchestrator. Dependencies are referenced by id.
 *
 * @category Agents
 */
export interface DAGNode {
  id: string;
  task: SpawnSpec;
  /** Ids of nodes that must complete before this node spawns. */
  dependsOn?: string[];
  /** User content for spine extension when this node reports. Omit to skip extension. */
  userContent?: string;
}

/**
 * DAG orchestrator — lazy spawn on dependency resolution. Independent nodes
 * run in parallel; dependent nodes wait until their dependencies complete
 * (and their findings extend the spine) before forking.
 *
 * Subsumes the design in `docs/dag-pool.md` — DAG is an orchestration
 * pattern expressed on top of the general primitive, not a pool internals
 * change.
 *
 * @category Agents
 */
export const dag = (nodes: DAGNode[]): Orchestrator => {
  validateDAG(nodes);
  return function* (ctx) {
    // Every node runs under one `all`, and a dependency is a future the
    // dependency's node resolves with its agent id once it has reported and
    // extended the spine. A node's throw — a refusal among them — fails the
    // `all`, which halts the other nodes and raises the error here, where the
    // pool's orchestrator catch reads it.
    const completed = new Map(nodes.map((n) => [n.id, withResolvers<number>(`dag:${n.id}`)]));

    function* runNode(n: DAGNode): Operation<void> {
      const after: number[] = [];
      for (const depId of n.dependsOn ?? []) after.push(yield* completed.get(depId)!.operation);
      const spawned = yield* ctx.spawn({
        ...n.task,
        parent: n.task.parent ?? ctx.spine,
        ...(after.length > 0 ? { after } : {}),
      });
      const agent = yield* ctx.waitFor(spawned);
      if (agent.result && n.userContent) {
        yield* ctx.extendSpine(n.userContent, agent.result);
      }
      completed.get(n.id)!.resolve(spawned.id);
    }

    yield* all(nodes.map((n) => runNode(n)));
  };
};

function validateDAG(nodes: DAGNode[]): void {
  const ids = new Set(nodes.map(n => n.id));
  const duplicates = nodes.filter((n, i) => nodes.findIndex(m => m.id === n.id) !== i);
  if (duplicates.length > 0) {
    throw new Error(`dag: duplicate node ids: ${duplicates.map(n => n.id).join(', ')}`);
  }
  for (const n of nodes) {
    for (const dep of n.dependsOn ?? []) {
      if (!ids.has(dep)) throw new Error(`dag: node '${n.id}' depends on unknown node '${dep}'`);
    }
  }
  // Cycle detection via DFS
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(nodes.map(n => [n.id, n]));
  function visit(id: string, path: string[]): void {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`dag: cycle detected: ${[...path, id].join(' -> ')}`);
    visiting.add(id);
    const node = byId.get(id);
    for (const dep of node?.dependsOn ?? []) visit(dep, [...path, id]);
    visiting.delete(id);
    visited.add(id);
  }
  for (const n of nodes) visit(n.id, []);
}
