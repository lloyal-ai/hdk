/**
 * The media ability against a real model: an agent that looks at an image or watches a video says what is in it,
 * and one asked something the image cannot answer, given a way out, takes it rather than inventing an answer.
 *
 * Qwen3.5-4B with its vision projector, on the local native build:
 *   LLOYAL_LOCAL=1 GGML_METAL_NO_RESIDENCY=1 npm run test:images -w packages/abilities/media
 */
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createChannel, run } from 'effection';
import { BranchStore } from '@lloyal-labs/sdk';
import type { SessionContext } from '@lloyal-labs/sdk';
import { agentPool, Attachments, Ctx, Events, Ingress, NullTraceWriter, parallel, Store, Trace, withSpine } from '@lloyal-labs/lloyal-agents';
import type { AgentEvent } from '@lloyal-labs/lloyal-agents';
import { attachmentId, composeVideo } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { createContentIngress, FileAttachmentStore } from '@lloyal-labs/media/node';
import { createLocalContext, nativeRepo, verifyLocalNative } from '../../../sdk/test/local-native';
import { LookTool } from '../src/tools/look';
import { WatchTool } from '../src/tools/watch';

const SYSTEM = 'You answer questions about the images and videos shared here. Use your tools to see them, then answer in a few words.';

let ctx: SessionContext;
let dir: string;
let store: FileAttachmentStore;
let image: Attachment;
let video: Attachment;

before(async () => {
  ctx = await createLocalContext({
    modelPath: process.env.LLAMA_VL_MODEL ?? resolve(nativeRepo, 'models/Qwen3.5-4B-Q4_K_M.gguf'),
    mmprojPath: process.env.LLAMA_VL_MMPROJ ?? resolve(nativeRepo, 'models/mmproj-Qwen3.5-4B-F16.gguf'),
    nCtx: 8192, nBatch: 512, nSeqMax: 4, nThreads: 4, typeK: 'q4_0', typeV: 'q4_0',
  });
  verifyLocalNative({ loaded: true });
  dir = mkdtempSync(join(tmpdir(), 'media-ability-model-'));
  store = new FileAttachmentStore(dir);
  const ingress = createContentIngress(store);
  image = await ingress.ingest(new Uint8Array(readFileSync(resolve(nativeRepo, 'test/fixtures/red-square-blue-circle.png'))));
  const frameDir = resolve(nativeRepo, 'liblloyal/tests/fixtures/video');
  const frames = await Promise.all(Array.from({ length: 16 }, async (_, i) => ({
    root: await ingress.ingest(new Uint8Array(readFileSync(resolve(frameDir, `frame-${String(i).padStart(2, '0')}.png`)))),
    tMs: i * 250,
  })));
  video = await composeVideo(store, { frames, sampling: { fps: 4, timestampIntervalMs: 5000, maxFrames: 64 }, durationMs: 4000 });
});
after(() => {
  ctx?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** One agent, asked `task` with the shared image and video handed to the run: its answer and the tools it called. */
async function ask(task: string): Promise<{ answer: string; called: string[] }> {
  return run(function* () {
    yield* Ctx.set(ctx);
    yield* Store.set(new BranchStore(ctx));
    yield* Events.set(createChannel<AgentEvent, void>() as unknown as Parameters<typeof Events.set>[0]);
    yield* Trace.set(new NullTraceWriter());
    yield* Attachments.set(store);
    yield* Ingress.set(createContentIngress(store));
    // Agents sample as the spine they fork from does: a greedy one, so the answers are the model's most likely.
    return yield* withSpine({ params: { temperature: 0 }, enableThinking: false }, function* (spine) {
      const pool = yield* agentPool({
        parent: spine,
        tools: [new LookTool(), new WatchTool()],
        orchestrate: parallel([{ content: task, systemPrompt: SYSTEM }]),
        attachments: [image, video],
        acceptFreeText: true,
        maxTurns: 4,
        enableThinking: false,
      });
      assert.equal(pool.failure, null, `the pool failed: ${pool.failure?.message}`);
      const [agent] = pool.agents;
      return { answer: agent.result ?? '', called: agent.agent.toolHistory.map((entry) => entry.name) };
    });
  });
}

test('an agent that looks at the image says what colour the square is', async () => {
  const { answer, called } = await ask(`Use look on the image ${attachmentId(image)}. What colour is the square? Answer in one word.`);
  console.log(`look: ${JSON.stringify(answer)} after ${called.join(', ')}`);
  assert.ok(called.includes('look'), 'the agent looked');
  assert.match(answer, /red/i);
  assert.equal(ctx._storeKvPressure().cellsUsed, 0, 'everything the pool decoded was given back');
});

test('an agent that watches the video says which way the square moves', async () => {
  const { answer, called } = await ask(`Use watch on the video ${attachmentId(video)}. Which direction does the red square move? Answer in a few words.`);
  console.log(`watch: ${JSON.stringify(answer)} after ${called.join(', ')}`);
  assert.ok(called.includes('watch'), 'the agent watched');
  assert.match(answer, /right/i);
  assert.equal(ctx._storeKvPressure().cellsUsed, 0);
});

test('an agent asked what the image cannot show, given a way out, takes it', async () => {
  const { answer, called } = await ask(
    `Use look on the image ${attachmentId(image)}. What does the writing in the image say? If there is no writing you can read, answer exactly: I cannot read any writing.`,
  );
  console.log(`way out: ${JSON.stringify(answer)} after ${called.join(', ')}`);
  assert.ok(called.includes('look'), 'the agent looked');
  assert.match(answer, /cannot read any writing/i);
  assert.equal(ctx._storeKvPressure().cellsUsed, 0);
});
