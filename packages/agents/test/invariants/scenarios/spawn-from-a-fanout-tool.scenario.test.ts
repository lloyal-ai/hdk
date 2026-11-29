/**
 * Scenario: a fan-out tool asks the pool it runs in for an agent.
 *
 * A harness that opens a pool may hand one of its own tools that pool's context. Called from inside the tool's
 * `execute`, `PoolContext.spawn` reads who is calling, prices the request off the loop and suspends until the
 * loop has forked it. This states what a harness relying on that may count on:
 *
 *   - the new agent carries its caller (`Agent.parent`), read where the request was made;
 *   - the call returns once the agent is seated, and the caller goes on with the call's result;
 *   - the new agent runs to its own end, whatever becomes of its caller;
 *   - a request that cannot be seated is CARRIED for as long as its caller's call waits on it, never refused:
 *     the call is in flight, and an in-flight tool is progress to the scheduler. Cancelling the caller withdraws
 *     the request, and no fork is made for it. A tool that wants "no room" as an answer asks before it requests.
 */
import { describe, it, expect } from 'vitest';
import type { Operation } from 'effection';
import { Tool } from '../../../src/Tool';
import type { JsonSchema } from '../../../src/types';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import type { Agent } from '../../../src/Agent';
import type { PoolContext } from '../../../src/orchestrators';
import { SpawnRefused } from '../../../src/spawns';
import { runPool, STOP } from '../harness';

/** A fan-out tool handed the pool it runs in: it asks that pool for one agent and answers once it is seated. */
class HandOff extends Tool<Record<string, unknown>> {
  readonly name = 'hand_off';
  readonly description = 'starts an agent in the pool this tool runs in';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly fanout = true;
  pool: PoolContext | null = null;
  seated: Agent | null = null;
  refused: string | null = null;
  asked = false;
  *execute(): Operation<unknown> {
    this.asked = true;
    try {
      this.seated = yield* this.pool!.spawn({ content: 'the handed-off task', systemPrompt: 'You are an agent.', key: 'child' });
      return { started: 1 };
    } catch (e) {
      if (!(e instanceof SpawnRefused)) throw e;
      this.refused = e.reason;
      return { refused: e.reason };
    }
  }
}

/** The caller calls the tool once and then ends on words; the handed-off agent only ever writes words. */
const policy: AgentPolicy = {
  onProduced: (agent, parsed) =>
    parsed.toolCalls.length > 0 && agent.toolCallCount === 0
      ? { type: 'tool_call', tc: parsed.toolCalls[0] }
      : { type: 'free_text_return', content: 'done' },
  shouldExit: () => false,
  onRecovery: () => ({ type: 'skip' }),
};

async function handOff() {
  const tool = new HandOff();
  let caller: Agent | null = null;
  const run = await runPool({
    nCtx: 4096,
    cellsUsed: 100, // room to spare: pressure plays no part here
    scripts: [
      // Forked first: the caller. One token, then a stop that is the tool call.
      { tokens: [1, STOP], toolCall: { name: 'hand_off', arguments: '{}', id: 'h1' } },
      // Forked second: the handed-off agent, which goes on for several ticks.
      { tokens: [1, 2, 3, 4, 5, 6, STOP] },
    ],
    policy,
    tools: new Map<string, Tool>([['hand_off', tool]]),
    orchestrate: function* (ctx) {
      tool.pool = ctx;
      caller = yield* ctx.spawn({ content: 'the caller task', systemPrompt: 'You are an agent.' });
      yield* ctx.waitFor(caller);
      if (tool.seated) yield* ctx.waitFor(tool.seated);
    },
  });
  return { run, tool, caller: caller as Agent | null };
}

/**
 * The same hand-off with no seat to give: two seats, both taken, by the caller and by a second agent that only
 * writes. That second agent keeps the pool ticking and its events flowing, so the caller can be cancelled a few
 * ticks AFTER its call went out, once the tool has asked and its request is waiting.
 */
async function handOffWithNoSeat() {
  const tool = new HandOff();
  let caller: Agent | null = null;
  let other: Agent | null = null;
  let callSeen = false;
  let producedSince = 0;
  const run = await runPool({
    nCtx: 4096,
    cellsUsed: 100,
    scripts: [
      { tokens: [1, STOP], toolCall: { name: 'hand_off', arguments: '{}', id: 'h1' } },
      // Forked second: an agent that writes for long enough to outlast everything above.
      { tokens: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, STOP] },
    ],
    policy,
    tools: new Map<string, Tool>([['hand_off', tool]]),
    capacity: 2,
    orchestrate: function* (ctx) {
      tool.pool = ctx;
      caller = yield* ctx.spawn({ content: 'the caller task', systemPrompt: 'You are an agent.' });
      other = yield* ctx.spawn({ content: 'the other task', systemPrompt: 'You are an agent.' });
      yield* ctx.waitFor(caller);
      yield* ctx.waitFor(other);
    },
    cancelAfter: (ev) => {
      if (ev.type === 'agent:tool_call') { callSeen = true; return null; }
      if (!callSeen || ev.type !== 'agent:produce') return null;
      producedSince++;
      return producedSince === 4 ? (caller as Agent | null)?.id ?? null : null;
    },
  });
  return { run, tool, caller: caller as Agent | null, other: other as Agent | null };
}

describe('scenario: a fan-out tool asks the pool it runs in for an agent', () => {
  it('the new agent carries the agent whose call asked for it', async () => {
    const { tool, caller } = await handOff();
    expect(tool.seated).not.toBeNull();
    expect(tool.seated!.parent).toBe(caller);
    // The orchestrator's own spawn has no caller.
    expect(caller!.parent).toBeNull();
  });

  it('the call returns once the agent is seated, and the caller goes on with its result', async () => {
    const { run, tool, caller } = await handOff();
    expect(tool.refused).toBeNull();
    const result = run.channelEvents.find((e) => e.type === 'agent:tool_result' && e.agentId === caller!.id);
    expect(result).toBeDefined();
    expect(caller!.toolCallCount).toBe(1);
    expect(caller!.result).toBe('done');
  });

  it('the new agent runs to its own end, whatever becomes of its caller', async () => {
    const { tool } = await handOff();
    expect(tool.seated!.failed).toBeNull();
    expect(tool.seated!.tokenCount).toBe(6);
    expect(tool.seated!.result).toBe('done');
  });

  it('a request with no seat is carried while its caller waits on it, and a cancelled caller withdraws it', async () => {
    const { run, tool, caller, other } = await handOffWithNoSeat();
    // The tool asked, and for as long as its caller lived it was neither seated nor refused.
    expect(tool.asked).toBe(true);
    expect(tool.seated).toBeNull();
    expect(tool.refused).toBeNull();
    expect(caller!.failed).toBe('user_cancel');
    // No fork was ever made for the request, and its entry in the ledger says it was withdrawn.
    expect(run.result.agents.map((a) => a.agentId)).toEqual([caller!.id, other!.id]);
    expect(run.result.byKey('child')?.failed).toBe('withdrawn');
    // The other agent was untouched by any of it.
    expect(other!.result).toBe('done');
  }, 5000);
});
