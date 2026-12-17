/**
 * Invariant: a token already sampled is on the trace even when the pool is halted before its tick's commit returns.
 *
 * The sample is recorded once the tick settles, so no write stands between sampling and decode. A halt during the
 * commit still records the token, as unwritten: the commit did not return onto the branch.
 */
import { describe, it, expect } from 'vitest';
import { run, spawn, until, createChannel } from 'effection';
import type { Channel } from 'effection';
import { createMockSdk } from '../../../../sdk/src/testing.js';
import { useAgentPool } from '../../../src/agent-pool';
import { parallel } from '../../../src/orchestrators';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../../../src/context';
import { MemoryAttachmentStore } from '../../helpers/memory-store';
import { rawIngress } from '../../helpers/raw-ingress';
import { CapturingTraceWriter } from '../../helpers/capturing-trace';
import type { AgentEvent } from '../../../src/types';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import type { TraceEvent } from '../../../src/trace-types';

const STOP = 999;

describe('scenario: a sampled token survives a halt during commit', () => {
  it('records the token as unwritten when the pool is halted while its commit is in flight', async () => {
    const { ctx, store, root } = createMockSdk({ nCtx: 4096, cellsUsed: 0 });

    const forkIndex = new Map<number, number>();
    const sampleCount = new Map<number, number>();
    let forkCount = 0;
    const origFork = ctx._branchFork.bind(ctx);
    ctx._branchFork = (parent: number): number => {
      const handle = origFork(parent);
      forkIndex.set(handle, forkCount++);
      sampleCount.set(handle, 0);
      return handle;
    };
    ctx._branchSample = (handle: number): number => {
      const i = sampleCount.get(handle) ?? 0;
      sampleCount.set(handle, i + 1);
      return i < 1 ? 100 : STOP;
    };

    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let markIssued!: () => void;
    const issued = new Promise<void>((resolve) => { markIssued = resolve; });
    const origCommit = ctx._storeCommit.bind(ctx);
    let held = false;
    ctx._storeCommit = async (handles: number[], tokens: number[]): Promise<void> => {
      if (!held) {
        held = true;
        markIssued();
        await commitGate;
      }
      return origCommit(handles, tokens);
    };

    const trace = new CapturingTraceWriter();
    await root.prefill(ctx.tokenizeSync('system prompt'));

    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      yield* Events.set(createChannel<AgentEvent, void>() as never);
      yield* Trace.set(trace);
      const contentStore = new MemoryAttachmentStore();
      yield* Attachments.set(contentStore);
      yield* Ingress.set(rawIngress(contentStore));

      const drain = yield* spawn(function* () {
        const sub = yield* useAgentPool({
          spine: root,
          orchestrate: parallel([{ content: 'Task 0', systemPrompt: 'You are an agent.', seed: 0 }]),
          toolsJson: '',
          tools: new Map(),
          policy: { onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }) } as AgentPolicy,
          maxTurns: 100,
          trace: true,
        });
        let next = yield* sub.next();
        while (!next.done) next = yield* sub.next();
        return next.value;
      });

      yield* until(issued);
      const haltDone = drain.halt();
      releaseCommit();
      yield* until(haltDone);
    });

    const tokens = trace.events.filter((e): e is Extract<TraceEvent, { type: 'agent:token' }> => e.type === 'agent:token');
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ token: 100, stop: false, written: false });
  });
});
