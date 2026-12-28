/**
 * Scenario: the spine keeps an agent's branch.
 *
 * Every agent is work on a fork of the spine. Discarding that work is what the pool has always done: a prune
 * on return, a drop, a cancel. `PoolContext.fastForwardSpine(agent)` is the other fate: the agent is over and
 * the spine is fast-forwarded to its branch, so what the branch holds is what every later agent forks from,
 * with nothing decoded again. It is the kernel's fork, work, then fast-forward or prune, carried out by the
 * loop for the pool's own spine, because only the loop knows that no decode is in flight.
 *
 * What the pool promises:
 *   - the spine stands where the agent's branch stood, the branch is gone without a prune and its sequence is
 *     back; the call answers with how far the spine moved;
 *   - an agent spawned afterwards forks from the moved spine, and one forked before goes on untouched;
 *   - an agent still running ends where it stands, as a return of what its turn had written: its tool call is
 *     halted and nothing more is done for it;
 *   - it is refused, with nothing changed, when the agent's branch is gone or owed a prune (`pruned`), when
 *     other work still forks from that branch (`retained`), and when the spine has decoded since the agent
 *     forked (`spine_moved`);
 *   - asked for during a pause, it is carried out when the pool resumes, whatever is cancelled inside the
 *     hold; an agent cancelled inside the hold is not there to keep when the pool resumes;
 *   - no decode is in flight when it runs.
 */
import { describe, it, expect } from 'vitest';
import { call, sleep, spawn } from 'effection';
import type { Operation } from 'effection';
import { Tool } from '../../../src/Tool';
import type { JsonSchema } from '../../../src/types';
import { callsOnce, HeldTool } from '../../helpers/lifecycle';
import type { Agent } from '../../../src/Agent';
import type { TraceEvent } from '../../../src/trace-types';
import { FastForwardRefused } from '../../../src/refusals';
import { runPool, STOP } from '../harness';
import type { InstrumentedMockSessionContext, PoolRun } from '../harness';
import {
  I1_nativeStoreSingleFiber, I32_pauseHoldsNative, I42_noLeakedBranches, I46_nothingAfterTheSpineKeptIt, formatResult,
} from '../predicates';

const SYSTEM = 'You are an agent.';

/** Words are an agent's answer; a call to anything but the terminal is dispatched once; the terminal returns. */
const policy = callsOnce('words');

/** A fan-out tool that would take far longer than the scenario lets it. */
class Slow extends Tool<Record<string, unknown>> {
  readonly name = 'slow';
  readonly description = 'waits a long time, then answers';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly fanout = true;
  started = false;
  finished = false;
  *execute(): Operation<unknown> {
    this.started = true;
    yield* sleep(5_000);
    this.finished = true;
    return { ok: true };
  }
}

/** A fan-out tool that answers when the scenario says so. */
class Answered extends Tool<Record<string, unknown>> {
  readonly name = 'answered';
  readonly description = 'answers when told to';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly fanout = true;
  answered = false;
  answer!: (value: unknown) => void;
  private readonly value = new Promise<unknown>((resolve) => { this.answer = resolve; });
  *execute(): Operation<unknown> {
    const value = yield* call(() => this.value);
    this.answered = true;
    return value;
  }
}

type Kept = Extract<TraceEvent, { type: 'spine:fastForward' }>;
const kept = (run: PoolRun): Kept[] => run.traceEvents.filter((e): e is Kept => e.type === 'spine:fastForward');
const refusals = (run: PoolRun) => run.traceEvents.filter((e) => e.type === 'spine:fastForwardRefused');
const many = (n: number): number[] => [...Array.from({ length: n }, (_, i) => i + 1), STOP];

/** Ask, and hand back the refusal the pool answered with. */
function* refusedFor(pool: { fastForwardSpine(agent: Agent): Operation<number> }, agent: Agent): Operation<unknown> {
  try {
    yield* pool.fastForwardSpine(agent);
    return null;
  } catch (e) {
    return e;
  }
}

describe('scenario: the spine keeps an agent\'s branch', () => {
  it('the spine stands where the branch stood, and the next agent forks from there', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let first: Agent | null = null;
    let second: Agent | null = null;
    let spineStoodAt = -1;
    let branchStoodAt = -1;
    let moved = -1;
    let liveAfter = -1;
    let secondForkedAt = -1;
    let again: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, 3, STOP] }, { tokens: [4, 5, STOP] }],
      policy,
      instrument: (c) => { ctx = c; },
      orchestrate: function* (pool) {
        spineStoodAt = pool.spine.position;
        first = yield* pool.spawn({ content: 'the first turn', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        branchStoodAt = first.branch.position;
        moved = yield* pool.fastForwardSpine(first);
        liveAfter = ctx!.liveHandles().length;
        // The branch is the spine's now: there is nothing left to keep a second time.
        again = yield* refusedFor(pool, first);
        second = yield* pool.spawn({ content: 'the second turn', systemPrompt: SYSTEM });
        secondForkedAt = second.forkHead;
        yield* pool.waitFor(second);
      },
    });

    // The spine took the branch: it stands where the branch stood, and only its own sequence is in use.
    expect(moved).toBe(branchStoodAt - spineStoodAt);
    expect(first!.branch.disposed).toBe(true);
    expect(first!.status).toBe('disposed');
    expect(first!.result).toBe('done');
    expect(liveAfter).toBe(1);
    expect(again).toBeInstanceOf(FastForwardRefused);
    expect((again as FastForwardRefused).reason).toBe('pruned');
    // The next agent forked from the spine as it stood after that.
    expect(secondForkedAt).toBe(branchStoodAt);
    expect(second!.result).toBe('done');

    // The trace says what the spine took, and a kept branch is never pruned.
    expect(kept(run)).toHaveLength(1);
    expect(kept(run)[0]).toMatchObject({
      agentId: first!.id, positionBefore: spineStoodAt, positionAfter: branchStoodAt,
      records: [{ kind: 'assistant', text: 't1t2t3' }],
    });
    expect(kept(run)[0].prompt).toContain('the first turn');
    expect(run.traceEvents.some((e) => e.type === 'branch:prune' && e.branchHandle === first!.id)).toBe(false);
    // It had already returned: its span ended once, at the return.
    expect(run.channelEvents.filter((e) => e.type === 'agent:done' && e.agentId === first!.id)).toHaveLength(1);

    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  });

  it('an agent forked before goes on untouched, and cannot itself be kept afterwards', async () => {
    let first: Agent | null = null;
    let sibling: Agent | null = null;
    let late: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP] }, { tokens: many(24) }],
      policy,
      orchestrate: function* (pool) {
        first = yield* pool.spawn({ content: 'the turn to keep', systemPrompt: SYSTEM });
        sibling = yield* pool.spawn({ content: 'work beside it', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        yield* pool.fastForwardSpine(first);
        yield* pool.waitFor(sibling);
        // It forked from the spine as it stood before the first was kept.
        late = yield* refusedFor(pool, sibling);
      },
    });

    expect(sibling!.tokenCount).toBe(24);
    expect(sibling!.result).toBe('done');
    expect(late).toBeInstanceOf(FastForwardRefused);
    expect((late as FastForwardRefused).reason).toBe('spine_moved');
    expect(kept(run).map((e) => e.agentId)).toEqual([first!.id]);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('an agent waiting on a tool ends where it stands, and its call with it', async () => {
    const tool = new Slow();
    let agent: Agent | null = null;
    let branchStoodAt = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'slow', arguments: '{}', id: 's1' } }],
      policy,
      tools: new Map<string, Tool>([['slow', tool]]),
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that calls a tool', systemPrompt: SYSTEM });
        // Until its call is out and the tool is at work: a state, not a length of time.
        while (!tool.started) yield* sleep(1);
        branchStoodAt = agent.branch.position;
        yield* pool.fastForwardSpine(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(tool.finished).toBe(false);
    expect(agent!.status).toBe('disposed');
    expect(agent!.failed).toBeNull();
    // It had written a call and no words since: that is what it returns.
    expect(agent!.result).toBe('');
    expect(run.ctx.positionOf(run.rootHandle)).toBe(branchStoodAt);
    // Its span ended as a return, once, and its tool never answered.
    const own = run.channelEvents.filter((e) => 'agentId' in e && e.agentId === agent!.id).map((e) => e.type);
    expect(own.slice(-2)).toEqual(['agent:return', 'agent:done']);
    expect(own.filter((t) => t === 'agent:done')).toHaveLength(1);
    expect(own).not.toContain('agent:tool_result');
    expect(own).not.toContain('agent:failed');
    // The call it made is on the branch the spine took.
    expect(kept(run)[0].records).toEqual([{ kind: 'assistant', text: 't1' }]);
    expect(run.traceEvents.some((e) => e.type === 'pool:close')).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  }, 4000);

  it('an agent in the middle of a turn returns what the turn had written', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: many(400) }],
      policy,
      instrument: (c) => {
        // The scripted model's partial parse says nothing; here it hands back the words so far, as a template's does,
        // and the start of a call the turn was writing, which is not part of what it said.
        const parse = c.parseChatOutput.bind(c);
        c.parseChatOutput = (output, format, opts) =>
          opts?.isPartial ? { content: `${output}\n<tool_call>{"name": "slow"`, reasoningContent: '', toolCalls: [] } : parse(output, format, opts);
        // A decode takes real time, so the orchestrator gets a turn between tokens, as it does on a model.
        const commit = c._storeCommit.bind(c);
        c._storeCommit = async (handles, tokens) => {
          await new Promise((r) => setTimeout(r, 1));
          return commit(handles, tokens);
        };
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a long turn', systemPrompt: SYSTEM });
        while (agent.tokenCount < 3) yield* sleep(1);
        yield* pool.fastForwardSpine(agent);
        yield* pool.waitFor(agent);
      },
    });

    // It was cut short, and what it had written is its result and the last thing the spine took.
    expect(agent!.tokenCount).toBeGreaterThanOrEqual(3);
    expect(agent!.tokenCount).toBeLessThan(400);
    expect(agent!.result).toBe(agent!.rawOutput);
    expect(agent!.resultSource).toBe('free_text');
    expect(kept(run)[0].records).toEqual([{ kind: 'assistant', text: agent!.rawOutput }]);
    expect(kept(run)[0].positionAfter).toBe(run.ctx.positionOf(run.rootHandle));
    const returned = run.channelEvents.find((e) => e.type === 'agent:return' && e.agentId === agent!.id);
    expect(returned).toMatchObject({ result: agent!.rawOutput });
    // Nothing was sampled for it after its span ended.
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  }, 4000);

  it('what the spine took includes a nudge the agent was sent, where it stood', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP, 2, 3, STOP] }],
      // Sent back once with a nudge, then its words are its answer.
      policy: {
        onProduced: (a) => a.toolHistory.some((h) => h.outcome === 'nudge')
          ? { type: 'free_text_return', content: 'done' }
          : { type: 'nudge', message: 'Say more.' },
        shouldExit: () => false,
        onRecovery: () => ({ type: 'skip' }),
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that is sent back', systemPrompt: SYSTEM });
        yield* pool.waitFor(agent);
        yield* pool.fastForwardSpine(agent);
      },
    });

    // The nudge is on the branch between the two turns, so it is in the record of what the spine took.
    expect(kept(run)[0].records).toEqual([
      { kind: 'assistant', text: 't1' },
      { kind: 'nudge', resultStr: '{"error":"Say more."}', callId: 'call_0' },
      { kind: 'assistant', text: 't2t3' },
    ]);
  });

  it('refused, with nothing changed, when the spine has decoded since the agent was forked', async () => {
    let agent: Agent | null = null;
    let refusal: unknown = null;
    let stoodAt = -1;
    let stoodAfter = -1;
    let statusAfter = '';
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP] }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM });
        yield* pool.waitFor(agent);
        stoodAt = agent.branch.position;
        yield* pool.extendSpine('something said meanwhile', 'and its answer');
        refusal = yield* refusedFor(pool, agent);
        statusAfter = agent.status;
        stoodAfter = agent.branch.position;
      },
    });

    expect(refusal).toBeInstanceOf(FastForwardRefused);
    expect((refusal as FastForwardRefused).reason).toBe('spine_moved');
    // The agent is as it was: finished, its branch its own.
    expect(statusAfter).toBe('idle');
    expect(stoodAfter).toBe(stoodAt);
    expect(kept(run)).toHaveLength(0);
    expect(refusals(run)).toMatchObject([{ agentId: agent!.id, reason: 'spine_moved' }]);
  });

  it('refused while a spawn waiting for a seat forks from the agent\'s branch, which that spawn then gets', async () => {
    const tool = new Answered();
    let first: Agent | null = null;
    let refusal: unknown = null;
    let third: Agent | null = null;
    let seatedAtRefusal = true;
    let priced = false;
    await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // Forked in this order: the first agent, the one that holds the only seat, the one that forks from the first.
      scripts: [{ tokens: [1, STOP] }, { tokens: [1, STOP], toolCall: { name: 'answered', arguments: '{}', id: 'a1' } }, { tokens: [1, STOP] }],
      policy,
      tools: new Map<string, Tool>([['answered', tool]]),
      capacity: 1,
      instrument: (c) => {
        const format = c.formatChatSync.bind(c);
        c.formatChatSync = (msgs, opts) => {
          if (msgs.includes('forks from the first')) priced = true;
          return format(msgs, opts);
        };
      },
      orchestrate: function* (pool) {
        first = yield* pool.spawn({ content: 'the first', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        // Holds the one seat for as long as its tool has not answered.
        const holder = yield* pool.spawn({ content: 'the one that holds the seat', systemPrompt: SYSTEM });
        // Asked for while that seat is taken: it waits, and it names the first agent's branch as its parent.
        const waiting = yield* spawn(function* () {
          third = yield* pool.spawn({ content: 'forks from the first', systemPrompt: SYSTEM, parent: first!.branch });
        });
        // Until that request has been priced, which is the step before it is posted.
        while (!priced) yield* sleep(1);
        refusal = yield* refusedFor(pool, first);
        seatedAtRefusal = third !== null;
        tool.answer({ ok: true });
        yield* pool.waitFor(holder);
        yield* waiting;
        yield* pool.waitFor(third!);
      },
    });

    expect(refusal).toBeInstanceOf(FastForwardRefused);
    expect((refusal as FastForwardRefused).reason).toBe('retained');
    // No fork of the branch existed yet: what retained it was the request.
    expect(seatedAtRefusal).toBe(false);
    // The spawn that was waiting then got its fork, from a branch that was still there.
    expect(third!.parentId).toBe(first!.id);
    expect(third!.result).toBe('done');
  }, 4000);

  it('refused while another agent\'s branch forks from it', async () => {
    let first: Agent | null = null;
    let refusal: unknown = null;
    await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP] }, { tokens: [1, 2, STOP] }],
      policy,
      orchestrate: function* (pool) {
        first = yield* pool.spawn({ content: 'the first', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        const child = yield* pool.spawn({ content: 'forks from the first', systemPrompt: SYSTEM, parent: first.branch });
        refusal = yield* refusedFor(pool, first);
        yield* pool.waitFor(child);
      },
    });

    expect(refusal).toBeInstanceOf(FastForwardRefused);
    expect((refusal as FastForwardRefused).reason).toBe('retained');
  });

  it('refused for an agent whose branch the pool has pruned: a return through the terminal where the pool prunes on return', async () => {
    let agent: Agent | null = null;
    let refusal: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'report', arguments: '{"result":"reported"}', id: 'r1' } }],
      policy,
      terminalToolName: 'report',
      pruneOnReturn: true,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that reports', systemPrompt: SYSTEM });
        yield* pool.waitFor(agent);
        refusal = yield* refusedFor(pool, agent);
      },
    });

    expect(agent!.result).toBe('reported');
    expect(refusal).toBeInstanceOf(FastForwardRefused);
    expect((refusal as FastForwardRefused).reason).toBe('pruned');
    expect(kept(run)).toHaveLength(0);
  });

  it('refused as pruned once the pool has asked for the branch\'s prune, though a waiting spawn still holds it', async () => {
    const tool = new Answered();
    let agent: Agent | null = null;
    let refusal: unknown = null;
    let priced = false;
    await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'answered', arguments: '{}', id: 'a1' } }, { tokens: [1, STOP] }],
      // One call, then a return through the terminal: the pool asks for the branch's prune at that return.
      policy: {
        onProduced: (a, parsed) => a.toolCallCount === 0
          ? { type: 'tool_call', tc: parsed.toolCalls[0] }
          : { type: 'return', result: 'reported', call: parsed.toolCalls[0] },
        shouldExit: () => false,
        onRecovery: () => ({ type: 'skip' }),
      },
      tools: new Map<string, Tool>([['answered', tool]]),
      terminalToolName: 'report',
      pruneOnReturn: true,
      capacity: 1,
      instrument: (c) => {
        const format = c.formatChatSync.bind(c);
        c.formatChatSync = (msgs, opts) => {
          if (msgs.includes('forks from it')) priced = true;
          return format(msgs, opts);
        };
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that reports', systemPrompt: SYSTEM });
        // Waits for the one seat, naming the agent's branch as its parent, so the prune that is asked for waits too.
        const waiting = yield* spawn(function* () {
          const child = yield* pool.spawn({ content: 'forks from it', systemPrompt: SYSTEM, parent: agent!.branch });
          yield* pool.waitFor(child);
        });
        while (!priced) yield* sleep(1);
        tool.answer({ ok: true });
        yield* pool.waitFor(agent);
        refusal = yield* refusedFor(pool, agent);
        yield* waiting;
      },
    });

    expect(agent!.result).toBe('reported');
    expect(refusal).toBeInstanceOf(FastForwardRefused);
    // Not `retained`: the branch will not be there to keep once the spawn has its fork.
    expect((refusal as FastForwardRefused).reason).toBe('pruned');
  }, 4000);

  it('refused for an agent the pool dropped and is recovering', async () => {
    let agent: Agent | null = null;
    let refusal: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // One word and a stop, which the policy answers with a drop; what follows is its recovery report.
      scripts: [{ tokens: [1, STOP, ...many(30)], content: 'what it found' }],
      policy: {
        onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }),
        onRecovery: () => ({ type: 'extract', prompt: { systemPrompt: 'Report.', content: 'Report what you found.' } }),
      },
      instrument: (c) => {
        const commit = c._storeCommit.bind(c);
        c._storeCommit = async (handles, tokens) => {
          await new Promise((r) => setTimeout(r, 1));
          return commit(handles, tokens);
        };
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn the pool drops', systemPrompt: SYSTEM });
        while (!agent.extracting) yield* sleep(1);
        refusal = yield* refusedFor(pool, agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(refusal).toBeInstanceOf(FastForwardRefused);
    expect((refusal as FastForwardRefused).reason).toBe('recovering');
    // Its recovery went on to its own end.
    expect(agent!.result).toBe('what it found');
    expect(kept(run)).toHaveLength(0);
  }, 4000);

  it('an agent that was not forked from the spine is the caller\'s mistake, said where it is made', async () => {
    let thrown: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP] }, { tokens: [1, STOP] }],
      policy,
      orchestrate: function* (pool) {
        const first = yield* pool.spawn({ content: 'the first', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        const child = yield* pool.spawn({ content: 'forks from the first', systemPrompt: SYSTEM, parent: first.branch });
        yield* pool.waitFor(child);
        thrown = yield* refusedFor(pool, child);
      },
    });

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(FastForwardRefused);
    expect((thrown as Error).message).toMatch(/was not forked from the spine/);
    // Nothing reached the loop: no record of a refusal, and the pool closed as usual.
    expect(refusals(run)).toHaveLength(0);
    expect(run.traceEvents.some((e) => e.type === 'pool:close')).toBe(true);
  });

  it('a tool\'s answer that arrived with the request is dropped: the agent ended first', async () => {
    const tool = new Answered();
    let agent: Agent | null = null;
    let ask = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'answered', arguments: '{}', id: 'a1' } }],
      policy,
      tools: new Map<string, Tool>([['answered', tool]]),
      // Held with the call out, so the tool's answer and the request both wait for the same observe.
      pauseAfter: (ev) => ev.type === 'agent:tool_call',
      whilePaused: async () => {
        tool.answer({ ok: true });
        ask = true;
        await new Promise((r) => setTimeout(r, 40));
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that calls a tool', systemPrompt: SYSTEM });
        while (!ask) yield* sleep(1);
        yield* pool.fastForwardSpine(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(tool.answered).toBe(true);
    expect(kept(run)).toHaveLength(1);
    expect(run.channelEvents.some((e) => e.type === 'agent:tool_result')).toBe(false);
    expect(run.traceEvents.some((e) => e.type === 'tool:result')).toBe(false);
    expect(agent!.failed).toBeNull();
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('asked for during a pause, it is carried out when the pool resumes', async () => {
    let first: Agent | null = null;
    let ask = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP] }, { tokens: many(12) }],
      policy,
      // Paused as the second agent is seated, with the first already returned.
      pauseAfter: (ev) => ev.type === 'agent:spawn' && first !== null && ev.agentId !== first.id,
      whilePaused: async () => {
        ask = true;
        await new Promise((r) => setTimeout(r, 40));
      },
      orchestrate: function* (pool) {
        first = yield* pool.spawn({ content: 'the turn to keep', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        const second = yield* pool.spawn({ content: 'work beside it', systemPrompt: SYSTEM });
        while (!ask) yield* sleep(1);
        yield* pool.fastForwardSpine(first);
        yield* pool.waitFor(second);
      },
    });

    const resumedAt = run.traceEvents.find((e) => e.type === 'pool:resume')!.ts;
    expect(kept(run)).toHaveLength(1);
    expect(kept(run)[0].ts).toBeGreaterThan(resumedAt);
    expect(formatResult('I32', I32_pauseHoldsNative(run))).toBe('I32: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('asked for during a pause, it still waits for the pool to resume when another agent is cancelled inside the hold', async () => {
    let first: Agent | null = null;
    let second: Agent | null = null;
    let ask = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP] }, { tokens: many(60) }],
      policy,
      // Paused as the second agent is seated, with the first already returned.
      pauseAfter: (ev) => ev.type === 'agent:spawn' && first !== null && ev.agentId !== first.id,
      whilePaused: async (h) => {
        ask = true;
        await new Promise((r) => setTimeout(r, 30));   // the orchestrator has asked
        // The one thing a hold enacts, and the one tick it runs.
        h.cancel(second!.id);
        await new Promise((r) => setTimeout(r, 40));
      },
      orchestrate: function* (pool) {
        first = yield* pool.spawn({ content: 'the turn to keep', systemPrompt: SYSTEM });
        yield* pool.waitFor(first);
        second = yield* pool.spawn({ content: 'work beside it', systemPrompt: SYSTEM });
        while (!ask) yield* sleep(1);
        yield* pool.fastForwardSpine(first);
        yield* pool.waitFor(second);
      },
    });

    const pausedAt = run.traceEvents.find((e) => e.type === 'pool:pause')!.ts;
    const resumedAt = run.traceEvents.find((e) => e.type === 'pool:resume')!.ts;
    // The cancel was enacted inside the hold.
    const cancelled = run.traceEvents.find((e) => e.type === 'pool:agentDrop' && e.agentId === second!.id)!;
    expect(cancelled.ts).toBeGreaterThan(pausedAt);
    expect(cancelled.ts).toBeLessThan(resumedAt);
    // The spine took the branch all the same, and only once the pool had resumed.
    expect(kept(run)).toHaveLength(1);
    expect(kept(run)[0].ts).toBeGreaterThan(resumedAt);
    expect(formatResult('I32', I32_pauseHoldsNative(run))).toBe('I32: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('asked for during a pause for an agent that is then cancelled inside the hold, it is refused when the pool resumes', async () => {
    const tool = new Slow();
    let agent: Agent | null = null;
    let ask = false;
    let refusal: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'slow', arguments: '{}', id: 's1' } }],
      policy,
      tools: new Map<string, Tool>([['slow', tool]]),
      // Held with the agent's call out: it is still running when the request and then the cancel arrive.
      pauseAfter: (ev) => ev.type === 'agent:tool_call',
      whilePaused: async (h) => {
        ask = true;
        await new Promise((r) => setTimeout(r, 30));   // the orchestrator has asked
        h.cancel(agent!.id);
        await new Promise((r) => setTimeout(r, 40));
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that calls a tool', systemPrompt: SYSTEM });
        while (!ask) yield* sleep(1);
        refusal = yield* refusedFor(pool, agent);
        yield* pool.waitFor(agent);
      },
    });

    const resumedAt = run.traceEvents.find((e) => e.type === 'pool:resume')!.ts;
    // The cancel is what the hold enacted: the agent failed there and its call was halted.
    expect(agent!.failed).toBe('user_cancel');
    expect(tool.finished).toBe(false);
    // The request waited for the pool to resume, and by then there was nothing to keep.
    expect(refusal).toBeInstanceOf(FastForwardRefused);
    expect((refusal as FastForwardRefused).reason).toBe('pruned');
    expect(kept(run)).toHaveLength(0);
    expect(refusals(run)).toMatchObject([{ agentId: agent!.id, reason: 'pruned' }]);
    expect(refusals(run)[0].ts).toBeGreaterThan(resumedAt);
    expect(formatResult('I32', I32_pauseHoldsNative(run))).toBe('I32: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('an agent whose call is in flight is over, and the spine\'s move recorded, before its call is halted', async () => {
    const lookup = new HeldTool();
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'lookup', arguments: '{}' } }],
      tools: new Map<string, Tool>([['lookup', lookup]]),
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that calls', systemPrompt: SYSTEM });
        while (agent.status !== 'awaiting_tool') yield* sleep(1);
        yield* pool.fastForwardSpine(agent);
        lookup.release();
        yield* sleep(5);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(lookup.statusWhenHalted, 'the agent was over when its call was halted').toBe('disposed');
    expect(kept(run)).toHaveLength(1);
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  });

  it('a speculative agent never kept gives the spine nothing: the spine is left as it was, so a sibling forked beside it is still kept', async () => {
    let cut: Agent | null = null;
    const moved: number[] = [];
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, STOP], speculative: true }, { tokens: [3, STOP] }],
      policy,
      orchestrate: function* (pool) {
        cut = yield* pool.spawn({ content: 'a turn never kept', systemPrompt: SYSTEM, speculative: true });
        const sibling = yield* pool.spawn({ content: 'a turn beside it', systemPrompt: SYSTEM });
        yield* pool.waitFor(cut);
        yield* pool.waitFor(sibling);
        moved.push(yield* pool.fastForwardSpine(cut));
        moved.push(yield* pool.fastForwardSpine(sibling));
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(moved[0], 'nothing reached the spine').toBe(0);
    expect(moved[1]).toBeGreaterThan(0);
    expect(cut!.branch.disposed, 'the agent with nothing to give was pruned').toBe(true);
    // Only the sibling's turn is on the spine's record: a rebuild replays nothing of the other.
    expect(kept(run).map((k) => k.agentId)).toEqual([run.result.agents[1]!.agentId]);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  });
});
