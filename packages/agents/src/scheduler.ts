import type { SessionContext } from '@lloyal-labs/sdk';
import { buildToolResultDelta } from '@lloyal-labs/sdk';
import type { Agent } from './Agent';
import { parseHistoryArgs } from './Agent';
import type { AgentPolicy } from './AgentPolicy';
import { RECOVERY_PROMPT_OVERHEAD } from './AgentPolicy';
import type { Tool } from './Tool';
import { decideBeforeAdmit, type Frame } from './hooks';
import { type ContextPressure } from './pressure';
import {
  type TickState, type Schedule, type Pending, type PrefillItem, type Recovery, type SpineMutation,
  type StallOutcome, type Drop, type SpawnRequest, type RefusalReason, type RefusableSpineMutation, type RejectedSpineMutation,
  type DeferredRequest, type DeferralReason, emptyPending, itemCells, spawnCells, alive, prunable, reclaimable, owedParents,
  leases, keepsStretches, mutationCells, mutationRail, spineHeld, isRefusable, isEvictionMutation,
} from './state';

/**
 * The cohort decisions, as one pure function.
 *
 * The per-agent policy ({@link AgentPolicy}) answers questions about ONE
 * agent given a pressure value and never sees the cohort. Everything the
 * pool decides about the cohort — admission, kill ordering, recovery
 * concurrency, spawn gating, the stall-break — is here, reading a
 * {@link TickState} and returning a {@link Schedule}. Nothing here touches
 * the store or the wire; the one tokenizer call (a nudge's size) is
 * deterministic.
 */

/** Adaptive per-recovery budget bounds for cohort recovery when no explicit
 *  `recoveryBudget` is set: a fair share of the room above the floor across
 *  the live agents, clamped to [MIN, MAX]. A voluntary report is capped only
 *  by an explicit budget: a number the model was never told must not end a
 *  report the room can hold. */
export const MIN_RECOVERY_BUDGET = 128;
export const MAX_RECOVERY_BUDGET = 2048;

export interface SchedulerOptions {
  /**
   * How reaped agents recover. `serial` (the high-effort path): one at a
   * time, uncapped — each report owns the whole room above the floor. `cohort`:
   * every reap's recovery turn is admitted against that room and decodes
   * bin-packed with live siblings under a per-recovery share of it. Wind-down
   * forces `cohort`.
   */
  recovery: 'serial' | 'cohort';
  /** Explicit token cap for cohort recovery turns and for a voluntary terminal
   *  report in either shape. Absent: cohort shares are adaptive, clamped to
   *  `MAX_RECOVERY_BUDGET`, and a voluntary report is NOT capped; it runs to
   *  its stop token or the hard line. Serial forced recovery has no configured
   *  cap; it ends at its stop token or when the room above the floor is gone. */
  recoveryBudget?: number;
  terminalToolName?: string;
  /** How many agents the pool seats at once; spawns beyond it wait in request order. Absent: unbounded. */
  capacity?: number;
  /** The pool's spine branch handle; used by the shared spine-held topology gate for multimodal appends/evictions. */
  spineHandle?: number;
}

export interface Scheduler {
  schedule(state: TickState, policy: AgentPolicy): Schedule;
}

/** Is the agent already emitting the terminal (report) tool? Then it is
 *  producing its OWN report — it must never get a recovery turn bolted on. */
export function emittingTerminal(a: Agent, terminalToolName: string | undefined): boolean {
  return terminalToolName != null && a.currentTool === terminalToolName;
}

/**
 * How a dropped agent recovers — the ONE place the per-recovery budget `b` is
 * sized, shared by every drop site (schedule-time and produce-time alike).
 *
 * Cohort: `aliveCount·(OVERHEAD + b) ≤ room`, so the whole cohort's prefill
 * and decode fits what physically remains above the floor in one tick; an
 * explicit `recoveryBudget` is clamped DOWN to that ceiling. Serial: the
 * policy derives its own advisory from the same room and nothing caps the
 * report. No policy line enters here: the hard reserve is the report's.
 */
export function recoveryFor(
  a: Agent, policy: AgentPolicy, pressure: ContextPressure, aliveCount: number,
  mode: 'serial' | 'cohort', recoveryBudget: number | undefined,
): Recovery {
  let budget: number;
  let action;
  if (mode === 'cohort') {
    const fits = Math.floor(pressure.room / Math.max(1, aliveCount)) - RECOVERY_PROMPT_OVERHEAD;
    budget = recoveryBudget != null
      ? (fits > 0 ? Math.min(recoveryBudget, fits) : recoveryBudget)
      : Math.min(MAX_RECOVERY_BUDGET, Math.max(MIN_RECOVERY_BUDGET, fits));
    action = policy.onRecovery?.(a, pressure, budget);
  } else {
    budget = Infinity;
    action = policy.onRecovery?.(a, pressure);
  }
  if (!action || action.type === 'skip') return { type: 'skip' };
  return { type: 'extract', action, budget, serial: mode === 'serial' };
}

/**
 * A nudge as a pending item: the compact `{ error }` the model reads in the
 * call's place — the ONE construction, shared by the produce path (a gate or
 * the policy refused the call) and the stall-break (the result could not be
 * admitted). Booked as `nudge`, never attended.
 */
export function nudgeItem(
  ctx: SessionContext, agent: Agent, message: string, call: { tool: string; callId: string; args: string },
): PrefillItem {
  const result = { error: message };
  const resultStr = JSON.stringify(result);
  const tokens = buildToolResultDelta(ctx, resultStr, call.callId, { enableThinking: agent.fmt.enableThinking });
  return { kind: 'nudge', rail: 'token', agent, tokens, toolName: call.tool, callId: call.callId, args: call.args, result, resultStr };
}

export class DefaultScheduler implements Scheduler {
  constructor(
    private readonly opts: SchedulerOptions,
    private readonly ctx: SessionContext,
    private readonly tools: Map<string, Tool>,
    /** The framework's contributor to a call's lifecycle: with the tool and the policy, what `beforeAdmit` consults. */
    private readonly frame: Frame,
  ) {}

  schedule(state: TickState, policy: AgentPolicy): Schedule {
    const { pressure: P0, pending, signals } = state;
    const remaining: Pending = emptyPending();
    const S: Schedule = {
      hold: false, halts: [], drops: [], finishes: [],
      spawns: [], refusedSpawns: [], spine: [], rejectedSpine: [],
      prefills: [], stall: [], abandoned: [], dispatch: [], decode: [], waits: [],
      pressure: P0, alive: 0, remaining, mode: this.opts.recovery, roster: state.agents, close: false,
    };

    // One drop per agent per schedule. A drop is enacted after the schedule
    // is built, so a dropped agent still reads live here: every step that
    // could decide something for an agent consults this set, and every drop
    // is decided through `decide`, so the set and the list cannot disagree.
    const dropped = new Set<Agent>();
    const decide = (drop: Drop): void => { S.drops.push(drop); dropped.add(drop.agent); };
    // Queued work belongs to an agent still awaiting it. Status is the durable
    // truth across ticks and holds; the drop set covers the one window status
    // cannot — this schedule's own decisions. Work whose owner no longer
    // awaits it is dropped, never carried.
    const awaits = (a: Agent): boolean => a.status === 'awaiting_tool' && !dropped.has(a);

    // 0. Cancels — always, paused or not. Reclamation needs no decode. Two
    //    signals for one agent (a double click) are one decision.
    for (const id of signals.cancelled) {
      const a = state.agents.find(x => x.id === id);
      if (!a || !alive(a) || dropped.has(a)) continue;
      if (state.inflight.has(id)) S.halts.push(a);
      decide({ agent: a, reason: 'user_cancel', done: false, recovery: { type: 'none' } });
    }
    if (signals.paused) {
      // A hold keeps everything waiting exactly where it is.
      S.hold = true;
      S.remaining = pending;
      return S;
    }

    policy.resetTick?.();
    const mode: 'serial' | 'cohort' = signals.windDown ? 'cohort' : this.opts.recovery;
    S.mode = mode;
    const terminal = this.opts.terminalToolName;

    // 1. Admission — one FIFO ledger for spawns and items. A spawn takes three
    //    things at once: the KV its suffix (and a heal's lineage) will fill, a
    //    vacant sequence for its fork, and a seat under the pool's capacity. One
    //    it cannot take now is decided after the stall-break below: carried while
    //    something can still free what it needs, refused when nothing can. A
    //    spawn waiting on capacity is always carried — the seats' holders are
    //    alive, and an alive agent finishes or is decided here.
    // Two views of one ledger: a working turn is admitted against the headroom
    // above the soft line, a report against the room above the floor. Every
    // admission spends from both, since both are the same cells.
    let headroom = P0.headroom;
    let room = P0.room;
    let spent = 0;
    let sequences = state.sequences;
    let seated = state.agents.filter(alive).length;
    const waitingSpawns: DeferredRequest<SpawnRequest>[] = [];
    for (const req of pending.spawns) {
      if (req.discarded) continue;   // nobody awaits it, and no fork was made: nothing to give back
      const cost = spawnCells(req);
      if (cost > headroom) { waitingSpawns.push({ req, on: 'pressure_init' }); continue; }
      if (sequences < leases(req)) { waitingSpawns.push({ req, on: 'no_sequence' }); continue; }
      if (this.opts.capacity !== undefined && seated >= this.opts.capacity) { waitingSpawns.push({ req, on: 'capacity' }); continue; }
      S.spawns.push(req); headroom -= cost; room -= cost; spent += cost; sequences -= leases(req); seated++;
    }
    // A serial report already DECODING (active) blocks the next; one that is
    // merely awaiting its turn is the candidate this pass admits.
    let serialInFlight = state.agents.some(a => a.extracting && a.recoverySerial && a.status === 'active');
    // A serial report owns the whole room: its prompt must fit what physically
    // remains above the floor after this tick's earlier admissions.
    const fitsSerial = (cells: number): boolean => cells <= room;
    const deferred: PrefillItem[] = [];
    for (const it of pending.items) {
      const a = it.agent;
      if (!awaits(a)) continue;
      const cells = itemCells(it);
      if (it.kind === 'recovery' && a.recoverySerial) {
        // One at a time (the next waits for this one's prune); the report owns
        // the freed headroom, so it spends from the same ledger as everything
        // after it.
        if (serialInFlight) { remaining.items.push(it); continue; }
        if (!fitsSerial(cells)) { deferred.push(it); continue; }
        S.prefills.push(it); headroom -= cells; room -= cells; spent += cells; serialInFlight = true;
        continue;
      }
      // A recovery item reserves the REPORT room too (prompt + b), against the
      // room above the floor. A plain result reserves only its own cells and
      // stays above the soft line.
      const cost = a.extracting ? cells + a.recoveryBudget : cells;
      const budget = a.extracting ? room : headroom;
      if (cost > budget) { deferred.push(it); continue; }
      S.prefills.push(it); headroom -= cost; room -= cost; spent += cells;
    }
    // Spine mutations: one ordered lane for text extends, closed multimodal appends and media evictions.
    // Token appends write a direct suffix and are priced against headroom. Media appends take one sequence
    // and, like evictions, need the spine topology free (`spineHeld`); at most one topology-changing mutation
    // is admitted per tick so a carrier fork/eviction never sees another one's landing. A deferred mutation
    // stops the lane so request order is preserved. A topology-deferred mutation waits for the orchestrator's
    // keep/prune to release the live fork; pressure and sequence deferrals follow the shared liveness rule.
    const spineHandle = this.opts.spineHandle;
    const spineIsHeld = spineHandle !== undefined
      && spineHeld(state.agents, [...pending.spawns, ...S.spawns], spineHandle);
    let topologyMoved = false;
    type SpineDeferral =
      | { req: SpineMutation; on: 'spine_held' }
      | { req: RefusableSpineMutation; on: RefusalReason };
    let deferredSpine: SpineDeferral | undefined;
    const deferralOf = (
      req: SpineMutation,
      rail: ReturnType<typeof mutationRail>,
      cost: number,
    ): SpineDeferral | undefined => {
      if (isEvictionMutation(req)) return topologyMoved || spineIsHeld ? { req, on: 'spine_held' } : undefined;
      if (rail === 'token') {
        if (req.kind === 'closedTurn' && (topologyMoved || spineIsHeld)) return { req, on: 'spine_held' };
        if (!Number.isFinite(cost) || cost > headroom) return { req, on: 'pressure_init' };
        return undefined;
      }
      if (rail === 'media') {
        if (topologyMoved || spineIsHeld) return { req, on: 'spine_held' };
        if (!Number.isFinite(cost) || cost > headroom) return { req, on: 'pressure_init' };
        if (sequences < 1) return { req, on: 'no_sequence' };
        return undefined;
      }
      throw new Error(`scheduler: unknown spine rail for ${req.kind}`);
    };
    for (let i = 0; i < pending.spine.length; i++) {
      const req = pending.spine[i]!;
      if (req.discarded) continue;
      const cost = mutationCells(req);
      const rail = mutationRail(req);
      const deferral = deferralOf(req, rail, cost);
      if (deferral) {
        deferredSpine = deferral;
        remaining.spine.push(...pending.spine.slice(i + 1).filter((rest) => !rest.discarded));
        break;
      }
      S.spine.push(req);
      if (rail === 'evict') {
        topologyMoved = true;
      } else if (rail === 'token') {
        headroom -= cost; room -= cost; spent += cost;
      } else {
        headroom -= cost; room -= cost; spent += cost; sequences -= 1; topologyMoved = true;
      }
    }
    // The post-admission value every produce-phase decision reads.
    const Pd = P0.minus(spent);
    S.pressure = Pd;

    // 2. Produce-phase verdicts, in agents order (the policy's per-tick
    //    stagger relies on that order).
    // The sharers of the recovery reserve: agents that will still hold or take
    // KV after this schedule — the live roster plus the spawns admitted above,
    // minus the agents cancelled in step 0, who never decode again and whose
    // cells return at the next observe. Drops decided below with a salvage or a
    // skip also stop decoding, but a pre-verdict count cannot know them, and
    // one divisor for the whole cohort beats a running one that would hand
    // earlier reaps a smaller share than later ones.
    S.alive = state.agents.filter(a => alive(a) && !dropped.has(a)).length + S.spawns.length;
    // One configured number for both capped paths: an explicit budget caps a
    // voluntary report as it caps a cohort turn, above the adaptive ceiling too.
    // With none configured a voluntary report runs to its stop token; the hard
    // line, a pressure fact, is what ends a runaway. Reports were slow enough
    // to make a default cap unreachable until sample-first; the day they got
    // fast it cut whole reports with a third of the context free.
    const cap = this.opts.recoveryBudget ?? Infinity;
    for (const a of state.agents) {
      if (a.status !== 'active' || dropped.has(a)) continue;
      if (signals.windDown && !a.extracting && !emittingTerminal(a, terminal)) {
        decide({ agent: a, reason: 'wind_down', done: true, recovery: this.recovery(a, policy, P0, S.alive, mode) });
        continue;
      }
      const exit = policy.shouldExit?.(a, Pd);
      // `??`: a policy returning `false` vetoes; abstaining defers to pressure.
      if (!a.extracting && (exit ?? Pd.critical)) {
        const reason = Pd.critical ? 'pressure_critical' as const : 'policy_exit' as const;
        decide({
          agent: a, reason, done: true, exitReason: reason,
          recovery: emittingTerminal(a, terminal) ? { type: 'salvage' } : this.recovery(a, policy, P0, S.alive, mode),
        });
        continue;
      }
      // A report owns the room above the floor: it ends when its budget is
      // spent OR the post-admission room is gone (a serial budget is infinite;
      // a cohort's reservation lives only in the tick that admitted it, and
      // later admissions can eat it). Finishing salvages what it produced, the
      // way the terminal cap does, instead of committing into a cache that
      // cannot hold the next batch. The hard line is a working-turn line and plays
      // no part here.
      if (a.extracting && (a.recoveryTokens >= a.recoveryBudget || Pd.room <= 0)) { S.finishes.push(a); continue; }
      if (!a.extracting && emittingTerminal(a, terminal) && a.turnTokens >= cap) {
        decide({ agent: a, reason: 'terminal_cap', done: true, exitReason: 'terminal_cap', recovery: { type: 'salvage' } });
        continue;
      }
      // A working turn at the end of a stretch is not stepped until the stretch is kept. Every verdict above
      // still reached it, and a wait is not progress below: it ends only when the orchestrator acts.
      const inStretches = keepsStretches(a, signals.orchestratorDone);
      if (a.waiting && inStretches) continue;
      S.decode.push(a);
      if (inStretches) S.waits.push(a);
    }

    // 3. Retries: due ones re-dispatch; wind-down abandons the rest. Parks are
    //    wall-time and the wall was sampled into the tick, so the same state
    //    decides the same way whenever this runs.
    for (const r of pending.retries) {
      if (!awaits(r.agent)) continue;
      if (signals.windDown) { S.abandoned.push(r); continue; }
      if (r.notBefore <= state.wall) S.dispatch.push({ agent: r.agent, tc: r.tc, retryAttempt: r.attempt, retryCallId: r.callId });
      else remaining.retries.push(r);
    }
    S.dispatch.push(...pending.dispatches.filter(d => awaits(d.agent)));

    // 4. Stall-break: deferred work with no route left to a later admission.
    //    Stall only when no admitted work, independently progressing operation,
    //    scheduled retry or reclamation decided here can enable one. Every
    //    lane counted either advances on its own (a decode stops, a tool
    //    returns, a retry comes due) or is bounded to this schedule (a drop, a
    //    finish, an abandoned retry become a prune or an item next tick).
    //    Outstanding obligations are NOT progress: a pending prune on a branch
    //    with live children, or an item the kernel once refused that no longer
    //    fits, would suppress the stall for as long as their own dependencies
    //    are blocked — which is forever, when those dependencies are the
    //    deferred items themselves. An in-flight tool is the one external
    //    liveness dependency here: the close already waits on it. A branch
    //    owed a prune that is already a childless leaf is the exception: the
    //    next observe reclaims it, so its cells and sequence are as good as
    //    freed — UNLESS a pending spawn named it as parent, in which case the
    //    executor retains it and the prune never comes. `reclaimable` is that
    //    one sentence, shared with the pass it predicts: counting a retained
    //    parent here would leave the very spawn holding the pin waiting for a
    //    reclamation its own request prevents.
    const reactivating = S.prefills.length > 0 || S.spawns.length > 0;
    const owed = owedParents(pending.spawns);
    const reclaiming = state.agents.some(a => reclaimable(a, owed));
    const progress = reactivating || reclaiming || S.spine.length > 0 || S.decode.length > 0
      || S.dispatch.length > 0 || state.inflight.size > 0 || remaining.retries.length > 0 || S.abandoned.length > 0
      || S.drops.length > 0 || S.finishes.length > 0;
    if (deferred.length > 0 && !progress) {
      let stallHeadroom = P0.headroom;
      for (const it of deferred) {
        const a = it.agent;
        if (a.status !== 'awaiting_tool' || a.branch.disposed) continue;
        if (it.kind === 'recovery') {
          // An extracting agent whose recovery turn never fit: its span already
          // ended at the kill, so no second `agent:done`. The turn is the
          // pool's own, so no contributor is asked. A cohort turn whose band
          // was too small is re-decided serial, so the report decodes from the
          // reserve one at a time; a turn the serial rule cannot admit either
          // — the prompt exceeds what physically remains — is skipped.
          const recovery: Recovery = fitsSerial(itemCells(it)) ? this.recovery(a, policy, P0, S.alive, 'serial') : { type: 'skip' };
          S.stall.push({ agent: a, nudge: null, drop: { agent: a, reason: 'settle_stall_break', done: false, recovery } });
          continue;
        }
        // The result does not fit and nothing can free room: the tool, the
        // policy, then the frame say what happens. A contributor's drop is a
        // `pressure_settle_reject`; the frame's default is the stall-break.
        const { decision, by } = decideBeforeAdmit(
          { agent: a, tool: it.toolName, args: parseHistoryArgs(it.args), cost: itemCells(it), pressure: P0, terminal },
          { frame: this.frame, tool: this.tools.get(it.toolName), policy },
        );
        const reason = by === 'frame' ? 'settle_stall_break' as const : 'pressure_settle_reject' as const;
        let nudge: StallOutcome['nudge'] = null;
        if (decision.type === 'nudge') {
          const replacement = nudgeItem(this.ctx, a, decision.message, { tool: it.toolName, callId: it.callId, args: it.args });
          const fits = itemCells(replacement) <= stallHeadroom;
          nudge = { message: decision.message, tool: it.toolName, args: it.args, replacement: fits ? replacement : null };
          if (fits) { remaining.items.push(replacement); stallHeadroom -= itemCells(replacement); }
        }
        // The nudge was infeasible, or the decision was to drop: drop.
        const drop: Drop | null = nudge?.replacement ? null
          : { agent: a, reason, done: true, recovery: this.recovery(a, policy, P0, S.alive, mode) };
        S.stall.push({ agent: a, nudge, drop });
      }
    } else {
      remaining.items.push(...deferred);
    }
    // A deferred spine mutation waits on the same rule — and on the stall-break's own
    // decisions, which become prunes or replacement items next tick — and is
    // rejected once nothing can make progress, so the orchestrator hears why
    // instead of hanging.
    const refusableNow = (on: DeferralReason): on is RefusalReason =>
      isRefusable(on) && !progress && S.stall.length === 0;
    if (deferredSpine) {
      if (deferredSpine.on !== 'spine_held' && refusableNow(deferredSpine.on)) {
        S.rejectedSpine.push({ req: deferredSpine.req, reason: deferredSpine.on });
      } else {
        remaining.spine.unshift(deferredSpine.req);
      }
    }
    // A waiting spawn follows the same rule, in request order: carried while the
    // pool can still free what it lacks — an agent finishing gives back its
    // cells and its sequence, a drop decided here becomes a prune next tick —
    // and refused, naming what it lacked, once nothing can. Retained ancestors
    // holding every sequence end here instead of waiting forever.
    for (const { req, on } of waitingSpawns) {
      if (refusableNow(on)) S.refusedSpawns.push({ req, reason: on });
      else remaining.spawns.push(req);
    }

    // 5. Close: the orchestrator is done, every agent is final and nothing
    //    waits. Every drop decided its recovery at the drop, so an idle agent
    //    IS final — there is nothing left to sweep.
    const allIdle = state.agents.every(a => a.status === 'idle' || a.status === 'disposed');
    const nothingWaiting =
      remaining.items.length === 0 && remaining.retries.length === 0 && remaining.spine.length === 0 && remaining.spawns.length === 0 &&
      S.prefills.length === 0 && S.spawns.length === 0 && S.spine.length === 0 && S.rejectedSpine.length === 0 &&
      S.dispatch.length === 0 && S.decode.length === 0 &&
      S.drops.length === 0 && S.stall.length === 0 && S.finishes.length === 0 && S.abandoned.length === 0 &&
      state.inflight.size === 0;
    // The prune pass runs before every schedule; anything still owed a prune
    // is a branch with live children, which the close cannot free.
    if (signals.orchestratorDone && allIdle && nothingWaiting) S.close = true;
    return S;
  }

  private recovery(a: Agent, policy: AgentPolicy, P0: ContextPressure, aliveCount: number, mode: 'serial' | 'cohort'): Recovery {
    return recoveryFor(a, policy, P0, aliveCount, mode, this.opts.recoveryBudget);
  }
}

