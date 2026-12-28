import type { FastForwardRefusal, SpawnRefusal, SpineCommitRefusal } from './state';
import type { SpawnOutcome } from './types';

/** A spawn the pool could not seat, and why. Thrown from `PoolContext.spawn`;
 *  the shapes catch it and read `outcome`, so one refused inquiry does not end
 *  its siblings. A `dag` node lets it propagate: its dependents need it. */
export class SpawnRefused extends Error {
  constructor(readonly reason: SpawnRefusal, readonly outcome: SpawnOutcome, detail?: string) {
    super(`useAgentPool: spawn${outcome.key !== undefined ? ` "${outcome.key}"` : ''} refused: ${reason}${detail ? ` — ${detail}` : ''}`);
    this.name = 'SpawnRefused';
  }
}

/** A branch the spine did not take, and why. Thrown from `PoolContext.fastForwardSpine`; nothing was changed,
 *  so the agent and its branch are as they were and the orchestrator decides what becomes of them. */
export class FastForwardRefused extends Error {
  constructor(readonly reason: FastForwardRefusal, readonly agentId: number) {
    super(`useAgentPool: the spine was not fast-forwarded to agent ${agentId}: ${reason}`);
    this.name = 'FastForwardRefused';
  }
}

/** A spine mutation refused before commit, or a carrier commit whose expected spine head moved. */
export class SpineCommitRefused extends Error {
  constructor(readonly reason: SpineCommitRefusal, detail?: string) {
    super(`useAgentPool: spine commit refused: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'SpineCommitRefused';
  }
}
