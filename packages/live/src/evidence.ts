/**
 * The visual-evidence lifecycle: committed cursors, fresh evidence resolution for change triggers, and commit
 * recording when spine admission lands. HotWindow remains the read-only observation ring; VisualEvidence owns
 * the evidence cursor and its track lifetime.
 *
 * @category Live
 */
import { assertSlots, compareFrameObservations, newestFrame, snapshotFromObservations, transcriptsIn } from './hot-window';
import type { FrameObservation, HotWindow, PerceptionSnapshot, TranscriptObservation } from './hot-window';
import type { ChangeTrigger } from './admission';

export interface ObservationCursor {
  readonly source: string;
  readonly track: string;
  readonly timeMs: number;
  readonly endMs: number;
  readonly sequence: number;
}

export interface SelectionProvenance {
  readonly included: readonly string[];
  readonly excludedByCursor: readonly string[];
  readonly unavailable: readonly string[];
  readonly omittedByBudget: readonly string[];
}

/** A self-describing change evaluation: the selected evidence, or an explicit empty outcome, with provenance. */
export type ResolvedEvaluation =
  | {
      readonly kind: 'resolved';
      readonly source: string;
      readonly track: string;
      readonly snapshot: PerceptionSnapshot;
      readonly through: ObservationCursor;
      readonly selection: SelectionProvenance;
      readonly triggers: readonly ChangeTrigger[];
    }
  | {
      readonly kind: 'empty';
      readonly source: string;
      readonly track: string;
      readonly through?: ObservationCursor;
      readonly selection: SelectionProvenance;
      readonly triggers: readonly ChangeTrigger[];
    };

export interface ResolveChangeOptions {
  readonly source: string;
  readonly track: string;
  readonly triggers: readonly ChangeTrigger[];
  readonly slots: number;
}

/** The trace projection of one resolved change evaluation. */
export interface EvaluationRecorded {
  readonly source: string;
  readonly track: string;
  readonly triggers: readonly ChangeTrigger[];
  readonly selection: SelectionProvenance;
  readonly through?: ObservationCursor;
}

export function evaluationRecord(evaluation: ResolvedEvaluation): EvaluationRecorded {
  return {
    source: evaluation.source,
    track: evaluation.track,
    triggers: evaluation.triggers.map((trigger) => ({ ...trigger })),
    selection: { ...evaluation.selection },
    ...(evaluation.through ? { through: { ...evaluation.through } } : {}),
  };
}

const cursorKey = (source: string, track: string): string => `${source}\u0000${track}`;

/** The cursor of one observation: the evidence-admission position it represents. */
export function observationCursor(o: Pick<FrameObservation, 'source' | 'track' | 'timeMs' | 'endMs' | 'sequence'>): ObservationCursor {
  return { source: o.source, track: o.track, timeMs: o.timeMs, endMs: o.endMs, sequence: o.sequence };
}

export interface VisualEvidenceOptions {
  /** Called after a change evaluation is resolved, with its full provenance. */
  onEvaluation?(evaluation: ResolvedEvaluation): void;
}

export class VisualEvidence {
  private readonly cursors = new Map<string, ObservationCursor>();

  constructor(private readonly window: HotWindow, private readonly options: VisualEvidenceOptions = {}) {}

  /** Report that a snapshot's latest observation was committed to the spine; advance its visual-evidence cursor. */
  commit(snapshot: PerceptionSnapshot): void {
    const latest = newestFrame(snapshot.observations);
    if (!latest) return;
    const key = cursorKey(latest.source, latest.track);
    const prior = this.cursors.get(key);
    if (!prior || compareFrameObservations(latest, prior) > 0) this.cursors.set(key, observationCursor(latest));
  }

  /** Prune the cursor for a track that ended, tied to HotWindow's track lifecycle. */
  forgetTrack(track: string): void {
    for (const [key, cursor] of this.cursors) if (cursor.track === track) this.cursors.delete(key);
  }

  /** Resolve fresh bounded evidence for one change evaluation against the committed cursor. */
  resolveChange(opts: ResolveChangeOptions): ResolvedEvaluation {
    assertSlots(opts.slots, 'VisualEvidence.resolveChange');
    const { source, track } = opts;
    const triggers = opts.triggers.map((trigger) => ({ ...trigger }));
    const triggerIds = [...new Set(triggers.flatMap((trigger) => trigger.observationId !== undefined ? [trigger.observationId] : []))];
    const target = this.window.observationsThrough(Number.POSITIVE_INFINITY, source, track);
    const retained = new Map(target.map((o) => [o.id, o] as const));
    const newest = newestFrame(target);
    const through = newest ? observationCursor(newest) : undefined;
    const cursor = this.cursors.get(cursorKey(source, track));
    const afterCursor = (o: FrameObservation): boolean => !cursor || compareFrameObservations(o, cursor) > 0;
    const classified = triggerIds.map((id) => {
      const observation = retained.get(id);
      if (!observation) return { status: 'unavailable' as const, id };
      if (!afterCursor(observation)) return { status: 'excludedByCursor' as const, id };
      return { status: 'eligible' as const, id, observation };
    });
    const excludedByCursor = classified.flatMap((c) => c.status === 'excludedByCursor' ? [c.id] : []);
    const unavailable = classified.flatMap((c) => c.status === 'unavailable' ? [c.id] : []);
    const eligibleTriggers = classified.flatMap((c) => c.status === 'eligible' ? [c.observation] : []);
    const latest = newestFrame(target.filter(afterCursor));
    if (!latest) {
      const evaluation: ResolvedEvaluation = {
        kind: 'empty', source, track, triggers,
        ...(through ? { through } : {}),
        selection: { included: [], excludedByCursor, unavailable, omittedByBudget: [] },
      };
      this.options.onEvaluation?.(evaluation);
      return evaluation;
    }
    const selected = new Map<string, FrameObservation>([[latest.id, latest]]);
    const omittedByBudget: string[] = [];
    for (const observation of eligibleTriggers.filter((o) => o.id !== latest.id).sort((a, b) => compareFrameObservations(b, a))) {
      if (selected.size < opts.slots) selected.set(observation.id, observation);
      else omittedByBudget.push(observation.id);
    }
    const observations = [...selected.values()].sort(compareFrameObservations);
    const window = { startMs: observations[0]!.timeMs, endMs: observations[observations.length - 1]!.endMs };
    const transcripts: TranscriptObservation[] = transcriptsIn(this.window.recentTranscripts(), window);
    const snapshot = snapshotFromObservations(source, observations, latest, transcripts, window);
    const evaluation: ResolvedEvaluation = {
      kind: 'resolved', source, track, snapshot,
      through: observationCursor(latest),
      selection: { included: observations.map((o) => o.id), excludedByCursor, unavailable, omittedByBudget },
      triggers,
    };
    this.options.onEvaluation?.(evaluation);
    return evaluation;
  }
}
