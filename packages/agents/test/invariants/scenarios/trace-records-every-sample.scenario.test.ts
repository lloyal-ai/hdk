/**
 * Scenario: while a pool traces, every token an agent samples is on the trace, and so is every grammar it is given.
 *
 * A turn that stopped early is read from the trace: which tokens came before the stop, which token stopped it, and
 * which grammar was bound when it did. Each sample is recorded once the tick's commit has returned, with whether it
 * was written onto the agent's branch: a stop token never is. Each time an agent is seated or set going again, the
 * grammar it is given is recorded, or that it was given none and samples under the one its branch was forked with.
 * A pool that does not trace records neither.
 */
import { describe, it, expect } from 'vitest';
import type { Operation } from 'effection';
import type { AgentPolicy } from '../../../src/AgentPolicy';
import { Tool } from '../../../src/Tool';
import type { TraceEvent } from '../../../src/trace-types';
import { GrammarTriggerType } from '@lloyal-labs/sdk';
import { runPool, STOP } from '../harness';
import type { InstrumentedMockSessionContext } from '../harness';

class Search extends Tool<Record<string, unknown>> {
  readonly name = 'search';
  readonly description = 'a tool';
  readonly parameters = { type: 'object', properties: {} };
  *execute(): Operation<unknown> { return { ok: true }; }
}

const answers: AgentPolicy = {
  onProduced: (_a, parsed) => ({ type: 'free_text_return', content: parsed.content ?? '' }),
  onRecovery: () => ({ type: 'skip' }),
  shouldExit: () => false,
};

/** The shape a tool-calling template returns: a lazy grammar with one trigger word. */
const withGrammar = (ctx: InstrumentedMockSessionContext) => {
  const format = ctx.formatChatSync.bind(ctx);
  ctx.formatChatSync = (msgs, opts) => ({
    ...format(msgs, opts),
    grammar: 'root ::= "<tool_call>" [^<]* "</tool_call>"',
    grammarLazy: true,
    grammarTriggers: [{ type: GrammarTriggerType.WORD, value: '<tool_call>', token: -1 }],
  });
};

const of = <T extends TraceEvent['type']>(events: readonly TraceEvent[], type: T) =>
  events.filter((e): e is Extract<TraceEvent, { type: T }> => e.type === type);

describe('scenario: the trace records every sample and every grammar', () => {
  it('records each token sampled, in order, the stop token with its id and never written', async () => {
    const run = await runPool({
      nCtx: 4096, cellsUsed: 0, trace: true, policy: answers, instrument: withGrammar,
      tools: new Map<string, Tool>([['search', new Search()]]),
      scripts: [{ tokens: [11, 12, 13, STOP], content: 'done' }],
    });
    const tokens = of(run.traceEvents, 'agent:token');
    expect(tokens.map((t) => [t.token, t.stop, t.written])).toEqual([[11, false, true], [12, false, true], [13, false, true], [STOP, true, false]]);
    // Each is where the branch stood when it was sampled: one further on for every token written before it.
    expect(tokens.map((t) => t.position - tokens[0]!.position)).toEqual([0, 1, 2, 3]);
    expect(new Set(tokens.map((t) => t.agentId)).size).toBe(1);
    // The grammar it was seated with is on the trace before its first sample.
    const grammars = of(run.traceEvents, 'agent:grammar');
    expect(grammars.map((g) => [g.agentId, g.bound, g.triggers])).toEqual([[tokens[0]!.agentId, 'lazy', 1]]);
    expect(run.traceEvents.indexOf(grammars[0]!)).toBeLessThan(run.traceEvents.indexOf(tokens[0]!));
  });

  it('records that an agent with no tools is given no grammar and samples under the one it was forked with', async () => {
    const run = await runPool({
      nCtx: 4096, cellsUsed: 0, trace: true, policy: answers,
      scripts: [{ tokens: [11, STOP], content: 'done' }],
    });
    expect(of(run.traceEvents, 'agent:grammar').map((g) => [g.bound, g.triggers])).toEqual([['inherited', undefined]]);
  });

  it('records neither while the pool does not trace', async () => {
    const run = await runPool({
      nCtx: 4096, cellsUsed: 0, trace: false, policy: answers, instrument: withGrammar,
      tools: new Map<string, Tool>([['search', new Search()]]),
      scripts: [{ tokens: [11, 12, STOP], content: 'done' }],
    });
    expect([of(run.traceEvents, 'agent:token'), of(run.traceEvents, 'agent:grammar')]).toEqual([[], []]);
  });
});
