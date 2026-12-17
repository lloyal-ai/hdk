/**
 * Scenario: a root joins the run's assets once, by its digest, however it comes.
 *
 * Roots reach the assets available to a run three ways: the host stages the pool with some when it opens, a tool
 * result admits some, and the host stages more while the run runs (`PoolContext.stage`). Every tool call is handed
 * what is available. One rule holds for all three: a root joins once, by its digest, in the order it first came, so a
 * tool is never handed the same root twice and never loses one.
 *
 * What this locks:
 *   - the pool's assets are one set, which the seed, a tool result's admission and `stage` all join through;
 *   - a duplicate in the seed, a root staged twice, and a root admitted after it was staged each count once.
 */
import { describe, it, expect } from 'vitest';
import type { Operation } from 'effection';
import { Tool } from '../../../src/Tool';
import type { JsonSchema, ToolContext } from '../../../src/types';
import { DefaultAgentPolicy } from '../../../src/AgentPolicy';
import { parallel } from '../../../src/orchestrators';
import { MemoryAttachmentStore } from '../../helpers/memory-store';
import { RootTool, documentRoot, imageRoot } from '../../helpers/media';
import { runPool, STOP } from '../harness';

/** A tool that keeps what each call was handed. */
class Look extends Tool<Record<string, never>> {
  readonly name = 'look';
  readonly description = 'look at what is available';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly handed: ToolContext[] = [];
  *execute(_args: Record<string, never>, context: ToolContext): Operation<unknown> {
    this.handed.push(context);
    return { looked: true };
  }
}

describe('scenario: a root joins the run\'s assets once, by its digest, however it comes', () => {
  it('seeded twice, staged twice and admitted after it was staged, each root is handed to a tool once, in the order it first came', async () => {
    const store = new MemoryAttachmentStore();
    const seeded = documentRoot(store, 'Seeded');
    const staged = imageRoot(store);
    const admitted = documentRoot(store, 'Admitted');
    const look = new Look();
    await runPool({
      // One agent: it opens a page that admits two roots, one of them already staged; then it looks; then it is done.
      scripts: [{ tokens: [1, STOP, 2, STOP, 3, STOP] }],
      instrument: (ctx) => {
        ctx.parseChatOutput = ((raw: string, _f: unknown, opts?: { isPartial?: boolean }) => {
          const none = { content: '', reasoningContent: '', toolCalls: [] };
          if (opts?.isPartial) return none;
          if (raw.includes('t3')) return { ...none, content: 'done' };
          if (raw.includes('t2')) return { ...none, toolCalls: [{ id: 'c2', name: 'look', arguments: '{}' }] };
          if (raw.includes('t1')) return { ...none, toolCalls: [{ id: 'c1', name: 'open', arguments: '{}' }] };
          return none;
        }) as typeof ctx.parseChatOutput;
      },
      policy: new DefaultAgentPolicy({}),
      tools: new Map<string, Tool>([['open', new RootTool([admitted, staged], 'open')], ['look', look]]),
      attachments: store,
      available: [seeded, seeded],
      // The host stages while the run runs, before the agent is asked for: a new root, twice, and one already seeded.
      orchestrate: function* (pool) {
        pool.stage([staged, seeded]);
        pool.stage([staged]);
        yield* parallel([{ content: 'Task 0', systemPrompt: 'You are an agent.', seed: 0 }])(pool);
      },
    });
    expect(look.handed).toHaveLength(1);
    expect(look.handed[0]!.attachments).toEqual([seeded, staged, admitted]);
  });
});
