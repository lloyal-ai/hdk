import type { Emitter, Transition } from './emit';
import type { SpineMutation, SpineCommitRefusal } from './state';
import { mutationCells } from './state';
import { SpineCommitRefused } from './refusals';

/** Trace one refused commit outcome; the single place its event shape is built. */
export function traceCommitRefused(emit: Emitter, event: Omit<Extract<Transition, { kind: 'commitRefused' }>, 'kind'>): void {
  emit.trace({ kind: 'commitRefused', ...event });
}

/** One refusal path for a queued spine mutation: trace the outcome and reject its request. */
export function refuseCommit(emit: Emitter, req: SpineMutation, reason: SpineCommitRefusal, detail?: string): void {
  const cells = mutationCells(req);
  traceCommitRefused(emit, {
    mutation: req.kind, cells: Number.isFinite(cells) ? cells : 0, reason,
    ...(req.kind === 'append' ? { userContent: req.userContent } : {}),
    ...(req.kind === 'evict' ? { p0: req.p0, p1: req.p1 } : {}),
    ...(detail !== undefined ? { error: detail } : {}),
  });
  req.reject(new SpineCommitRefused(reason, detail));
}

/** One failure path for an admitted carrier mutation: trace the failure and reject with its error. */
export function failCommit(emit: Emitter, req: Extract<SpineMutation, { kind: 'assistant' | 'closedTurn' }>, err: Error): void {
  const cells = mutationCells(req);
  emit.trace({ kind: 'commitFailed', mutation: req.kind, cells: Number.isFinite(cells) ? cells : 0, reason: err.message });
  req.reject(err);
}
