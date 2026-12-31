import { resource, ensure, scoped, createSignal, createChannel, createQueue, spawn, each, sleep, action, race } from 'effection';
import type { Operation, Subscription, Task, Signal } from 'effection';
import type { SessionContext, BranchStore } from '@lloyal-labs/sdk';
import { buildTurnDelta, buildAssistantDelta, buildUserDelta, buildUserDeltaMultimodal, assertEvictionKeep, assertAudioAdmission, mediaLiveness, snapshotMultimodalInput } from '@lloyal-labs/sdk';
import type { AudioLimits } from '@lloyal-labs/sdk';
import { MediaPlacements } from './placements';
import { Ctx, Store, Trace, TraceParent, CallingAgent, GrantStoreCtx, WindDown, CancelAgent, Pause, Attachments, Ingress, PoolDefaults } from './context';
import { useTraceScope } from './trace-scope';
import { availableAssets } from './available';
import type { Agent } from './Agent';
import { policyFromBudget } from './AgentPolicy';
import type { PolicyConfig } from './AgentPolicy';
import { ContextPressure, resolvePressureThresholds } from './pressure';
import { Emitter } from './emit';
import { DefaultScheduler } from './scheduler';
import { Applier } from './apply';
import { Executor, priceSpawn, pruneAll, discardFork, measureCells, DEFAULT_MAX_CONCURRENT_TOOLS } from './execute';
import { makePermits } from './combinators';
import type { PricedSpawn } from './execute';
import { SpawnLedger } from './spawns';
import type { SpawnEntry } from './spawns';
import { makeFrame } from './hooks';
import { prepareReplay, LineageLost } from './replay';
import { SpineHistory, SpineHistoryCtx } from './model-input';
import type { Tool } from './Tool';
import { copyDescriptor } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import {
  type Pending, type TickState, type ToolCompletion, type Ladder, type SpawnReplay, type Lineage, type FastForwardRequest, type FateRequest, type SpineAppendRequest, type AssistantAppendRequest, type ClosedTurnRequest, type ClosedTurnEntry, type ClosedTurnOutcome, type ClosedTurnOptions, type SpineMutationOptions, emptyPending, spineCommitHeld, spineMutationLifecycle, withdrawSpineMutation, isSpineMutationQueued, settleSpineMutation,
} from './state';
import type { PoolContext, MediaEvictionOutcome } from './orchestrators';
import type { AgentTaskSpec, AgentPoolOptions, AgentPoolResult, AgentEvent, PressureThresholds } from './types';

export { ContextPressure } from './pressure';
export { ClosedTurnRefused, EvictionRefused, ExtensionRefused, FastForwardRefused, SpawnRefused } from './spawns';

/** The grammar that forces a recovery output to be a valid call to the pool's
 *  TERMINAL tool. `toolChoice: 'auto'` — the root rule is the bare call;
 *  `'required'` would re-emit the generation prompt the recovery turn already
 *  prefilled. `null` when the pool has no terminal tool. */
function buildTerminalGrammar(ctx: SessionContext, terminalTool: Tool): string {
  return ctx.formatChatSync(
    JSON.stringify([{ role: 'system', content: '' }, { role: 'user', content: '' }]),
    { tools: JSON.stringify([terminalTool.schema]), toolChoice: 'auto', enableThinking: false },
  ).grammar;
}

/**
 * Concurrent agent generation loop as an Effection resource.
 *
 * The pool is a scheduler over one shared KV cache. Each tick: the loop
 * OBSERVES (reclaims pruned branches, holds while paused, drains fan-out
 * completions, samples pressure once), the {@link DefaultScheduler} decides
 * what runs from that one value, the {@link Applier} enacts the decisions,
 * the {@link Executor} runs them against the store in a fixed order —
 * admitted prefills, tool dispatch, spawns, sampling, ONE batched commit —
 * and the applier interprets what came back. Every trace record and channel
 * event is a projection of one of those steps ({@link Emitter}).
 *
 * **Dispatch is per-agent serial, inter-agent concurrent.** Each agent has at
 * most one tool in flight — it parks `awaiting_tool` until the result is
 * admitted (the barrier that yields the decision boundary). Inline tools run
 * on this fiber; a `Tool.fanout` tool runs on a child, and its result is
 * tokenized and admitted here, so the store is only ever touched from this
 * fiber.
 *
 * **Admission.** A spawn is a priced request — its suffix tokenized, its
 * format fixed, no branch — until the scheduler seats it: the KV fits, a
 * sequence is vacant, the pool is under `capacity`. The executor forks it then.
 * What cannot be seated waits in request order while a sibling can still free
 * room, and is refused with a named reason when none can, so every topology
 * runs in waves and no fork is ever made on faith. Each spawn keeps one entry
 * in the pool's ledger across heals: `waitFor` resolves to the lineage's final
 * agent, and `AgentPoolResult.outcomes` carries one final outcome per spawn, in
 * spawn order, read back by `key`.
 *
 * **Resource semantics:** `provide()` suspends after all agents complete,
 * keeping branches alive so the caller can fork from them. Branches are
 * pruned when the scope exits.
 *
 * @category Agents
 */
export function useAgentPool(opts: AgentPoolOptions): Operation<Subscription<AgentEvent, AgentPoolResult>> {
  return resource(function*(provide) {
    const ctx: SessionContext = yield* Ctx.expect();
    const store: BranchStore = yield* Store.expect();
    const poolChannel = createChannel<AgentEvent, AgentPoolResult>();
    const spineCommitSafe = createChannel<void, void>();

    // Bridge for onProgress callbacks — an external, non-Effection callback.
    const progress = createSignal<AgentEvent, void>();
    yield* spawn(function*() {
      for (const ev of yield* each(progress)) {
        yield* poolChannel.send(ev);
        yield* each.next();
      }
    });
    const tw = yield* Trace.expect();
    const attachments = yield* Attachments.expect();
    const ingress = yield* Ingress.expect();
    // Assets available to the run, from what the host stages now: one set for the whole run.
    const available = availableAssets(opts.attachments);
    const { spine, orchestrate, toolsJson, tools, terminalToolName, eagerGrammar } = opts;
    // The knobs a harness fixes once come from the context; the call's own option wins.
    const defaults = yield* PoolDefaults.expect();
    const maxTurns = opts.maxTurns ?? opts.budget?.maxTurns ?? 100;
    const trace = opts.trace ?? defaults.trace ?? false;
    const pruneOnReturn = opts.pruneOnReturn ?? defaults.pruneOnReturn ?? false;
    const enableThinking = opts.enableThinking ?? defaults.enableThinking ?? true;

    const toolIndexMap = new Map([...tools.keys()].map((name, i) => [name, i]));
    const poolT0 = performance.now();
    let poolParentTraceId: number | null = null;
    try { const p = yield* TraceParent.get(); if (p != null) poolParentTraceId = p; } catch { /* top level */ }
    // The three consumer signals are optional capabilities: absent ⇒ no
    // wind-down / cancel / pause.
    let windDownSignal: Signal<void, void> | null = null;
    try { windDownSignal = (yield* WindDown.get()) ?? null; } catch { /* none */ }
    let cancelSignal: Signal<{ agentId: number }, void> | null = null;
    try { cancelSignal = (yield* CancelAgent.get()) ?? null; } catch { /* none */ }
    let pauseSignal: Signal<boolean, void> | null = null;
    try { pauseSignal = (yield* Pause.get()) ?? null; } catch { /* none */ }
    const poolScopeId = yield* useTraceScope(tw, poolParentTraceId, 'pool', { maxTurns, terminalToolName });
    const emit = new Emitter(tw, poolChannel, poolScopeId);

    // The addon's contract since lloyal.node 4: the context reports its batch size, the parser
    // crosses as a key and the template's thinking closes as a list. An older addon has none of
    // them; the first is free to read here, so the mismatch is named at open, not at the first
    // format a spawn makes inside the orchestrator.
    if (typeof ctx.nBatch !== 'number') {
      throw new Error('useAgentPool: lloyal.node 4 or later is required; this context reports no batch size, parser key or thinking closes');
    }
    const terminalTool = terminalToolName ? tools.get(terminalToolName) : undefined;
    const terminalGrammar = terminalTool ? buildTerminalGrammar(ctx, terminalTool) : null;
    // One policy per pool: the caller's own, or the one its budget row derives —
    // with this pool's terminal and the harness's guard overrides on it.
    if (opts.policy && (opts.budget || opts.guards || opts.hooks || opts.acceptFreeText !== undefined)) {
      throw new Error('useAgentPool: pass `budget`, `guards`, `hooks` and `acceptFreeText`, or a `policy` — not both: a policy carries its own');
    }
    const policy = opts.policy ?? policyFromBudget(opts.budget ?? {}, { terminalToolName, guardOverrides: opts.guards, hooks: opts.hooks, acceptFreeText: opts.acceptFreeText });
    // The terminal's identity, decided once, here.
    policy.bindTerminal?.(terminalToolName);

    // The run clock: wall time minus paused spans. Policy budgets and
    // `agent.startedAt` read it; trace `ts` and retry parks stay on the wall.
    let paused = false;
    let pausedTotal = 0;
    const runNow = (): number => performance.now() - pausedTotal;
    policy.bindClock?.(runNow);
    // Public numbers read raw would fail quietly later: a non-positive recovery
    // budget cuts every report at its first token; a non-positive permit count
    // hangs the first fan-out call forever; a NaN hard limit disables
    // `critical`, an infinite one makes every reading critical; a negative or
    // NaN soft limit widens or poisons `headroom`. Refused here, with the value
    // named. Cells are integers, so every one of them is an integer.
    const requireInteger = (name: string, value: number, min: number, why = ''): number => {
      if (!Number.isInteger(value) || value < min) {
        throw new Error(`useAgentPool: ${name} must be an integer >= ${min}${why}, got ${value}`);
      }
      return value;
    };
    const thresholds = resolvePressureThresholds(policy.pressureThresholds);
    const pressureOpts: PressureThresholds = {
      softLimit: requireInteger('softLimit', thresholds.softLimit, 0),
      hardLimit: requireInteger('hardLimit', thresholds.hardLimit,
        ctx.nBatch ?? ContextPressure.ASSUMED_N_BATCH, ' (nBatch: the kill line for working turns never sits below the decode workspace the next batch needs)'),
      foregroundReserve: requireInteger('foregroundReserve', thresholds.foregroundReserve, 0),
    };

    // The authorization gate's inputs, resolved once: protected names and the session's grants.
    const protectedTools = new Set([...tools].filter(([, t]) => t.protected).map(([name]) => name));
    let grants: ReadonlySet<string> = new Set();
    if (protectedTools.size > 0) {
      try {
        const grantStore = yield* GrantStoreCtx.expect();
        grants = new Set(yield* grantStore.granted());
      } catch { /* no grant store — fail-closed */ }
    }
    // The framework's contributor to every call's lifecycle: the auth gate
    // first, the defaults last. One value per pool.
    const frame = makeFrame({ protectedTools, grants });
    if (policy.recoveryBudget !== undefined) requireInteger('policy.recoveryBudget', policy.recoveryBudget, 1);
    if (opts.maxConcurrentTools !== undefined) requireInteger('maxConcurrentTools', opts.maxConcurrentTools, 1);
    if (opts.capacity !== undefined) requireInteger('capacity', opts.capacity, 1);

    // ── The pool's state ─────────────────────────────────────────
    const agents: Agent[] = [];
    /** The ledger of spawns: one entry per request, carried across heals. */
    const spawns = new SpawnLedger();
    /** Forks made at admission and not yet in the roster. A fork is the pool's
     *  from the fork until it enters the roster (the executor removes it there)
     *  or is given back (`discardFork`); whatever is left is released at every
     *  close and at teardown — the one owner between fork and roster. */
    const forged = new Set<Agent>();
    const config: PolicyConfig = { maxTurns, terminalToolName };
    const pending: Pending = emptyPending();
    const ladder: Ladder = { consecutiveFatalRc: 0, backendSuspect: false };
    const counters = { warmPrefillCalls: 0, warmPrefillBranches: 0 };
    const totals = { toolCalls: 0, steps: 0 };
    const inflight = new Map<number, Task<void>>();
    const completed: ToolCompletion[] = [];
    /** What an orchestrator has decided for work on a fork, kept or pruned, in the order it asked. Like a tool's
     *  completion each arrives from outside the loop and is taken in at the next observe; it asks for nothing the
     *  scheduler admits. */
    const fates: FateRequest[] = [];
    const pendingCancels: number[] = [];
    /** One wake for everything that can make a waiting tick runnable: a queue,
     *  because it is added to from other operations (the orchestrator, fan-out
     *  children) and from plain callbacks (the signal watchers) alike, and read
     *  by one consumer, the loop. A signal is for callbacks only. */
    const wake = createQueue<void, never>();
    let windingDown = false;
    /** Set the moment the loop decides to close, on either path, before
     *  anything is released: a producer that wakes afterwards is refused at
     *  once instead of forging a branch and suspending on an admission nobody
     *  will run. */
    let closed = false;
    let orchestratorDone = false;
    let orchestratorError: unknown = null;

    /** Give back every fork that was made at admission and never entered the roster. Runs after the
     *  native work has settled (the executor's `waitUntilSettled` ensure runs as
     *  its operation unwinds), and BEFORE the roster prune: a forged fork under
     *  a roster agent would make that agent a non-leaf the leaf-only prune
     *  skips. Both calls are no-ops on a fork already given back. */
    function releaseUnadmitted(): void {
      for (const a of [...forged]) discardFork(forged, a);
    }

    // Teardown gives back the unadmitted forks, then frees every leaf branch, children first.
    yield* ensure(() => { releaseUnadmitted(); pruneAll(agents, emit); });

    emit.trace({ kind: 'opened', pressure: new ContextPressure(ctx, pressureOpts) });

    // Recovery shape and report budget are cohort decisions: read once off the
    // policy (where callers configure them) and handed to the scheduler.
    const scheduler = new DefaultScheduler({
      recovery: policy.recoveryShape === 'parallel' ? 'cohort' : 'serial',
      recoveryBudget: policy.recoveryBudget,
      terminalToolName,
      capacity: opts.capacity,
      spineHandle: spine.handle,
    }, ctx, tools, frame);
    /**
     * The one way a spawn request is priced: its format, its suffix and, for a
     * heal, the lineage the replacement will replay — built and priced FIRST, so
     * admission sees everything the request will prefill, and a lineage that
     * cannot be rebuilt (its content gone from the store) fails before any
     * request exists. No fork is made here: the executor forks an admitted
     * request, at admission, when a sequence is known to be vacant. A pool that
     * has closed while a spawn was being priced makes no request either.
     */
    function* price(task: AgentTaskSpec, lineage?: Lineage): Operation<PricedSpawn & { replay?: SpawnReplay }> {
      // Whether it reasons is its spawn's to say, and a heal's replay is written as the original was.
      const thinking = task.enableThinking ?? enableThinking;
      const replay = lineage ? yield* prepareReplay(lineage.records, { enableThinking: thinking }) : null;
      if (closed) throw new Error('useAgentPool: the pool has closed');
      const priced = yield* priceSpawn(task, ctx, thinking);
      if (!lineage || !replay) return priced;
      return { ...priced, replay: { ...replay, records: lineage.records, of: lineage.of, rc: lineage.rc, attempt: lineage.attempt, history: lineage.history, forkHead: lineage.forkHead, forkRevision: lineage.forkRevision } };
    }

    const applier = new Applier({
      ctx, policy, config, tools, frame, emit, pending, spawns, ladder,
      recoveryBudget: policy.recoveryBudget, terminalToolName, pruneOnReturn, pressureOpts, totals,
    });
    const mediaPlacements = new MediaPlacements();
    let inheritedHistory: SpineHistory | null = null;
    try { inheritedHistory = (yield* SpineHistoryCtx.get()) ?? null; } catch { /* no history in this scope */ }
    const spineHistory = inheritedHistory ? inheritedHistory.clone() : new SpineHistory();
    const executor = new Executor({
      ctx, store, tools, emit, tw, pending, agents, forged, spawns, inflight,
      permits: makePermits(opts.maxConcurrentTools ?? DEFAULT_MAX_CONCURRENT_TOOLS),
      completed, wake, progress, scorer: opts.scorer, toolIndexMap, toolkitSize: tools.size,
      terminalGrammar, terminalToolName: terminalToolName ?? null, eagerGrammar, enableThinking, spine, runNow, counters, totals, policy, frame,
      pressureOpts, ingress, attachments, available, ladder, trace,
      mediaPlacements, history: spineHistory,
    });

    /** Post what an orchestrator decided for an agent's work, and suspend until the loop has carried it out or
     *  refused it. */
    function* decide<T>(agent: Agent, request: (resolve: (value: T) => void, reject: (err: Error) => void) => FateRequest): Operation<T> {
      if (closed) throw new Error('useAgentPool: the pool has closed');
      if (!agents.includes(agent)) throw new Error(`useAgentPool: agent ${agent.id} is not one of this pool's`);
      return yield* action<T>((resolve, reject) => {
        const req = request(resolve, reject);
        fates.push(req);
        wake.add();
        return () => { req.discarded = true; };
      });
    }
    const fastForward = (agent: Agent, into: FastForwardRequest['into']): Operation<number> =>
      decide<number>(agent, (resolve, reject) => ({ fate: 'keep', agent, into, resolve, reject, discarded: false }));

    function* evictMedia(p0: number, p1: number, opts?: SpineMutationOptions): Operation<number> {
      if (closed) throw new Error('useAgentPool: the pool has closed');
      return yield* action<number>((resolve, reject) => {
        const req = { kind: 'evict' as const, p0, p1, resolve, reject, lifecycle: spineMutationLifecycle(), ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}) };
        pending.spine.push(req);
        wake.add();
        return () => { withdrawSpineMutation(req.lifecycle); };
      });
    }

    // ── PoolContext — the orchestrator's API ─────────────────────
    const whenSpineCommitSafe = (): Operation<void> => scoped(function* () {
      if (closed) return;
      const subscription = yield* spineCommitSafe;
      for (;;) {
        const next = yield* subscription.next();
        if (next.done || closed) return;
        if (!spineCommitHeld(agents, pending.spawns, spine.handle)) return;
      }
    });
    const poolContext: PoolContext = {
      spine,
      whenSpineCommitSafe,

      *spawn(spec) {
        if (closed) throw new Error('useAgentPool: the pool has closed');
        const parent = spec.parent ?? spine;
        const task: AgentTaskSpec = {
          systemPrompt: spec.systemPrompt, content: spec.content, tools: toolsJson, seed: spec.seed,
          ...(spec.after && spec.after.length > 0 ? { after: spec.after } : {}),
          parent, assignedAbility: spec.assignedAbility, ...(spec.key !== undefined ? { key: spec.key } : {}),
          ...(spec.speculative ? { speculative: true } : {}),
          ...(spec.ending ? { ending: spec.ending } : {}),
          ...(spec.enableThinking !== undefined ? { enableThinking: spec.enableThinking } : {}),
          ...(spec.eagerGrammar !== undefined ? { eagerGrammar: spec.eagerGrammar } : {}),
          ...(spec.eagerGrammarOrder !== undefined ? { eagerGrammarOrder: spec.eagerGrammarOrder } : {}),
        };
        // The entry first: a repeated key is refused before anything is priced.
        const entry = spawns.open(spec.key);
        // Who is calling — a delegate's spawn runs inside its tool call — is read
        // here, where it is known; the fork happens later, on the loop.
        const caller = (yield* CallingAgent.get()) ?? null;
        // A pricing that throws is the caller's error, not a pool condition: the entry settles as
        // that, so the ledger never reads as if nothing happened, and the throw is the caller's.
        let priced: PricedSpawn;
        try {
          priced = yield* price(task);
        } catch (err) {
          spawns.fail(entry, 'spawn_error');
          throw err;
        }
        // Post the priced request and suspend until it is admitted and forked, or
        // refused (`SpawnRefused`, with the outcome the ledger recorded).
        return yield* action<Agent>((resolve, reject) => {
          const req = { index: entry.index, key: spec.key, task, ...priced, parent, caller, resolve, reject, discarded: false };
          pending.spawns.push(req);
          wake.add();
          return () => { req.discarded = true; };
        });
      },

      *waitFor(agent) {
        // The spawn's entry, not the agent: a heal moves the entry to its
        // replacement, and the waiter resumes against the lineage's final agent.
        const entry = spawns.of(agent);
        if (!entry) { yield* agent.final; return agent; }
        yield* spawns.settled(entry);
        return entry.agent ?? agent;
      },

      *extendSpine(userContent, assistantContent, opts) {
        if (closed) throw new Error('useAgentPool: the pool has closed');
        if (!assistantContent) return 0;
        const tokens = buildTurnDelta(ctx, userContent, assistantContent);
        return yield* action<number>((resolve, reject) => {
          const req = { kind: 'append' as const, rail: 'token' as const, tokens, userContent, assistantContent, cells: tokens.length, resolve, reject, lifecycle: spineMutationLifecycle(), ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}) };
          pending.spine.push(req);
          wake.add();
          return () => { withdrawSpineMutation(req.lifecycle); };
        });
      },

      *appendAssistantTurnToSpine(content, opts) {
        if (closed) throw new Error('useAgentPool: the pool has closed');
        if (!content) return 0;
        const tokens = buildAssistantDelta(ctx, content);
        return yield* action<number>((resolve, reject) => {
          const req: AssistantAppendRequest = {
            kind: 'assistant', content, tokens, cells: tokens.length,
            resolve, reject, lifecycle: spineMutationLifecycle(),
            ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}),
          };
          pending.spine.push(req);
          wake.add();
          return () => { withdrawSpineMutation(req.lifecycle); };
        });
      },

      *appendClosedTurnToSpine(content, entries: readonly ClosedTurnEntry[], opts?: ClosedTurnOptions) {
        if (closed) throw new Error('useAgentPool: the pool has closed');
        assertAudioAdmission(entries.map((entry) => entry.input), opts?.audioLimits);
        return yield* action<ClosedTurnOutcome>((resolve, reject) => {
          const req: ClosedTurnRequest = {
            kind: 'closedTurn', ...(opts?.admission !== undefined ? { admission: opts.admission } : {}), content,
            entries: entries.map((entry) => ({
              ...entry,
              input: snapshotMultimodalInput(entry.input),
              ...(entry.attachments ? { attachments: entry.attachments.map(copyDescriptor) } : {}),
            })),
            resolve, reject, lifecycle: spineMutationLifecycle(),
            ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}),
            requestedAt: performance.now(),
            ...(opts?.audioLimits !== undefined ? { audioLimits: { ...opts.audioLimits } } : {}),
          };
          pending.spine.push(req);
          wake.add();
          return () => { withdrawSpineMutation(req.lifecycle); };
        });
      },

      *evictMedia(p0, p1, opts) {
        return yield* evictMedia(p0, p1, opts);
      },

      *evictOldMedia(keep, opts) {
        if (closed) throw new Error('useAgentPool: the pool has closed');
        assertEvictionKeep(keep);
        return yield* action<MediaEvictionOutcome>((resolve, reject) => {
          const req = { kind: 'evictOld' as const, keep, resolve, reject, lifecycle: spineMutationLifecycle(), ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}) };
          pending.spine.push(req);
          wake.add();
          return () => { withdrawSpineMutation(req.lifecycle); };
        });
      },

      *fastForwardSpine(agent) {
        // What only the caller can have got wrong is said where the call is made.
        if (agent.parentId !== spine.handle) throw new Error(`useAgentPool: agent ${agent.id} was not forked from the spine`);
        return yield* fastForward(agent, 'spine');
      },

      *keep(agent) {
        if (!agent.speculative) throw new Error(`useAgentPool: agent ${agent.id} is not speculative`);
        return yield* fastForward(agent, 'branch');
      },

      *prune(agent) {
        yield* decide<void>(agent, (resolve, reject) => ({ fate: 'prune', agent, resolve, reject, discarded: false }));
      },

      canFit(estimatedSuffixTokens) {
        return new ContextPressure(ctx, pressureOpts).canFit(estimatedSuffixTokens);
      },

      stage(more) {
        if (closed) throw new Error('useAgentPool: the pool has closed');
        available.admit(more);
      },
    };

    // Subscribe before anything can emit.
    const subscription = yield* poolChannel;

    const orchestratorTask = yield* spawn(function*() {
      try {
        yield* SpineHistoryCtx.with(spineHistory, () => orchestrate(poolContext));
      } catch (e) {
        orchestratorError = e;
      } finally {
        orchestratorDone = true;
        wake.add();
      }
    });
    /** Stop the producer. A halt that lands as a child of the orchestrator fails — a spawn's
     *  rejection raised inside `all` in that same turn — raises the child's error from the halt
     *  itself, past the orchestrator's own catch; it is recorded as the orchestrator's, and the
     *  pool goes on closing. */
    function* haltOrchestrator(): Operation<void> {
      try {
        yield* orchestratorTask.halt();
      } catch (e) {
        orchestratorError ??= e;
      }
    }

    // ── Signals ──────────────────────────────────────────────────
    if (windDownSignal) {
      const wd = windDownSignal;
      yield* spawn(function*() {
        const sub = yield* wd;
        yield* sub.next();
        // Halt the orchestrator BEFORE flipping: a reap's idle transition would
        // otherwise resume its waitFor and let it spawn against a draining pool.
        yield* haltOrchestrator();
        windingDown = true;
        wake.add();
        yield* emit.emit({ kind: 'windingDown' });
      });
    }
    if (cancelSignal) {
      const cs = cancelSignal;
      yield* spawn(function*() {
        const sub = yield* cs;
        for (;;) {
          const next = yield* sub.next();
          if (next.done) break;
          pendingCancels.push(next.value.agentId);
          wake.add();
        }
      });
    }
    if (pauseSignal) {
      const ps = pauseSignal;
      yield* spawn(function*() {
        const sub = yield* ps;
        for (;;) {
          const next = yield* sub.next();
          if (next.done) break;
          paused = next.value;
          wake.add();
        }
      });
    }

    // ── The tick loop ────────────────────────────────────────────
    yield* spawn(function*() {
      try {
        let tick = 0;
        let wasPaused = false;
        let heldAt = 0;
        let idleTicks = 0;
        /** What arrived from outside the loop since it last looked. What an orchestrator decided goes first: an
         *  agent whose work is kept by the spine or pruned is over from then, so a completion of its own is
         *  dropped at intake. */
        /** Resolve a closed turn against current spine liveness; deferred requests re-resolve when fresh entries change. */
        const resolveClosedTurn = function* (req: ClosedTurnRequest): Operation<void> {
          const fresh: Array<{ index: number; entry: ClosedTurnEntry }> = [];
          const seenKeys = new Set<string>();
          const liveness = mediaLiveness(spine.ledger, spine.floor);
          req.entries.forEach((entry, index) => {
            if (entry.mediaKey !== undefined) {
              if (seenKeys.has(entry.mediaKey)) return;
              seenKeys.add(entry.mediaKey);
            }
            if (entry.mediaKey === undefined || !mediaPlacements.hasLive(entry.mediaKey, liveness)) {
              fresh.push({ index, entry });
            }
          });
          const freshIndexes = fresh.map(({ index }) => index);
          if (req.plan && req.planEntryIndexes?.length === freshIndexes.length
              && req.planEntryIndexes.every((index, position) => index === freshIndexes[position])) return;
          if (req.entries.length === 0) {
            const tokens = buildUserDelta(ctx, req.content, { closed: true }).tokens;
            req.plan = { rail: 'token', tokens, cells: tokens.length, content: req.content, alreadyLive: false };
          } else if (fresh.length === 0) {
            req.plan = { rail: 'token', tokens: [], cells: 0, content: req.content, alreadyLive: true };
          } else {
            const delta = buildUserDeltaMultimodal(ctx, req.content, fresh.map(({ entry }) => entry.input), {
              closed: true,
              ...(req.audioLimits !== undefined ? { audioLimits: req.audioLimits } : {}),
            });
            const cells = yield* measureCells(ctx, delta);
            req.plan = {
              rail: 'media', delta, cells,
              attachments: fresh.flatMap(({ entry }) => entry.attachments ?? []),
              entryKeys: fresh.map(({ entry }) => entry.mediaKey),
            };
          }
          req.planEntryIndexes = freshIndexes;
        };

        const takeIn = function* (): Operation<void> {
          for (const req of fates.splice(0)) yield* executor.decide(req);
          for (const req of pending.spine) {
            if (!isSpineMutationQueued(req) || req.kind !== 'closedTurn') continue;
            try { yield* resolveClosedTurn(req); }
            catch (err) { settleSpineMutation(req.lifecycle, () => req.reject(err instanceof Error ? err : new Error(String(err)))); }
          }
          for (const c of completed.splice(0)) yield* executor.intake(c);
        };

        for (;;) {
          // OBSERVE — reclaim, hold, drain, sample.
          yield* executor.reclaim();
          // Heals the ladder decided are priced and queued here, after the prune
          // pass has reclaimed what it could: a replacement forks the original's
          // parent and needs a sequence, and the poisoned branch is the one that
          // just gave one back. An original with live children is not reclaimed
          // yet; its heal is queued all the same — once, now — and admitted or
          // refused like any spawn, never held for a reclamation that may not
          // come. A lineage that cannot be rebuilt (its content gone from the
          // store here; its parent gone or moved, at the fork) stands the heal
          // down: the original's failure already stands, and nothing else goes
          // with it. Any other throw is the run's.
          for (const a of agents) {
            const lineage = a.heal;
            if (!lineage) continue;
            a.heal = null;
            const entry = spawns.of(a);
            if (windingDown || !a.spec || !entry) continue;
            try {
              const priced = yield* price(a.spec, lineage);
              spawns.healing(entry);
              pending.spawns.push({
                index: entry.index, key: entry.key, task: a.spec, ...priced,
                // The replacement inherits the original's caller, not nothing: the branch parent
                // carries the attention, and this carries the RECEIPTS — `Agent.attendedResults`
                // walks this chain, so a heal that dropped it would re-attend evidence the lineage
                // had already seen, and a receipt-keyed guard would read it as unseen.
                parent: a.spec.parent ?? spine, caller: a.parent,
                resolve: () => {}, reject: () => {}, discarded: false,
              });
            } catch (err) {
              if (!(err instanceof LineageLost)) throw err;
            }
          }
          if (paused && !wasPaused) {
            heldAt = performance.now();
            yield* emit.emit({ kind: 'paused', ts: heldAt });
            wasPaused = true;
          }
          if (paused && pendingCancels.length === 0) {
            // Hold: nothing decodes until play. A cancel arriving mid-hold runs
            // as a hold tick (reclamation needs no decode).
            yield* wake.next();
            continue;
          }
          if (!paused && wasPaused) {
            const pausedMs = performance.now() - heldAt;
            pausedTotal += pausedMs;
            yield* emit.emit({ kind: 'resumed', pausedMs });
            wasPaused = false;
          }
          // A hold enacts a cancel and nothing else: what arrived from outside the loop stays where it is,
          // on a cancel's tick too, and is taken in once the pool plays.
          if (!paused) {
            yield* takeIn();
            if (idleTicks > 0 && pendingCancels.length === 0) {
              // Nothing ran last tick: wait for a wake or the next parked retry.
              const nextDue = pending.retries.length > 0
                ? Math.min(...pending.retries.map(r => r.notBefore)) - performance.now()
                : 50;
              yield* race([sleep(Math.max(1, Math.min(50, nextDue))), wake.next()]);
              yield* takeIn();
            }
          }
          const state: TickState = {
            tick: tick++,
            now: runNow(),
            wall: performance.now(),
            pressure: new ContextPressure(ctx, pressureOpts),
            agents,
            pending,
            signals: { paused, windDown: windingDown, cancelled: pendingCancels.splice(0), orchestratorDone },
            inflight: new Set(inflight.keys()),
            sequences: store.available,
          };

          // SCHEDULE — one pure decision over one value.
          const S = scheduler.schedule(state, policy);
          Object.assign(pending, S.remaining);
          yield* applier.applySchedule(S);
          if (S.close) {
            if (orchestratorError) throw orchestratorError;
            break;
          }
          // EXECUTE, then APPLY what came back.
          const out = yield* executor.run(S);
          yield* applier.applyOutputs(out, S);
          // Entries whose agent is final with no heal decided or pending settle now.
          spawns.settlePass();
          if (!spineCommitHeld(agents, pending.spawns, spine.handle)) yield* spineCommitSafe.send();

          // Quiet = nothing ran. Whatever is still pending is either carried
          // (deferred for capacity, waiting on a sibling's progress) or arrived
          // with a wake the next wait will see: every push into the pending
          // record happens inside a tick that ran something, or comes with
          // `wake.add()`. Counting pending work here made a carried item spin
          // the loop at full speed for as long as a sibling's tool was in flight.
          const ran = S.prefills.length + S.spawns.length + S.spine.length
            + S.dispatch.length + S.decode.length + S.drops.length + S.finishes.length
            + S.halts.length + S.stall.length + S.abandoned.length;
          idleTicks = ran === 0 ? idleTicks + 1 : 0;
        }

        closed = true;
        releaseUnadmitted();
        emit.trace({ kind: 'closed', agents, steps: totals.steps, durationMs: performance.now() - poolT0 });
        yield* spineCommitSafe.close();
        yield* poolChannel.close(result(null));
      } catch (err) {
        // A decode failed beyond the ladder, or the orchestrator threw: close
        // with what exists, and say what ended it. Closing is terminal for new
        // work FIRST, then the producer is stopped, then the unadmitted forks
        // are given back — now, not at scope exit. No `pool:close` is recorded;
        // the result carries the failure.
        closed = true;
        yield* haltOrchestrator();
        releaseUnadmitted();
        yield* spineCommitSafe.close();
        yield* poolChannel.close(result(err instanceof Error ? err : new Error(String(err))));
      }
    });

    /** The per-agent results — the same record on the normal and partial paths, the partial one
     *  naming what ended it. Every ledger entry settles here: one never seated reads `withdrawn`. */
    function result(failure: Error | null): AgentPoolResult {
      spawns.close();
      return {
        failure,
        outcomes: spawns.outcomes(),
        byKey: (key: string) => spawns.byKey(key),
        agents: agents.map(a => ({
          agentId: a.id,
          parentAgentId: a.parentId,
          branch: a.branch,
          agent: a,
          result: a.result,
          exitReason: a.exitReason,
          toolCallCount: a.toolCallCount,
          tokenCount: a.tokenCount,
          ppl: a.ppl,
          samplingPpl: a.samplingPpl,
          trace: trace ? a.traceBuffer : undefined,
          nestedResults: [...a.nestedResults],
        })),
        totalTokens: agents.reduce((s, a) => s + a.tokenCount, 0),
        totalToolCalls: totals.toolCalls,
        steps: totals.steps,
        counters,
      };
    }

    yield* provide(subscription);
  });
}
