import type { Operation } from 'effection';
import type { SessionContext, ParsedToolCall, ParseChatOutputResult } from '@lloyal-labs/sdk';
import { buildToolResultDelta, buildUserDelta, decodeErrorOf } from '@lloyal-labs/sdk';
import { isAttended, parseHistoryArgs } from './Agent';
import type { Agent } from './Agent';
import type { AgentPolicy, PolicyConfig } from './AgentPolicy';
import type { Tool } from './Tool';
import { TOOL_IMAGE_ERROR_KEY } from './Tool';
import type { Emitter, Transition } from './emit';
import { decideBeforeDispatch, decideOnReturn, AUTH_REJECT_GUARD, type Frame, type Resolved } from './hooks';
import { captured, salvageTerminalResult } from './capture';
import { ContextPressure } from './pressure';
import { recoveryFor, nudgeItem } from './scheduler';
import {
  type Schedule, type Outputs, type Pending, type Drop, type Recovery, type PrefillItem, type RefusedSpawn,
  type PrefillOutcome, type Ladder, type DropReason, type SettleFailure,
  alive, classifyRc, isFatalRc, spawnCells, mutationRail, isSpineMutationQueued, settleSpineMutation, MAX_DEFER_ATTEMPTS, BACKEND_TRIPWIRE_N, MAX_HEAL_ATTEMPTS, MAX_RETURNS_REJECTED,
} from './state';
import { ClosedTurnRefused, EvictionRefused, ExtensionRefused, SpawnRefused } from './spawns';
import type { SpawnLedger } from './spawns';
import type { PressureThresholds } from './types';

/**
 * The interpreter: turns decisions and outcomes into agent transitions.
 *
 * Two entry points, one per half of the tick. {@link Applier.applySchedule}
 * enacts what the scheduler decided BEFORE the store runs (drops, finishes,
 * the stall-break, rejections); {@link Applier.applyOutputs} interprets what the
 * store gave back (the ladder on failed prefills, stopped agents through the
 * gates and then `policy.onProduced`, the commit). Both write agents only through their
 * methods and announce every change through the one {@link Emitter}.
 */

export interface ApplyDeps {
  ctx: SessionContext;
  policy: AgentPolicy;
  config: PolicyConfig;
  tools: Map<string, Tool>;
  /** The framework's contributor to a call's lifecycle. With the called tool
   *  and the policy, what a gate consults. */
  frame: Frame;
  emit: Emitter;
  pending: Pending;
  /** The ledger of spawns: a refusal settles the request's entry there. */
  spawns: SpawnLedger;
  ladder: Ladder;
  recoveryBudget?: number;
  terminalToolName?: string;
  pruneOnReturn: boolean;
  pressureOpts: PressureThresholds;
  totals: { toolCalls: number; steps: number };
}

export { stripDanglingToolCall, closeOpenFence, repairCapture, extractTerminalResult, salvageTerminalResult } from './capture';

export class Applier {
  constructor(private readonly d: ApplyDeps) {}

  // ── Before the store runs ──────────────────────────────────────

  *applySchedule(S: Schedule): Operation<void> {
    for (const drop of S.drops) yield* this.enactDrop(drop, S);
    for (const a of S.finishes) yield* this.finishExtraction(a);
    for (const o of S.stall) {
      // The nudge record captures "policy consulted, returned nudge" whether
      // or not the nudge was actionable; the drop it fell into follows.
      if (o.nudge) {
        yield* this.d.emit.emit({ kind: 'nudged', agent: o.agent, reason: 'settle_reject', message: o.nudge.message, tool: o.nudge.tool, args: o.nudge.args });
        if (o.nudge.replacement) o.agent.incrementTurns();
      }
      if (o.drop) yield* this.enactDrop(o.drop, S);
    }
    for (const r of S.abandoned) {
      // The drain reports with what agents HAVE: an honest failure settles
      // through the normal path and the next reap recovers the report. It says
      // what the pool knows — the call was parked and the run is winding down —
      // and diagnoses nothing: any hook may ask for a retry, for any completion.
      const result = { error: `${r.tc.name} did not complete before the run began winding down.` };
      const resultStr = JSON.stringify(result);
      yield* this.d.emit.emit({ kind: 'toolTold', agent: r.agent, tool: r.tc.name, resultStr });
      const tokens = buildToolResultDelta(this.d.ctx, resultStr, r.callId, { enableThinking: r.agent.fmt.enableThinking });
      this.d.emit.trace({ kind: 'toolResult', agent: r.agent, tool: r.tc.name, result, cells: tokens.length, durationMs: 0 });
      this.d.pending.items.push({ kind: 'toolResult', rail: 'token', agent: r.agent, tokens, toolName: r.tc.name, callId: r.callId, args: r.tc.arguments, result });
    }
    this.refuseSpawns(S.refusedSpawns);
    for (const { req: m, reason } of S.rejectedSpine) {
      if (!isSpineMutationQueued(m)) continue;
      const rail = mutationRail(m);
      if (rail === 'evict') {
        settleSpineMutation(m.lifecycle, () => {
          this.d.emit.trace({ kind: 'spineEvictRefused', ...(m.kind === 'evict' ? { p0: m.p0, p1: m.p1 } : {}), reason });
          m.reject(new EvictionRefused(reason));
        });
      } else if (rail === 'token' && m.kind === 'append') {
        settleSpineMutation(m.lifecycle, () => {
          this.d.emit.trace({ kind: 'extensionRefused', userContent: m.userContent, tokens: m.tokens.length });
          m.reject(new ExtensionRefused(m.tokens.length));
        });
      } else if (rail === 'token' && m.kind === 'assistant') {
        settleSpineMutation(m.lifecycle, () => {
          this.d.emit.trace({ kind: 'assistantTurnRefused', reason: 'pressure' });
          m.reject(new Error('useAgentPool: assistant spine turn refused: pressure'));
        });
      } else {
        const cells = m.kind === 'closedTurn' ? (m.plan?.cells ?? 0) : m.kind === 'append' ? m.tokens.length : 0;
        settleSpineMutation(m.lifecycle, () => {
          this.d.emit.trace({ kind: 'closedTurnRefused', cells, reason });
          m.reject(new ClosedTurnRefused(cells, reason));
        });
      }
    }
  }

  /** Spawns the pool could not seat: the record, the entry settled, and the
   *  spawner told — a heal's refusal leaves the original's failure standing and
   *  tells nobody, since nobody awaits it. */
  private refuseSpawns(refused: RefusedSpawn[]): void {
    for (const { req, reason, detail } of refused) {
      const entry = this.d.spawns.at(req.index);
      if (!req.discarded) {
        this.d.emit.trace({ kind: 'spawnRefused', index: req.index, key: req.key, reason, cells: spawnCells(req), of: req.replay?.of });
      }
      const outcome = this.d.spawns.refuse(entry, reason);
      if (!req.discarded && !req.replay) req.reject(new SpawnRefused(reason, outcome, detail));
    }
  }

  /** One drop, whatever decided it: the record, then the recovery it carries. */
  *enactDrop(d: Drop, S: Schedule): Operation<void> {
    const a = d.agent;
    if (d.reason === 'user_cancel') {
      yield* this.d.emit.emit({ kind: 'cancelled', agent: a });
      a.failed = 'user_cancel';
      a.transition('idle');
      a.pruneRequested = true;
      return;
    }
    if (d.exitReason) a.exitReason = d.exitReason;
    yield* this.d.emit.emit({ kind: 'drop', agent: a, reason: d.reason, done: d.done });
    yield* this.recover(a, d.recovery, d.reason);
    void S;
  }

  /** Enact the recovery decided for an agent whose span has ended. */
  *recover(a: Agent, recovery: Recovery, reason: DropReason | null): Operation<void> {
    switch (recovery.type) {
      case 'none':
        return;
      case 'salvage': {
        // Mid-terminal-call: parse what it already emitted; no further decode.
        // `rawOutput` is the report turn alone (resetTurn cleared the rest).
        const produced = reason === 'terminal_cap' ? a.turnTokens : this.d.ctx.tokenizeSync(a.rawOutput, false).length;
        yield* this.finishRecovery(a, a.rawOutput, produced);
        a.transition('idle');
        a.pruneRequested = true;
        return;
      }
      case 'skip': {
        // `agent:done` already fired; without a terminal event the consumer
        // would orphan the agent in an eternal "recovering" state.
        yield* this.d.emit.emit({ kind: 'recoveryFailed', agent: a, reason: 'recovery_skipped', outputExcerpt: a.rawOutput.slice(0, 200) });
        a.failed = 'recovery_skipped';
        a.pruneRequested = true;
        if (a.status !== 'idle') a.transition('idle');
        return;
      }
      case 'extract': {
        // The recovery turn is a pending item. The agent is parked BEFORE
        // anything else happens, so it never passes through `idle` on the way
        // — an orchestrator waiting on it would otherwise resume against a
        // result that does not exist yet.
        // A reaped agent is asked to report, not to deliberate. What the template makes of
        // that is its own business — Qwen renders a CLOSED EMPTY reasoning block rather than
        // omitting one — so the prompt it produced is kept verbatim and parsed against later,
        // never re-derived from the agent's own.
        const { tokens, generationPrompt } = buildUserDelta(this.d.ctx, recovery.action.prompt.content, { system: recovery.action.prompt.systemPrompt, enableThinking: false });
        a.incrementTurns();
        if (a.status !== 'awaiting_tool') a.transition('awaiting_tool');
        a.markExtracting(recovery.budget, recovery.serial, generationPrompt);
        a.resetTurn();
        this.d.pending.items.push({ kind: 'recovery', rail: 'token', agent: a, tokens, toolName: 'recovery', callId: `recovery:${a.id}`, args: '' });
        return;
      }
    }
  }

  /** A finished (or token-stopped) in-loop report: extract, idle, free the branch. */
  *finishExtraction(a: Agent): Operation<void> {
    yield* this.finishRecovery(a, a.rawOutput, a.recoveryTokens);
    a.transition('idle');
    a.pruneRequested = true;
  }

  /** Parse a recovery output, set the result (source `recovery`), announce. */
  *finishRecovery(a: Agent, output: string, producedTokens: number): Operation<boolean> {
    // The raw output rides on the trace: a salvage or a token-stopped report is reproducible after the fact.
    yield* this.d.emit.emit({ kind: 'recoveryProduce', agent: a, tokenCount: producedTokens, outputLength: output.length, rawOutput: output });
    // Parse the turn that was actually BUILT. A salvage reads the agent's own report turn, so
    // the agent's prompt is right; an `extract` turn was built from a different prompt, and
    // parsing it against the agent's makes the parser read the whole answer — a complete
    // terminal call included — as reasoning, and the report is discarded as absent. `null`
    // is the only absence here: an empty prompt a formatter produced is a prompt.
    const generationPrompt = a.extracting && a.recoveryGenerationPrompt !== null
      ? a.recoveryGenerationPrompt : a.fmt.generationPrompt;
    const parsed = this.d.ctx.parseChatOutput(output, a.fmt.format, {
      generationPrompt, parser: a.fmt.parser,
    });
    // Read the way the voluntary path reads: with a terminal tool designated
    // the report MUST be that tool's call; without one, whatever the model
    // produced — a call's result if it made one, else its prose (the twin of
    // `free_text_return`). A terminal call passes through the return position
    // like a voluntary one, so whatever output ends the turn captures it the
    // same way; a rejection cannot be issued here — the agent is being reaped
    // and has no turn left — so the first accept stands, else the policy's capture.
    const terminal = this.d.terminalToolName;
    const call = terminal ? parsed.toolCalls.find(c => c.name === terminal) : parsed.toolCalls[0];
    const returned = call ? decideOnReturn(
        { agent: a, tool: call.name, args: parseHistoryArgs(call.arguments), raw: call.arguments, result: salvageTerminalResult(call.arguments) },
        { frame: this.d.frame, tool: this.d.tools.get(call.name), policy: this.d.policy },
        { mayReject: false },
      ) : null;
    const result = returned ? (returned.decision as { type: 'accept'; result: string }).result
      : !terminal && parsed.content ? parsed.content : '';
    if (result) {
      a.setResult(captured(result, returned ? returned.by : 'frame', a.fmt.thinkingEndTags), 'recovery');
      yield* this.d.emit.emit({ kind: 'recovered', agent: a, result: a.result! });
      return true;
    }
    const reason = call ? 'empty_terminal_result' : 'no_terminal_call';
    yield* this.d.emit.emit({ kind: 'recoveryFailed', agent: a, reason, outputExcerpt: output.slice(0, 200) });
    a.failed = reason;
    return false;
  }

  // ── After the store ran ────────────────────────────────────────

  *applyOutputs(out: Outputs, S: Schedule): Operation<void> {
    this.refuseSpawns(out.spawnRefused);
    if (out.tokenRail && !out.tokenRail.outcome.ok) yield* this.tokenRailFailed(out.tokenRail.items, out.tokenRail.outcome);
    for (const { item, outcome } of out.mediaRail) if (!outcome.ok) yield* this.mediaEntryFailed(item, outcome);

    for (const p of out.produced) {
      if (!p.isStop) continue;
      yield* this.stopped(p.agent, p.parsed, S);
    }

    if (out.commit) yield* this.committed(out.commit, S);
    if (out.fatal) throw out.fatal.err;
  }

  /** The batched commit's outcome: a landed step, or the ladder's reading of
   *  why it did not land. rc 1 left every branch in the batch intact (the
   *  native rollback restores sampler, grammar, metrics and revision), so the
   *  failure is recoverable and the batch gives way: each of its agents takes
   *  the terminal rung, pruned and announced, its partial report never an
   *  outcome, while the rest of the pool goes on. A fatal rc still closes the
   *  pool partial. */
  private *committed(c: NonNullable<Outputs['commit']>, S: Schedule): Operation<void> {
    if (c.outcome.ok) {
      this.d.totals.steps++;
      yield* this.d.emit.emit({ kind: 'tick', activeAgents: this.countAlive(S), pressure: c.pressure! });
      return;
    }
    const o = c.outcome;
    if (classifyRc(o.rc, o.partial, this.d.ladder.backendSuspect) === 'fatal') {
      if (isFatalRc(o.rc)) this.d.ladder.consecutiveFatalRc++;
      // KV exhausted mid-report: announce each in-flight extractor failed
      // BEFORE the pool closes partial, else the UI spins on "writing report".
      const reason = `scope_error: ${o.message}`;
      for (const a of this.agentsOf(S)) {
        if (!a.extracting || a.status !== 'active') continue;
        yield* this.d.emit.emit({ kind: 'recoveryFailed', agent: a, reason, outputExcerpt: a.rawOutput.slice(0, 200) });
        a.failed = reason;
      }
      throw o.err;
    }
    for (const a of c.agents) yield* this.failSettled(a, 'commit_failed', o.message, o.rc);
  }

  private countAlive(S: Schedule): number {
    return this.agentsOf(S).filter(alive).length;
  }

  /** Every agent the pool holds — the scheduler's view of the roster. */
  private agentsOf(S: Schedule): readonly Agent[] {
    return S.roster;
  }

  /** The agent hit its stop token: the turn is over; the gates, then the policy, decide. */
  private *stopped(a: Agent, parsed: ParseChatOutputResult | null, S: Schedule): Operation<void> {
    if (a.extracting || !parsed) { yield* this.finishExtraction(a); return; }
    yield* this.d.emit.emit({ kind: 'turn', agent: a, parsed });
    a.records.push({ kind: 'assistant', text: a.rawOutput });
    // Gates run on what the model emitted, before the policy routes it: a
    // refusal is the turn's outcome and the policy is not consulted, so a
    // gate's message beats a budget nudge. The terminal tool is not a dispatch
    // and is not gated here. The call's values are captured now; what the
    // policy hands back is compared against them below, so a call the policy
    // swapped, mutated in place or made up is gated before it is queued.
    const emitted = parsed.toolCalls[0] as ParsedToolCall | undefined;
    const checked: ParsedToolCall | undefined =
      emitted && emitted.name !== this.d.terminalToolName ? { ...emitted } : undefined;
    if (checked) {
      const refusal = this.gate(checked, a, S.roster);
      if (refusal) { yield* this.refused(a, checked, refusal); return; }
    }
    const action = this.d.policy.onProduced(a, parsed, S.pressure, this.d.config);
    switch (action.type) {
      case 'free_text_return':
        yield* this.d.emit.emit(endInProse(a, captured(action.content, 'frame', a.fmt.thinkingEndTags)));
        return;
      case 'idle': {
        // The span ends here, and so does the decision: every drop decides its
        // recovery at the drop, in every shape. The agent parks on its recovery
        // turn without passing through `idle`, so an orchestrator waiting on it
        // resumes against the recovered result, never a missing one.
        const reason: DropReason | null = action.reason === 'free_text_stop' ? null
          : action.reason === 'max_turns' ? 'maxTurns' : 'pressure_softcut';
        const exitReason = reason === 'maxTurns' || reason === 'pressure_softcut' ? reason : undefined;
        yield* this.enactDrop({
          agent: a, reason, done: true, exitReason,
          recovery: recoveryFor(a, this.d.policy, S.pressure, S.alive, S.mode, this.d.recoveryBudget),
        }, S);
        return;
      }
      case 'nudge':
        yield* this.nudge(a, action.message, emitted);
        return;
      case 'return': {
        const tc = action.call ?? parsed.toolCalls[0];
        // May the call end the turn, and what the result becomes: the tool's own
        // check, a harness's floor, then the frame. The frame's bound on a
        // rejection is the framework's: one per agent, and none once the context
        // or the turn cap is exhausted — a rejected return costs a turn the agent
        // must have left.
        const exhausted = a.turns >= this.d.config.maxTurns || S.pressure.headroom < 0 || S.pressure.critical;
        const { decision, by } = decideOnReturn(
          { agent: a, tool: tc.name, args: parseHistoryArgs(tc.arguments), raw: tc.arguments, result: action.result },
          { frame: this.d.frame, tool: this.d.tools.get(tc.name), policy: this.d.policy },
          { mayReject: a.returnsRejected < MAX_RETURNS_REJECTED && !exhausted },
        );
        if (decision.type === 'reject') {
          a.returnsRejected++;
          yield* this.nudge(a, decision.message, tc);
          return;
        }
        a.setResult(captured(decision.result, by, a.fmt.thinkingEndTags), 'voluntary_return');
        a.transition('idle');
        a.incrementToolCalls();
        this.d.totals.toolCalls++;
        yield* this.d.emit.emit({ kind: 'returned', agent: a, via: { tool: this.d.terminalToolName!, args: tc.arguments } });
        if (this.d.pruneOnReturn) a.pruneRequested = true;
        return;
      }
      case 'tool_call': {
        // What is queued is the pool's own copy of the call the policy chose,
        // gated unless it is, value for value, the call gated above.
        const chosen: ParsedToolCall = { ...action.tc };
        const same = checked !== undefined
          && chosen.id === checked.id && chosen.name === checked.name && chosen.arguments === checked.arguments;
        if (!same) {
          const refusal = this.gate(chosen, a, S.roster);
          if (refusal) { yield* this.refused(a, chosen, refusal); return; }
        }
        a.transition('awaiting_tool');
        this.d.pending.dispatches.push({ agent: a, tc: chosen });
        a.resetTurn();
        return;
      }
    }
  }

  /** May this call run: the frame's gates, the called tool's, the policy's. */
  private gate(tc: ParsedToolCall, agent: Agent, roster: readonly Agent[]) {
    return decideBeforeDispatch({ tc, agent, roster, frame: this.d.frame, tool: this.d.tools.get(tc.name), policy: this.d.policy });
  }

  /** A gate refused the call: the authorization record when the FRAME's gate
   *  did — by who decided, never by the published name, which any gate may
   *  carry — then the nudge in the call's place, attributed to that call. */
  private *refused(a: Agent, call: ParsedToolCall, r: Resolved<{ message: string; guard: string }>): Operation<void> {
    if (r.by === 'frame' && r.decision.guard === AUTH_REJECT_GUARD) {
      yield* this.d.emit.emit({ kind: 'authRejected', agent: a, attemptedTool: call.name });
    }
    yield* this.nudge(a, r.decision.message, call, r.decision.guard);
  }

  /** Replace a call with a compact error payload the model reads next turn;
   *  the record names the gate when one refused it. */
  private *nudge(a: Agent, message: string, call: ParsedToolCall | undefined, guard?: string): Operation<void> {
    const callId = call?.id || `call_${a.toolCallCount}`;
    a.incrementTurns();
    a.transition('awaiting_tool');
    a.resetTurn();
    this.d.pending.items.push(nudgeItem(this.d.ctx, a, message, { tool: call?.name ?? '', callId, args: call?.arguments ?? '' }));
    yield* this.d.emit.emit({ kind: 'nudged', agent: a, reason: 'nudge', message, tool: call?.name, args: call?.arguments, guard });
  }

  // ── The ladder ─────────────────────────────────────────────────

  private *tokenRailFailed(items: PrefillItem[], o: PrefillOutcome & { ok: false }): Operation<void> {
    switch (classifyRc(o.rc, o.partial, this.d.ladder.backendSuspect)) {
      case 'fail':
        // An earlier chunk was prefilled and the error does not say which: the
        // cohort takes the per-agent terminal rather than decode those cells twice.
        for (const it of items) yield* this.failSettled(it.agent, 'tool_result_failed', `partial prefill: ${o.message}`, o.rc);
        return;
      case 'defer':
        for (const it of items) yield* this.defer(it, o.rc!, `deferral exhausted after ${MAX_DEFER_ATTEMPTS} attempts: ${o.message}`, 'tool_result_failed');
        return;
      case 'fatal':
        if (isFatalRc(o.rc)) this.d.ladder.consecutiveFatalRc++;
        throw o.err;
    }
  }

  private *mediaEntryFailed(it: PrefillItem, o: PrefillOutcome & { ok: false }): Operation<void> {
    const a = it.agent;
    if (o.rc === 1 && !o.partial && !this.d.ladder.backendSuspect) {
      yield* this.defer(it, o.rc, `deferral exhausted after ${MAX_DEFER_ATTEMPTS} attempts: ${o.message}`, 'media_prefill_failed');
      return;
    }
    if (o.rc === -1 && !o.partial && !this.d.ladder.backendSuspect) {
      // Invalid input, state restored: the item is deterministic and retrying
      // loops. Tell the model what it did not see, on the same channel the
      // no-projector path uses; the note lands as the next admission.
      const told = JSON.parse(it.resultStr!) as Record<string, unknown>;
      const note = { ...told, [TOOL_IMAGE_ERROR_KEY]:
        `${it.toolName} returned media the decoder rejected as invalid input. Work from the text, or use a different source.` };
      const noteStr = JSON.stringify(note);
      const tokens = buildToolResultDelta(this.d.ctx, noteStr, it.callId, { enableThinking: a.fmt.enableThinking });
      this.d.pending.items.push({ kind: 'toolResult', rail: 'token', agent: a, tokens, toolName: it.toolName, callId: it.callId, args: it.args, result: note, resultStr: noteStr });
      return;
    }
    if (isFatalRc(o.rc)) {
      this.d.ladder.consecutiveFatalRc++;
      if (this.d.ladder.consecutiveFatalRc >= BACKEND_TRIPWIRE_N) this.d.ladder.backendSuspect = true;
    }
    const detail = this.d.ladder.backendSuspect
      ? `${o.message} [backend suspect: ${this.d.ladder.consecutiveFatalRc} consecutive fatal decodes — recreate the backend]`
      : o.message;
    yield* this.failSettled(a, 'media_prefill_failed', detail, o.rc);
    // HEAL: the poison cost the agent its branch, not its task. Replay up to
    // the last COMPLETED transaction — the poisoned turn's own assistant text
    // is dropped so the replacement regenerates it and drives the tool itself.
    const attempt = a.healAttempt + 1;
    // A speculative agent is not healed: what its orchestrator kept of it cannot be carried to a replacement.
    if (!this.d.ladder.backendSuspect && attempt <= MAX_HEAL_ATTEMPTS && a.spec && !a.speculative) {
      // A nudge is on the record because it is on the branch; the lineage leaves it out, as the attended
      // history below does.
      const records = a.records.filter((r) => r.kind !== 'nudge');
      while (records.length > 0 && records[records.length - 1].kind === 'assistant') records.pop();
      // The ladder DECIDES the heal; the loop FORGES it at the next observe,
      // after the prune pass — a replacement forks the spine and needs the
      // lease this agent is about to give back. From there it is a spawn
      // wearing a lineage: priced whole, admitted by fit, replayed once its
      // suffix has been prefilled. Nobody awaits it.
      // Carry the attended entries so the replacement's ledger matches the KV
      // its records replay — a nudge or recovery turn delivered nothing.
      const history = a.toolHistory.filter(isAttended);
      // The fork point is read here, while the branch is live (the prune pass
      // runs at the next observe); a branch already gone gives a position no
      // parent can be at, and the forge stands the heal down.
      const forkHead = a.branch.disposed ? -1 : a.forkHead;
      const forkRevision = a.branch.disposed ? -1 : a.forkRevision;
      a.heal = { records, history, forkHead, forkRevision, of: a.id, ...(o.rc !== undefined ? { rc: o.rc } : {}), attempt };
    }
  }

  private *defer(it: PrefillItem, rc: number, exhaustedDetail: string, reason: 'media_prefill_failed' | 'tool_result_failed'): Operation<void> {
    const a = it.agent;
    const attempt = ++a.deferAttempts;
    if (attempt > MAX_DEFER_ATTEMPTS) { yield* this.failSettled(a, reason, exhaustedDetail, rc); return; }
    yield* this.d.emit.emit({ kind: 'deferred', agent: a, rc, attempt, pressure: new ContextPressure(this.d.ctx, this.d.pressureOpts) });
    this.d.pending.items.push(it);
  }

  *failSettled(a: Agent, reason: SettleFailure, detail: string, rc?: number): Operation<void> {
    yield* failSettled(this.d.emit, a, reason, detail, rc);
  }
}

/** A turn ends as the agent's answer in prose: its result, the end of its span, and the announcement the caller
 *  sends. Shared with the executor, which ends a turn this way when an `afterAdmit` hook ends it and when the spine
 *  takes a running agent's branch. `content` is the result as {@link captured}
 *  settled it. */
export function endInProse(a: Agent, content: string): Transition {
  a.setResult(content, 'free_text');
  a.transition('idle');
  return { kind: 'returned', agent: a, via: 'free_text' };
}

/** The ladder's bottom rung: the agent is DISCARDED — announced, pruned, never
 *  resumed. Shared with the executor's intake, whose failures carry the
 *  dispatch as their trace parent. */
export function* failSettled(
  emit: Emitter, a: Agent, reason: SettleFailure,
  detail: string, rc?: number, parentTraceId?: number,
): Operation<void> {
  yield* emit.emit({ kind: 'settleFailed', agent: a, reason, detail, rc, parentTraceId });
  a.failed = reason;
  a.pruneRequested = true;
  if (a.status !== 'idle') a.transition('idle');
}

export { decodeErrorOf };
export type { ParseChatOutputResult };
