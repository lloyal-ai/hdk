/**
 * Scenario: an agent is cancelled as its fan-out tool is dispatched.
 *
 * A fan-out tool runs on a child of the pool, and the pool marks its agent as having a call in flight until
 * the call is over. The mark is the pool's: the loop sets it at dispatch and clears it where it learns the call
 * is over, when it takes the completion in or when it halts the child.
 *
 * The case here is the narrow one. The cancel is sent on the agent's own `agent:tool_call`, which is announced
 * before the child exists, so the next tick halts a child whose body has not run a line. A mark that only that
 * body could clear would never be cleared: the scheduler would see a call in flight for ever, the pool could
 * not close, and no stall would ever be broken.
 *
 * What the pool promises: the agent fails once with `user_cancel`, its tool never answers, nothing is left
 * behind, and the pool closes.
 */
import { describe, it, expect } from 'vitest';
import { sleep } from 'effection';
import type { Operation } from 'effection';
import { Tool } from '../../../src/Tool';
import type { JsonSchema } from '../../../src/types';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import { runPool, STOP } from '../harness';
import { I41_terminalIsLast, I42_noLeakedBranches, formatResult } from '../predicates';

/** An ordinary fan-out tool: it waits off the loop and touches no model. */
class Slow extends Tool<Record<string, unknown>> {
  readonly name = 'slow';
  readonly description = 'waits, then answers';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly fanout = true;
  started = 0;
  *execute(): Operation<unknown> {
    this.started++;
    yield* sleep(30);
    return { ok: true };
  }
}

const policy: AgentPolicy = {
  onProduced: (agent, parsed) =>
    parsed.toolCalls.length > 0 && agent.toolCallCount === 0
      ? { type: 'tool_call', tc: parsed.toolCalls[0] }
      : { type: 'free_text_return', content: 'done' },
  shouldExit: () => false,
  onRecovery: () => ({ type: 'skip' }),
};

function cancelledAtDispatch() {
  const tool = new Slow();
  return runPool({
    nCtx: 4096,
    cellsUsed: 0, // the gauge starts with the root alone, which is what "nothing is left behind" is read against
    scripts: [{ tokens: [1, STOP], toolCall: { name: 'slow', arguments: '{}', id: 's1' } }],
    policy,
    tools: new Map<string, Tool>([['slow', tool]]),
    // The call is announced before its child is made: the cancel lands in that gap.
    cancelAfter: (ev) => (ev.type === 'agent:tool_call' ? ev.agentId : null),
  }).then((run) => ({ run, tool }));
}

describe('scenario: an agent cancelled as its fan-out tool is dispatched', () => {
  it('the pool closes', async () => {
    const { run } = await cancelledAtDispatch();
    expect(run.traceEvents.some((e) => e.type === 'pool:close')).toBe(true);
  }, 3000);

  it('the agent fails once, as cancelled, and its tool never answers', async () => {
    const { run } = await cancelledAtDispatch();
    const failed = run.channelEvents.filter((e) => e.type === 'agent:failed');
    expect(failed.map((e) => (e as { reason: string }).reason)).toEqual(['user_cancel']);
    expect(run.channelEvents.some((e) => e.type === 'agent:tool_result')).toBe(false);
    expect(formatResult('I41', I41_terminalIsLast(run))).toBe('I41: ok');
  }, 3000);

  it('nothing is left behind', async () => {
    const { run } = await cancelledAtDispatch();
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  }, 3000);
});
