/**
 * Halting the pool while a closed-turn carrier prefill is pending must wait for the native work to settle,
 * then prune the carrier and leave the spine untouched (no leaked sequence or cells).
 */
import { describe, it, expect } from 'vitest';
import { run, spawn, until, createChannel } from 'effection';
import type { Channel } from 'effection';
import { createMockSdk } from '../../sdk/src/testing.js';
import { useAgentPool } from '../src/agent-pool';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../src/context';
import { MemoryAttachmentStore } from './helpers/memory-store';
import { rawIngress } from './helpers/raw-ingress';
import { CapturingTraceWriter } from './helpers/capturing-trace';
import type { AgentEvent } from '../src/types';
import type { AgentPolicy } from '../src/AgentPolicy';

const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

describe('closed-turn spine intake under halt', () => {
  it('settles the pending carrier prefill, then prunes the carrier and leaves the spine unchanged', async () => {
    const { ctx, store, root } = createMockSdk({ nCtx: 4096, cellsUsed: 0 });
    await root.prefill(ctx.tokenizeSync('system prompt'));
    const beforePosition = root.position;
    const beforeCells = ctx.cellsUsed;

    const order: string[] = [];
    let releasePrefill!: () => void;
    const prefillGate = new Promise<void>((r) => { releasePrefill = r; });
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    const origPrefill = ctx._storePrefillMultimodal.bind(ctx);
    let heldOnce = false;
    ctx._storePrefillMultimodal = async (handles, sepTokens, prompts, inputs, audioLimits): Promise<never[]> => {
      const held = !heldOnce;
      if (held) {
        heldOnce = true;
        order.push('prefill:started');
        markStarted();
        await prefillGate;
      }
      const result = await origPrefill(handles, sepTokens, prompts, inputs, audioLimits);
      if (held) order.push('prefill:settled');
      return result as never;
    };
    const origPrune = ctx._branchPrune.bind(ctx);
    ctx._branchPrune = (handle: number): void => {
      order.push('prune');
      return origPrune(handle);
    };

    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      const events: Channel<AgentEvent, void> = createChannel();
      yield* Events.set(events as never);
      yield* Trace.set(new CapturingTraceWriter());
      const contentStore = new MemoryAttachmentStore();
      yield* Attachments.set(contentStore);
      yield* Ingress.set(rawIngress(contentStore));

      const drain = yield* spawn(function* () {
        const sub = yield* useAgentPool({
          spine: root,
          orchestrate: function* (pool) {
            yield* pool.appendClosedTurnToSpine('a frame', [{ input: image }]);
          },
          toolsJson: '',
          tools: new Map(),
          policy: { onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }), shouldExit: () => false } as AgentPolicy,
          maxTurns: 100,
          pruneOnReturn: true,
        });
        let next = yield* sub.next();
        while (!next.done) next = yield* sub.next();
        return next.value;
      });

      yield* until(started);
      expect(root.children).toHaveLength(1);
      const halting = drain.halt();
      releasePrefill();
      yield* until(halting);
    });

    expect(order.indexOf('prefill:settled')).toBeGreaterThan(order.indexOf('prefill:started'));
    const prune = order.indexOf('prune');
    expect(prune).toBeGreaterThan(order.indexOf('prefill:settled'));
    expect(root.children).toEqual([]);
    expect(root.position).toBe(beforePosition);
    expect(ctx.cellsUsed).toBe(beforeCells);
  });
});
