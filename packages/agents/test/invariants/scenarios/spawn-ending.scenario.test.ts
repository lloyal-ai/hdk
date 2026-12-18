/**
 * Scenario: a spawn closes its parent's last turn with an ending.
 *
 * Every spawn's suffix closes the turn its parent was left in with the turn separator, then opens its own. A spawn
 * given an `ending` writes that text first, so the turn it follows ends with it: an orchestrator that kept a turn
 * it had cut short says so where the turn ends, and the conversation does not show the cut turn as a finished one.
 *
 * What the pool promises:
 *   - the spawn is prefilled its ending, then the separator, then its prompt, and is priced for all of it;
 *   - the spine takes the ending only with the spawn's branch, and the trace records it on that spawn's own
 *     `spine:fastForward`, so a rebuild from the trace holds what the live spine holds;
 *   - a heal of that spawn is priced from the same spec, so its replacement carries the ending too;
 *   - a spawn without an ending is prefilled exactly as before.
 */
import { describe, it, expect } from 'vitest';
import { createChannel, run, scoped } from 'effection';
import type { Channel } from 'effection';
import { Branch } from '../../../../sdk/src/Branch';
import { BranchStore } from '../../../../sdk/src/BranchStore';
import { MockSessionContext } from '../../../../sdk/src/testing.js';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import type { Tool } from '../../../src/Tool';
import type { Agent } from '../../../src/Agent';
import type { TraceEvent } from '../../../src/trace-types';
import type { AgentEvent } from '../../../src/types';
import { extractSpineCheckpoint, replayTurns } from '../../../src/replay';
import { Attachments, Ctx, Events, Store, Trace } from '../../../src/context';
import { NullTraceWriter } from '../../../src/trace-writer';
import { callsOnce } from '../../helpers/lifecycle';
import { MediaTool, PNG_BYTES, MEDIA_TEST_NCTX, mediaFailures } from '../../helpers/media';
import { MemoryAttachmentStore } from '../../helpers/memory-store';
import { runPool, STOP } from '../harness';
import type { InstrumentedMockSessionContext, PoolRun } from '../harness';
import { I1_nativeStoreSingleFiber, I42_noLeakedBranches, formatResult } from '../predicates';

const SYSTEM = 'You are an agent.';
const ENDING = '…';

type Kept = Extract<TraceEvent, { type: 'spine:fastForward' }>;
type Formatted = Extract<TraceEvent, { type: 'prompt:format' }>;
const kept = (run: PoolRun): Kept[] => run.traceEvents.filter((e): e is Kept => e.type === 'spine:fastForward');
const formattedFor = (run: PoolRun, agentId: number): Formatted | undefined =>
  run.traceEvents.find((e): e is Formatted => e.type === 'prompt:format' && e.role === 'agentSuffix' && e.agentId === agentId);

/** Every prefill's tokens, by the branch they went onto, in order. */
function recordPrefills(ctx: InstrumentedMockSessionContext): Map<number, number[][]> {
  const byHandle = new Map<number, number[][]>();
  const prefill = ctx._storePrefill.bind(ctx);
  ctx._storePrefill = async (handles: number[], tokenArrays: number[][]) => {
    handles.forEach((handle, i) => byHandle.set(handle, [...(byHandle.get(handle) ?? []), tokenArrays[i]!]));
    return prefill(handles, tokenArrays);
  };
  return byHandle;
}

describe('scenario: a spawn closes its parent\'s last turn with an ending', () => {
  it('is prefilled its ending, then the separator, then its prompt; and the spine takes the ending only with its branch', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let prefills = new Map<number, number[][]>();
    let cut: Agent | null = null;
    let next: Agent | null = null;
    let spineBeforeNext = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, 3, STOP] }, { tokens: [4, 5, STOP] }],
      policy: callsOnce('words'),
      instrument: (c) => { ctx = c; prefills = recordPrefills(c); },
      orchestrate: function* (pool) {
        cut = yield* pool.spawn({ content: 'the turn that was cut', systemPrompt: SYSTEM });
        yield* pool.waitFor(cut);
        yield* pool.fastForwardSpine(cut);
        spineBeforeNext = pool.spine.position;
        next = yield* pool.spawn({ content: 'the next turn', systemPrompt: SYSTEM, ending: ENDING });
        yield* pool.waitFor(next);
        yield* pool.fastForwardSpine(next);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    const ending = ctx!.tokenizeSync(ENDING, false);
    const separator = ctx!.getTurnSeparator();
    // The next turn's suffix: the ending first, then the separator that closes the cut turn, then its own prompt.
    const nextSuffix = prefills.get(next!.branch.handle)?.[0] ?? [];
    expect(nextSuffix.slice(0, ending.length + separator.length)).toEqual([...ending, ...separator]);
    // The cut turn's own suffix carried no ending: it starts with the separator.
    expect((prefills.get(cut!.branch.handle)?.[0] ?? []).slice(0, separator.length)).toEqual(separator);
    // It was priced for all of it, and the record of its prompt says so; the prompt text is the prompt alone.
    const formatted = formattedFor(run, next!.id)!;
    expect(formatted.tokenCount).toBe(nextSuffix.length);
    expect(formatted.promptText.startsWith(ENDING)).toBe(false);
    // The ending is recorded on the turn whose suffix wrote it, and on no other.
    const [first, second] = kept(run);
    expect(first!.agentId).toBe(cut!.id);
    expect(first!.ending).toBeUndefined();
    expect(second!.agentId).toBe(next!.id);
    expect(second!.ending).toBe(ENDING);
    // The spine did not move for the ending until it took the next turn's branch.
    expect(second!.positionBefore).toBe(spineBeforeNext);
    expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('a rebuild from the trace writes the next turn\'s suffix as the live spawn wrote it, ending first', async () => {
    let prefills = new Map<number, number[][]>();
    let nextHandle = -1;
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      scripts: [{ tokens: [1, 2, 3, STOP] }, { tokens: [4, 5, STOP] }],
      policy: callsOnce('words'),
      instrument: (c) => { prefills = recordPrefills(c); },
      orchestrate: function* (pool) {
        const cut = yield* pool.spawn({ content: 'the turn that was cut', systemPrompt: SYSTEM });
        yield* pool.waitFor(cut);
        yield* pool.fastForwardSpine(cut);
        const next = yield* pool.spawn({ content: 'the next turn', systemPrompt: SYSTEM, ending: ENDING });
        nextHandle = next.branch.handle;
        yield* pool.waitFor(next);
        yield* pool.fastForwardSpine(next);
      },
    });
    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();

    // The pool's spine here is a bare root, which writes no seed of its own: a stand-in seed lets the checkpoint be
    // read, and its turns are replayed onto a bare root as the live ones were written onto one.
    const seed = { traceId: 0, parentTraceId: null, ts: 0, type: 'prompt:format', promptText: '', role: 'spine' } as TraceEvent;
    const checkpoint = extractSpineCheckpoint([seed, ...run.traceEvents]);
    expect(checkpoint.turns.map((t) => (t.kind === 'fastForward' ? t.ending : undefined))).toEqual([undefined, ENDING]);
    const ctx = new MockSessionContext({ nCtx: 4096, cellsUsed: 0 });
    const rebuilt: number[][] = [];
    const prefill = ctx._storePrefill.bind(ctx);
    ctx._storePrefill = async (handles: number[], tokenArrays: number[][]) => { rebuilt.push(...tokenArrays); return prefill(handles, tokenArrays); };
    await run_(ctx, function* () {
      yield* replayTurns(Branch.create(ctx as unknown as Parameters<typeof Branch.create>[0], 0), checkpoint.turns);
    });
    // The rebuild writes each turn's suffix, then what its agent wrote. The next turn's suffix, the third write, is
    // the live one token for token: the ending, the separator, the prompt. (The mock gives an agent's text other
    // cells than the tokens it sampled, so whole positions are compared on a real model, not here.)
    expect(rebuilt[2]).toEqual(prefills.get(nextHandle)?.[0]);
  });

  it('a heal of a spawn with an ending is priced from the same spec: its replacement carries the ending and records it', async () => {
    let ctx: InstrumentedMockSessionContext | null = null;
    let prefills = new Map<number, number[][]>();
    let images = 0;
    let final: Agent | null = null;
    /** The original calls for an image, which poisons its branch; a replacement, which has no call scripted, answers in words. */
    const policy: AgentPolicy = {
      onProduced: (_a, parsed) => (parsed.toolCalls.length === 0 ? { type: 'free_text_return', content: 'healed' } : { type: 'tool_call', tc: parsed.toolCalls[0]! }),
      onRecovery: () => ({ type: 'skip' }),
      shouldExit: () => false,
    };
    const run = await runPool({
      nCtx: MEDIA_TEST_NCTX, cellsUsed: 0,
      captureError: true,
      scripts: [
        { tokens: [1, STOP], toolCall: { name: 'rasterize', arguments: '{}' } },
        { tokens: [2, STOP], content: 'healed' },
      ],
      tools: new Map<string, Tool>([['rasterize', new MediaTool([PNG_BYTES])]]),
      policy,
      instrument: (c) => {
        ctx = c;
        prefills = recordPrefills(c);
        c.mockMultimodalError = () => (++images === 1 ? { message: 'compute failed', rc: -3, partial: false } : null);
      },
      orchestrate: function* (pool) {
        const original = yield* pool.spawn({ content: 'the next turn', systemPrompt: SYSTEM, ending: ENDING });
        final = yield* pool.waitFor(original);
        yield* pool.fastForwardSpine(final);
      },
    });

    expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
    expect(mediaFailures(run.channelEvents), 'the image prefill must have poisoned the original').toHaveLength(1);
    const heals = run.traceEvents.filter((e) => e.type === 'pool:agentHeal');
    expect(heals).toHaveLength(1);
    const replacement = final!;
    expect(replacement.id).not.toBe(heals[0]!.type === 'pool:agentHeal' ? heals[0]!.of : -1);
    const ending = ctx!.tokenizeSync(ENDING, false);
    const separator = ctx!.getTurnSeparator();
    expect((prefills.get(replacement.branch.handle)?.[0] ?? []).slice(0, ending.length + separator.length)).toEqual([...ending, ...separator]);
    expect(kept(run).map((k) => [k.agentId, k.ending])).toEqual([[replacement.id, ENDING]]);
  });
});

/** Run a rebuild in a fresh scope over its own mock context. */
async function run_(ctx: MockSessionContext, body: () => Generator<unknown, void, unknown>): Promise<void> {
  await run(function* () {
    yield* Ctx.set(ctx as unknown as Parameters<typeof Ctx.set>[0]);
    yield* Store.set(new BranchStore(ctx as unknown as ConstructorParameters<typeof BranchStore>[0]));
    const events: Channel<AgentEvent, void> = createChannel();
    yield* Events.set(events as unknown as Parameters<typeof Events.set>[0]);
    yield* Trace.set(new NullTraceWriter());
    yield* Attachments.set(new MemoryAttachmentStore());
    yield* scoped(body as never);
  });
}
