/**
 * Property tests for the fates of work on a fork.
 *
 * Work on a fork is kept (`fastForwardSpine`) or pruned (`prune`), by its orchestrator's decision or the pool's
 * own. Either way the agent is over: I46 holds for what the spine kept, I47 for what was pruned, and no branch is
 * left behind (I42). An orchestrator may decide either way for an agent still running or one that has finished,
 * speculative or not, and may leave one to the pool's close. A keep the spine refuses (it has moved since the
 * agent forked) leaves the orchestrator the other fate.
 */
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { FastForwardRefused } from '../../src/refusals';
import type { Agent } from '../../src/Agent';
import { callsOnce } from '../helpers/lifecycle';
import { runPool, STOP } from './harness';
import {
  I1_nativeStoreSingleFiber, I42_noLeakedBranches, I46_nothingAfterTheSpineKeptIt, I47_nothingAfterItsBranchIsPruned, formatResult,
} from './predicates';

/** The scripted token at which a speculative agent's stretch ends: it waits there, still running, until kept. */
const END = 77;
const policy = callsOnce('words', { shouldWait: (_agent, text) => text === `t${END}` });

/** One agent, and what its orchestrator decides for it once it has finished or while it is still running. */
const arbDecision = fc.record({
  speculative: fc.boolean(),
  running: fc.boolean(),
  fate: fc.constantFrom('keep' as const, 'prune' as const, 'leave' as const),
});

describe('property: the fate of work on a fork', () => {
  it('I42, I46, I47: whatever the orchestrator keeps, prunes or leaves, running or finished, speculative or not', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbDecision, { minLength: 1, maxLength: 4 }), async (plan) => {
        /** For each agent its orchestrator pruned: whether its branch was gone once the prune returned. */
        const gone: boolean[] = [];
        const run = await runPool({
          nCtx: 8192,
          cellsUsed: 0,
          scripts: plan.map((d) => ({ tokens: d.running ? [1, 2, END, 3, STOP] : [1, 2, STOP], ...(d.speculative ? { speculative: true } : {}) })),
          policy,
          orchestrate: function* (pool) {
            const agents: Agent[] = [];
            for (const [i, d] of plan.entries()) {
              agents.push(yield* pool.spawn({ content: `turn ${i}`, systemPrompt: 'You are an agent.', ...(d.speculative ? { speculative: true } : {}) }));
            }
            for (const [i, d] of plan.entries()) {
              const agent = agents[i]!;
              // A speculative agent at the end of a stretch waits to be kept: it is decided for while it runs.
              if (!(d.running && d.speculative)) yield* pool.waitFor(agent);
              let prune = d.fate === 'prune';
              if (d.fate === 'keep') {
                try {
                  yield* pool.fastForwardSpine(agent);
                } catch (error) {
                  if (!(error instanceof FastForwardRefused)) throw error;
                  prune = true;
                }
              }
              if (prune) {
                yield* pool.prune(agent);
                gone.push(agent.branch.disposed);
              }
            }
          },
        });

        expect(run.error, `the pool threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
        expect(run.result.failure, `the pool failed: ${run.result.failure?.message}`).toBeNull();
        expect(gone.every(Boolean), 'every branch its orchestrator pruned was gone once the prune returned').toBe(true);
        expect(formatResult('I1', I1_nativeStoreSingleFiber(run))).toBe('I1: ok');
        expect(formatResult('I42', I42_noLeakedBranches(run))).toBe('I42: ok');
        expect(formatResult('I46', I46_nothingAfterTheSpineKeptIt(run))).toBe('I46: ok');
        expect(formatResult('I47', I47_nothingAfterItsBranchIsPruned(run))).toBe('I47: ok');
      }),
      { numRuns: 30, seed: 11 },
    );
  });
});
