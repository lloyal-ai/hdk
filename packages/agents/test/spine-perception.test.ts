/**
 * Closed multimodal turn intake on the spine and media-span eviction.
 *
 * The pool owns topology and branch/KV mechanics; it never learns live://, speech, or trigger policy.
 */
import { describe, it, expect } from 'vitest';
import type { Operation } from 'effection';
import { runPool, STOP } from './invariants/harness';
import type { PoolContext } from '../src/orchestrators';
import type { AgentPolicy } from '../src/AgentPolicy';
import { extractSpineCheckpoint } from '../src/replay';
import { I42_noLeakedBranches, formatResult } from './invariants/predicates';

const policy: AgentPolicy = {
  onProduced: (_a, parsed) => parsed.toolCalls.length > 0
    ? { type: 'tool_call', tc: parsed.toolCalls[0] }
    : { type: 'idle', reason: 'free_text_stop' },
  hooks: [{ beforeAdmit: () => ({ type: 'drop' }) }],
  shouldExit: () => false,
  onRecovery: () => ({ type: 'skip' }),
};

const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe('spine closed multimodal intake and media eviction', () => {
  it('appends a closed multimodal turn to the spine and records its media ledger', async () => {
    let moved = 0;
    let beforePosition = 0;
    let spinePosition = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      beforePosition = ctx.spine.position;
      moved = yield* ctx.appendClosedTurnToSpine('frame at 0m1.00s', [image]);
      spinePosition = ctx.spine.position;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(moved).toBeGreaterThan(0);
    expect(spinePosition - beforePosition).toBe(moved);
    expect(run.ctx.multimodalPrefills).toHaveLength(1);
    expect(run.ctx.multimodalPrefills[0].bitmapCounts).toEqual([1]);
    expect(run.traceEvents.some((e) => e.type === 'spine:closedTurn' && e.cells > 0 && e.positionAfter === spinePosition)).toBe(true);
    expect(run.ctx._branchLedger(run.rootHandle).some((r) => r.kind === 'media')).toBe(true);
  });

  it('defers intake while a live turn child holds the spine, then appends after it settles', async () => {
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const agent = yield* ctx.spawn({ content: 'answer the reader', systemPrompt: 'You answer.' });
      yield* ctx.appendClosedTurnToSpine('frame during a turn', [image]);
      yield* ctx.waitFor(agent);
    };
    const run = await runPool({
      scripts: [{ tokens: [1, 2, STOP] }],
      policy,
      orchestrate,
      taskCount: 1,
      trace: true,
    });
    const done = run.traceEvents.findIndex((e) => e.type === 'agent:done');
    const turn = run.traceEvents.findIndex((e) => e.type === 'agent:token');
    const intake = run.traceEvents.findIndex((e) => e.type === 'spine:closedTurn');
    expect(turn).toBeGreaterThanOrEqual(0);
    expect(done).toBeGreaterThanOrEqual(0);
    expect(intake).toBeGreaterThan(turn);
    expect(run.ctx.multimodalPrefills).toHaveLength(1);
  });

  it('prunes the carrier and leaves the spine untouched when intake prefill fails', async () => {
    let message = '';
    let beforePosition = 0;
    let afterPosition = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      beforePosition = ctx.spine.position;
      try { yield* ctx.appendClosedTurnToSpine('failing frame', [image]); }
      catch (err) { message = err instanceof Error ? err.message : String(err); }
      afterPosition = ctx.spine.position;
    };
    const run = await runPool({
      scripts: [], policy, orchestrate, taskCount: 0,
      instrument: (ctx) => { ctx.mockMultimodalError = () => ({ message: 'carrier failed', rc: 1 }); },
    });
    expect(message).toMatch(/carrier failed/);
    expect(afterPosition).toBe(beforePosition);
    expect(run.traceEvents.some((e) => e.type === 'spine:closedTurnFailed')).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('evicts an exact media span and reports cells freed, leaving the spine intact', async () => {
    let freed = 0;
    let positionBefore = 0;
    let positionAfter = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      yield* ctx.appendClosedTurnToSpine('a frame', [image]);
      const media = ctx.spine.ledger.find((r) => r.kind === 'media')!;
      positionBefore = ctx.spine.position;
      freed = yield* ctx.evictMedia(media.p0, media.p0 + 1);
      positionAfter = ctx.spine.position;
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(freed).toBeGreaterThan(0);
    expect(positionAfter).toBe(positionBefore);
    expect(run.traceEvents.some((e) => e.type === 'spine:evict' && e.cells === freed)).toBe(true);
    expect(run.ctx._branchLedger(run.rootHandle).some((r) => r.kind === 'evicted')).toBe(true);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('evicts media past a live sibling fork made before the media, as a pool wrapper spine does', async () => {
    let freed = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      const sibling = ctx.spine.forkSync();
      try {
        yield* ctx.appendClosedTurnToSpine('frame after sibling fork', [image]);
        const media = ctx.spine.ledger.find((r) => r.kind === 'media')!;
        freed = yield* ctx.evictMedia(media.p0, media.p0 + 1);
      } finally {
        sibling.pruneSync();
      }
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(freed).toBeGreaterThan(0);
    expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
  });

  it('refuses a tail-evicting or invalid span through the native branch contract', async () => {
    let message = '';
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      yield* ctx.appendClosedTurnToSpine('a frame', [image]);
      try { yield* ctx.evictMedia(0, 999_999); }
      catch (err) { message = err instanceof Error ? err.message : String(err); }
    };
    await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(message).toMatch(/range reaches the tail of the sequence|owned prefix/);
  });

  it('extractSpineCheckpoint refuses a trace containing closed-turn intake or eviction', () => {
    const events = [
      { traceId: 1, parentTraceId: null, ts: 0, type: 'prompt:format', promptText: 'seed', tokenCount: 1, messages: '[]', role: 'spine' },
      { traceId: 2, parentTraceId: null, ts: 1, type: 'spine:closedTurn', cells: 16, positionAfter: 4 },
    ] as never;
    expect(() => extractSpineCheckpoint(events)).toThrow(/media intake or eviction/);
  });

  it('forwards bounded audio limits so audio inputs reach closed-turn admission', async () => {
    const audio = new Uint8Array([1, 2, 3, 4]);
    let moved = 0;
    const orchestrate = function* (ctx: PoolContext): Operation<void> {
      moved = yield* ctx.appendClosedTurnToSpine('listen to this', [{ kind: 'audio', bytes: audio }], {
        audioLimits: { maxBytes: 1024, maxSamples: 16_000 },
      });
    };
    const run = await runPool({ scripts: [], policy, orchestrate, taskCount: 0 });
    expect(moved).toBeGreaterThan(0);
    expect(run.ctx.multimodalPrefills[0].audioLimits[0]).toEqual({ maxBytes: 1024, maxSamples: 16_000 });
  });
});
