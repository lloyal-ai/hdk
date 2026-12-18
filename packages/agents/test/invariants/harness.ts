import { run, createChannel, scoped, createSignal, sleep, call, spawn } from 'effection';
import type { Channel } from 'effection';
import { MockSessionContext } from '../../../sdk/src/testing.js';
import { Branch } from '../../../sdk/src/Branch';
import { BranchStore } from '../../../sdk/src/BranchStore';
import type { ChatFormat, ChatParser, FormatChatOptions, FormattedChatResult, ParseChatOutputOptions, ParseChatOutputResult, MultimodalPrefillResult, MultimodalInput, AudioLimits } from '@lloyal-labs/sdk';
import { useAgentPool } from '../../src/agent-pool';
import type { Orchestrator } from '../../src/orchestrators';
import { parallel, chain } from '../../src/orchestrators';
import { Ctx, Store, Events, Trace, WindDown, CancelAgent, Pause, Attachments, Ingress, GrantStoreCtx, CallingAgent } from '../../src/context';
import type { Agent } from '../../src/Agent';
import type { GrantStore } from '../../src/grant-store';
import type { Attachment, AttachmentStore } from '@lloyal-labs/media';
import type { ContentIngress } from '@lloyal-labs/media';
import { MemoryAttachmentStore } from '../helpers/memory-store';
import { rawIngress } from '../helpers/raw-ingress';
import type { AgentPolicy } from '../../src/AgentPolicy';
import type { AgentPoolResult, AgentEvent } from '../../src/types';
import type { TraceEvent } from '../../src/trace-types';
import type { Tool } from '../../src/Tool';
import { CapturingTraceWriter } from '../helpers/capturing-trace';

const STOP = 999;

export type NativeOp = 'prefill' | 'commit' | 'sample' | 'prefillMultimodal' | 'cellsMultimodal' | 'fastForward';

export interface NativeCall {
  seq: number;
  op: NativeOp;
  tStart: number;
  tEnd: number;
  branchCount: number;
  tokenCount: number;
  /** The branch handles in the call, in order — a batch must never repeat one. */
  handles: number[];
}

export interface PoolRun {
  result: AgentPoolResult;
  traceEvents: TraceEvent[];
  channelEvents: AgentEvent[];
  nativeCalls: NativeCall[];
  /** See {@link GrammarEvent}. */
  grammarEvents: GrammarEvent[];
  /** The parser handles the context minted on format, and the handle every parse handed back, in order. */
  parsers: { formatted: ChatParser[]; parsed: (ChatParser | undefined)[] };
  ctx: InstrumentedMockSessionContext;
  /** The root branch the pool was given; the one handle that may outlive the pool. */
  rootHandle: number;
  /** Set if the pool run THREW (e.g. a decode OOM) instead of completing. The
   *  captured `traceEvents`/`channelEvents` still reflect everything up to the throw. */
  error?: unknown;
}

/** What the pool told a branch about its grammar, in order: an attach (which resets the order to mask
 *  first), a request to sample first, or a sample under whatever is attached. */
export type GrammarEvent =
  | { seq: number; kind: 'attach'; handle: number; lazy: boolean }
  | { seq: number; kind: 'order'; handle: number; sampleFirst: boolean }
  | { seq: number; kind: 'sample'; handle: number }
  /** A branch took its grammar, with its order and parser position, from another: a fork from its parent, or a
   *  parent from the child it was fast-forwarded to. */
  | { seq: number; kind: 'inherit'; handle: number; from: number };

/**
 * MockSessionContext wrapper that records every native entry point
 * with start/end timestamps. Temporal overlap between two recorded calls
 * is prima facie evidence that two fibers reached the native layer
 * simultaneously — which the architecture forbids.
 */
export class InstrumentedMockSessionContext extends MockSessionContext {
  readonly nativeCalls: NativeCall[] = [];
  /** Every grammar attach, order request and sample, in the order the pool issued them. */
  readonly grammarEvents: GrammarEvent[] = [];
  /** The parser handles this context minted, one per format. */
  readonly parsersFormatted: ChatParser[] = [];
  /** The `parser` option of every parse, in order; `undefined` when a caller passed none. */
  readonly parsersParsed: (ChatParser | undefined)[] = [];
  private _seq = 0;
  private _grammarSeq = 0;

  /**
   * The native context hands back one parser handle per format, owned by that handle alone. The mock does the
   * same, so a scenario can tell a parse that hands back the handle its format minted from one that hands
   * back nothing or something invented.
   */
  override formatChatSync(msgs: string, opts?: FormatChatOptions | string): FormattedChatResult {
    const result = super.formatChatSync(msgs, opts);
    const parser = { minted: this.parsersFormatted.length } as unknown as ChatParser;
    this.parsersFormatted.push(parser);
    return { ...result, parser };
  }

  noteGrammar(ev: GrammarEvent extends infer E ? E extends GrammarEvent ? Omit<E, 'seq'> : never : never): void {
    this.grammarEvents.push({ ...ev, seq: this._grammarSeq++ } as GrammarEvent);
  }

  override _branchSetGrammar(handle: number, grammar: string): void {
    this.noteGrammar({ kind: 'attach', handle, lazy: false });
    super._branchSetGrammar(handle, grammar);
  }

  override _branchSetGrammarLazy(handle: number, grammar: string, patterns: string[], tokens: number[]): void {
    this.noteGrammar({ kind: 'attach', handle, lazy: true });
    super._branchSetGrammarLazy(handle, grammar, patterns, tokens);
  }

  override _branchSetGrammarOrder(handle: number, sampleFirst: boolean): void {
    this.noteGrammar({ kind: 'order', handle, sampleFirst });
    super._branchSetGrammarOrder(handle, sampleFirst);
  }
  /** Simulate a decode OOM: throw from `_storeCommit` the first time this token is
   *  in the committed batch (deterministic — tie it to a report-turn sentinel token). */
  throwOnCommitToken: number | null = null;

  private async observeNative<T>(
    op: NativeOp,
    handles: number[],
    work: () => Promise<T>,
    count: (result: T) => number,
  ): Promise<T> {
    const call: NativeCall = {
      seq: this._seq++, op, tStart: performance.now(), tEnd: Infinity,
      branchCount: handles.length, handles: [...handles], tokenCount: 0,
    };
    // Pending and rejected work must remain visible to overlap and pause checks.
    this.nativeCalls.push(call);
    try {
      const result = await work();
      call.tokenCount = count(result);
      return result;
    } finally {
      call.tEnd = performance.now();
    }
  }

  async _storePrefill(handles: number[], tokenArrays: number[][]): Promise<void> {
    return this.observeNative('prefill', handles,
      () => super._storePrefill(handles, tokenArrays),
      () => tokenArrays.reduce((sum, tokens) => sum + tokens.length, 0));
  }

  async _storePrefillMultimodal(
    handles: number[],
    sepTokens: number[][],
    prompts: string[],
    inputs: MultimodalInput[][],
    audioLimits?: Array<AudioLimits | undefined>,
  ): Promise<MultimodalPrefillResult[]> {
    return this.observeNative('prefillMultimodal', handles,
      () => super._storePrefillMultimodal(handles, sepTokens, prompts, inputs, audioLimits),
      results => results.reduce((sum, result) => sum + result.tokensDecoded, 0));
  }

  async _cellsMultimodal(sep: number[], prompt: string, inputs: MultimodalInput[], audioLimits?: AudioLimits): Promise<number> {
    return this.observeNative('cellsMultimodal', [],
      () => super._cellsMultimodal(sep, prompt, inputs, audioLimits),
      cells => cells);
  }

  async _storeCommit(handles: number[], tokens: number[]): Promise<void> {
    return this.observeNative('commit', handles, async () => {
      if (this.throwOnCommitToken != null && tokens.includes(this.throwOnCommitToken)) {
        throw new Error('llama_decode failed: no KV slot (mock OOM)');
      }
      await super._storeCommit(handles, tokens);
    }, () => tokens.length);
  }

  /** A fast-forward is synchronous, and the kernel requires that no native work be in flight while it runs:
   *  recorded as a call of no length, so the overlap and pause checks read it against the decodes around it. */
  override _branchFastForward(parentHandle: number, childHandle: number): void {
    this.noteGrammar({ kind: 'inherit', handle: parentHandle, from: childHandle });
    const at = performance.now();
    this.nativeCalls.push({
      seq: this._seq++, op: 'fastForward', tStart: at, tEnd: at,
      branchCount: 2, handles: [parentHandle, childHandle], tokenCount: 0,
    });
    super._branchFastForward(parentHandle, childHandle);
  }

  /** Handles of every branch not yet disposed — what a fork leak looks like. */
  liveHandles(): number[] {
    return [...this._branches].filter(([, b]) => !b.disposed).map(([h]) => h);
  }

  /** A branch's decode position (0 for an unknown handle), for cell arithmetic. */
  positionOf(handle: number): number {
    return this._branchGetPosition(handle);
  }
}

function createInstrumentedMockSdk(opts: { nCtx?: number; cellsUsed?: number; nSeqMax?: number }) {
  const ctx = new InstrumentedMockSessionContext(opts);
  const store = new BranchStore(ctx);
  const root = Branch.create(ctx, 0);
  return { ctx, store, root };
}

/** Deterministic token sequence for a spawned agent. Terminate with STOP. */
export interface AgentScript {
  /** Tokens returned by produceSync in order. Exhaustion returns STOP. */
  tokens: number[];
  /** If set, parseChatOutput returns this tool call when isStop fires. */
  toolCall?: { name: string; arguments: string; id?: string };
  /**
   * If set, parseChatOutput ALSO returns this tool call during isPartial
   * parses — latching `agent.currentTool` on the first observe() call.
   * Used to test terminal-tool-protection / absolute-floor interactions.
   */
  partialToolCall?: { name: string; arguments: string; id?: string };
  /** If set, parseChatOutput returns this content (free-text path). */
  content?: string;
  /**
   * The script of a speculative agent, which samples on a fork of its branch and gets a new one each time its
   * work is kept. Those forks continue this script where the last left off; without the mark a fork of the
   * agent's branch is taken for another agent forked from it, and given the next script.
   */
  speculative?: boolean;
}

export interface PoolSpec {
  nCtx?: number;
  cellsUsed?: number;
  /** Sequences the context has, the root's included; unbudgeted when absent. */
  nSeqMax?: number;
  /** Per-fork token script, indexed by fork order (0 = first forked agent). */
  scripts: AgentScript[];
  policy: AgentPolicy;
  tools?: Map<string, Tool>;
  toolsJson?: string;
  /** The pool's terminal tool name — read by `runPool`. */
  terminalToolName?: string;
  maxTurns?: number;
  maxConcurrentTools?: number;
  taskCount?: number;
  /** See `AgentPoolOptions.capacity`: how many spawns may be alive at once. */
  capacity?: number;
  /**
   * The agent whose tool opened this pool, published on `CallingAgent` — what a
   * real nested pool (a Delegate) has and a bare `runPool` does not. The pool
   * reads it once, at spawn, and hangs it on every agent as `Agent.parent`; the
   * receipts a lineage attends over walk that chain.
   */
  callingAgent?: Agent;
  orchestrate?: Orchestrator;
  trace?: boolean;
  pruneOnReturn?: boolean;
  /** See `AgentPoolOptions.enableThinking`. @default false */
  enableThinking?: boolean;
  /**
   * If set, the harness provides a `WindDown` signal to the pool and `.send()`s
   * it from the drain loop the FIRST time this predicate returns true for a
   * channel event (`count` = 1-based event index). Drives the graceful-wind-down
   * scenarios — e.g. fire on the first `agent:spawn` to reap the active cohort.
   */
  windDownAfter?: (ev: AgentEvent, count: number) => boolean;
  /**
   * Like {@link windDownAfter}, but fires the per-agent `CancelAgent` signal with the
   * returned agentId the FIRST time this predicate returns a non-null id (null = skip).
   * Drives the cancel scenario — e.g. fire on the agent's `agent:spawn` to discard it.
   */
  cancelAfter?: (ev: AgentEvent, count: number) => number | null;
  /**
   * Fire `Pause(true)` the FIRST time this predicate matches, await
   * {@link whilePaused} (the world is frozen — resolve deferred tools,
   * assert nothing settles), then fire `Pause(false)`. Resume cannot be
   * event-driven: no events flow while paused — which is the feature.
   */
  pauseAfter?: (ev: AgentEvent, count: number) => boolean;
  /** Runs while the world is frozen. `h.cancel(agentId)` fires the
   *  CancelAgent signal — cancels drain INSIDE the hold (reclamation is
   *  not progression), so the cancelled lane fails live during the pause. */
  whilePaused?: (h: { cancel: (agentId: number) => void }) => Promise<void>;
  /**
   * Escape hatch to wrap/override any `ctx` method AFTER the instrumented mock is
   * built but BEFORE the pool runs — the same affordance the harness uses
   * internally for `_branchSample` / `parseChatOutput`. Recovery scenarios use it
   * to make `tokenToText` spell out a parseable report (so the in-loop recovery
   * SETS a result, as the real model would) and to capture the report grammar's
   * `maxLength` budget out of `jsonSchemaToGrammar`.
   */
  instrument?: (ctx: InstrumentedMockSessionContext) => void;
  /**
   * The run's content store. Defaults to an in-memory one, so media WORKS by
   * default — previously the harness set neither context, `Ingress` fell back
   * to `NoContentIngress`, every media path rejected, and the throw unwound to
   * the tick loop's own catch, which closes with a partial result and no
   * error. A media invariant written against that would have passed vacuously.
   */
  attachments?: AttachmentStore;
  /** See `AgentPoolOptions.attachments`: the roots the host stages the pool with, available to every tool call. */
  available?: readonly Attachment[];
  /**
   * The run's ingress. Defaults to `rawIngress` over `attachments` — it
   * commits bytes verbatim, exercising the RAIL without pulling `sharp` into
   * the agents test run. Pass a rejecting one to exercise the barrier.
   */
  ingress?: ContentIngress;
  /** Capture a thrown pool run into `PoolRun.error` instead of rejecting — for scenarios
   *  that expect a throw AND need the events emitted before it. Default: re-throw (fail-loud). */
  captureError?: boolean;
  /**
   * Install a `GrantStoreCtx` holding exactly these tool names, so a `protected`
   * tool can be exercised on its GRANTED branch. Absent = no store, which is the
   * pool's fail-closed default (every protected tool denied).
   */
  grants?: readonly string[];
  /**
   * Hands the scenario the signal senders themselves, so a signal can be fired
   * from INSIDE an instrumented native call — the one place the event-driven
   * `windDownAfter` cannot reach, since no event flows while a prefill is
   * suspended. Providing it installs the `WindDown` context.
   */
  signals?: (s: { windDown: () => void }) => void;
}

/**
 * Run a real useAgentPool against an instrumented MockSessionContext and
 * capture trace events, channel events, and native-call timing.
 *
 * The returned PoolRun is the sole input to invariant predicates.
 */
export async function runPool(spec: PoolSpec): Promise<PoolRun> {
  const { ctx, store, root } = createInstrumentedMockSdk({
    nCtx: spec.nCtx,
    cellsUsed: spec.cellsUsed,
    nSeqMax: spec.nSeqMax,
  });
  // What the scripted model writes on each branch is its agent's script, by fork order: the mock carries it as it
  // carries the branch's contents (`ScriptedTurn`), and counts the tokens it has had committed. A script's stops are
  // not committed, so the script counts those it has written past itself, and keeps the text of the turn each stop
  // ended: what a parse of that turn presents.
  type Scripted = { index: number; owner: number; stops: number; from: number; last: string | null };
  let forkCount = 0;

  // A speculative agent samples on a fork of its branch, and that fork is replaced each time its work is kept. Such
  // a fork is the same scripted model going on: it is made from the agent's own branch, the mock has handed it the
  // turn, and no other live child of that branch carries it. Any other fork, another agent's among them, is the next
  // script.
  const origFork = ctx._branchFork.bind(ctx);
  ctx._branchFork = (parentHandle: number): number => {
    const handle = origFork(parentHandle);
    ctx.noteGrammar({ kind: 'inherit', handle, from: parentHandle });
    const turn = ctx.scriptedTurn<Scripted>(handle);
    const carried = (child: number): boolean => child !== handle && ctx.scriptedTurn<Scripted>(child)?.script === turn?.script;
    const goesOn = turn !== undefined && spec.scripts[turn.script.index]?.speculative === true
      && turn.script.owner === parentHandle && !ctx._branchChildren(parentHandle).some(carried);
    if (!goesOn) ctx.beginScriptedTurn<Scripted>(handle, { index: forkCount++, owner: handle, stops: 0, from: 0, last: null });
    return handle;
  };

  // parseChatOutput receives the raw string of the turn it is parsing, not the
  // branch handle. The turn's text identifies its script: each script keeps the
  // text of the turn its last stop ended, and the parse looks up the script whose
  // last turn produced exactly this output. The script sampled LAST is only the
  // fallback, for a turn nothing else could have produced — it is not the
  // rule, because an extracting agent's strict parse is deferred past its
  // siblings' samples (`apply.ts` `finishExtraction`), and two recoveries
  // stopping in one tick would both read whichever branch sampled last.
  const scripts: Scripted[] = [];
  let lastSampled: Scripted | undefined;
  ctx._branchSample = (sampled: number): number => {
    ctx.noteGrammar({ kind: 'sample', handle: sampled });
    const turn = ctx.scriptedTurn<Scripted>(sampled);
    const script = turn?.script;
    lastSampled = script;
    if (script && !scripts.includes(script)) scripts.push(script);
    const tokens = script ? spec.scripts[script.index]?.tokens ?? [STOP] : [STOP];
    // Read from what the branch holds: a sample that was not written comes back the same.
    const at = (turn?.written ?? 0) + (script?.stops ?? 0);
    const token = at < tokens.length ? tokens[at]! : STOP;
    if (script && token === STOP && at < tokens.length) {
      script.last = tokens.slice(script.from, at).map((t) => ctx.tokenToText(t)).join('');
      script.stops++;
      script.from = at + 1;
    }
    return token;
  };
  const scriptOf = (output: string): Scripted | undefined =>
    lastSampled?.last === output ? lastSampled : scripts.find((script) => script.last === output) ?? lastSampled;

  ctx.parseChatOutput = (
    output: string,
    _format: ChatFormat,
    opts?: ParseChatOutputOptions,
  ): ParseChatOutputResult => {
    // A partial parse runs on the branch mid-turn, right after its own sample; a strict parse may not.
    const scripted = opts?.isPartial ? lastSampled : scriptOf(output);
    const script = scripted ? spec.scripts[scripted.index] : undefined;
    if (opts?.isPartial) {
      // Partial parse — if the script declares a partialToolCall, latch it
      // so agent.observe() sets currentTool. Used for terminal-tool-protection
      // scenarios where we need the protection path to engage.
      if (script?.partialToolCall) {
        return {
          content: '',
          reasoningContent: '',
          toolCalls: [{ ...script.partialToolCall, id: script.partialToolCall.id ?? 'c1' }],
        };
      }
      return { content: '', reasoningContent: '', toolCalls: [] };
    }
    if (script?.toolCall) {
      return {
        content: '',
        reasoningContent: '',
        toolCalls: [{ ...script.toolCall, id: script.toolCall.id ?? 'c1' }],
      };
    }
    return { content: script?.content ?? '', reasoningContent: '', toolCalls: [] };
  };

  // AFTER the fork/sample/parse wiring, not before it. The previous call site
  // ran first, so an `instrument` that overrode `_branchSample` or
  // `parseChatOutput` was silently clobbered by the harness a few lines later
  // — while its own docstring promised it was the same affordance the harness
  // uses. Plain field writes (`mockImageCells`, `throwOnCommitToken`) were
  // unaffected, which is why nothing noticed.
  spec.instrument?.(ctx);

  // Record the handle every parse hands back, whoever answers the parse: the harness's default above or a
  // scenario's own override. The recording wraps the final function, so an override cannot drop it.
  const answerParse = ctx.parseChatOutput.bind(ctx);
  ctx.parseChatOutput = (output: string, format: ChatFormat, opts?: ParseChatOutputOptions): ParseChatOutputResult => {
    ctx.parsersParsed.push(opts?.parser);
    return answerParse(output, format, opts);
  };

  const trace = new CapturingTraceWriter();
  const channelEvents: AgentEvent[] = [];

  const rootTokens = ctx.tokenizeSync('system prompt');
  await root.prefill(rootTokens);

  const toolsJson = spec.toolsJson ?? (spec.tools && spec.tools.size > 0
    ? JSON.stringify([...spec.tools.values()].map(t => t.schema))
    : '');

  let result: AgentPoolResult;
  let poolError: unknown;
  try {
  result = await run(function* () {
    yield* Ctx.set(ctx as any);
    yield* Store.set(store);
    const events: Channel<AgentEvent, void> = createChannel();
    yield* Events.set(events as any);
    yield* Trace.set(trace);
    if (spec.callingAgent) yield* CallingAgent.set(spec.callingAgent);
    // Media contexts, always installed. A real harness that accepts media wires
    // both; a harness that does not never reaches them, and an in-memory store
    // costs a text-only run nothing.
    const contentStore = spec.attachments ?? new MemoryAttachmentStore();
    yield* Attachments.set(contentStore);
    yield* Ingress.set(spec.ingress ?? rawIngress(contentStore));
    if (spec.grants) yield* GrantStoreCtx.set(grantStoreOf(spec.grants));
    const windDownSignal = createSignal<void, void>();
    if (spec.windDownAfter || spec.signals) yield* WindDown.set(windDownSignal);
    spec.signals?.({ windDown: () => windDownSignal.send() });
    const cancelSignal = createSignal<{ agentId: number }, void>();
    if (spec.cancelAfter || spec.pauseAfter) yield* CancelAgent.set(cancelSignal);
    const pauseSignal = createSignal<boolean, void>();
    if (spec.pauseAfter) yield* Pause.set(pauseSignal);

    const taskCount = spec.taskCount ?? spec.scripts.length;
    const taskSpecs = Array.from({ length: taskCount }, (_, i) => ({
      content: `Task ${i}`,
      systemPrompt: 'You are an agent.',
      seed: i,
    }));
    const orchestrate = spec.orchestrate ?? parallel(taskSpecs);

    return yield* scoped(function* () {
      const sub = yield* useAgentPool({
        spine: root,
        orchestrate,
        toolsJson,
        tools: spec.tools ?? new Map(),
        policy: spec.policy,
        maxTurns: spec.maxTurns ?? 100,
        maxConcurrentTools: spec.maxConcurrentTools,
        terminalToolName: spec.terminalToolName,
        trace: spec.trace ?? false,
        pruneOnReturn: spec.pruneOnReturn ?? false,
        capacity: spec.capacity,
        enableThinking: spec.enableThinking,
        attachments: spec.available,
      });
      let next = yield* sub.next();
      let evCount = 0;
      let windDownFired = false;
      let cancelFired = false;
      let pauseFired = false;
      // The controller waits on the OBSERVED run:paused — a fixed sleep
      // cannot establish that the pool reached its hold on a slow tick.
      const pausedSeen = createSignal<void, void>();
      while (!next.done) {
        channelEvents.push(next.value);
        evCount++;
        if (!windDownFired && spec.windDownAfter?.(next.value, evCount)) {
          windDownFired = true;
          windDownSignal.send();
        }
        if (!cancelFired && spec.cancelAfter) {
          const cancelId = spec.cancelAfter(next.value, evCount);
          if (cancelId != null) {
            cancelFired = true;
            cancelSignal.send({ agentId: cancelId });
          }
        }
        if (next.value.type === 'run:paused') pausedSeen.send();
        if (!pauseFired && spec.pauseAfter?.(next.value, evCount)) {
          pauseFired = true;
          // The controller runs on its OWN fiber so this drain loop keeps
          // consuming (the real UI never stops nexting) — the hold truly
          // holds through whilePaused, and in-hold work (cancel drains)
          // flows out as events while frozen. It proceeds only once the
          // drain loop has SEEN run:paused — deterministic, not timed.
          yield* spawn(function* () {
            const seen = yield* pausedSeen;
            pauseSignal.send(true);
            yield* seen.next();
            if (spec.whilePaused) {
              yield* call(() => spec.whilePaused!({
                cancel: (agentId: number) => cancelSignal.send({ agentId }),
              }));
            }
            pauseSignal.send(false);
          });
        }
        next = yield* sub.next();
      }
      return next.value;
    });
  });
  } catch (e) {
    // Default: RE-THROW (fail-loud — an unexpected pool throw must surface, e.g. the
    // hardLimit<nBatch startup invariant). Scenarios that expect a throw AND need the
    // events emitted before it opt in via `captureError`.
    if (!spec.captureError) throw e;
    poolError = e;
    result = { agents: [] } as unknown as AgentPoolResult;
  }

  return {
    result,
    error: poolError,
    traceEvents: trace.events,
    channelEvents,
    nativeCalls: ctx.nativeCalls,
    grammarEvents: ctx.grammarEvents,
    parsers: { formatted: ctx.parsersFormatted, parsed: ctx.parsersParsed },
    ctx,
    rootHandle: root.handle,
  };
}

/** An in-memory `GrantStore` holding a fixed set of grants — the literal a harness would install. */
function grantStoreOf(names: readonly string[]): GrantStore {
  const held = new Set(names);
  return {
    *has(toolName) { return held.has(toolName); },
    *grant(toolName) { held.add(toolName); },
    *revoke(toolName) { held.delete(toolName); },
    *granted() { return [...held]; },
  };
}

// Re-export orchestrator factories for scenario/property convenience.
export { parallel, chain };
export { STOP };
