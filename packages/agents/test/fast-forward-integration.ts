/**
 * A pool's fast-forwards against a real model: work kept by fast-forward leaves the model where decoding the same
 * exchange in place would have left it.
 *
 * One turn is written by a speculative agent and kept a few tokens at a time, and the spine is then
 * fast-forwarded to it. The same turn is then decoded directly onto a second line: the same prompt, prefilled,
 * and a reply sampled and committed on that line with nothing forked. Both sample greedily, so if a kept fork
 * were anything but the state the line holds, the two would part: in the reply, in where they stand, in the
 * next-token distribution, or in what a second turn forked from each goes on to say. The turn is then rebuilt from
 * what the spine recorded of it, as a trace replay and a heal rebuild one, and that must stand where the line stands
 * too.
 *
 * SmolLM2, on the local native build:
 *   LLOYAL_LOCAL=1 GGML_METAL_NO_RESIDENCY=1 npm run test:text -w packages/agents
 */
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { resolve } from 'node:path';
import { run, scoped, sleep, createChannel } from 'effection';
import type { Channel } from 'effection';
import { Branch, BranchStore } from '@lloyal-labs/sdk';
import type { SessionContext } from '@lloyal-labs/sdk';
import { createLocalContext, nativeRepo } from '../../sdk/test/local-native';
import { useAgentPool } from '../src/agent-pool';
import { priceSpawn, spawnSuffix } from '../src/execute';
import { alive } from '../src/state';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../src/context';
import { replayTurns } from '../src/replay';
import type { TraceWriter } from '../src/trace-writer';
import type { TraceEvent } from '../src/trace-types';
import type { AgentPolicy } from '../src/AgentPolicy';
import type { Orchestrator } from '../src/orchestrators';
import type { AgentEvent } from '../src/types';
import { MemoryAttachmentStore } from './helpers/memory-store';
import { rawIngress } from './helpers/raw-ingress';

const SYSTEM = 'You are a helpful assistant. Answer in one short sentence.';
const FIRST = 'Name the largest planet in the solar system.';
const SECOND = 'And which planet is the smallest?';
/** Tokens in a stretch: the agent waits to be kept each time it has written this many more. */
const STRETCH = 4;
const GREEDY = { temperature: 0 };

let ctx: SessionContext;

before(async () => {
  ctx = await createLocalContext({
    modelPath: process.env.LLAMA_TEST_MODEL ?? resolve(nativeRepo, 'models/SmolLM2-1.7B-Instruct-Q4_K_M.gguf'),
    nCtx: 4096, nBatch: 256, nSeqMax: 8, nThreads: 4,
  });
});
after(() => ctx?.dispose());

/** The conversation's opening, as a spine carries it: the system turn alone, with no generation prompt. */
const header = (): number[] => ctx.tokenizeSync(
  ctx.formatChatSync(JSON.stringify([{ role: 'system', content: SYSTEM }]), { addGenerationPrompt: false, enableThinking: false }).prompt,
  false,
);

/** What a spawn prefills for a user turn, from the pool's own pricing. */
const suffixFor = (content: string): Promise<number[]> =>
  run(function* () { return (yield* priceSpawn({ systemPrompt: '', content }, ctx, false)).suffixTokens; });

/** Sample greedily on a branch to its stop token, committing each token where it stands; `tokens` collects them. */
async function write(branch: Branch, tokens: number[] = []): Promise<string> {
  let text = '';
  for (let n = 0; ; n++) {
    assert.ok(n < 200, 'a one-sentence answer reaches its stop token');
    const produced = branch.produceSync();
    if (produced.isStop) return text;
    await branch.commit(produced.token);
    tokens.push(produced.token);
    text += produced.text;
  }
}

/** Words are the turn's answer; a stretch ends every `STRETCH` tokens. */
const policy: AgentPolicy = {
  onProduced: (_agent, parsed) => ({ type: 'free_text_return', content: parsed.content ?? '' }),
  shouldWait: (agent) => agent.tokenCount % STRETCH === 0,
  shouldExit: () => false,
  onRecovery: () => ({ type: 'skip' }),
};

/** Everything the pools here write to the trace, in order. */
const written: TraceEvent[] = [];
const recorder: TraceWriter = { write: (event) => { written.push(event); }, nextId: () => written.length + 1, flush: () => {} };

/** The agents framework's own context, for anything here that runs on it. */
function* framework() {
  yield* Ctx.set(ctx);
  yield* Store.set(new BranchStore(ctx));
  const events: Channel<AgentEvent, void> = createChannel();
  yield* Events.set(events as unknown as Parameters<typeof Events.set>[0]);
  yield* Trace.set(recorder);
  const content = new MemoryAttachmentStore();
  yield* Attachments.set(content);
  yield* Ingress.set(rawIngress(content));
}

async function pool(spine: Branch, orchestrate: Orchestrator): Promise<void> {
  await run(function* () {
    yield* framework();
    yield* scoped(function* () {
      const sub = yield* useAgentPool({ spine, orchestrate, toolsJson: '', tools: new Map(), policy, enableThinking: false });
      let next = yield* sub.next();
      while (!next.done) next = yield* sub.next();
      assert.equal(next.value.failure, null, `the pool failed: ${next.value.failure?.message}`);
    });
  });
}

test('a turn kept by fast-forward leaves the spine where decoding it in place leaves a line', async () => {
  // ── Kept: a speculative agent's turn, a stretch at a time, then the spine fast-forwarded to it. ──
  const spine = Branch.create(ctx, 0, GREEDY);
  await spine.prefill(header());
  const kept: { prompt: string; reply: string; keeps: number; moved: number; position: number; logits: Float32Array; second: string } =
    { prompt: '', reply: '', keeps: 0, moved: 0, position: 0, logits: new Float32Array(0), second: '' };
  try {
    await pool(spine, function* (p) {
      const turn = yield* p.spawn({ content: FIRST, systemPrompt: '', speculative: true });
      while (alive(turn)) {
        if (turn.waiting) kept.keeps += (yield* p.keep(turn)) > 0 ? 1 : 0;
        else yield* sleep(1);
      }
      yield* p.keep(turn);
      kept.prompt = turn.prompt;
      kept.reply = turn.rawOutput;
      kept.moved = yield* p.fastForwardSpine(turn);
      kept.position = p.spine.position;
      kept.logits = p.spine.getLogits();
      const next = yield* p.spawn({ content: SECOND, systemPrompt: '' });
      yield* p.waitFor(next);
      kept.second = next.rawOutput;
    });
  } finally {
    spine.pruneSubtreeSync();
  }
  assert.equal(ctx._storeKvPressure().cellsUsed, 0, 'everything the kept arm decoded was given back');
  assert.ok(kept.reply.trim().length > 0, 'the model answered');
  assert.ok(kept.keeps >= 2, `the turn was kept in stretches (${kept.keeps} keeps)`);

  // ── On the line: the same prompt prefilled and the reply written in place, nothing forked. ──
  const line = Branch.create(ctx, 0, GREEDY);
  try {
    const opening = header();
    await line.prefill(opening);
    await line.prefill(spawnSuffix(ctx, kept.prompt));
    const sampled: number[] = [];
    const reply = await write(line, sampled);
    const logits = line.getLogits();

    assert.equal(kept.reply, reply, 'the same reply, token for token');
    assert.equal(kept.position, line.position, 'the spine stands where the line stands');
    assert.equal(kept.moved, line.position - opening.length, 'and moved by exactly the turn');
    let apart = 0;
    for (let i = 0; i < logits.length; i++) apart = Math.max(apart, Math.abs(logits[i] - kept.logits[i]));
    console.log(`reply: ${JSON.stringify(reply)}; ${kept.keeps} keeps; next-token logits apart by at most ${apart}`);
    assert.equal(kept.logits.length, logits.length);
    assert.ok(apart < 1e-3, `the next-token distribution is the same (apart by ${apart})`);

    // A second turn forked from each says the same thing.
    const fork = line.forkSync();
    await fork.prefill(await suffixFor(SECOND));
    const second = await write(fork);
    console.log(`second turn: ${JSON.stringify(second)}`);
    assert.ok(second.trim().length > 0, 'the model answered the second turn');
    assert.equal(kept.second, second, 'a turn forked from the kept spine goes on as one forked from the line');

    // ── Rebuilt: the turn as the spine recorded it, replayed onto the same opening by the framework's own replay. It
    // holds what the line holds when its record is the line's tokens and it stands where the line stands. A replay
    // prefills what the line decoded a token at a time, and the two paths' arithmetic differs in the last digits, so
    // its distribution is held to the line's choice of the next token, and how far apart they are is reported. ──
    const recorded = written.find((e): e is Extract<TraceEvent, { type: 'spine:fastForward' }> => e.type === 'spine:fastForward');
    assert.ok(recorded, 'the spine recorded the turn it took');
    const wrote = recorded.records.map((r) => (r.kind === 'assistant' ? r.text : '')).join('');
    assert.deepEqual(ctx.tokenizeSync(wrote, false), sampled, 'what the spine recorded of the turn is the tokens the line sampled');
    const rebuilt = Branch.create(ctx, 0, GREEDY);
    try {
      await rebuilt.prefill(opening);
      await run(function* () {
        yield* framework();
        yield* replayTurns(rebuilt, [{ kind: 'fastForward', prompt: recorded.prompt, records: recorded.records, enableThinking: recorded.enableThinking }]);
      });
      const again = rebuilt.getLogits();
      const choice = (scores: Float32Array): number => scores.reduce((best, score, i) => (score > scores[best] ? i : best), 0);
      let off = 0;
      for (let i = 0; i < again.length; i++) off = Math.max(off, Math.abs(again[i] - logits[i]));
      console.log(`rebuilt from the record: at ${rebuilt.position}, the line at ${line.position}; next-token logits apart by at most ${off}`);
      assert.equal(rebuilt.position, line.position, 'the rebuilt turn stands where the line stands');
      assert.equal(choice(again), choice(logits), 'and would write the same next token');
    } finally {
      rebuilt.pruneSubtreeSync();
    }
  } finally {
    line.pruneSubtreeSync();
  }
  assert.equal(ctx._storeKvPressure().cellsUsed, 0);
});

test('a turn cut short and kept, then a turn that closes it with an ending: the spine, a line and a rebuild agree', async () => {
  const ENDING = '…';
  type Kept = Extract<TraceEvent, { type: 'spine:fastForward' }>;
  const from = written.length;
  // ── Kept: the first turn is cut after two stretches and kept as it stands; the next turn closes it with the ending. ──
  const spine = Branch.create(ctx, 0, GREEDY);
  await spine.prefill(header());
  const kept: { position: number; logits: Float32Array; reply: string } = { position: 0, logits: new Float32Array(0), reply: '' };
  try {
    await pool(spine, function* (p) {
      const cut = yield* p.spawn({ content: FIRST, systemPrompt: '', speculative: true });
      for (let keeps = 0; keeps < 2;) {
        if (cut.waiting) keeps += (yield* p.keep(cut)) > 0 ? 1 : 0;
        else yield* sleep(1);
      }
      yield* p.fastForwardSpine(cut);
      const next = yield* p.spawn({ content: SECOND, systemPrompt: '', ending: ENDING });
      yield* p.waitFor(next);
      kept.reply = next.rawOutput;
      yield* p.fastForwardSpine(next);
      kept.position = p.spine.position;
      kept.logits = p.spine.getLogits();
    });
  } finally {
    spine.pruneSubtreeSync();
  }
  const [cutTurn, nextTurn] = written.slice(from).filter((e): e is Kept => e.type === 'spine:fastForward');
  assert.ok(cutTurn && nextTurn, 'the spine recorded both turns');
  assert.equal(cutTurn.ending, undefined, 'the cut turn wrote no ending of its own');
  assert.equal(nextTurn.ending, ENDING, 'the next turn recorded the ending its suffix wrote');
  const cutText = cutTurn.records.map((r) => (r.kind === 'assistant' ? r.text : '')).join('');
  assert.ok(cutText.length > 0, 'the cut turn kept what it had written');

  // ── On the line: the same turns decoded in place, the ending where the next turn's suffix wrote it. ──
  const line = Branch.create(ctx, 0, GREEDY);
  try {
    await line.prefill(header());
    await line.prefill(spawnSuffix(ctx, cutTurn.prompt));
    await line.prefill(ctx.tokenizeSync(cutText, false));
    await line.prefill(spawnSuffix(ctx, nextTurn.prompt, ENDING));
    const reply = await write(line);
    console.log(`after a cut, closed with ${JSON.stringify(ENDING)}: ${JSON.stringify(reply)}`);
    assert.equal(kept.reply, reply, 'the next turn says the same on the spine as on the line');
    assert.equal(kept.position, line.position, 'the spine stands where the line stands');

    // ── Rebuilt from the trace: both turns, the ending written by the next turn's suffix. ──
    const rebuilt = Branch.create(ctx, 0, GREEDY);
    try {
      await rebuilt.prefill(header());
      await run(function* () {
        yield* framework();
        yield* replayTurns(rebuilt, [cutTurn, nextTurn].map((t) => ({
          kind: 'fastForward' as const, prompt: t.prompt, records: t.records, enableThinking: t.enableThinking, ...(t.ending ? { ending: t.ending } : {}),
        })));
      });
      const choice = (scores: Float32Array): number => scores.reduce((best, score, i) => (score > scores[best] ? i : best), 0);
      assert.equal(rebuilt.position, line.position, 'the rebuild stands where the line stands');
      assert.equal(choice(rebuilt.getLogits()), choice(kept.logits), 'and would write the same next token');
    } finally {
      rebuilt.pruneSubtreeSync();
    }
  } finally {
    line.pruneSubtreeSync();
  }
  assert.equal(ctx._storeKvPressure().cellsUsed, 0);
});
