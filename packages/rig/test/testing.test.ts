/**
 * The behavioural rig's platform half: what an application's scenarios stand on.
 */
import { describe, it, expect } from 'vitest';
import { run } from 'effection';
import { admitChunks } from '../src/admission';
import type { Chunk } from '../src/retrieval';
import { stubReranker } from '../src/testing';

const chunk = (i: number): Chunk => ({ resource: `r${i}.md`, heading: `H${i}`, section: `S${i}`, text: `text ${i} `.repeat(30), tokens: [], startLine: 1, endLine: 3 });

describe('stubReranker', () => {
  it('admits every chunk it is given, scored 0, in the order given — a retrieval under the rig is never silently empty', async () => {
    const chunks = [chunk(1), chunk(2), chunk(3)];
    const batches: unknown[] = [];
    for await (const b of stubReranker.score('q', chunks)) batches.push(b);
    expect(batches).toHaveLength(1);
    const admitted = await run(() => admitChunks(stubReranker, chunks, 'q', undefined, { tool: 'search', select: { mode: 'budget', topK: 10, tokenBudget: 10_000 } }));
    expect(admitted.scored.map((c) => c.file)).toEqual(['r1.md', 'r2.md', 'r3.md']);
    expect(admitted.scored.every((c) => c.score === 0)).toBe(true);
  });
});

// ── The rig over a harness of its own ────────────────────────────────────────
//
// A harness small enough to live here, booted the way every application is
// (`initializeHarness`): it says `ready`, then answers each `ask` with one
// agent whose scripted turn the scenario chose. Enough to exercise the rig's
// choreography, its parse keying, and its refusals.
import { each, sleep, spawn, withResolvers } from 'effection';
import type { Operation, Signal } from 'effection';
import type { SessionContext } from '@lloyal-labs/sdk';
import type { EventBus } from '@lloyal-labs/binding';
import { agentPool, Ctx, useAgent, Tool, withSpine } from '@lloyal-labs/lloyal-agents';
import type { Agent, AgentPolicy, PoolContext } from '@lloyal-labs/lloyal-agents';
import { service } from '../src/services';
import type { JsonSchema } from '@lloyal-labs/lloyal-agents';
import { defineConfig, modelSettings } from '../src/config';
import { initializeHarness } from '../src/initialize-harness';
import { runHarness } from '../src/testing';
import { RIG_REPORT } from '../src/tools';

const table = defineConfig({ ...modelSettings, 'sources.outputDir': { yml: 'sources.outputDir', path: true, default: 'out' } });
type Command = { type: 'ask'; text: string } | { type: 'quit' };
type Event = { type: 'ready' } | { type: 'answer'; text: string } | { type: 'reranker'; present: boolean } | { type: string };

/** One agent per ask, ending on free text; `work` is what the ask runs. */
const tiny = (work: (text: string) => Operation<string>) =>
  function* (ctx: SessionContext, events: EventBus<Event>, commands: Signal<Command, void>): Operation<void> {
    const { wire } = yield* initializeHarness(ctx, events, { abilities: [], config: table });
    yield* wire.send({ type: 'ready' });
    for (const c of yield* each(commands)) {
      if (c.type === 'quit') return;
      yield* wire.send({ type: 'answer', text: yield* work(c.text) });
      yield* each.next();
    }
  };
const oneAgent = function* (text: string): Operation<string> {
  const a = yield* useAgent({ systemPrompt: 's', content: text, acceptFreeText: true });
  return a.result ?? '';
};
const spec = { config: { table, yml: (dir: string) => ({ sources: { outputDir: dir } }) } };
const askThenAnswer = [{ on: (e: Event) => e.type === 'ready', send: { type: 'ask', text: 'Q' } as Command }, { on: (e: Event) => e.type === 'answer' }];
/** A tool that records what it was asked. */
const asked: string[] = [];
class Search extends Tool<{ q: string }> {
  readonly name = 'search';
  readonly description = 'records what it was asked';
  readonly parameters: JsonSchema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
  *execute(args: { q: string }): Operation<unknown> { asked.push(args.q); return { hits: [] }; }
}

describe('the rig provisions what the configuration names, as a boot does', () => {
  const asksForReranker = function* (ctx: SessionContext, events: EventBus<Event>): Operation<void> {
    yield* initializeHarness(ctx, events, { abilities: [], config: table });
    let present = true;
    try { yield* service('reranker'); } catch { present = false; }
    events.send({ type: 'reranker', present });
  };
  const present = (run: { events: Event[] }): boolean => (run.events.find((e) => e.type === 'reranker') as { present: boolean }).present;

  it('a `model.reranker` block in the yml puts the stub reranker in reach of service(); no block, it refuses', async () => {
    const named = await runHarness<typeof table, Command, Event>({
      config: { table, yml: (dir) => ({ sources: { outputDir: dir }, model: { reranker: {} } }) },
      harness: asksForReranker, oneshot: 'Q', script: [{ on: () => false }],
    });
    expect(present(named)).toBe(true);
    const unnamed = await runHarness<typeof table, Command, Event>({
      ...spec, harness: asksForReranker, oneshot: 'Q', script: [{ on: () => false }],
    });
    expect(present(unnamed)).toBe(false);
  });

  it('every service, from the one list: a `model.embedding` block puts the stub embedder in reach, as a boot would bind one', async () => {
    let dimension: number | undefined;
    const asksForEmbedding = function* (ctx: SessionContext, events: EventBus<Event>): Operation<void> {
      yield* initializeHarness(ctx, events, { abilities: [], config: table });
      const embedder = yield* service('embedding');
      dimension = embedder.dimension;
      events.send({ type: 'ready' });
    };
    await runHarness<typeof table, Command, Event>({
      config: { table, yml: (dir) => ({ sources: { outputDir: dir }, model: { embedding: { id: 'nomic-embed-text-v1.5-q4' } } }) },
      harness: asksForEmbedding, oneshot: 'Q', script: [{ on: () => false }],
    });
    expect(dimension).toBe(2);
  });

  it('an override merges by the table: a block of the model family takes the override\'s keys beside its own', async () => {
    let seen: unknown;
    const reads = function* (ctx: SessionContext, events: EventBus<Event>): Operation<void> {
      const { runner } = yield* initializeHarness(ctx, events, { abilities: [], config: table });
      seen = runner.config().model;
      events.send({ type: 'ready' });
    };
    await runHarness<typeof table, Command, Event>({
      config: { table, yml: (dir) => ({ sources: { outputDir: dir }, model: { reranker: { id: 'r', context: 8192 } } }) },
      override: { model: { reranker: { id: 'r2' } } },
      harness: reads, oneshot: 'Q', script: [{ on: () => false }],
    });
    expect(seen).toEqual({ reranker: { id: 'r2', context: 8192 } });
  });
});

describe('runHarness over a harness of its own', () => {
  it('walks the script: sends, waits, answers, quits — and a text turn parses as content', async () => {
    const run = await runHarness<typeof table, Command, Event>({
      ...spec, harness: tiny(oneAgent),
      // rig's own report descriptor names a field, so it is a `terminal` a spec can hand over as it is.
      terminal: RIG_REPORT,
      utterances: [{ text: 'forty-two', kind: 'text' }],
      script: askThenAnswer,
    });
    expect(run.events.filter((e) => e.type === 'ready' || e.type === 'answer').map((e) => e.type)).toEqual(['ready', 'answer']);
    expect((run.events.find((e) => e.type === 'answer') as { text: string }).text).toBe('forty-two');
    expect(run.halted).toBe(false);
  });

  it('refuses a harness that returned with the script still waiting', async () => {
    const early = function* (ctx: SessionContext, events: EventBus<Event>): Operation<void> {
      const { wire } = yield* initializeHarness(ctx, events, { abilities: [], config: table });
      yield* wire.send({ type: 'ready' });
    };
    await expect(runHarness<typeof table, Command, Event>({ ...spec, harness: early, script: askThenAnswer }))
      .rejects.toThrow(/returned with the script at step [01]\/2/);
  });

  it('a one-shot harness returning on its own is the run\'s normal end, whatever the script still waits for', async () => {
    // A one-shot run reads no commands and ends when its work does; the script's only job there is to keep the
    // rig from sending `quit` (a step that never matches). Its unfinished script is not an early exit.
    const once = function* (ctx: SessionContext, events: EventBus<Event>): Operation<void> {
      const { wire } = yield* initializeHarness(ctx, events, { abilities: [], config: table });
      yield* wire.send({ type: 'answer', text: yield* oneAgent('Q') });
    };
    const run = await runHarness<typeof table, Command, Event>({
      ...spec, harness: once, oneshot: 'Q',
      utterances: [{ text: 'forty-two', kind: 'text' }],
      script: [{ on: () => false }],
    });
    expect(run.failure).toBeUndefined();
    expect((run.events.find((e) => e.type === 'answer') as { text: string }).text).toBe('forty-two');
  });

  it('two tool turns with the same text and different arguments are refused as a fixture — the text cannot tell them apart', async () => {
    const twoAgents = function* (text: string): Operation<string> {
      const tools = [new Search()];
      const a = yield* spawn(() => useAgent({ systemPrompt: 's', content: text, tools, acceptFreeText: true }));
      const b = yield* spawn(() => useAgent({ systemPrompt: 's', content: text, tools, acceptFreeText: true }));
      yield* a; yield* b;
      return 'both';
    };
    await expect(runHarness<typeof table, Command, Event>({
      ...spec, harness: tiny(twoAgents),
      utterances: [
        { text: '', kind: 'tool', tool: { name: 'search', args: { q: 'alpha' } }, then: { text: 'A', kind: 'text' } },
        { text: '', kind: 'tool', tool: { name: 'search', args: { q: 'beta' } }, then: { text: 'B', kind: 'text' } },
      ],
      script: askThenAnswer,
    })).rejects.toThrow(/2 scripted turns produce the same text ""/);
  });

  it('one agent\'s turns may write the same text: a parse is of the turn its branch is writing now', async () => {
    asked.length = 0;
    const searchTwice = function* (text: string): Operation<string> {
      const a = yield* useAgent({ systemPrompt: 's', content: text, tools: [new Search()], acceptFreeText: true });
      return a.result ?? '';
    };
    const run = await runHarness<typeof table, Command, Event>({
      ...spec, harness: tiny(searchTwice),
      utterances: [{
        text: '', kind: 'tool', tool: { name: 'search', args: { q: 'alpha' } },
        then: { text: '', kind: 'tool', tool: { name: 'search', args: { q: 'beta' } }, then: { text: 'both', kind: 'text' } },
      }],
      script: askThenAnswer,
    });
    expect(asked).toEqual(['alpha', 'beta']);
    expect((run.events.find((e) => e.type === 'answer') as { text: string }).text).toBe('both');
  });

  it('two tool turns with distinct text and different arguments are each their own, whatever the sampling order', async () => {
    asked.length = 0;
    const twoAgents = function* (text: string): Operation<string> {
      const tools = [new Search()];
      const a = yield* spawn(() => useAgent({ systemPrompt: 's', content: text, tools, acceptFreeText: true }));
      const b = yield* spawn(() => useAgent({ systemPrompt: 's', content: text, tools, acceptFreeText: true }));
      const [ra, rb] = [yield* a, yield* b];
      return `${ra.result}${rb.result}`;
    };
    const run = await runHarness<typeof table, Command, Event>({
      ...spec, harness: tiny(twoAgents),
      utterances: [
        { text: 'searching alpha', kind: 'tool', tool: { name: 'search', args: { q: 'alpha' } }, then: { text: 'A', kind: 'text' } },
        { text: 'searching beta', kind: 'tool', tool: { name: 'search', args: { q: 'beta' } }, then: { text: 'B', kind: 'text' } },
      ],
      script: askThenAnswer,
    });
    expect(asked.sort()).toEqual(['alpha', 'beta']);
    expect((run.events.find((e) => e.type === 'answer') as { text: string }).text).toBe('AB');
  });
});

// ── A speculative agent under the rig ─────────────────────────────────────────
//
// A pool whose agent works on a fork of its own branch, as a call's turns do: it writes a stretch, waits for the
// stretch to be kept, and goes on on a new fork. Its script must follow it there, as a model's text does.

/** Makes each call its turn is, answers in words otherwise; a stretch ends where `waitAt` says. */
const speaking = (waitAt: (text: string) => boolean): AgentPolicy => ({
  onProduced: (_agent, parsed) => (parsed.toolCalls[0]
    ? { type: 'tool_call', tc: parsed.toolCalls[0] }
    : { type: 'free_text_return', content: parsed.content ?? '' }),
  shouldExit: () => false,
  onRecovery: () => ({ type: 'skip' }),
  shouldWait: (_agent, text) => waitAt(text),
});

/** A call that answers once it is let go, off the loop as a search is, so the pool goes on while it is in flight. */
class Held extends Tool<Record<string, unknown>> {
  readonly name = 'lookup';
  readonly description = 'answers once it is let go';
  readonly parameters: JsonSchema = { type: 'object', properties: {} };
  readonly fanout = true;
  private readonly released = withResolvers<void>();
  release(): void { this.released.resolve(); }
  *execute(): Operation<unknown> { yield* this.released.operation; return { found: true }; }
}

/** One pool on a spine of its own, its orchestrator the scenario's. */
const onePool = (policy: AgentPolicy, tools: Tool[], orchestrate: (pool: PoolContext) => Operation<void>) =>
  tiny(function* () {
    yield* withSpine({ systemPrompt: '', enableThinking: false }, function* (spine) {
      yield* agentPool({ parent: spine.forkSync(), tools, enableThinking: false, policy, orchestrate });
    });
    return 'done';
  });

/** What a turn says so far, as the pool's partial parse reads it. */
const readSoFar = function* (agent: Agent): Operation<string> {
  const ctx = yield* Ctx.expect();
  return ctx.parseChatOutput(agent.rawOutput, agent.fmt.format, { generationPrompt: agent.fmt.generationPrompt, parser: agent.fmt.parser, isPartial: true }).content ?? '';
};

const keptText = (trace: readonly { type: string }[]): string[] =>
  trace.filter((e) => e.type === 'spine:fastForward')
    .map((e) => ((e as unknown as { records: { kind: string; text?: string }[] }).records).map((r) => r.text ?? '').join(''));

describe('runHarness under a speculative agent', () => {
  const GREETING = 'Hello, this is Fieldnote. What can I do for you today?';

  it('a turn written in words is kept stretch by stretch across its forks, read as it is written, and the spine holds it whole', async () => {
    let atWait = { written: '', read: '' };
    const run = await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking((text) => text === ' What'), [], function* (pool) {
        const agent = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (!agent.waiting && agent.status === 'active') yield* sleep(1);
        atWait = { written: agent.rawOutput, read: yield* readSoFar(agent) };
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
        yield* pool.keep(agent);
        yield* pool.fastForwardSpine(agent);
      }),
      utterances: [{ kind: 'text', text: GREETING, inWords: true }, { kind: 'text', text: 'the next turn' }],
      script: askThenAnswer,
    });
    // It waited where its next sentence began, with the first written and read as written.
    expect(atWait).toEqual({ written: 'Hello, this is Fieldnote.', read: 'Hello, this is Fieldnote.' });
    // On its next fork it went on with its own turn, the word it waited on first.
    expect(keptText(run.trace)).toEqual([GREETING]);
  });

  it('a call kept while it waits on its result takes up the turn after the call, the result written onto the fork the keep made', async () => {
    const held = new Held();
    let result: string | null = null;
    await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking(() => false), [held], function* (pool) {
        const agent = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (agent.status !== 'awaiting_tool') yield* sleep(1);
        // The call is on its fork; keeping it makes a new fork, and the result is written onto that.
        yield* pool.keep(agent);
        held.release();
        result = (yield* pool.waitFor(agent)).result;
      }),
      utterances: [
        { kind: 'tool', text: 'looking', tool: { name: 'lookup', args: {} }, then: { kind: 'text', text: 'found it' } },
        { kind: 'text', text: 'the next turn' },
      ],
      script: askThenAnswer,
    });
    expect(result).toBe('found it');
  });

  it('a keep and its call\'s result taken in on one tick: the keep first, and the result written onto the fork it made', async () => {
    const held = new Held();
    let result: string | null = null;
    await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking(() => false), [held], function* (pool) {
        const agent = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (agent.status !== 'awaiting_tool') yield* sleep(1);
        // The keep is asked for and the call let go before either is taken in, so they reach the loop together.
        const keeping = yield* spawn(() => pool.keep(agent));
        held.release();
        yield* keeping;
        result = (yield* pool.waitFor(agent)).result;
      }),
      utterances: [
        { kind: 'tool', text: 'looking', tool: { name: 'lookup', args: {} }, then: { kind: 'text', text: 'found it' } },
        { kind: 'text', text: 'the next turn' },
      ],
      script: askThenAnswer,
    });
    expect(result).toBe('found it');
  });

  it('a turn cut while its call is in flight, and taken by the spine, leaves the next turn its own utterance, not the call\'s next turn', async () => {
    const run = await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking(() => false), [new Held()], function* (pool) {
        const cut = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (cut.status !== 'awaiting_tool') yield* sleep(1);
        // The call is its branch's, and the turn is cut while the call is in flight: the spine takes it as it stands.
        yield* pool.keep(cut);
        yield* pool.fastForwardSpine(cut);
        const next = yield* pool.spawn({ content: 'Q2', systemPrompt: 's', speculative: true });
        yield* pool.waitFor(next);
        yield* pool.keep(next);
        yield* pool.fastForwardSpine(next);
      }),
      utterances: [
        { kind: 'tool', text: 'looking', tool: { name: 'lookup', args: {} }, then: { kind: 'text', text: 'found it' } },
        { kind: 'text', text: 'the next turn' },
      ],
      script: askThenAnswer,
    });
    expect(keptText(run.trace).at(-1)).toBe('the next turn');
  });

  it('a speculative agent\'s two calls with the same text, either side of a keep, are each read as the turn its branch is writing', async () => {
    const held = new Held();
    let result: string | null = null;
    await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking(() => false), [held], function* (pool) {
        const agent = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (agent.status !== 'awaiting_tool') yield* sleep(1);
        yield* pool.keep(agent);
        held.release();
        result = (yield* pool.waitFor(agent)).result;
      }),
      utterances: [{
        kind: 'tool', text: '', tool: { name: 'lookup', args: { q: 'alpha' } },
        then: { kind: 'tool', text: '', tool: { name: 'lookup', args: { q: 'beta' } }, then: { kind: 'text', text: 'both' } },
      }],
      script: askThenAnswer,
    });
    expect(result).toBe('both');
  });

  it('a turn written in words after filler ticks is read as its words alone while it is written', async () => {
    let read = '';
    await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking((text) => text === ' What'), [], function* (pool) {
        const agent = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (!agent.waiting && agent.status === 'active') yield* sleep(1);
        read = yield* readSoFar(agent);
        yield* pool.keep(agent);
        yield* pool.waitFor(agent);
      }),
      utterances: [{ kind: 'text', text: GREETING, inWords: true, stallTokens: 2 }],
      script: askThenAnswer,
    });
    expect(read).toBe('Hello, this is Fieldnote.');
  });

  it('a turn kept in part and taken by the spine leaves the next turn, forked from the spine and given its prompt, to say the next utterance', async () => {
    const run = await runHarness<typeof table, Command, Event>({
      ...spec,
      harness: onePool(speaking((text) => text === ' What'), [], function* (pool) {
        // Its first sentence is kept, so the turn is its branch's, and then the spine's; the rest is never kept.
        const cut = yield* pool.spawn({ content: 'Q', systemPrompt: 's', speculative: true });
        while (!cut.waiting && cut.status === 'active') yield* sleep(1);
        yield* pool.keep(cut);
        yield* pool.waitFor(cut);
        yield* pool.fastForwardSpine(cut);
        const next = yield* pool.spawn({ content: 'Q2', systemPrompt: 's', speculative: true });
        yield* pool.waitFor(next);
        yield* pool.keep(next);
        yield* pool.fastForwardSpine(next);
      }),
      utterances: [{ kind: 'text', text: GREETING, inWords: true }, { kind: 'text', text: 'the next turn' }],
      script: askThenAnswer,
    });
    expect(keptText(run.trace)).toEqual(['Hello, this is Fieldnote.', 'the next turn']);
  });
});
