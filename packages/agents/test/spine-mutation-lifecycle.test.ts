/**
 * A spine mutation has one owner from request to settlement.
 *
 * Queued requests may be withdrawn by their caller. Once the executor accepts a request it owns the completion:
 * caller cancellation detaches the caller and no longer withdraws the mutation. Settlement is terminal and once,
 * including the paths where the scheduler refuses or planning fails.
 */
import { describe, it, expect } from 'vitest';
import { run, createChannel, spawn, until } from 'effection';
import type { Channel } from 'effection';
import { createMockSdk } from '../../sdk/src/testing.js';
import { useAgentPool } from '../src/agent-pool';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../src/context';
import { MemoryAttachmentStore } from './helpers/memory-store';
import { rawIngress } from './helpers/raw-ingress';
import { CapturingTraceWriter } from './helpers/capturing-trace';
import type { AgentEvent } from '../src/types';
import type { AgentPolicy } from '../src/AgentPolicy';
import { spineMutationLifecycle, withdrawSpineMutation, acceptSpineMutation, settleSpineMutation } from '../src/state';

const policy: AgentPolicy = {
  onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }),
  onRecovery: () => ({ type: 'skip' }),
  shouldExit: () => false,
};

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('spine mutation lifecycle', () => {
  it('withdraws only while queued, accepts once, and settles once', () => {
    const withdrawn = spineMutationLifecycle();
    expect(withdrawn.phase).toBe('queued');
    expect(withdrawSpineMutation(withdrawn)).toBe(true);
    expect(withdrawn.phase).toBe('settled');
    expect(acceptSpineMutation(withdrawn)).toBe(false);
    expect(settleSpineMutation(withdrawn, () => { throw new Error('must not settle a withdrawal'); })).toBe(false);

    const accepted = spineMutationLifecycle();
    expect(acceptSpineMutation(accepted)).toBe(true);
    expect(accepted.phase).toBe('accepted');
    expect(withdrawSpineMutation(accepted)).toBe(false);
    expect(accepted.phase).toBe('accepted');
    let settled = 0;
    expect(settleSpineMutation(accepted, () => { settled += 1; })).toBe(true);
    expect(settleSpineMutation(accepted, () => { settled += 1; })).toBe(false);
    expect(accepted.phase).toBe('settled');
    expect(settled).toBe(1);
  });

  it('keeps an accepted assistant append when its caller is canceled during the spine prefill', async () => {
    const { ctx, store, root } = createMockSdk({ nCtx: 4096, cellsUsed: 0 });
    await root.prefill(ctx.tokenizeSync('system prompt'));
    const before = root.position;
    const started = deferred();
    const release = deferred();
    let held = false;
    const inner = ctx._storePrefill.bind(ctx);
    ctx._storePrefill = async (handles, tokenArrays) => {
      if (!held) {
        held = true;
        started.resolve();
        await release.promise;
      }
      return inner(handles, tokenArrays);
    };
    const trace = new CapturingTraceWriter();
    let callerCanceled = false;

    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      yield* Events.set(createChannel<AgentEvent, void>() as never);
      yield* Trace.set(trace);
      const contentStore = new MemoryAttachmentStore();
      yield* Attachments.set(contentStore);
      yield* Ingress.set(rawIngress(contentStore));

      const sub = yield* useAgentPool({
        spine: root,
        orchestrate: function* (pool) {
          const append = yield* spawn(function* () {
            return yield* pool.appendAssistantTurnToSpine('accepted response', { correlationId: 'proactive-1' });
          });
          yield* until(started.promise);
          const halting = append.halt();
          release.resolve();
          yield* halting;
          callerCanceled = true;
        },
        toolsJson: '',
        tools: new Map(),
        policy,
        maxTurns: 10,
      });
      for (;;) {
        const next = yield* sub.next();
        if (next.done) break;
      }
    });

    expect(callerCanceled, 'the caller was canceled during the accepted mutation').toBe(true);
    const turn = trace.ofType('spine:assistantTurn').find((event) => event.content === 'accepted response');
    expect(turn, 'an accepted append settles and is recorded even after caller cancellation').toBeDefined();
    expect(turn?.correlationId).toBe('proactive-1');
    expect(root.position).toBeGreaterThan(before);
  });
});
