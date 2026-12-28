/**
 * Scenario: an orchestrator prunes an agent's work.
 *
 * Work on a fork has two fates: fast-forward to it or prune it. A drop, a recovery and a terminal return ask for
 * the prune themselves; a free-text return leaves the agent's branch to its orchestrator, which may keep it
 * (`fastForwardSpine`) or prune it (`PoolContext.prune`).
 *
 * What the pool promises:
 *   - a finished agent's branch is pruned, a speculative agent's fork with it, and its sequences come back;
 *   - an agent still running ends where it stands, as a return of what it had kept, is stepped no further, and is
 *     pruned the same way;
 *   - nothing it wrote reaches the spine;
 *   - an agent whose call is in flight is over before the call is halted, and nothing comes of the call;
 *   - the cells it gave back are reported as reclamation is;
 *   - a branch other work forks from is pruned once that work has gone, a speculative agent's fork among them;
 *   - while other work forks from a speculative agent's fork, or waits to, a keep and the spine are refused by name;
 *   - a recovering agent writes its report first, and is pruned as its recovery ends;
 *   - an agent whose branch is already gone needs nothing more.
 */
import { describe, it, expect } from 'vitest';
import { sleep, spawn } from 'effection';
import { callsOnce, HeldTool } from '../../helpers/lifecycle';
import type { Tool } from '../../../src/Tool';
import type { Agent } from '../../../src/Agent';
import { FastForwardRefused } from '../../../src/refusals';
import { runPool, STOP } from '../harness';
import type { InstrumentedMockSessionContext } from '../harness';
import { I1_nativeStoreSingleFiber, I29_recoveryDiagnostic, I42_noLeakedBranches, I47_nothingAfterItsBranchIsPruned, formatResult } from '../predicates';

const SYSTEM = 'You are an agent.';
/** The scripted token at which a stretch ends: the policy answers it with a wait. */
const END = 77;
const policy = callsOnce('words', { shouldWait: (_agent, text) => text === `t${END}` });

describe('scenario: an orchestrator prunes an agent\'s work', () => {
  it('a speculative agent that finished and was not kept is pruned, its fork with it, and nothing reaches the spine', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let agent: Agent | null = null;
    let live = { finished: -1, pruned: -1 };
    let goneAtReturn = false;
    let spine = { before: -1, after: -1 };
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP], speculative: true }],
      policy,
      instrument: (c) => { ctx = c; },
      orchestrate: function* (pool) {
        spine.before = pool.spine.position;
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        yield* pool.waitFor(agent);
        live.finished = ctx!.liveHandles().length;
        yield* pool.prune(agent);
        goneAtReturn = agent.branch.disposed;
        live.pruned = ctx!.liveHandles().length;
        spine.after = pool.spine.position;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    // Its branch and its fork, both given back as the prune returned.
    expect(goneAtReturn).toBe(true);
    expect(live.pruned).toBe(live.finished - 2);
    expect(agent!.branch.disposed).toBe(true);
    expect(agent!.status).toBe('disposed');
    // What it wrote stayed off the spine.
    expect(spine.after).toBe(spine.before);
    expect(run.traceEvents.some((e) => e.type === 'spine:fastForward')).toBe(false);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('an agent still running ends where it stands, as a return of what it had kept, and is pruned', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let agent: Agent | null = null;
    let live = { waiting: -1, pruned: -1 };
    let goneAtReturn = false;
    let final: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, 4, STOP], speculative: true }],
      policy,
      instrument: (c) => { ctx = c; },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        live.waiting = ctx!.liveHandles().length;
        yield* pool.prune(agent);
        goneAtReturn = agent.branch.disposed;
        live.pruned = ctx!.liveHandles().length;
        final = yield* pool.waitFor(agent);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(goneAtReturn).toBe(true);
    expect(live.pruned).toBe(live.waiting - 2);
    expect(final).toBe(agent);
    expect(agent!.status).toBe('disposed');
    // Nothing had been kept, so it returns nothing; and it was stepped no further than its first stretch.
    expect(agent!.result).toBe('');
    expect(agent!.rawOutput).toBe('t1t2');
    expect(run.traceEvents.some((e) => e.type === 'spine:fastForward')).toBe(false);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('an agent whose branch is already gone needs nothing more: a prune after the spine kept it changes nothing', async () => {
    let agent: Agent | null = null;
    let spine = { kept: -1, after: -1 };
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP] }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM });
        yield* pool.waitFor(agent);
        yield* pool.fastForwardSpine(agent);
        spine.kept = pool.spine.position;
        yield* pool.prune(agent);
        spine.after = pool.spine.position;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(spine.after).toBe(spine.kept);
    expect(agent!.status).toBe('disposed');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('an agent whose call is in flight is over before its call is halted, and nothing comes of the call', async () => {
    const lookup = new HeldTool();
    let agent: Agent | null = null;
    let goneAtReturn = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'lookup', arguments: '{}' } }],
      tools: new Map<string, Tool>([['lookup', lookup]]),
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that calls', systemPrompt: SYSTEM });
        while (agent.status !== 'awaiting_tool') yield* sleep(1);
        yield* pool.prune(agent);
        goneAtReturn = agent.branch.disposed;
        lookup.release();
        yield* sleep(5);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(lookup.statusWhenHalted, 'the agent was over when its call was halted').toBe('disposed');
    expect(goneAtReturn).toBe(true);
    expect(run.traceEvents.some((e) => e.type === 'tool:result' && (e as { agentId?: number }).agentId === agent!.id)).toBe(false);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('the cells a prune gives back are reported, as the pool reports any reclamation', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let after = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP] }],
      policy,
      instrument: (c) => { ctx = c; },
      orchestrate: function* (pool) {
        const agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM });
        yield* pool.waitFor(agent);
        yield* pool.prune(agent);
        after = ctx!.cellsUsed;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    const ticks = run.channelEvents.filter((e) => e.type === 'agent:tick') as { cellsUsed: number }[];
    expect(ticks.map((t) => t.cellsUsed)).toContain(after);
  });

  it('a branch other work forks from is pruned once that work has gone', async () => {
    let parent: Agent | null = null;
    let whileChild = true;
    let afterChild = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP] }, { tokens: [2, STOP] }],
      policy,
      orchestrate: function* (pool) {
        parent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM });
        yield* pool.waitFor(parent);
        const child = yield* pool.spawn({ content: 'work from it', systemPrompt: SYSTEM, parent: parent.branch });
        yield* pool.waitFor(child);
        yield* pool.prune(parent);
        whileChild = parent.branch.disposed;
        yield* pool.prune(child);
        afterChild = parent.branch.disposed;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(whileChild, 'kept while the child forked from it').toBe(false);
    expect(afterChild, 'pruned once the child had gone').toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('a recovering agent writes its report first, and is pruned as its recovery ends', async () => {
    let agent: Agent | null = null;
    let result: string | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // One word and a stop, which the policy answers with a drop; its recovery report is what it found.
      scripts: [{ tokens: [1, STOP, 2, 3, STOP], content: 'what it found' }],
      policy: {
        onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }),
        onRecovery: () => ({ type: 'extract', prompt: { systemPrompt: 'Report.', content: 'Report what you found.' } }),
        shouldExit: () => false,
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn the pool drops', systemPrompt: SYSTEM });
        while (!agent.extracting) yield* sleep(1);
        yield* pool.prune(agent);
        result = (yield* pool.waitFor(agent)).result;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(result).toBe('what it found');
    expect(agent!.branch.disposed).toBe(true);
    expect(formatResult('I29', I29_recoveryDiagnostic(run))).toBe('I29: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('a speculative agent with another agent forked from its working fork is pruned once that agent has gone', async () => {
    let agent: Agent | null = null;
    let held = false;
    let freed = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, STOP], speculative: true }, { tokens: [9, STOP] }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        // Work forked from what it has written so far, kept or not.
        const child = yield* pool.spawn({ content: 'work from its stretch', systemPrompt: SYSTEM, parent: agent.working });
        yield* pool.waitFor(child);
        yield* pool.prune(agent);
        held = !agent.branch.disposed && agent.fork !== null && !agent.fork.disposed;
        yield* pool.prune(child);
        freed = agent.branch.disposed;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(held, 'its branch and fork kept while the child forked from the fork').toBe(true);
    expect(freed, 'both pruned once the child had gone').toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
  });

  it('while another agent forks from its working fork, a speculative agent\'s keep and the spine\'s are refused as retained', async () => {
    let agent: Agent | null = null;
    const refused: string[] = [];
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, STOP], speculative: true }, { tokens: [9, STOP] }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        const child = yield* pool.spawn({ content: 'work from its stretch', systemPrompt: SYSTEM, parent: agent.working });
        yield* pool.waitFor(child);
        for (const keepIt of [() => pool.keep(agent!), () => pool.fastForwardSpine(agent!)]) {
          try { yield* keepIt(); } catch (error) {
            if (!(error instanceof FastForwardRefused)) throw error;
            refused.push(error.reason);
          }
        }
        // Once the child has gone, the stretch is kept and the agent goes on.
        yield* pool.prune(child);
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(refused).toEqual(['retained', 'retained']);
    expect(agent!.rawOutput).toBe(`t1t2t${END}t3`);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('a spawn waiting to fork from a speculative agent\'s working fork holds the fork until it has forked', async () => {
    let agent: Agent | null = null;
    let child: Agent | null = null;
    let held = false;
    let freed = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // One agent alive at a time: the child waits for a seat until the agent is over.
      capacity: 1,
      scripts: [{ tokens: [1, 2, END, 3, STOP], speculative: true }, { tokens: [9, STOP] }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        const seating = yield* spawn(() => pool.spawn({ content: 'work from its stretch', systemPrompt: SYSTEM, parent: agent!.working }));
        yield* sleep(5);
        yield* pool.prune(agent);
        held = agent.fork !== null && !agent.fork.disposed;
        child = yield* seating;
        yield* pool.waitFor(child);
        yield* pool.prune(child);
        freed = agent.branch.disposed;
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(held, 'the fork was kept for the spawn waiting to fork from it').toBe(true);
    expect(child!.rawOutput).toBe('t9');
    expect(freed).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });
});
