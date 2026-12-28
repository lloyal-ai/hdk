import type { FastForwardRefusal, SpawnRefusal } from './state';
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

/** A turn the spine had no room for once nothing could free KV. Thrown from
 *  `PoolContext.extendSpine`; the shapes treat it as they treat a refused
 *  spawn: `chain` and `fanout` go on with that report off the spine, a `dag`
 *  node lets it propagate. Nothing was prefilled. */
export class ExtensionRefused extends Error {
  constructor(readonly tokens: number) {
    super(`useAgentPool: cannot fit spine extension (${tokens} tokens) — nothing left to free KV`);
    this.name = 'ExtensionRefused';
  }
}

/** A closed multimodal turn the spine had no room for (or the spine topology was held) once nothing could
 *  free it. Nothing was prefilled. Thrown from `PoolContext.appendClosedTurnToSpine`. */
export class ClosedTurnRefused extends Error {
  constructor(readonly cells: number) {
    super(`useAgentPool: cannot fit closed multimodal spine turn (${cells} cells) — nothing left to free KV`);
    this.name = 'ClosedTurnRefused';
  }
}

/** An eviction the spine topology never released, or that the native contract refused. Thrown from
 *  `PoolContext.evictMedia`; a refused admission has prefilled nothing and removed nothing. */
export class EvictionRefused extends Error {
  constructor(readonly reason: 'spine_held' | string, message = `useAgentPool: spine eviction refused: ${reason}`) {
    super(message);
    this.name = 'EvictionRefused';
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

