import type { ContextPressure } from './pressure';
import type { PrefillItem, SpawnRequest, SpineMutation } from './state';

/** Spine-lane preemption rule: only a foreground closed turn preempts. */
export const spineAdmissionRules = {
  foreground: { preempts: true, budget: 'foregroundHeadroom' },
  background: { preempts: false, budget: 'headroom' },
} as const;

export type SpineAdmission = keyof typeof spineAdmissionRules;
export type RequestedSpineAdmission = Exclude<SpineAdmission, 'background'>;

/** Item admission rule: derived from the agent's live state at admission time.
 *  A report reserves its prompt plus recovery budget against room above the
 *  decode floor; a serial report owns only its prompt cells, one at a time. */
export const itemAdmissionRules = {
  background: { budget: 'headroom', cost: (cells: number) => cells },
  report: { budget: 'room', cost: (cells: number, recoveryBudget: number) => cells + recoveryBudget },
  serialReport: { budget: 'room', cost: (cells: number) => cells },
} as const;

export type ItemAdmission = keyof typeof itemAdmissionRules;

export function itemAdmissionOf(item: Pick<PrefillItem, 'kind' | 'agent'>): ItemAdmission {
  if (item.kind === 'recovery' && item.agent.recoverySerial) return 'serialReport';
  return item.agent.extracting ? 'report' : 'background';
}

export function itemBudget(pressure: ContextPressure, admission: ItemAdmission): number {
  return pressure[itemAdmissionRules[admission].budget];
}

export function itemCost(admission: ItemAdmission, cells: number, recoveryBudget = 0): number {
  return itemAdmissionRules[admission].cost(cells, recoveryBudget);
}

export function spineAdmissionOf(request: SpineMutation): SpineAdmission {
  return request.admission === 'foreground' ? 'foreground' : 'background';
}

export function spineBudget(pressure: ContextPressure, admission: SpineAdmission): number {
  return pressure[spineAdmissionRules[admission].budget];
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
