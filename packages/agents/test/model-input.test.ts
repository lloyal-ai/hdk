import { describe, it, expect } from 'vitest';
import { run, createChannel } from 'effection';
import { createMockSdk } from '../../sdk/src/testing.js';
import { withSpine } from '../src/spine';
import { useAgentPool } from '../src/agent-pool';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../src/context';
import { MemoryAttachmentStore } from './helpers/memory-store';
import { rawIngress } from './helpers/raw-ingress';
import { CapturingTraceWriter } from './helpers/capturing-trace';
import { readModelInput } from '../src/model-input';
import { extractModelInput, replayModelInput } from '../src/replay';
import type { AgentEvent } from '../src/types';
import type { AgentPolicy } from '../src/AgentPolicy';

const STOP = 999;
const policy: AgentPolicy = {
  onProduced: () => ({ type: 'idle', reason: 'free_text_stop' }),
  onRecovery: () => ({ type: 'skip' }),
  shouldExit: () => false,
};

describe('model input manifest', () => {
  it('records a content-addressed model input at spawn and replays the exact branch position', async () => {
    const { ctx, store } = createMockSdk({ nCtx: 4096, cellsUsed: 0 });
    ctx._branchSample = () => STOP;
    const trace = new CapturingTraceWriter();
    const attachments = new MemoryAttachmentStore();
    let manifest: ReturnType<typeof readModelInput> | undefined;

    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      yield* Events.set(createChannel<AgentEvent, void>() as never);
      yield* Trace.set(trace);
      yield* Attachments.set(attachments);
      yield* Ingress.set(rawIngress(attachments));

      yield* withSpine({ systemPrompt: 'You are a careful observer.', enableThinking: false }, function* (spine) {
        const sub = yield* useAgentPool({
          spine,
          orchestrate: function* (pool) {
            yield* pool.spawn({ content: 'Look at the observation.', systemPrompt: '' });
          },
          toolsJson: '',
          tools: new Map(),
          policy,
          maxTurns: 10,
          enableThinking: false,
        });
        for (;;) {
          const next = yield* sub.next();
          if (next.done) break;
        }
      });

      const event = trace.ofType('model:input')[0];
      expect(event, 'model:input trace event').toBeDefined();
      expect(event!.input, 'manifest is stored by content address').toBeDefined();
      manifest = readModelInput(attachments, event!.input!);
      expect(extractModelInput(trace.events, attachments, event!.agentId)).toEqual(manifest);
    });

    expect(manifest!.schema).toBe('lloyal.model-input.v1');
    expect(manifest!.spine.seed?.prompt).toContain('You are a careful observer.');
    expect(manifest!.spine.historyMatchesParent).toBe(true);
    expect(manifest!.agent.prompt).toContain('Look at the observation.');
    expect(manifest!.agent.suffixTokens.length).toBe(manifest!.agent.tokenCount);
    expect(manifest!.agent.positionAfterSuffix).toBe(manifest!.spine.position + manifest!.agent.suffixTokens.length);

    let replayedPosition = -1;
    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      yield* Attachments.set(attachments);
      const branch = yield* replayModelInput(manifest!);
      replayedPosition = branch.position;
    });
    expect(replayedPosition).toBe(manifest!.agent.positionAfterSuffix);
  });

  it('records media-bearing spine turns and replays them from the content store', async () => {
    const { ctx, store } = createMockSdk({ nCtx: 8192, cellsUsed: 0 });
    ctx._branchSample = () => STOP;
    const trace = new CapturingTraceWriter();
    const attachments = new MemoryAttachmentStore();
    const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const root = attachments.putAttachment({ representations: [attachments.putBlob(image, 'image/jpeg')] });
    let manifest: ReturnType<typeof readModelInput> | undefined;
    let closedPosition = -1;

    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      yield* Events.set(createChannel<AgentEvent, void>() as never);
      yield* Trace.set(trace);
      yield* Attachments.set(attachments);
      yield* Ingress.set(rawIngress(attachments));

      yield* withSpine({ systemPrompt: 'You observe frames.', enableThinking: false }, function* (spine) {
        const sub = yield* useAgentPool({
          spine,
          orchestrate: function* (pool) {
            yield* pool.appendClosedTurnToSpine('frame at 0m1.00s', [{ input: image, attachments: [root] }]);
            closedPosition = pool.spine.position;
            yield* pool.spawn({ content: 'Describe the frame.', systemPrompt: '' });
          },
          toolsJson: '',
          tools: new Map(),
          policy,
          maxTurns: 10,
          enableThinking: false,
        });
        for (;;) {
          const next = yield* sub.next();
          if (next.done) break;
        }
      });

      const closed = trace.ofType('spine:closedTurn')[0];
      expect(closed?.content).toBe('frame at 0m1.00s');
      expect(closed?.attachments?.map((a) => a.digest)).toEqual([root.digest]);
      expect(closed?.entries?.[0]?.kind).toBe('image');
      const event = trace.ofType('model:input')[0];
      manifest = readModelInput(attachments, event!.input!);
    });

    expect(manifest!.spine.position).toBe(closedPosition);
    expect(manifest!.spine.entries.some((entry) => entry.kind === 'closedTurn' && entry.content === 'frame at 0m1.00s')).toBe(true);

    let replayedPosition = -1;
    await run(function* () {
      yield* Ctx.set(ctx as never);
      yield* Store.set(store);
      yield* Attachments.set(attachments);
      const branch = yield* replayModelInput(manifest!);
      replayedPosition = branch.position;
    });
    expect(replayedPosition).toBe(manifest!.agent.positionAfterSuffix);
  });
});
