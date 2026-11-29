/**
 * Scenario: pause/play (the Pause signal).
 *
 * Pause is a hold at the tick boundary — branches stay resident, nothing
 * decodes (I32), tool completions queue as data and settle on the first
 * tick after play, and the run completes normally afterwards. Time-based
 * policy budgets measure RUN time: a pause longer than the whole budget
 * kills no one.
 *
 * A cancel is the one thing a hold enacts. The cancelled agent fails live and
 * a tool it has out is halted; everything else stays where it was. A sibling's
 * completion that arrived in the hold is still taken in at play, and a
 * completion of the cancelled agent's own is dropped there, since nobody is
 * left to read it.
 */
import { describe, it, expect } from 'vitest';
import { Tool } from '../../../src/Tool';
import type { Operation } from 'effection';
import { call } from 'effection';
import type { JsonSchema } from '../../../src/types';
import { DefaultAgentPolicy } from '../../../src/AgentPolicy';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import { callsOnce } from '../../helpers/lifecycle';
import { I32_pauseHoldsNative, I41_terminalIsLast, I42_noLeakedBranches, formatResult } from '../predicates';
import { runPool, STOP } from '../harness';

class SmallTool extends Tool<{ query: string }> {
  readonly name = 'web_search';
  readonly description = 'returns a small payload';
  readonly parameters: JsonSchema = { type: 'object', properties: { query: { type: 'string' } } };
  *execute(): Operation<unknown> { return { results: ['ok'] }; }
}

/** A fan-out tool whose completion the TEST controls — resolved from
 *  whilePaused to prove queued-while-frozen, settled-after-play. */
class DeferredTool extends Tool<{ query: string }> {
  readonly name = 'web_search';
  readonly description = 'completes when the test says so';
  readonly parameters: JsonSchema = { type: 'object', properties: { query: { type: 'string' } } };
  readonly fanout = true;
  resolve!: (v: unknown) => void;
  readonly done = new Promise<unknown>((r) => { this.resolve = r; });
  /** The call is over, however it ended: by its answer, or by a halt. */
  over = false;
  *execute(): Operation<unknown> {
    try { return yield* call(() => this.done); } finally { this.over = true; }
  }
}

const toolSpec = {
  tokens: [1, STOP],
  toolCall: { name: 'web_search', arguments: '{"query":"q"}' },
};

/** An agent that only writes: long enough to still be writing when a hold begins. */
const writes = (n: number) => ({ tokens: [...Array.from({ length: n }, (_, i) => i + 1), STOP] });

/** One call, then words are the answer: the only business such an agent has with a hold is the tool it has out. */

describe('scenario: pause/play', () => {
  it('holds native work while paused (I32) and completes after play', async () => {
    const run = await runPool({
      nCtx: 16384, cellsUsed: 1000,
      scripts: [toolSpec],
      policy: new DefaultAgentPolicy({ terminalToolName: 'report' }),
      tools: new Map<string, Tool>([['web_search', new SmallTool()]]),
      terminalToolName: 'report', maxTurns: 5,
      pauseAfter: (ev) => ev.type === 'agent:spawn',
      whilePaused: async () => { /* just hold a beat */ },
    });
    expect(run.channelEvents.some(e => e.type === 'run:paused')).toBe(true);
    const resumed = run.channelEvents.find(e => e.type === 'run:resumed');
    expect(resumed && 'pausedMs' in resumed && resumed.pausedMs >= 0).toBe(true);
    const r = I32_pauseHoldsNative(run);
    expect(r.ok, formatResult('I32', r)).toBe(true);
    // the run still finished its work after play
    expect(run.channelEvents.some(e => e.type === 'agent:done')).toBe(true);
  });

  it('a tool completing DURING the pause settles on the first tick after play', async () => {
    const tool = new DeferredTool();
    const run = await runPool({
      nCtx: 16384, cellsUsed: 1000,
      scripts: [toolSpec],
      policy: new DefaultAgentPolicy({ terminalToolName: 'report' }),
      tools: new Map<string, Tool>([['web_search', tool]]),
      terminalToolName: 'report', maxTurns: 5,
      pauseAfter: (ev) => ev.type === 'agent:tool_call',
      whilePaused: async () => {
        tool.resolve({ results: ['landed while frozen'] });
        // give the child fiber a beat to push its completion
        await new Promise((r) => setTimeout(r, 30));
      },
    });
    const pausedIdx = run.channelEvents.findIndex(e => e.type === 'run:paused');
    const resumedIdx = run.channelEvents.findIndex(e => e.type === 'run:resumed');
    const resultIdx = run.channelEvents.findIndex(e => e.type === 'agent:tool_result');
    expect(pausedIdx).toBeGreaterThan(-1);
    expect(resultIdx).toBeGreaterThan(resumedIdx); // settled AFTER play, never inside the hold
    const r = I32_pauseHoldsNative(run);
    expect(r.ok, formatResult('I32', r)).toBe(true);
  });

  it('a pause longer than the whole time budget kills no one', async () => {
    const run = await runPool({
      nCtx: 16384, cellsUsed: 1000,
      scripts: [toolSpec],
      policy: new DefaultAgentPolicy({
        terminalToolName: 'report',
        // The run's own work is ~50 ms here and took 143 ms on a CI runner;
        // the budget must dwarf that, and the hold must dwarf the budget.
        budget: { time: { softLimit: 600, hardLimit: 800 } },
      }),
      tools: new Map<string, Tool>([['web_search', new SmallTool()]]),
      terminalToolName: 'report', maxTurns: 5,
      pauseAfter: (ev) => ev.type === 'agent:spawn',
      whilePaused: () => new Promise((r) => setTimeout(r, 1200)), // ≫ hardLimit
    });
    // the agent survived a 1200ms pause against an 800ms hard budget: run time
    // excluded the hold, so no policy_exit drop fired.
    const drops = run.traceEvents.filter(te => te.type === 'pool:agentDrop' && (te as { reason?: string }).reason === 'policy_exit');
    expect(drops).toHaveLength(0);
    expect(run.channelEvents.some(e => e.type === 'run:resumed')).toBe(true);
  });

  it('a cancel DURING the pause drops the agent live; siblings resume on play', async () => {
    let spawnedId: number | null = null;
    const run = await runPool({
      nCtx: 16384, cellsUsed: 1000,
      scripts: [toolSpec, toolSpec],
      taskCount: 2,
      policy: new DefaultAgentPolicy({ terminalToolName: 'report' }),
      tools: new Map<string, Tool>([['web_search', new SmallTool()]]),
      terminalToolName: 'report', maxTurns: 5,
      pauseAfter: (ev) => {
        if (ev.type === 'agent:spawn' && spawnedId === null) spawnedId = ev.agentId;
        return ev.type === 'agent:spawn';
      },
      whilePaused: async (h) => {
        h.cancel(spawnedId!);
        await new Promise((r) => setTimeout(r, 40)); // let the hold drain it
      },
    });
    const pausedIdx = run.channelEvents.findIndex(e => e.type === 'run:paused');
    const resumedIdx = run.channelEvents.findIndex(e => e.type === 'run:resumed');
    const failedIdx = run.channelEvents.findIndex(
      e => e.type === 'agent:failed' && (e as { reason?: string }).reason === 'user_cancel');
    // the drop landed INSIDE the hold — live feedback while frozen
    expect(failedIdx).toBeGreaterThan(pausedIdx);
    expect(failedIdx).toBeLessThan(resumedIdx);
    // the prune (reclamation) is traced inside the span; I32 still holds —
    // prune is not progression and was never in the ledger's ops
    const r = I32_pauseHoldsNative(run);
    expect(r.ok, formatResult('I32', r)).toBe(true);
    // the sibling still finished after play
    const doneAfterResume = run.channelEvents.filter(
      (e, idx) => e.type === 'agent:done' && idx > resumedIdx);
    expect(doneAfterResume.length).toBeGreaterThan(0);
  });

  it('a cancel DURING the pause halts the tool its agent has out, and the pool closes after play', async () => {
    const tool = new DeferredTool();   // never answered: the call is out for the whole hold
    let caller: number | null = null;
    let overInHold = false;
    const run = await runPool({
      nCtx: 16384, cellsUsed: 0,
      scripts: [toolSpec, writes(12)],
      policy: callsOnce('words'),
      tools: new Map<string, Tool>([['web_search', tool]]),
      pauseAfter: (ev) => {
        if (ev.type === 'agent:tool_call') caller = ev.agentId;
        return ev.type === 'agent:tool_call';
      },
      whilePaused: async (h) => {
        h.cancel(caller!);
        await new Promise((r) => setTimeout(r, 40)); // let the hold run the cancel's tick
        overInHold = tool.over;
      },
    });
    const pausedIdx = run.channelEvents.findIndex(e => e.type === 'run:paused');
    const resumedIdx = run.channelEvents.findIndex(e => e.type === 'run:resumed');
    const failedIdx = run.channelEvents.findIndex(e => e.type === 'agent:failed' && e.agentId === caller);
    expect(failedIdx).toBeGreaterThan(pausedIdx);
    expect(failedIdx).toBeLessThan(resumedIdx);
    // the call was halted where it stood, inside the hold, and never answered
    expect(overInHold).toBe(true);
    expect(run.channelEvents.some(e => e.type === 'agent:tool_result')).toBe(false);
    // nothing is left in flight: the sibling finishes after play and the pool closes
    expect(run.channelEvents.some((e, idx) => e.type === 'agent:done' && idx > resumedIdx)).toBe(true);
    expect(run.traceEvents.some(e => e.type === 'pool:close')).toBe(true);
    expect(formatResult('I32', I32_pauseHoldsNative(run))).toBe('I32: ok');
    expect(formatResult('I41', I41_terminalIsLast(run))).toBe('I41: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('a tool completing DURING the pause still settles after play when a sibling is cancelled inside the hold', async () => {
    const tool = new DeferredTool();
    const spawned: number[] = [];
    let caller: number | null = null;
    const run = await runPool({
      nCtx: 16384, cellsUsed: 0,
      scripts: [toolSpec, writes(60)],
      policy: callsOnce('words'),
      tools: new Map<string, Tool>([['web_search', tool]]),
      pauseAfter: (ev) => {
        if (ev.type === 'agent:spawn') spawned.push(ev.agentId);
        if (ev.type === 'agent:tool_call') caller = ev.agentId;
        return ev.type === 'agent:tool_call';
      },
      whilePaused: async (h) => {
        tool.resolve({ results: ['landed while frozen'] });
        await new Promise((r) => setTimeout(r, 30)); // the child has pushed its completion
        h.cancel(spawned.find((id) => id !== caller)!);
        await new Promise((r) => setTimeout(r, 40)); // the hold has run the cancel's tick
      },
    });
    const pausedIdx = run.channelEvents.findIndex(e => e.type === 'run:paused');
    const resumedIdx = run.channelEvents.findIndex(e => e.type === 'run:resumed');
    // the sibling's cancel was enacted inside the hold
    const failedIdx = run.channelEvents.findIndex(e => e.type === 'agent:failed' && e.agentId !== caller);
    expect(failedIdx).toBeGreaterThan(pausedIdx);
    expect(failedIdx).toBeLessThan(resumedIdx);
    // and it took nothing else in with it: the completion that was waiting is told after play
    const resultIdx = run.channelEvents.findIndex(e => e.type === 'agent:tool_result');
    expect(resultIdx).toBeGreaterThan(resumedIdx);
    expect(run.channelEvents.some((e, idx) => e.type === 'agent:done' && e.agentId === caller && idx > resultIdx)).toBe(true);
    expect(formatResult('I32', I32_pauseHoldsNative(run))).toBe('I32: ok');
    expect(formatResult('I41', I41_terminalIsLast(run))).toBe('I41: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('an agent cancelled DURING the pause is told nothing more, though its tool had completed in that hold', async () => {
    const tool = new DeferredTool();
    let caller: number | null = null;
    let completedBeforeTheCancel = false;
    const run = await runPool({
      nCtx: 16384, cellsUsed: 0,
      scripts: [toolSpec, writes(12)],
      policy: callsOnce('words'),
      tools: new Map<string, Tool>([['web_search', tool]]),
      pauseAfter: (ev) => {
        if (ev.type === 'agent:tool_call') caller = ev.agentId;
        return ev.type === 'agent:tool_call';
      },
      whilePaused: async (h) => {
        tool.resolve({ results: ['landed while frozen'] });
        await new Promise((r) => setTimeout(r, 30)); // the child has pushed its completion
        completedBeforeTheCancel = tool.over;
        h.cancel(caller!);
        await new Promise((r) => setTimeout(r, 40)); // the hold has run the cancel's tick
      },
    });
    const pausedIdx = run.channelEvents.findIndex(e => e.type === 'run:paused');
    const resumedIdx = run.channelEvents.findIndex(e => e.type === 'run:resumed');
    const failedIdx = run.channelEvents.findIndex(e => e.type === 'agent:failed' && e.agentId === caller);
    expect(completedBeforeTheCancel).toBe(true);
    expect(failedIdx).toBeGreaterThan(pausedIdx);
    expect(failedIdx).toBeLessThan(resumedIdx);
    // its span ended at the cancel: the completion waiting for it is dropped at play, never told
    expect(run.channelEvents.some(e => e.type === 'agent:tool_result')).toBe(false);
    expect(run.traceEvents.some(e => e.type === 'tool:result')).toBe(false);
    // and nothing is left in flight for it: the sibling finishes after play and the pool closes
    expect(run.channelEvents.some((e, idx) => e.type === 'agent:done' && idx > resumedIdx)).toBe(true);
    expect(run.traceEvents.some(e => e.type === 'pool:close')).toBe(true);
    expect(formatResult('I32', I32_pauseHoldsNative(run))).toBe('I32: ok');
    expect(formatResult('I41', I41_terminalIsLast(run))).toBe('I41: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });
});
