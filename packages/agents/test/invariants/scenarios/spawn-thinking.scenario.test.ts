/**
 * Scenario: whether an agent reasons before it answers is its spawn's to say, the pool's setting when it says nothing.
 *
 * A conversation's turns may answer at once while the work they hand on reasons, in one pool. An agent's reply is
 * read with the format it was written under: its generation prompt says whether the reply opens inside a reasoning
 * block, and its parser splits the reasoning from what it says. Under a shared header, that format is the header's
 * as an agent that reasons, or does not, reads it. Read with the other one, a reply that does not reason is all
 * reasoning and nothing of it is said, and one that does has its reasoning said.
 *
 * What this locks:
 *   - a spawn's `enableThinking` is the agent's, whatever the pool's; a spawn without one takes the pool's;
 *   - under a shared header, the agent reads its reply with the header's format for its own setting.
 */
import { describe, it, expect } from 'vitest';
import { run, createChannel } from 'effection';
import type { Channel, Operation } from 'effection';
import { createMockSdk } from '../../../../sdk/src/testing.js';
import { withSpine } from '../../../src/spine';
import { agentPool } from '../../../src/create-agent-pool';
import { Ctx, Store, Events, Trace, Attachments, Ingress } from '../../../src/context';
import type { Agent } from '../../../src/Agent';
import type { AgentEvent } from '../../../src/types';
import { MemoryAttachmentStore } from '../../helpers/memory-store';
import { rawIngress } from '../../helpers/raw-ingress';
import { CapturingTraceWriter } from '../../helpers/capturing-trace';
import { MockTool } from '../../helpers/mock-tool';
import { callsOnce } from '../../helpers/lifecycle';
import { runPool, STOP } from '../harness';

/** What the mock's template calls each format it makes: the shared header (a system turn alone) or a turn of its
 *  own, reasoning or answering. Each format's generation prompt and parser carry its name, so a reply read with
 *  the wrong one says which it was read with. */
type Made = `${'header' | 'turn'}, ${'reasoning' | 'answering'}`;
const nameOf = (msgs: string, opts: unknown): Made => {
  const header = (JSON.parse(msgs) as { role: string }[]).every((m) => m.role === 'system');
  const reasons = typeof opts === 'object' && opts !== null && (opts as { enableThinking?: boolean }).enableThinking === true;
  return `${header ? 'header' : 'turn'}, ${reasons ? 'reasoning' : 'answering'}`;
};
const readWith = (f: { generationPrompt: string; parser: unknown }): string => `${f.generationPrompt} / ${(f.parser as { made?: string }).made}`;

/** Run `body` with the pool's contexts over a mock whose formats name themselves. `refuse` names a format its
 *  template cannot make; with `headerReasons`, its template writes the header differently for reasoning, as a
 *  template that announces a reasoning effort in its system block does; `made`, when given, collects the name of
 *  every format it is asked for, in order. */
async function withContexts<T>(body: () => Operation<T>, { refuse, headerReasons = false, made: log }: { refuse?: Made; headerReasons?: boolean; made?: Made[] } = {}): Promise<T> {
  const { ctx, store } = createMockSdk({ nCtx: 16384, cellsUsed: 0 });
  const format = ctx.formatChatSync.bind(ctx);
  ctx.formatChatSync = (msgs, opts) => {
    const made = nameOf(msgs, opts);
    log?.push(made);
    if (made === refuse) throw new Error(`the template cannot make the ${made} format`);
    const base = format(msgs, opts);
    const prompt = headerReasons && made === 'header, reasoning' ? `${base.prompt}\nReasoning effort: high` : base.prompt;
    return { ...base, prompt, generationPrompt: made, parser: { made } as never };
  };
  return run(function* () {
    yield* Ctx.set(ctx as never);
    yield* Store.set(store);
    const events: Channel<AgentEvent, void> = createChannel();
    yield* Events.set(events as never);
    yield* Trace.set(new CapturingTraceWriter());
    const content = new MemoryAttachmentStore();
    yield* Attachments.set(content);
    yield* Ingress.set(rawIngress(content));
    return yield* body();
  });
}

describe('scenario: whether an agent reasons is its spawn\'s to say', () => {
  it('under a shared header that reasons, a turn that does not reads its reply with the header\'s format as it does not', async () => {
    const made: Made[] = [];
    const seen = await withContexts(function* () {
      const agents: Agent[] = [];
      yield* withSpine({ systemPrompt: 'the shared role', tools: [new MockTool('shared_tool')], enableThinking: true }, function* (spine) {
        yield* agentPool({
          parent: spine, tools: [new MockTool('shared_tool')], enableThinking: true,
          orchestrate: function* (pool) {
            agents.push(yield* pool.spawn({ content: 'answer at once', systemPrompt: '', enableThinking: false }));
            agents.push(yield* pool.spawn({ content: 'reason first', systemPrompt: '' }));
            for (const a of agents) yield* pool.waitFor(a);
          },
        });
      });
      return agents.map((a) => ({ reasons: a.fmt.enableThinking, readWith: readWith(a.fmt) }));
    }, { made });
    // Each turn's own prompt is written as it reasons, beside the format its replies are read with.
    expect(made.filter((m) => m.startsWith('turn')), 'each turn\'s own prompt, in spawn order').toEqual(['turn, answering', 'turn, reasoning']);
    // Read with the shared header's format for its own setting: its generation prompt and its parser alike.
    expect(seen[0], 'the turn spawned not to reason').toEqual({ reasons: false, readWith: 'header, answering / header, answering' });
    expect(seen[1], 'the turn that took the pool\'s setting').toEqual({ reasons: true, readWith: 'header, reasoning / header, reasoning' });
  });

  it('a spawn whose header cannot be formatted for its setting fails, never reading with a format of its own', async () => {
    const outcome = await withContexts(function* () {
      let failed: string | null = null;
      yield* withSpine({ systemPrompt: 'the shared role', tools: [new MockTool('shared_tool')], enableThinking: true }, function* (spine) {
        yield* agentPool({
          parent: spine, tools: [new MockTool('shared_tool')], enableThinking: true,
          orchestrate: function* (pool) {
            try {
              const a = yield* pool.spawn({ content: 'answer at once', systemPrompt: '', enableThinking: false });
              yield* pool.waitFor(a);
            } catch (error) {
              failed = error instanceof Error ? error.message : String(error);
            }
          },
        });
      });
      return failed;
    }, { refuse: 'header, answering' });
    expect(outcome ?? 'the spawn went ahead', 'the spawn failed with the template\'s refusal').toMatch(/cannot make the header, answering format/);
  });

  it('a template that writes the header differently for reasoning fails a spawn that reasons otherwise under it, as the caller\'s error', async () => {
    const outcome = await withContexts(function* () {
      let failed: string | null = null;
      yield* withSpine({ systemPrompt: 'the shared role', tools: [new MockTool('shared_tool')], enableThinking: true }, function* (spine) {
        yield* agentPool({
          parent: spine, tools: [new MockTool('shared_tool')], enableThinking: true,
          orchestrate: function* (pool) {
            try {
              const a = yield* pool.spawn({ content: 'answer at once', systemPrompt: '', enableThinking: false });
              yield* pool.waitFor(a);
            } catch (error) {
              failed = error instanceof Error ? error.message : String(error);
            }
          },
        });
      });
      return failed;
    }, { headerReasons: true });
    // Its branch holds the header written for reasoning: read with the other header's parser, its replies would be
    // read against a header it does not hold.
    expect(outcome ?? 'the spawn went ahead', 'the caller is told why').toMatch(/writes the shared header differently/);
  });

  it('a spawn that says whether to reason is formatted so, whatever the pool\'s setting; one that says nothing takes the pool\'s', async () => {
    let reasons: boolean[] = [];
    /** Each turn the formatter was asked for, by its task, and what it was told of reasoning: left unsaid, a template
     *  reasons. */
    const asked: { task: string; enableThinking: unknown }[] = [];
    const run = await runPool({
      nCtx: 4096,
      cellsUsed: 0,
      enableThinking: true,
      policy: callsOnce('words'),
      scripts: [{ tokens: [1, STOP] }, { tokens: [2, STOP] }],
      orchestrate: function* (pool) {
        const quiet = yield* pool.spawn({ content: 'answer at once', systemPrompt: 'You are an agent.', enableThinking: false });
        const thoughtful = yield* pool.spawn({ content: 'reason first', systemPrompt: 'You are an agent.' });
        yield* pool.waitFor(quiet);
        yield* pool.waitFor(thoughtful);
        reasons = [quiet.fmt.enableThinking, thoughtful.fmt.enableThinking];
      },
      instrument: (c) => {
        const format = c.formatChatSync.bind(c);
        c.formatChatSync = (msgs, opts) => {
          const task = (JSON.parse(msgs) as { role: string; content: string }[]).find((m) => m.role === 'user')?.content;
          if (task) asked.push({ task, enableThinking: typeof opts === 'object' && opts !== null ? opts.enableThinking : undefined });
          return format(msgs, opts);
        };
      },
    });

    expect(run.error).toBeUndefined();
    expect(run.result.failure).toBeNull();
    expect(reasons).toEqual([false, true]);
    expect(asked, 'each turn formatted as its spawn said, in so many words').toEqual([{ task: 'answer at once', enableThinking: false }, { task: 'reason first', enableThinking: true }]);
  });
});
