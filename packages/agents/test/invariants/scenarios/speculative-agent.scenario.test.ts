/**
 * Scenario: a speculative agent.
 *
 * An agent spawned `speculative` works on a fork of its own branch: fork, work on the fork, then keep the work or
 * discard it, at the agent's own level. Everything the loop writes for it lands on the fork, in the same batched
 * calls as its siblings' writes, and its branch is written only when the orchestrator keeps the fork
 * (`PoolContext.keep`). Its policy says where a stretch of work ends (`shouldWait`): the agent is not stepped
 * past that point until the stretch has been kept, so its branch never holds more than the orchestrator accepted.
 *
 * What the pool promises:
 *   - two sequences from its seat to its end, or no seat: its branch and one fork, however often it is kept;
 *   - nothing is ever decoded on its branch, and its tokens ride the tick's one commit with its siblings';
 *   - a wait leaves the sampled token unwritten and the agent unstepped; after the keep it goes on, sampling that
 *     token again, as a model would, and writing it;
 *   - a waiting agent keeps the pool open and costs nothing; it is still cancelled, and freed whole;
 *   - with nobody left to keep its work it does not wait;
 *   - the spine takes only what was kept: `fastForwardSpine` discards the fork first.
 */
import { describe, it, expect } from 'vitest';
import { sleep } from 'effection';
import type { Operation } from 'effection';
import { Tool } from '../../../src/Tool';
import type { JsonSchema } from '../../../src/types';
import { callsOnce } from '../../helpers/lifecycle';
import type { Agent } from '../../../src/Agent';
import type { TraceEvent } from '../../../src/trace-types';
import { SpawnRefused, FastForwardRefused } from '../../../src/refusals';
import { GrammarTriggerType } from '@lloyal-labs/sdk';
import { runPool, STOP } from '../harness';
import type { InstrumentedMockSessionContext, PoolRun } from '../harness';
import { MediaTool, PNG_BYTES, MEDIA_TEST_NCTX, mediaFailures } from '../../helpers/media';
import {
  I1_nativeStoreSingleFiber, I42_noLeakedBranches, I44_sampleFirstFollowsIdentification, I46_nothingAfterTheSpineKeptIt, formatResult,
} from '../predicates';

const SYSTEM = 'You are an agent.';
/** The scripted token at which a stretch ends: the policy answers it with a wait, so it is never written. */
const END = 77;

/** A stretch ends at `END`; words are an answer; one call to anything but the terminal is dispatched. */
const policy = callsOnce('words', { shouldWait: (_agent, text) => text === `t${END}` });

/** A tool whose arguments are prose: it declares that its grammar is sampled first. */
class Noted extends Tool<Record<string, unknown>> {
  readonly name = 'note';
  readonly description = 'takes a note';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly grammarOrder = 'sampleFirst' as const;
  *execute(): Operation<unknown> { return { ok: true }; }
}

/** An inline tool that answers at once. */
class Lookup extends Tool<Record<string, unknown>> {
  readonly name = 'lookup';
  readonly description = 'answers at once';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  *execute(): Operation<unknown> { return { found: true }; }
}

const many = (n: number): number[] => [...Array.from({ length: n }, (_, i) => i + 1), STOP];
const ofType = <T extends TraceEvent['type']>(run: PoolRun, type: T) =>
  run.traceEvents.filter((e): e is Extract<TraceEvent, { type: T }> => e.type === type);
/** The scripted model's partial parse says nothing; this hands back the words so far, as a template's does. */
const partialWords = (c: InstrumentedMockSessionContext): void => {
  const parse = c.parseChatOutput.bind(c);
  c.parseChatOutput = (output, format, opts) =>
    opts?.isPartial ? { content: output, reasoningContent: '', toolCalls: [] } : parse(output, format, opts);
};

describe('scenario: a speculative agent', () => {
  it('writes on its fork; its branch moves only when the orchestrator keeps the work', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let agent: Agent | null = null;
    let forkedAt = -1;
    let waiting = { branch: -1, fork: -1, tokens: -1, live: -1 };
    let moved = -1;
    let kept = { branch: -1, live: -1 };
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, 4, STOP], speculative: true }],
      policy,
      instrument: (c) => { ctx = c; },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        forkedAt = agent.forkHead;
        while (!agent.waiting) yield* sleep(1);
        waiting = { branch: agent.branch.position, fork: agent.fork!.position, tokens: agent.tokenCount, live: ctx!.liveHandles().length };
        moved = yield* pool.keep(agent);
        kept = { branch: agent.branch.position, live: ctx!.liveHandles().length };
        yield* pool.waitFor(agent);
        // Its last stretch is still on the fork: kept, then the whole turn goes to the spine.
        yield* pool.keep(agent);
        yield* pool.fastForwardSpine(agent);
      },
    });

    // At the end of the first stretch: two tokens written, all of it on the fork, the branch where it was forked.
    expect(waiting.tokens).toBe(2);
    expect(waiting.branch).toBe(forkedAt);
    expect(waiting.fork).toBeGreaterThan(forkedAt + 2);
    // Root, branch and fork, before the keep and after it: the kept fork gave its sequence to the next one.
    expect(waiting.live).toBe(3);
    expect(kept.live).toBe(3);
    // The keep moved the branch to where the fork stood, and answered with how far.
    expect(kept.branch).toBe(waiting.fork);
    expect(moved).toBe(waiting.fork - forkedAt);
    // It went on from there. The token the wait was decided on was not written at the wait; sampled again after the
    // keep, it was.
    expect(agent!.rawOutput).toBe(`t1t2t${END}t3t4`);
    expect(agent!.result).toBe('done');

    expect(ofType(run, 'pool:agentWait')).toMatchObject([{ agentId: agent!.id, position: waiting.fork }]);
    expect(ofType(run, 'branch:fastForward')).toMatchObject([
      { agentId: agent!.id, branchHandle: agent!.id, positionBefore: forkedAt, positionAfter: waiting.fork },
      { agentId: agent!.id, branchHandle: agent!.id, positionBefore: waiting.fork },
    ]);
    // One fork at its seat, one after each keep, each named as what it is.
    expect(ofType(run, 'branch:create').filter((e) => e.role === 'speculativeFork')).toHaveLength(3);
    expect(ofType(run, 'spine:fastForward')[0].records).toEqual([{ kind: 'assistant', text: `t1t2t${END}t3t4` }]);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  }, 4000);

  it('takes two sequences or no seat', async () => {
    const seat = async (nSeqMax: number) => {
      let refused: unknown = null;
      let live = -1;
      let ctx: InstrumentedMockSessionContext | null = null;
      await runPool({
        nCtx: 4096,
        cellsUsed: 0,
        nSeqMax,
        scripts: [{ tokens: [1, STOP], speculative: true }],
        policy,
        instrument: (c) => { ctx = c; },
        orchestrate: function* (pool) {
          try {
            const agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
            live = ctx!.liveHandles().length;
            yield* pool.waitFor(agent);
          } catch (e) {
            refused = e;
          }
        },
      });
      return { refused, live };
    };

    // The root holds one. With one more there is no seat, and nothing is alive that could free a second.
    const short = await seat(2);
    expect(short.refused).toBeInstanceOf(SpawnRefused);
    expect((short.refused as SpawnRefused).reason).toBe('no_sequence');
    // With two more it is seated on both.
    const enough = await seat(3);
    expect(enough.refused).toBeNull();
    expect(enough.live).toBe(3);
  });

  it('with one sequence vacant it waits for a second while a sibling can still free one', async () => {
    let speculative: Agent | null = null;
    let refused: unknown = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // The root, the sibling, and one more: a speculative agent has no seat until the sibling's branch is pruned.
      nSeqMax: 3,
      scripts: [
        { tokens: many(8), toolCall: { name: 'report', arguments: '{"result":"reported"}', id: 'r1' } },
        { tokens: [1, STOP], speculative: true },
      ],
      policy,
      terminalToolName: 'report',
      pruneOnReturn: true,
      orchestrate: function* (pool) {
        const sibling = yield* pool.spawn({ content: 'work that reports', systemPrompt: SYSTEM });
        try {
          speculative = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
          yield* pool.waitFor(speculative);
        } catch (e) {
          refused = e;
        }
        yield* pool.waitFor(sibling);
      },
    });

    // Carried while the sibling was alive, then seated once its return had given a sequence back.
    expect(refused).toBeNull();
    expect(speculative!.result).toBe('done');
    const seated = run.traceEvents.findIndex((e) => e.type === 'agent:spawn' && e.agentId === speculative!.id);
    const freed = run.traceEvents.findIndex((e) => e.type === 'branch:prune');
    expect(freed).toBeGreaterThan(-1);
    expect(seated).toBeGreaterThan(freed);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('admitted on two vacant sequences and finding one at its fork, it is refused by name and no fork is made', async () => {
    let refused: unknown = null;
    let lie = false;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      nSeqMax: 2,
      scripts: [{ tokens: [1, STOP], speculative: true }],
      policy,
      instrument: (c) => {
        // The scheduler's sample says two are vacant; by the time the executor forks, one is: what a fork
        // made outside the pool between the two looks like.
        const format = c.formatChatSync.bind(c);
        c.formatChatSync = (msgs, opts) => { if (msgs.includes('a turn')) lie = true; return format(msgs, opts); };
        const available = c._storeAvailable.bind(c);
        c._storeAvailable = () => { const n = available(); if (!lie) return n; lie = false; return n + 1; };
      },
      orchestrate: function* (pool) {
        try { yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true }); } catch (e) { refused = e; }
      },
    });

    expect(refused).toBeInstanceOf(SpawnRefused);
    expect((refused as SpawnRefused).reason).toBe('no_sequence');
    expect(run.result.failure).toBeNull();
    expect(ofType(run, 'branch:create')).toHaveLength(0);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('rides the one commit with its siblings, on its fork, and nothing is ever decoded on its branch', async () => {
    let speculative: Agent | null = null;
    let sibling: Agent | null = null;
    let fork = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [
        { tokens: [1, STOP, 2, 3, STOP], toolCall: { name: 'lookup', arguments: '{}', id: 'l1' }, speculative: true },
        { tokens: many(6) },
      ],
      policy,
      tools: new Map<string, Tool>([['lookup', new Lookup()]]),
      orchestrate: function* (pool) {
        speculative = yield* pool.spawn({ content: 'a turn that calls a tool', systemPrompt: SYSTEM, speculative: true });
        fork = speculative.fork!.handle;
        sibling = yield* pool.spawn({ content: 'work beside it', systemPrompt: SYSTEM });
        yield* pool.waitFor(speculative);
        yield* pool.waitFor(sibling);
      },
    });

    const decodes = run.nativeCalls.filter((c) => c.op === 'commit' || c.op === 'prefill');
    // Its suffix, its tokens and its tool's result all landed on the fork.
    expect(decodes.some((c) => c.handles.includes(speculative!.id))).toBe(false);
    expect(decodes.filter((c) => c.op === 'prefill' && c.handles.includes(fork)).length).toBeGreaterThanOrEqual(2);
    // A step is one commit, however many agents it steps: there are as many commits as steps, and while both
    // were writing each carried the two of them, the speculative agent by its fork.
    const commits = run.nativeCalls.filter((c) => c.op === 'commit');
    expect(commits).toHaveLength(run.traceEvents.filter((e) => e.type === 'pool:tick').length);
    expect(commits.filter((c) => c.handles.length === 2).map((c) => c.handles)).toContainEqual([fork, sibling!.id]);
    expect(speculative!.result).toBe('done');
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('goes on with its own script across a keep while another agent forks from its branch', async () => {
    let agent: Agent | null = null;
    let other: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, STOP], speculative: true }, { tokens: [9, STOP] }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        // Another agent forks from its branch and stays: the fork made at the keep is still the agent's own.
        other = yield* pool.spawn({ content: 'work from it', systemPrompt: SYSTEM, parent: agent.branch });
        yield* pool.waitFor(other);
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(other!.rawOutput).toBe('t9');
    expect(agent!.rawOutput).toBe(`t1t2t${END}t3`);
  }, 4000);

  it('a waiting agent is not stepped, and the pool stays open for it', async () => {
    let agent: Agent | null = null;
    let tokensThen = -1;
    let tokensLater = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, STOP], speculative: true }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        tokensThen = agent.tokenCount;
        yield* sleep(60);
        tokensLater = agent.tokenCount;
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(tokensThen).toBe(2);
    expect(tokensLater).toBe(2);
    expect(agent!.status).not.toBe('active');
    expect(agent!.rawOutput).toBe(`t1t2t${END}t3`);
    expect(run.traceEvents.some((e) => e.type === 'pool:close')).toBe(true);
  }, 4000);

  it('does not wait with nothing to keep: the first token after a keep is written, whatever the policy says of it', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // The token the stretch ended on is sampled again straight after the keep, with nothing new on the fork.
      scripts: [{ tokens: [1, END, 2, STOP], speculative: true }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(ofType(run, 'pool:agentWait')).toHaveLength(1);
    expect(agent!.rawOutput).toBe(`t1t${END}t2`);
    expect(agent!.result).toBe('done');
  }, 4000);

  it('is not healed: a failed prefill ends it, and both of its branches are freed', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: MEDIA_TEST_NCTX,
      cellsUsed: 0,
      captureError: true,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'rasterize', arguments: '{}' }, speculative: true }],
      policy,
      tools: new Map<string, Tool>([['rasterize', new MediaTool([PNG_BYTES])]]),
      instrument: (c) => { c.mockMultimodalError = () => ({ message: 'compute failed', rc: -3, partial: false }); },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that looks at an image', systemPrompt: SYSTEM, speculative: true });
        yield* pool.waitFor(agent);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
    expect(mediaFailures(run.channelEvents)).toHaveLength(1);
    expect(agent!.failed).toBe('media_prefill_failed');
    // An ordinary agent poisoned this way is replaced; this one's failure stands.
    expect(ofType(run, 'pool:agentHeal')).toHaveLength(0);
    expect(ofType(run, 'agent:spawn')).toHaveLength(1);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('carries its grammar across a keep: a call identified on the new fork is sampled as its tool declares', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, END, 2, 3, 4, STOP], speculative: true }],
      policy,
      tools: new Map<string, Tool>([['note', new Noted()]]),
      instrument: (c) => {
        // A lazy grammar with a trigger, as a tool-calling template formats, so the pool attaches one at the seat.
        const format = c.formatChatSync.bind(c);
        c.formatChatSync = (msgs, opts) => ({
          ...format(msgs, opts),
          grammar: 'root ::= "<tool_call>" [^<]* "</tool_call>"',
          grammarLazy: true,
          grammarTriggers: [{ type: GrammarTriggerType.WORD, value: '<tool_call>', token: -1 }],
        });
        // The call is named only once the turn has reached its third word, which is after the keep.
        const parse = c.parseChatOutput.bind(c);
        c.parseChatOutput = (output, fmt, opts) => opts?.isPartial && output.includes('t3')
          ? { content: '', reasoningContent: '', toolCalls: [{ name: 'note', arguments: '{}', id: 'n1' }] }
          : parse(output, fmt, opts);
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
      },
    });

    // The grammar was attached once, on the first fork; the order was asked for on the second, which inherited it.
    const attached = run.grammarEvents.filter((e) => e.kind === 'attach').map((e) => e.handle);
    const ordered = run.grammarEvents.filter((e) => e.kind === 'order').map((e) => e.handle);
    expect(attached).toHaveLength(1);
    expect(ordered).toHaveLength(1);
    expect(ordered[0]).not.toBe(attached[0]);
    expect(formatResult('I44', I44_sampleFirstFollowsIdentification(run))).toBe('I44: ok');
    expect(agent!.rawOutput).toBe(`t1t${END}t2t3t4`);
  }, 4000);

  it('cancelled while it waits, it is freed whole', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, END, 2, STOP], speculative: true }, { tokens: many(40) }],
      policy,
      // The sibling's tokens keep the events flowing; the cancel goes out on the first one after the wait began.
      cancelAfter: (ev) => (agent?.waiting && ev.type === 'agent:produce' ? agent.id : null),
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        const sibling = yield* pool.spawn({ content: 'work beside it', systemPrompt: SYSTEM });
        yield* pool.waitFor(agent);
        yield* pool.waitFor(sibling);
      },
    });

    expect(agent!.failed).toBe('user_cancel');
    expect(agent!.rawOutput).toBe('t1');
    // Both of its branches were pruned, the fork first and named as its own.
    const prunes = ofType(run, 'branch:prune');
    expect(prunes.filter((e) => e.agentId === agent!.id && e.branchHandle !== agent!.id)).toHaveLength(1);
    expect(prunes.filter((e) => e.branchHandle === agent!.id)).toHaveLength(1);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('does not wait once its orchestrator is done: nobody is left to keep its work', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, 4, END, 5, STOP], speculative: true }],
      policy,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        // The orchestrator returns with the agent waiting and never keeps anything.
      },
    });

    // It was let go, and wrote to its own end without waiting again: the end of a stretch is a token like any
    // other now, sampled again and written, and so is the next one. The pool closed.
    expect(agent!.result).toBe('done');
    expect(agent!.rawOutput).toBe(`t1t2t${END}t3t4t${END}t5`);
    expect(ofType(run, 'pool:agentWait')).toHaveLength(1);
    expect(ofType(run, 'branch:fastForward')).toHaveLength(0);
    expect(run.traceEvents.some((e) => e.type === 'pool:close')).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 4000);

  it('does not wait while it writes its recovery report: the report is the pool\'s turn, and nobody keeps it in stretches', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // One word and a stop, which the policy answers with a drop; its recovery report has the end of a stretch in it.
      scripts: [{ tokens: [1, STOP, 2, END, 3, STOP], content: 'what it found', speculative: true }],
      policy: {
        onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }),
        onRecovery: () => ({ type: 'extract', prompt: { systemPrompt: 'Report.', content: 'Report what you found.' } }),
        shouldExit: () => false,
        shouldWait: (_agent, text) => text === `t${END}`,
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn the pool drops', systemPrompt: SYSTEM, speculative: true });
        // The orchestrator is still there to keep work: only the report itself is not kept in stretches.
        yield* pool.waitFor(agent);
      },
    });

    expect(ofType(run, 'pool:agentWait')).toHaveLength(0);
    expect(agent!.result).toBe('what it found');
    expect(run.traceEvents.some((e) => e.type === 'pool:close')).toBe(true);
  }, 4000);

  it('reports the perplexity of everything it sampled: the stretch it never had kept included', async () => {
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // Nothing is kept: every token it samples is on its fork when it returns.
      scripts: [{ tokens: [1, 2, 3, STOP], speculative: true }],
      policy: callsOnce('words'),
      // Each branch's perplexity is its own handle, so what was read says which branch it was read from.
      instrument: (c) => {
        c._branchGetPerplexity = (handle) => handle;
        c._branchGetSamplingPerplexity = (handle) => handle + 0.5;
      },
      orchestrate: function* (pool) {
        const agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        yield* pool.waitFor(agent);
      },
    });

    const fork = ofType(run, 'branch:create').find((e) => e.role === 'speculativeFork')!.branchHandle;
    const [result] = run.result.agents;
    expect(result!.ppl).toBe(fork);
    expect(result!.samplingPpl).toBe(fork + 0.5);
    // The pool's close says the same of it.
    expect(ofType(run, 'pool:close')[0]!.agents[0]!.ppl).toBe(fork);
  }, 4000);

  it('keeps that perplexity when the spine takes its branch, though only what was kept goes with it', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // A stretch is kept, the next is written and never is, and then the spine takes the branch.
      scripts: [{ tokens: [1, 2, END, 3, 4, END, 5, STOP], speculative: true }],
      policy,
      instrument: (c) => {
        partialWords(c);
        c._branchGetPerplexity = (handle) => handle;
        c._branchGetSamplingPerplexity = (handle) => handle + 0.5;
      },
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        yield* pool.keep(agent);
        while (!agent.waiting) yield* sleep(1);
        yield* pool.fastForwardSpine(agent);
      },
    });

    // The fork it was sampling on when the spine took its branch: the last one made, after the keep.
    const forks = ofType(run, 'branch:create').filter((e) => e.role === 'speculativeFork');
    const last = forks[forks.length - 1]!.branchHandle;
    expect(agent!.status).toBe('disposed');
    expect(run.result.agents[0]!.ppl).toBe(last);
    expect(run.result.agents[0]!.samplingPpl).toBe(last + 0.5);
    // That fork had sampled the second stretch too; the spine took the first alone.
    expect(ofType(run, 'spine:fastForward')[0]!.records).toEqual([{ kind: 'assistant', text: 't1t2' }]);
  }, 4000);

  it('keeps that perplexity when its branches are freed before the pool closes', async () => {
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      // It hands in through the terminal, so the pool frees both of its branches as soon as it has returned.
      scripts: [{ tokens: [1, 2, STOP], toolCall: { name: 'report', arguments: '{"result":"reported"}', id: 'r1' }, speculative: true }],
      policy: callsOnce('words'),
      terminalToolName: 'report',
      pruneOnReturn: true,
      instrument: (c) => {
        c._branchGetPerplexity = (handle) => handle;
        c._branchGetSamplingPerplexity = (handle) => handle + 0.5;
      },
      orchestrate: function* (pool) {
        const agent = yield* pool.spawn({ content: 'a turn that reports', systemPrompt: SYSTEM, speculative: true });
        yield* pool.waitFor(agent);
      },
    });

    const fork = ofType(run, 'branch:create').find((e) => e.role === 'speculativeFork')!.branchHandle;
    // Both were freed before the pool closed: what it reports was taken from its fork as they were.
    expect(ofType(run, 'branch:prune')).toHaveLength(2);
    expect(run.result.agents[0]!.ppl).toBe(fork);
    expect(run.result.agents[0]!.samplingPpl).toBe(fork + 0.5);
  }, 4000);

  it('a return through the terminal where the pool prunes on return frees both branches', async () => {
    let agent: Agent | null = null;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, STOP], toolCall: { name: 'report', arguments: '{"result":"reported"}', id: 'r1' }, speculative: true }],
      policy,
      terminalToolName: 'report',
      pruneOnReturn: true,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn that reports', systemPrompt: SYSTEM, speculative: true });
        yield* pool.waitFor(agent);
      },
    });

    expect(agent!.result).toBe('reported');
    expect(ofType(run, 'branch:prune').map((e) => e.branchHandle === agent!.id)).toEqual([false, true]);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('the spine takes only what was kept: the unkept stretch is discarded with the fork', async () => {
    let agent: Agent | null = null;
    let keptAt = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, END, 3, 4, END, 5, STOP], speculative: true }],
      policy,
      instrument: partialWords,
      orchestrate: function* (pool) {
        agent = yield* pool.spawn({ content: 'a turn', systemPrompt: SYSTEM, speculative: true });
        while (!agent.waiting) yield* sleep(1);
        yield* pool.keep(agent);
        keptAt = agent.branch.position;
        // The second stretch is written and never kept.
        while (!agent.waiting) yield* sleep(1);
        yield* pool.fastForwardSpine(agent);
        yield* pool.waitFor(agent);
      },
    });

    expect(agent!.rawOutput).toBe(`t1t2t${END}t3t4`);
    // The spine stands where the branch stood at the keep, and holds the first stretch alone.
    expect(run.ctx.positionOf(run.rootHandle)).toBe(keptAt);
    expect(ofType(run, 'spine:fastForward')).toMatchObject([
      { agentId: agent!.id, positionAfter: keptAt, records: [{ kind: 'assistant', text: 't1t2' }] },
    ]);
    // It ended as a return of what had been kept, and nothing was done for it afterwards.
    expect(agent!.result).toBe('t1t2');
    expect(agent!.status).toBe('disposed');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
    expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
  }, 4000);

  it('keeping is refused for an agent the pool has pruned, and is the caller\'s mistake for one that is not speculative', async () => {
    let refused: unknown = null;
    let mistake: unknown = null;
    await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [
        { tokens: [1, STOP], toolCall: { name: 'report', arguments: '{"result":"reported"}', id: 'r1' }, speculative: true },
        { tokens: [1, STOP] },
      ],
      policy: { ...policy, onProduced: (a, parsed, pressure, config) => parsed.toolCalls.length > 0 && a.fork === null
        ? { type: 'free_text_return', content: 'done' } : policy.onProduced(a, parsed, pressure, config) },
      terminalToolName: 'report',
      pruneOnReturn: true,
      orchestrate: function* (pool) {
        const gone = yield* pool.spawn({ content: 'a turn that reports', systemPrompt: SYSTEM, speculative: true });
        yield* pool.waitFor(gone);
        try { yield* pool.keep(gone); } catch (e) { refused = e; }
        const ordinary = yield* pool.spawn({ content: 'an ordinary turn', systemPrompt: SYSTEM });
        yield* pool.waitFor(ordinary);
        try { yield* pool.keep(ordinary); } catch (e) { mistake = e; }
      },
    });

    expect(refused).toBeInstanceOf(FastForwardRefused);
    expect((refused as FastForwardRefused).reason).toBe('pruned');
    expect(mistake).toBeInstanceOf(Error);
    expect(mistake).not.toBeInstanceOf(FastForwardRefused);
    expect((mistake as Error).message).toMatch(/is not speculative/);
  });
});
