import type { ContextPressure } from './pressure';
import { mutationCells, mutationRail, type PrefillItem, type SpawnRequest, type SpineAdmission, type SpineMutation } from './state';

/** Whether an admission cost fits its budget: finite and within budget, with zero always free. */
export function fits(cost: number, budget: number): boolean {
  return cost === 0 || (Number.isFinite(cost) && cost <= budget);
}

/** Spine-lane preemption rule: only a foreground closed turn preempts. */
export const spineAdmissionRules = {
  foreground: { preempts: true, budget: 'foregroundHeadroom' },
  background: { preempts: false, budget: 'headroom' },
} as const;

/** Item admission rule: derived from the agent's live state at admission time.
 *  A report reserves its prompt plus recovery budget against room above the
 *  decode floor; a serial report owns only its prompt cells, one at a time. */
export const itemAdmissionRules = {
  working: { budget: 'headroom', reservesRecoveryBudget: false },
  report: { budget: 'room', reservesRecoveryBudget: true },
  serialReport: { budget: 'room', reservesRecoveryBudget: false },
} as const;

export type ItemAdmission = keyof typeof itemAdmissionRules;

export function itemAdmissionOf(item: Pick<PrefillItem, 'kind' | 'agent'>): ItemAdmission {
  if (item.kind === 'recovery' && item.agent.recoverySerial) return 'serialReport';
  return item.agent.extracting ? 'report' : 'working';
}

export function itemBudget(pressure: ContextPressure, admission: ItemAdmission): number {
  return pressure[itemAdmissionRules[admission].budget];
}

export function itemCost(admission: ItemAdmission, cells: number, recoveryBudget = 0): number {
  return cells + (itemAdmissionRules[admission].reservesRecoveryBudget ? recoveryBudget : 0);
}

export function spineAdmissionOf(request: SpineMutation): SpineAdmission {
  return request.admission === 'foreground' ? 'foreground' : 'background';
}

export function spineBudget(pressure: ContextPressure, admission: SpineAdmission): number {
  return pressure[spineAdmissionRules[admission].budget];
}

/** Tick-local spine claim: a spawn forked from the spine or a topology mutation moved it. */
export type SpineClaim = 'forked' | 'moved' | undefined;

export interface SpineAdmissionContext {
  reserved: number;
  /** Whether the spine is claimed by a live holder, heal, pending spawn or earlier admission this tick. */
  claimed: boolean;
  sequences: number;
}

/** Decide whether a spawn forking from the spine may claim it this tick. */
export function claimSpawn(req: SpawnRequest, spineHandle: number | undefined, current: SpineClaim): { claim: SpineClaim; deferred: boolean } {
  if (spineHandle === undefined || req.parent.handle !== spineHandle) return { claim: current, deferred: false };
  if (current === 'moved') return { claim: current, deferred: true };
  return { claim: current ?? 'forked', deferred: false };
}

export interface SpineAdmissionSpend {
  reserved: number;
  spentCells: number;
  sequences: number;
  movesTopology: boolean;
}

const spineRailRules = {
  token: {
    defer: (req: SpineMutation, cost: number, budget: number, ctx: SpineAdmissionContext): boolean =>
      (req.kind === 'closedTurn' && ctx.claimed)
      || !fits(cost, budget),
    spend: (cost: number): SpineAdmissionSpend => ({ reserved: cost, spentCells: cost, sequences: 0, movesTopology: false }),
  },
  media: {
    defer: (_req: SpineMutation, cost: number, budget: number, ctx: SpineAdmissionContext): boolean =>
      ctx.claimed || !fits(cost, budget) || ctx.sequences < 1,
    spend: (cost: number): SpineAdmissionSpend => ({ reserved: cost, spentCells: cost, sequences: -1, movesTopology: true }),
  },
  evict: {
    defer: (_req: SpineMutation, _cost: number, _budget: number, ctx: SpineAdmissionContext): boolean =>
      ctx.claimed,
    spend: (): SpineAdmissionSpend => ({ reserved: 0, spentCells: 0, sequences: 0, movesTopology: true }),
  },
} as const;

/** Decide one spine mutation against its rail/class rule and return what admitting it consumes. */
export function admitSpineMutation(
  req: SpineMutation,
  admission: SpineAdmission,
  pressure: ContextPressure,
  ctx: SpineAdmissionContext,
): 'defer' | SpineAdmissionSpend {
  const rail = mutationRail(req);
  if (!rail) return 'defer';
  const cost = mutationCells(req);
  const budget = spineBudget(pressure, admission) - ctx.reserved;
  const rule = spineRailRules[rail];
  if (rule.defer(req, cost, budget, ctx)) return 'defer';
  return rule.spend(cost);
}

export type AdmissionEntry =
  | { lane: 'spawn'; req: SpawnRequest }
  | { lane: 'item'; req: PrefillItem }
  | { lane: 'spine'; req: SpineMutation; admission: SpineAdmission };

/**
 * Turn the raw lanes into one admission order. Spine mutations keep their
 * request order: only a leading run of foreground spine mutations preempts
 * spawns and items; once a background mutation reaches the spine head, the
 * rest of the spine follows items in request order.
 */
export function orderAdmissions(raw: {
  spawns: readonly SpawnRequest[];
  items: readonly PrefillItem[];
  spine: readonly SpineMutation[];
}): AdmissionEntry[] {
  const spine = raw.spine.filter((req) => !req.discarded);
  const head: AdmissionEntry[] = [];
  let cut = 0;
  while (cut < spine.length) {
    const admission = spineAdmissionOf(spine[cut]!);
    if (!spineAdmissionRules[admission].preempts) break;
    head.push({ lane: 'spine', req: spine[cut]!, admission });
    cut++;
  }
  const tail = spine.slice(cut).map((req) => ({
    lane: 'spine' as const,
    req,
    admission: spineAdmissionOf(req),
  }));
  return [
    ...head,
    ...raw.spawns.map((req) => ({ lane: 'spawn' as const, req })),
    ...raw.items.map((req) => ({ lane: 'item' as const, req })),
    ...tail,
  ];
}
