/**
 * Scenario: a heal's replacement records the lineage replayed onto it.
 *
 * An agent's record is every delta its branch holds since its spawn. A replacement's branch holds the
 * original's lineage from the moment the heal has replayed it, so its record starts with that lineage and goes
 * on with its own turns. Anything that later reads the record for what the branch holds (a spine that keeps the
 * replacement's branch) reads the whole of it.
 *
 * The lineage itself is unchanged by this: a nudge the original was sent is on the original's record, because
 * it is on its branch, and a heal leaves it out, as it carries only the history that was attended.
 */
import { describe, it, expect } from 'vitest';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import type { Tool } from '../../../src/Tool';
import type { TraceEvent } from '../../../src/trace-types';
import { runPool, STOP } from '../harness';
import { parallel } from '../../../src/orchestrators';
import type { InstrumentedMockSessionContext } from '../harness';
import { MediaTool, PNG_BYTES, MEDIA_TEST_NCTX, mediaFailures } from '../../helpers/media';
import { I42_noLeakedBranches, formatResult } from '../predicates';

/** The original calls for an image, is sent back once with a nudge, then calls again; a replacement, which has
 *  no call scripted, answers in words. */
const policy: AgentPolicy = {
  onProduced: (a, parsed) => {
    if (parsed.toolCalls.length === 0) return { type: 'free_text_return', content: 'healed' };
    const nudged = a.toolHistory.some((h) => h.outcome === 'nudge');
    return a.toolCallCount === 1 && !nudged
      ? { type: 'nudge', message: 'Look again.' }
      : { type: 'tool_call', tc: parsed.toolCalls[0] };
  },
  onRecovery: () => ({ type: 'skip' }),
  shouldExit: () => false,
};

describe('scenario: a heal\'s replacement records the lineage replayed onto it', () => {
  it('its record starts with the lineage, which holds no nudge, and goes on with its own turn', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let images = 0;
    const run = await runPool({
      nCtx: MEDIA_TEST_NCTX, cellsUsed: 0,
      captureError: true,
      // One task. Fork order: the original, the replacement.
      taskCount: 1,
      scripts: [
        { tokens: [1, STOP, 2, STOP, 3, STOP], toolCall: { name: 'rasterize', arguments: '{}' } },
        { tokens: [4, STOP], content: 'healed' },
      ],
      tools: new Map<string, Tool>([['rasterize', new MediaTool([PNG_BYTES])]]),
      policy,
      instrument: (c) => {
        ctx = c;
        // The first image lands; the second poisons the branch.
        c.mockMultimodalError = () => (++images === 2 ? { message: 'compute failed', rc: -3, partial: false } : null);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(mediaFailures(run.channelEvents), 'the second image prefill must have poisoned the branch').toHaveLength(1);
    const heals = run.traceEvents.filter((e): e is Extract<TraceEvent, { type: 'pool:agentHeal' }> => e.type === 'pool:agentHeal');
    expect(heals).toHaveLength(1);
    const original = run.result.agents.find((a) => a.agentId === heals[0].of)!.agent;
    const replacement = run.result.agents.find((a) => a.agentId === heals[0].agentId)!.agent;

    // The original's branch held: its first call, the image, the turn that was sent back, the nudge, its second call.
    expect(original.records.map((r) => r.kind)).toEqual(['assistant', 'toolResult', 'assistant', 'nudge', 'assistant']);
    // The lineage is the first call and its image. The replacement's record starts with it, then its own turn.
    expect(replacement.records.map((r) => r.kind)).toEqual(['assistant', 'toolResult', 'assistant']);
    expect(replacement.records.slice(0, 2)).toEqual(original.records.slice(0, 2));
    expect(replacement.records[2]).toEqual({ kind: 'assistant', text: 't4' });
    // The nudge was formatted once, when the original was sent it, and not again for the replacement.
    expect(ctx!.formatChatCalls.filter((msgs) => msgs.includes('Look again.'))).toHaveLength(1);
    // The replacement's suffix opened its turn as the original's had, and the original's first turn is replayed into
    // it as the text the original wrote: never formatted as a turn of its own, which would close the open turn empty
    // before it. No path of the run formats an agent's turn: the live one commits what it samples.
    expect(ctx!.tokenizeCalls).toContain(original.records[0]!.kind === 'assistant' ? original.records[0]!.text : null);
    const formattedTurns = ctx!.formatChatCalls.filter((msgs) => (JSON.parse(msgs) as Array<{ role: string }>).at(-1)?.role === 'assistant');
    expect(formattedTurns, 'an agent turn formatted as a new assistant message').toEqual([]);
    expect(replacement.result).toBe('healed');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('replays the lineage as its spawn said to reason, not as the pool does', async () => {
    /** What each tool result's format was told of reasoning, before the failure and as the heal replays it: left
     *  unsaid, a template reasons. */
    const results: unknown[] = [];
    let images = 0;
    const run = await runPool({
      nCtx: MEDIA_TEST_NCTX, cellsUsed: 0,
      captureError: true,
      enableThinking: true,
      orchestrate: parallel([{ content: 'Task 0', systemPrompt: 'You are an agent.', seed: 0, enableThinking: false }]),
      scripts: [
        { tokens: [1, STOP, 2, STOP, 3, STOP], toolCall: { name: 'rasterize', arguments: '{}' } },
        { tokens: [4, STOP], content: 'healed' },
      ],
      tools: new Map<string, Tool>([['rasterize', new MediaTool([PNG_BYTES])]]),
      policy,
      instrument: (c) => {
        c.mockMultimodalError = () => (++images === 2 ? { message: 'compute failed', rc: -3, partial: false } : null);
        const format = c.formatChatSync.bind(c);
        c.formatChatSync = (msgs, opts) => {
          if ((JSON.parse(msgs) as Array<{ role: string }>).at(-1)?.role === 'tool') {
            results.push(typeof opts === 'object' && opts !== null ? opts.enableThinking : undefined);
          }
          return format(msgs, opts);
        };
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(run.traceEvents.filter((e) => e.type === 'pool:agentHeal'), 'the original was healed').toHaveLength(1);
    expect(results.length, 'tool results formatted before the failure and in the replay').toBeGreaterThanOrEqual(3);
    expect(results.every((said) => said === false), `each told not to reason, in so many words: ${JSON.stringify(results)}`).toBe(true);
  });
});
