/**
 * Scenario: whether an agent reasons before it answers is its spawn's to say, the pool's setting when it says nothing.
 *
 * A conversation's turns may answer at once while the work they hand on reasons, in one pool. An agent's reply is
 * read with the format it was written under: its generation prompt says whether the reply opens inside a reasoning
 * block, and its parser splits the reasoning from what it says. Under a shared header, that format is the header's
 * as an agent that reasons, or does not, reads it. Read with the other one, a reply that does not reason is all
 * reasoning and nothing of it is said, and one that does has its reasoning said.
 *
 * What this locks:
 *   - a spawn's `enableThinking` is the agent's, whatever the pool's; a spawn without one takes the pool's;
 *   - under a shared header, the agent reads its reply with the header's format for its own setting.
 */
import { describe, it, expect } from 'vitest';
import { run, createChannel } from 'effection';
import type { Channel, Operation } from 'effection';
import { createMockSdk } from '../../../../sdk/src/testing.js';
import { withSpine } from '../../../src/spine';
import { agentPool } from '../../../src/create-agent-pool';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../../../src/context';
import type { Agent } from '../../../src/Agent';
import type { AgentEvent } from '../../../src/types';
import { MemoryAttachmentStore } from '../../helpers/memory-store';
import { rawIngress } from '../../helpers/raw-ingress';
import { CapturingTraceWriter } from '../../helpers/capturing-trace';
import { MockTool } from '../../helpers/mock-tool';
import { callsOnce } from '../../helpers/lifecycle';
import { runPool, STOP } from '../harness';

/** The generation prompt the mock's template gives a format that reasons, and one that does not. */
const OPENS = { reasoning: 'assistant, reasoning first', answering: 'assistant, answering' } as const;

/** Run `body` with the pool's contexts over a mock whose formats open a reply as their thinking says. */
async function withContexts<T>(body: () => Operation<T>): Promise<T> {
  const { ctx, store } = createMockSdk({ nCtx: 16384, cellsUsed: 0 });
  const format = ctx.formatChatSync.bind(ctx);
  ctx.formatChatSync = (msgs, opts) => {
    const reasons = typeof opts === 'object' && opts !== null && opts.enableThinking === true;
    return { ...format(msgs, opts), generationPrompt: reasons ? OPENS.reasoning : OPENS.answering };
  };
  return run(function* () {
    yield* Ctx.set(ctx as never);
    yield* Store.set(store);
    const events: Channel<AgentEvent, void> = createChannel();
    yield* Events.set(events as never);
    yield* Trace.set(new CapturingTraceWriter());
    const content = new MemoryAttachmentStore();
    yield* Attachments.set(content);
    yield* Ingress.set(rawIngress(content));
    return yield* body();
  });
}

describe('scenario: whether an agent reasons is its spawn\'s to say', () => {
  it('under a shared header that reasons, a turn that does not reads its reply with the header\'s format as it does not', async () => {
    const seen = await withContexts(function* () {
      const agents: Agent[] = [];
      yield* withSpine({ systemPrompt: 'the shared role', tools: [new MockTool('shared_tool')], enableThinking: true }, function* (spine) {
        yield* agentPool({
          parent: spine, tools: [new MockTool('shared_tool')], enableThinking: true,
          orchestrate: function* (pool) {
            agents.push(yield* pool.spawn({ content: 'answer at once', systemPrompt: '', enableThinking: false }));
            agents.push(yield* pool.spawn({ content: 'reason first', systemPrompt: '' }));
            for (const a of agents) yield* pool.waitFor(a);
          },
        });
      });
      return agents.map((a) => ({ reasons: a.fmt.enableThinking, opens: a.fmt.generationPrompt }));
    });
    expect(seen[0], 'the turn spawned not to reason').toEqual({ reasons: false, opens: OPENS.answering });
    expect(seen[1], 'the turn that took the pool\'s setting').toEqual({ reasons: true, opens: OPENS.reasoning });
  });

  it('a spawn that says whether to reason is formatted so, whatever the pool\'s setting; one that says nothing takes the pool\'s', async () => {
    let reasons: boolean[] = [];
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      enableThinking: true,
      policy: callsOnce('words'),
      scripts: [{ tokens: [1, STOP] }, { tokens: [2, STOP] }],
      orchestrate: function* (pool) {
        const quiet = yield* pool.spawn({ content: 'answer at once', systemPrompt: 'You are an agent.', enableThinking: false });
        const thoughtful = yield* pool.spawn({ content: 'reason first', systemPrompt: 'You are an agent.' });
        yield* pool.waitFor(quiet);
        yield* pool.waitFor(thoughtful);
        reasons = [quiet.fmt.enableThinking, thoughtful.fmt.enableThinking];
      },
    });

    expect(run.error).toBeUndefined();
    expect(run.result.failure).toBeNull();
    expect(reasons).toEqual([false, true]);
  });
});
