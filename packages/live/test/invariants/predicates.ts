/**
 * Pure lifecycle invariant predicates for `@lloyal-labs/live` (L1-L8).
 *
 * Each predicate consumes a single-stream `StreamRun` over one unified causal timeline (`entries`),
 * avoiding cross-timeline heuristics, parsed display strings, or copied production wording.
 */
import type { LiveStreamEvent, LiveTrack } from '@lloyal-labs/binding';
import type { Descriptor } from '@lloyal-labs/media';
import type { LiveFact } from '../../src/stream';
import { isIn } from './harness';
import type { StreamRun } from './harness';

export interface Violation {
  invariant: string;
  detail: string;
  at?: number;
}

export interface PredicateResult {
  ok: boolean;
  violations: Violation[];
}

function ok(): PredicateResult {
  return { ok: true, violations: [] };
}

function fail(invariant: string, detail: string, at?: number): PredicateResult {
  return { ok: false, violations: [{ invariant, detail, ...(at !== undefined ? { at } : {}) }] };
}

export function formatResult(name: string, result: PredicateResult): string {
  if (result.ok) return `${name}: ok`;
  return `${name}: FAIL — ${result.violations.map((v) => v.detail).join('; ')}`;
}

type SaidType = Extract<LiveFact, LiveStreamEvent>['type'];
const SAID_TYPES: Record<SaidType, true> = {
  track: true,
  end: true,
  hearing: true,
  heard: true,
  spoken: true,
  hushed: true,
};

type UtteranceTrace = Extract<StreamRun['traceEvents'][number], { type: 'stream:utterance' }>;
type HushTrace = Extract<StreamRun['traceEvents'][number], { type: 'stream:hush' }>;
type ReceivedTrace = Extract<StreamRun['traceEvents'][number], { type: 'stream:received' }>;

interface RequestLedger {
  active: boolean;
  pendingReceivedSpeaks: number;
  pendingRefusals: number;
  /** Wire error echoed from `stream:sent` when connected; may be absent if the view already left. */
  pendingRefusalWireEcho: number;
  refusedViewRequest: boolean;
  wireEnding?: 'spoken' | 'cancelled' | 'error';
}

/**
 * Chronological request-lifecycle analysis over the unified timeline (`entries`), owned once and
 * composed by both L1 (reporting violations) and L4 (skipping admission/duplicate refusal errors
 * that do not end an active utterance).
 */
function analyzeRequests(entries: readonly StreamRun['entries'][number][]): {
  violations: Violation[];
  refusalErrorIndices: ReadonlySet<number>;
} {
  const violations: Violation[] = [];
  const refusalErrorIndices = new Set<number>();
  const ledgers = new Map<string, RequestLedger>();
  const ledgerOf = (requestId: string): RequestLedger => {
    let entry = ledgers.get(requestId);
    if (!entry) {
      entry = { active: false, pendingReceivedSpeaks: 0, pendingRefusals: 0, pendingRefusalWireEcho: 0, refusedViewRequest: false };
      ledgers.set(requestId, entry);
    }
    return entry;
  };

  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    if (item.kind === 'trace') {
      const ev = item.event;
      if (ev.type === 'stream:received') {
        const rec = ev as ReceivedTrace;
        const msg = rec.message as { type?: string; requestId?: string } | undefined;
        if (rec.valid && msg?.type === 'speak' && typeof msg.requestId === 'string') {
          const entry = ledgerOf(msg.requestId);
          entry.refusedViewRequest = false;
          if (entry.active) entry.pendingRefusals += 1;
          else entry.pendingReceivedSpeaks += 1;
        }
      } else if (ev.type === 'stream:sent') {
        const msg = (ev as { message?: { type?: string; requestId?: string } }).message;
        if (msg?.type === 'error' && typeof msg.requestId === 'string') {
          const entry = ledgerOf(msg.requestId);
          if (entry.pendingRefusals > 0) {
            entry.pendingRefusals -= 1;
            entry.pendingRefusalWireEcho += 1;
          } else if (!entry.active && entry.pendingReceivedSpeaks > 0) {
            entry.pendingReceivedSpeaks -= 1;
            entry.refusedViewRequest = true;
            entry.pendingRefusalWireEcho += 1;
          }
        }
      } else if (ev.type === 'stream:utterance') {
        const u = ev as UtteranceTrace;
        const entry = ledgerOf(u.requestId);
        if (u.step === 'asked') {
          if (entry.active) {
            violations.push({ invariant: 'L1', detail: `utterance ${u.requestId} was asked again while still active`, at: i });
          } else if (entry.refusedViewRequest) {
            violations.push({ invariant: 'L1', detail: `utterance ${u.requestId} was asked after its speak request was already refused`, at: i });
          } else {
            entry.active = true;
            entry.wireEnding = undefined;
            if (entry.pendingReceivedSpeaks > 0) entry.pendingReceivedSpeaks -= 1;
          }
        } else if (u.step === 'ended') {
          if (!entry.active) {
            violations.push({ invariant: 'L1', detail: `utterance ${u.requestId} emitted trace ended (${u.ending}) without an active asked instance`, at: i });
          } else {
            const expected = u.ending === 'failed' ? 'error' : u.ending;
            if (entry.wireEnding !== expected) {
              violations.push({
                invariant: 'L1',
                detail: `utterance ${u.requestId} trace ended as ${u.ending} but wire had ${entry.wireEnding ?? 'none'}`,
                at: i,
              });
            }
            if (entry.pendingRefusals > 0) {
              violations.push({
                invariant: 'L1',
                detail: `utterance ${u.requestId} ended with ${entry.pendingRefusals} unanswered duplicate speak refusal(s)`,
                at: i,
              });
              entry.pendingRefusals = 0;
            }
            entry.active = false;
            entry.wireEnding = undefined;
          }
        }
      }
    } else if (item.kind === 'stream') {
      const ev = item.event;
      if (ev.type !== 'spoken' && ev.type !== 'cancelled' && ev.type !== 'error') continue;
      const entry = ledgerOf(ev.requestId);
      if (ev.type === 'error') {
        if (entry.pendingRefusalWireEcho > 0) {
          entry.pendingRefusalWireEcho -= 1;
          refusalErrorIndices.add(i);
        } else if (entry.pendingRefusals > 0) {
          entry.pendingRefusals -= 1;
          refusalErrorIndices.add(i);
        } else if (!entry.active && entry.pendingReceivedSpeaks > 0) {
          entry.pendingReceivedSpeaks -= 1;
          entry.refusedViewRequest = true;
          refusalErrorIndices.add(i);
        } else if (entry.active) {
          if (entry.wireEnding !== undefined) {
            violations.push({ invariant: 'L1', detail: `utterance ${ev.requestId} emitted wire error after ${entry.wireEnding}`, at: i });
          } else {
            entry.wireEnding = 'error';
          }
        } else {
          violations.push({ invariant: 'L1', detail: `spurious wire error for ${ev.requestId} with no active utterance or refused speak`, at: i });
        }
      } else {
        if (!entry.active) {
          violations.push({ invariant: 'L1', detail: `wire ${ev.type} for ${ev.requestId} arrived without an active utterance`, at: i });
        } else if (entry.wireEnding !== undefined) {
          violations.push({ invariant: 'L1', detail: `utterance ${ev.requestId} emitted wire ${ev.type} after ${entry.wireEnding}`, at: i });
        } else {
          entry.wireEnding = ev.type;
        }
      }
    }
  }

  for (const [requestId, entry] of ledgers) {
    if (entry.active && entry.wireEnding !== undefined) {
      violations.push({ invariant: 'L1', detail: `utterance ${requestId} emitted wire ${entry.wireEnding} without a trace ended event` });
    }
    if (entry.pendingRefusals > 0) {
      violations.push({ invariant: 'L1', detail: `requestId ${requestId} left ${entry.pendingRefusals} unanswered duplicate speak refusal(s)` });
    }
    if (entry.pendingReceivedSpeaks > 0) {
      violations.push({ invariant: 'L1', detail: `requestId ${requestId} left ${entry.pendingReceivedSpeaks} received speak(s) neither accepted nor refused` });
    }
  }

  return { violations, refusalErrorIndices };
}

/**
 * L1 Utterance-ends-once:
 * Walks the unified causal timeline (`entries`) once per `requestId`, matching every `stream` ending
 * (`spoken`, `cancelled`, `error`) chronologically to its active utterance instance (`asked` -> `ended`)
 * or immediate admission refusal. Sequential `requestId` reuse after completion is permitted; double
 * endings, single speaks that are both refused and accepted, dropped refusals, unrefused wire errors
 * without trace `ended`, and cross-instance error balancing are caught.
 */
export function L1_utteranceEndsOnce(run: StreamRun): PredicateResult {
  const { violations } = analyzeRequests(run.entries);
  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L2 Track-announced-before-samples:
 * - On `streamEvents`, every app-spoken `audio`, `spoken`, or `hushed` on `track` is preceded by a
 *   single `{ type: 'track', track }` event.
 * - On `facts`, every `hearing`, `heard`, `end`, `spoken`, `hushed`, or `played` on a track is
 *   preceded by `{ type: 'track', track }`.
 */
export function L2_trackAnnouncedBeforeSamples(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const announcedOnWire = new Set<string>();

  for (let i = 0; i < run.streamEvents.length; i++) {
    const ev = run.streamEvents[i]!;
    if (ev.type === 'track') {
      if (announcedOnWire.has(ev.track)) {
        violations.push({ invariant: 'L2', detail: `app track "${ev.track}" announced more than once on streamEvents`, at: i });
      }
      announcedOnWire.add(ev.track);
    } else if ((ev.type === 'audio' || ev.type === 'spoken' || ev.type === 'hushed') && !announcedOnWire.has(ev.track)) {
      violations.push({ invariant: 'L2', detail: `${ev.type} on "${ev.track}" arrived before its track announcement`, at: i });
    }
  }

  const announcedOnFacts = new Set<string>();
  for (let i = 0; i < run.facts.length; i++) {
    const fact = run.facts[i]!;
    if (fact.type === 'track') {
      if (announcedOnFacts.has(fact.track)) {
        violations.push({ invariant: 'L2', detail: `track "${fact.track}" announced more than once on facts`, at: i });
      }
      announcedOnFacts.add(fact.track);
    } else if (
      (fact.type === 'hearing' || fact.type === 'heard' || fact.type === 'end' || fact.type === 'spoken' || fact.type === 'hushed' || fact.type === 'played') &&
      !announcedOnFacts.has(fact.track)
    ) {
      violations.push({ invariant: 'L2', detail: `fact ${fact.type} on "${fact.track}" preceded its track fact`, at: i });
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L3 Unbroken-sample-count-per-participant:
 * - Each app-spoken track advances contiguously from sample 0 (`audio.startSample === cursor`,
 *   then `cursor += audio.pcm.length`).
 * - Every `spoken` event on `track` has `0 <= startSample <= endSample === cursor` and never
 *   overlaps the previous `spoken` range on that track.
 * - For a traced utterance, `spoken.startSample` matches `firstAudioSent.startSample` when audio
 *   was sent, or equals `endSample` (an empty range) when no audio was sent.
 * - For an untraced stream-only run, `spoken.startSample` matches the previous spoken end unless
 *   an untraced cancellation intervened since the previous spoken range.
 */
export function L3_unbrokenSampleCountPerParticipant(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const cursor = new Map<string, number>();
  const lastSpokenEnd = new Map<string, number>();
  const interruptedSinceSpoken = new Set<string>();
  const activeTraced = new Map<string, { firstAudio: number | null }>();

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'trace') {
      if (item.event.type !== 'stream:utterance') continue;
      const u = item.event as UtteranceTrace;
      if (u.step === 'asked') {
        activeTraced.set(u.requestId, { firstAudio: null });
      } else if (u.step === 'firstAudioSent') {
        const state = activeTraced.get(u.requestId);
        if (state && state.firstAudio === null) state.firstAudio = u.startSample;
      } else if (u.step === 'ended') {
        if (u.ending !== 'spoken') interruptedSinceSpoken.add(u.participant);
        activeTraced.delete(u.requestId);
      }
      continue;
    }
    if (item.kind !== 'stream') continue;
    const ev = item.event;
    if (ev.type === 'cancelled' || ev.type === 'error') {
      // For untraced runs, only tracks with un-spoken audio already on the wire can have been interrupted.
      if (!activeTraced.has(ev.requestId)) {
        for (const [track, pos] of cursor) {
          if (pos > (lastSpokenEnd.get(track) ?? 0)) interruptedSinceSpoken.add(track);
        }
      }
    } else if (ev.type === 'audio') {
      const expected = cursor.get(ev.track) ?? 0;
      if (ev.startSample !== expected) {
        violations.push({ invariant: 'L3', detail: `audio on "${ev.track}" started at ${ev.startSample}, expected ${expected}`, at: i });
      }
      cursor.set(ev.track, ev.startSample + ev.pcm.length);
    } else if (ev.type === 'spoken') {
      const current = cursor.get(ev.track) ?? 0;
      const prevEnd = lastSpokenEnd.get(ev.track) ?? 0;
      const traced = activeTraced.get(ev.requestId);

      if (ev.startSample < 0 || ev.endSample < ev.startSample) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" has invalid range [${ev.startSample}, ${ev.endSample})`, at: i });
      } else if (ev.endSample !== current) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" ended at ${ev.endSample}, but track cursor is ${current}`, at: i });
      } else if (ev.startSample < prevEnd) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" [${ev.startSample}, ${ev.endSample}) overlaps previous end ${prevEnd}`, at: i });
      } else if (traced !== undefined) {
        if (traced.firstAudio !== null && ev.startSample !== traced.firstAudio) {
          violations.push({
            invariant: 'L3',
            detail: `spoken on "${ev.track}" started at ${ev.startSample}, but firstAudioSent was at ${traced.firstAudio}`,
            at: i,
          });
        } else if (traced.firstAudio === null && ev.startSample !== ev.endSample) {
          violations.push({
            invariant: 'L3',
            detail: `sampleless spoken on "${ev.track}" reported non-empty range [${ev.startSample}, ${ev.endSample})`,
            at: i,
          });
        }
      } else if (!interruptedSinceSpoken.has(ev.track) && ev.startSample !== prevEnd) {
        violations.push({
          invariant: 'L3',
          detail: `spoken on "${ev.track}" started at ${ev.startSample}, expected ${prevEnd} with no intervening interruption`,
          at: i,
        });
      }
      lastSpokenEnd.set(ev.track, ev.endSample);
      interruptedSinceSpoken.delete(ev.track);
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

interface UtteranceSlot {
  readonly requestId: string;
  readonly participant: string;
  readonly text: string;
  /** True only when `speech:start` unambiguously bound to this sole eligible head. */
  started: boolean;
  /** True once this queue head has emitted at least one audio chunk (covers trailing `pauseAfterMs` silence). */
  hasAudio: boolean;
  /** True only when `speech:release` unambiguously released this sole eligible head. */
  released: boolean;
  finishedOnWire: boolean;
}

interface HushSnapshot {
  readonly pending: Set<string>;
  readonly texts: Set<string>;
  hushedSeen: boolean;
}

/**
 * L4 Nothing-follows-cancelled-or-hushed:
 * Walks the unified causal timeline (`entries`) once:
 * - At every `speech:start`, `spoken`/`cancelled`/`error`, `ended`, and `hushed`, unreleased speech
 *   acquisitions for `text` (`heldByText`) never exceed currently eligible queue heads (`!released &&
 *   !finishedOnWire`), and `speech:release` never underflows without a matching `speech:start`.
 * - Each `stream:hush` (`asked`) records its own pending snapshot so overlapping hushes on one
 *   participant do not overwrite each other; every `hushed` requires a ready snapshot (unsolicited
 *   or duplicate `hushed` is rejected).
 * - No `audio` may appear on a track after a terminal `cancelled`/`hushed` or before the next queued
 *   utterance has started speech, and no `firstAudioSent` may follow a cancelled utterance before reuse.
 */
export function L4_nothingFollowsCancelledOrHushed(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const { refusalErrorIndices } = analyzeRequests(run.entries);

  const queues = new Map<string, UtteranceSlot[]>();
  const activeById = new Map<string, UtteranceSlot>();
  const cancelledWithoutReuse = new Set<string>();
  const silentTracks = new Set<string>();
  const hushesByParticipant = new Map<string, HushSnapshot[]>();
  const heldByText = new Map<string, number>();
  const hasSpeechMarks = run.entries.some((e) => e.kind === 'mark' && (e.mark.mark === 'speech:start' || e.mark.mark === 'speech:release'));
  const hasTrace = run.traceEvents.length > 0;

  const queueOf = (participant: string): UtteranceSlot[] => {
    let q = queues.get(participant);
    if (!q) {
      q = [];
      queues.set(participant, q);
    }
    return q;
  };

  const eligibleHeads = (text: string): UtteranceSlot[] => {
    const out: UtteranceSlot[] = [];
    for (const q of queues.values()) {
      const head = q[0];
      if (head && head.text === text && !head.released && !head.finishedOnWire) out.push(head);
    }
    return out;
  };

  const checkHeldBound = (text: string, context: string, at: number): void => {
    const held = heldByText.get(text) ?? 0;
    const eligible = eligibleHeads(text).length;
    if (held > eligible) {
      violations.push({ invariant: 'L4', detail: `${context}: "${text}" still has ${held} unreleased speech acquisition(s) for ${eligible} eligible utterance(s)`, at });
    }
  };

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;

    if (item.kind === 'mark') {
      if (item.mark.mark === 'speech:start') {
        const text = item.mark.text;
        const eligible = eligibleHeads(text);
        const held = (heldByText.get(text) ?? 0) + 1;
        heldByText.set(text, held);
        if (held > eligible.length) {
          violations.push({ invariant: 'L4', detail: `speech "${text}" started without an eligible active utterance`, at: i });
        } else if (eligible.length === 1) {
          // Only bind `started` when unambiguous; never guess across concurrent same-text peers.
          eligible[0]!.started = true;
        }
      } else if (item.mark.mark === 'speech:release') {
        const text = item.mark.text;
        const prev = heldByText.get(text) ?? 0;
        if (prev === 0) {
          violations.push({ invariant: 'L4', detail: `speech:release for "${text}" occurred without an open speech:start`, at: i });
        } else {
          const next = prev - 1;
          heldByText.set(text, next);
          if (next === 0) {
            // Only mark a head `released` when it is the sole eligible head for `text`.
            const eligible = eligibleHeads(text);
            if (eligible.length === 1) eligible[0]!.released = true;
          }
        }
      }
      continue;
    }

    if (item.kind === 'stream') {
      const ev = item.event;
      if (ev.type === 'spoken' || ev.type === 'cancelled' || ev.type === 'error') {
        if (ev.type === 'error' && refusalErrorIndices.has(i)) continue;
        const slot = activeById.get(ev.requestId);
        if (slot) {
          slot.finishedOnWire = true;
          checkHeldBound(slot.text, `wire ${ev.type} for ${ev.requestId}`, i);
          if (ev.type === 'cancelled') {
            const q = queueOf(slot.participant);
            if (q.every((u) => u.requestId === ev.requestId)) silentTracks.add(slot.participant);
          }
        }
      } else if (ev.type === 'hushed') {
        const hushes = hushesByParticipant.get(ev.track) ?? [];
        const ready = hushes.find((h) => !h.hushedSeen && h.pending.size === 0);
        if (!ready && (hasTrace || hushes.length > 0)) {
          const remaining = hushes.length > 0
            ? `before any hush snapshot's utterances ended (pending: ${hushes.map((h) => `[${[...h.pending].join(', ')}]`).join(', ')})`
            : 'without a matching stream:hush asked';
          violations.push({ invariant: 'L4', detail: `hushed sent on "${ev.track}" ${remaining}`, at: i });
        } else if (ready) {
          ready.hushedSeen = true;
          for (const text of ready.texts) checkHeldBound(text, `hushed on "${ev.track}"`, i);
        }
        if (queueOf(ev.track).length === 0) silentTracks.add(ev.track);
      } else if (ev.type === 'audio') {
        const head = queueOf(ev.track)[0];
        if (silentTracks.has(ev.track)) {
          violations.push({ invariant: 'L4', detail: `wire audio on "${ev.track}" followed cancelled/hushed with no new utterance asked`, at: i });
        } else if (hasTrace && !head) {
          violations.push({ invariant: 'L4', detail: `wire audio on "${ev.track}" arrived with no active utterance`, at: i });
        } else if (head) {
          if (head.finishedOnWire) {
            violations.push({ invariant: 'L4', detail: `wire audio on "${ev.track}" arrived after ${head.requestId} finished on the wire`, at: i });
          } else if (hasSpeechMarks && !head.started && !head.hasAudio && !head.released && (heldByText.get(head.text) ?? 0) === 0) {
            violations.push({
              invariant: 'L4',
              detail: `wire audio on "${ev.track}" arrived before queued utterance ${head.requestId} ("${head.text}") started speech`,
              at: i,
            });
          }
          head.hasAudio = true;
        }
      }
      continue;
    }

    if (item.kind === 'trace') {
      const ev = item.event;
      if (ev.type === 'stream:utterance') {
        const u = ev as UtteranceTrace;
        if (u.step === 'asked') {
          const slot: UtteranceSlot = {
            requestId: u.requestId,
            participant: u.participant,
            text: u.text,
            started: false,
            hasAudio: false,
            released: false,
            finishedOnWire: false,
          };
          queueOf(u.participant).push(slot);
          activeById.set(u.requestId, slot);
          cancelledWithoutReuse.delete(u.requestId);
          silentTracks.delete(u.participant);
        } else if (u.step === 'firstAudioSent') {
          if (cancelledWithoutReuse.has(u.requestId)) {
            violations.push({ invariant: 'L4', detail: `firstAudioSent for cancelled utterance ${u.requestId} appeared after cancel ending`, at: i });
          }
        } else if (u.step === 'ended') {
          const slot = activeById.get(u.requestId);
          if (u.ending === 'cancelled') cancelledWithoutReuse.add(u.requestId);
          activeById.delete(u.requestId);
          const q = queueOf(u.participant);
          const idx = q.findIndex((s) => s.requestId === u.requestId);
          if (idx !== -1) q.splice(idx, 1);
          if (slot) checkHeldBound(slot.text, `trace ended (${u.ending}) for ${u.requestId}`, i);
          if (u.ending === 'cancelled' && q.length === 0) silentTracks.add(u.participant);
          for (const hush of hushesByParticipant.get(u.participant) ?? []) {
            hush.pending.delete(u.requestId);
          }
        }
      } else if (ev.type === 'stream:hush') {
        const h = ev as HushTrace;
        if (h.step === 'asked') {
          const q = queueOf(h.participant);
          const list = hushesByParticipant.get(h.participant) ?? [];
          list.push({
            pending: new Set(q.map((s) => s.requestId)),
            texts: new Set(q.map((s) => s.text)),
            hushedSeen: false,
          });
          hushesByParticipant.set(h.participant, list);
        } else if (h.step === 'done') {
          const list = hushesByParticipant.get(h.participant) ?? [];
          const doneIndex = list.findIndex((s) => s.hushedSeen);
          if (doneIndex === -1) {
            violations.push({ invariant: 'L4', detail: `hush done on "${h.participant}" without a matching hushed event`, at: i });
          } else {
            list.splice(doneIndex, 1);
          }
        }
      }
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L5 Record-and-view-say-one-thing:
 * Every engine-sent `Said` event (`track`, `end`, `hearing`, `heard`, `spoken`, `hushed`) on `streamEvents`
 * matches the engine-sent `Said` facts on `facts` in exact order and payload.
 */
export function L5_recordAndViewSayOneThing(run: StreamRun): PredicateResult {
  // Two-pass classification: collect all engine-announced track names first so a rejected view
  // attempt to claim an app track name never strips the engine's own track from `facts`.
  const engineTrackNames = new Set<string>(
    run.streamEvents.filter((ev): ev is LiveTrack => ev.type === 'track').map((ev) => ev.track),
  );
  const viewTrackNames = new Set<string>();
  for (const ev of run.traceEvents) {
    if (ev.type !== 'stream:received') continue;
    const rec = ev as ReceivedTrace;
    const msg = rec.message as { type?: string; track?: string } | undefined;
    if (rec.valid && msg?.type === 'track' && typeof msg.track === 'string' && !engineTrackNames.has(msg.track)) {
      viewTrackNames.add(msg.track);
    }
  }

  const fromWire = run.streamEvents.filter((ev) => isIn(SAID_TYPES, ev.type));
  const fromRecord = run.facts.filter((fact) => {
    if (!isIn(SAID_TYPES, fact.type)) return false;
    if (fact.type === 'track' && viewTrackNames.has((fact as LiveTrack).track)) return false;
    return true;
  });

  if (fromWire.length !== fromRecord.length) {
    return fail(
      'L5',
      `streamEvents has ${fromWire.length} Said event(s) (${fromWire.map((e) => e.type).join(', ')}) while facts has ${fromRecord.length} (${fromRecord.map((f) => f.type).join(', ')})`,
    );
  }

  for (let i = 0; i < fromWire.length; i++) {
    const a = JSON.stringify(fromWire[i]);
    const b = JSON.stringify(fromRecord[i]);
    if (a !== b) {
      return fail('L5', `Said entry #${i} diverged: streamEvents=${a} vs facts=${b}`, i);
    }
  }

  return ok();
}

/**
 * L6 View-track-end-once-after-listeners:
 * - Only view tracks emit `{ type: 'end', track }`, at most once on `streamEvents` and on `facts`.
 * - No `hearing`, `heard`, `stream:reading`, or `stream:weighed` for that track appears after `end`.
 */
export function L6_viewTrackEndOnceAfterListeners(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const engineTracks = new Set<string>(
    run.streamEvents.filter((ev): ev is LiveTrack => ev.type === 'track').map((ev) => ev.track),
  );

  const checkSeries = (label: string, events: readonly { type: string; track?: string }[]): void => {
    const ended = new Set<string>();
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.type === 'end' && ev.track !== undefined) {
        if (engineTracks.has(ev.track)) {
          violations.push({ invariant: 'L6', detail: `${label}: app track "${ev.track}" emitted view-track end`, at: i });
        }
        if (ended.has(ev.track)) {
          violations.push({ invariant: 'L6', detail: `${label}: track "${ev.track}" emitted end more than once`, at: i });
        }
        ended.add(ev.track);
      } else if ((ev.type === 'hearing' || ev.type === 'heard') && ev.track !== undefined && ended.has(ev.track)) {
        violations.push({ invariant: 'L6', detail: `${label}: ${ev.type} on "${ev.track}" appeared after end`, at: i });
      }
    }
  };

  checkSeries('streamEvents', run.streamEvents as readonly { type: string; track?: string }[]);
  checkSeries('facts', run.facts as readonly { type: string; track?: string }[]);

  // Verify no listener trace work (`stream:reading` or `stream:weighed`) occurs after `end` on the unified timeline.
  const endedOnTimeline = new Set<string>();
  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'stream' && item.event.type === 'end') {
      endedOnTimeline.add(item.event.track);
    } else if (item.kind === 'trace' && (item.event.type === 'stream:reading' || item.event.type === 'stream:weighed')) {
      const track = (item.event as { track: string }).track;
      if (endedOnTimeline.has(track)) {
        violations.push({ invariant: 'L6', detail: `listener trace ${item.event.type} on "${track}" appeared after end`, at: i });
      }
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L7 Heard-admitted-and-refused-roots:
 * - Every `heard` event carries only roots admissible under this run's store and bound capabilities
 *   (`admissibleDigests`) in `attachments`, and places inadmissible roots (missing, corrupted, or
 *   requiring an unbound service such as `vision`) in `refused`.
 * - Neither list contains duplicates, the two lists are disjoint, and empty lists are omitted.
 * - For every typed `write` on an open view track, a matching `heard` must arrive before the next
 *   received command or run end, accounting for every unique root sent on `write.attachments` in
 *   `attachments` or `refused` (none silently dropped).
 */
export function L7_heardAdmittedAndRefusedRoots(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];

  const checkHeard = (label: string, ev: Extract<LiveFact, { type: 'heard' }>, at: number): void => {
    if ('attachments' in ev && ev.attachments !== undefined) {
      if (ev.attachments.length === 0) {
        violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} carried an empty attachments array`, at });
      }
      const seen = new Set<string>();
      for (const root of ev.attachments) {
        if (seen.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} duplicated admitted root ${root.digest}`, at });
        }
        seen.add(root.digest);
        if (!run.admissibleDigests.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} admitted inadmissible root ${root.digest}`, at });
        }
      }
    }

    if ('refused' in ev && ev.refused !== undefined) {
      if (ev.refused.length === 0) {
        violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} carried an empty refused array`, at });
      }
      const admittedDigests = new Set((ev.attachments ?? []).map((r) => r.digest));
      const seen = new Set<string>();
      for (const root of ev.refused) {
        if (seen.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} duplicated refused root ${root.digest}`, at });
        }
        seen.add(root.digest);
        if (admittedDigests.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} placed ${root.digest} in both attachments and refused`, at });
        }
        if (run.admissibleDigests.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} refused admissible root ${root.digest}`, at });
        }
      }
    }
  };

  run.streamEvents.forEach((ev, i) => {
    if (ev.type === 'heard') checkHeard('streamEvents', ev, i);
  });
  run.facts.forEach((fact, i) => {
    if (fact.type === 'heard') checkHeard('facts', fact, i);
  });

  // Cross-check typed `write` attachments against their resulting `heard` events so roots cannot be
  // silently dropped or left unanswered once `fromView()` moves on to the next received command.
  const viewTracks = new Map<string, 'open' | 'ended'>();
  const pendingWrites = new Map<string, { text: string; expectedDigests: string[] }[]>();
  const checkedHeardIds = new Set<string>();
  const engineTracks = new Set<string>(
    run.streamEvents.filter((ev): ev is LiveTrack => ev.type === 'track').map((ev) => ev.track),
  );

  const checkWriteHeard = (heard: Extract<LiveFact, { type: 'heard' }>, at: number): void => {
    if (heard.startSample !== heard.endSample || checkedHeardIds.has(heard.id)) return;
    checkedHeardIds.add(heard.id);
    const list = pendingWrites.get(heard.track);
    if (!list || list.length === 0) return;
    const idx = list.findIndex((w) => w.text === heard.text);
    if (idx === -1) return;
    const [write] = list.splice(idx, 1);
    const accounted = new Set([
      ...(heard.attachments ?? []).map((r) => r.digest),
      ...(heard.refused ?? []).map((r) => r.digest),
    ]);
    for (const digest of write!.expectedDigests) {
      if (!accounted.has(digest)) {
        violations.push({ invariant: 'L7', detail: `heard ${heard.id} silently dropped write root ${digest}`, at });
      }
    }
  };

  const flushPendingWrites = (reason: string, at?: number): void => {
    for (const [track, list] of pendingWrites) {
      for (const w of list) {
        if (w.expectedDigests.length > 0) {
          violations.push({
            invariant: 'L7',
            detail: `write on "${track}" with ${w.expectedDigests.length} root(s) had no matching heard ${reason}`,
            ...(at !== undefined ? { at } : {}),
          });
        }
      }
      list.length = 0;
    }
  };

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'trace' && item.event.type === 'stream:received') {
      // `fromView` handles commands sequentially, so any earlier attachment-bearing write has finished.
      flushPendingWrites('before next received message', i);
      const rec = item.event as ReceivedTrace;
      if (!rec.valid || typeof rec.message !== 'object' || rec.message === null) continue;
      const msg = rec.message as { type?: string; track?: string; text?: string; attachments?: Descriptor[] };
      if (msg.type === 'track' && typeof msg.track === 'string' && !engineTracks.has(msg.track)) {
        // Production ignores duplicate `track` announcements (`ownerOf(track) === 'view'`), preserving `ended`.
        if (!viewTracks.has(msg.track)) viewTracks.set(msg.track, 'open');
      } else if (msg.type === 'end' && typeof msg.track === 'string') {
        if (viewTracks.get(msg.track) === 'open') viewTracks.set(msg.track, 'ended');
      } else if (msg.type === 'write' && typeof msg.track === 'string' && viewTracks.get(msg.track) === 'open') {
        const expectedDigests = [...new Set((msg.attachments ?? []).map((r) => r.digest))];
        const list = pendingWrites.get(msg.track) ?? [];
        list.push({ text: msg.text ?? '', expectedDigests });
        pendingWrites.set(msg.track, list);
      }
    } else if (item.kind === 'trace' && item.event.type === 'stream:sent') {
      const msg = (item.event as { message?: LiveStreamEvent }).message;
      if (msg?.type === 'heard') checkWriteHeard(msg, i);
    } else if (item.kind === 'stream' && item.event.type === 'heard') {
      checkWriteHeard(item.event, i);
    }
  }

  flushPendingWrites('before the run ended');

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L8 Closing-order:
 * Walks the unified causal timeline (`entries`) once:
 * - Every started speech utterance emits `speech:release` before `closed`, `channel:close`,
 *   `stream:closed`, and `live:closed`; `speech:release` never underflows; no `speech:start` or
 *   `stream` event may occur after close begins.
 * - `{ type: 'closed' }`, `channel:close`, and `live:closed` each occur at most once in that order.
 * - Every opened `live:stream` scope closes cleanly, emits `stream:closed` once inside its scope
 *   (after `channel:close` when connected and before `live:closed`), and closes its held channel
 *   whenever `stream:connected` occurred (including session teardown without `live:closed`).
 */
export function L8_closingOrder(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];

  let connected = false;
  let activeSpeech = 0;
  let closedEventIndex = -1;
  let channelClosedIndex = -1;
  let liveClosedIndex = -1;
  const streamScopes = new Map<number, { openedAt: number; closedAt: number; streamClosedCount: number }>();

  const closeHasBegun = (): boolean =>
    closedEventIndex !== -1 || channelClosedIndex !== -1 || liveClosedIndex !== -1;

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'mark') {
      if (item.mark.mark === 'speech:start') {
        if (closeHasBegun()) {
          violations.push({ invariant: 'L8', detail: `speech "${item.mark.text}" started after stream close`, at: i });
        }
        activeSpeech += 1;
      } else if (item.mark.mark === 'speech:release') {
        if (activeSpeech === 0) {
          violations.push({ invariant: 'L8', detail: `speech:release for "${item.mark.text}" occurred without an open speech:start`, at: i });
        } else {
          activeSpeech -= 1;
        }
      } else if (item.mark.mark === 'channel:close') {
        if (channelClosedIndex !== -1) {
          violations.push({ invariant: 'L8', detail: `channel closed more than once on one stream`, at: i });
        } else {
          channelClosedIndex = i;
        }
        if (liveClosedIndex !== -1) {
          violations.push({ invariant: 'L8', detail: `channel closed after live:closed`, at: i });
        }
        if (activeSpeech > 0) {
          violations.push({ invariant: 'L8', detail: `channel closed while ${activeSpeech} speech utterance(s) were still held by the engine`, at: i });
        }
      }
    } else if (item.kind === 'stream') {
      if (item.event.type === 'closed') {
        if (closedEventIndex !== -1) {
          violations.push({ invariant: 'L8', detail: `stream closed event emitted more than once`, at: i });
        } else {
          closedEventIndex = i;
        }
        if (activeSpeech > 0) {
          violations.push({ invariant: 'L8', detail: `stream closed event emitted while ${activeSpeech} speech utterance(s) were still held`, at: i });
        }
        if (channelClosedIndex !== -1) {
          violations.push({ invariant: 'L8', detail: `stream closed event arrived after channel close`, at: i });
        }
        if (liveClosedIndex !== -1) {
          violations.push({ invariant: 'L8', detail: `stream closed event arrived after live:closed`, at: i });
        }
      } else if (closeHasBegun()) {
        violations.push({ invariant: 'L8', detail: `stream event ${item.event.type} arrived after stream close`, at: i });
      }
    } else if (item.kind === 'wire' && item.event.type === 'live:closed') {
      if (liveClosedIndex !== -1) {
        violations.push({ invariant: 'L8', detail: `live:closed emitted more than once for one stream`, at: i });
      } else {
        liveClosedIndex = i;
      }
      if (activeSpeech > 0) {
        violations.push({ invariant: 'L8', detail: `live:closed sent while ${activeSpeech} speech utterance(s) were still held`, at: i });
      }
      if (connected && channelClosedIndex === -1) {
        violations.push({ invariant: 'L8', detail: `live:closed sent on a connected stream before channel closed`, at: i });
      }
    } else if (item.kind === 'trace') {
      const ev = item.event;
      if (ev.type === 'stream:connected') {
        connected = true;
      } else if (ev.type === 'scope:open' && ev.name === 'live:stream') {
        streamScopes.set(ev.traceId, { openedAt: i, closedAt: -1, streamClosedCount: 0 });
      } else if (ev.type === 'scope:close' && ev.parentTraceId !== null && streamScopes.has(ev.parentTraceId)) {
        streamScopes.get(ev.parentTraceId)!.closedAt = i;
      } else if (ev.type === 'stream:closed') {
        if (activeSpeech > 0) {
          violations.push({ invariant: 'L8', detail: `stream:closed emitted while ${activeSpeech} speech utterance(s) were still held`, at: i });
        }
        if (connected && channelClosedIndex === -1) {
          violations.push({ invariant: 'L8', detail: `stream:closed emitted on a connected stream before channel close`, at: i });
        }
        if (liveClosedIndex !== -1) {
          violations.push({ invariant: 'L8', detail: `stream:closed emitted after live:closed`, at: i });
        }
        const scope = ev.parentTraceId !== null ? streamScopes.get(ev.parentTraceId) : undefined;
        if (!scope) {
          violations.push({ invariant: 'L8', detail: `stream:closed emitted outside any live:stream scope`, at: i });
        } else {
          scope.streamClosedCount += 1;
          if (scope.streamClosedCount > 1) {
            violations.push({ invariant: 'L8', detail: `stream:closed emitted ${scope.streamClosedCount} times in one stream scope`, at: i });
          }
          if (scope.closedAt !== -1 && i > scope.closedAt) {
            violations.push({ invariant: 'L8', detail: `stream:closed emitted after its live:stream scope closed`, at: i });
          }
        }
      }
    }
  }

  if (closedEventIndex !== -1 && channelClosedIndex === -1) {
    violations.push({ invariant: 'L8', detail: `stream sent closed message without closing the channel`, at: closedEventIndex });
  }
  if (activeSpeech > 0) {
    violations.push({ invariant: 'L8', detail: `session ended with ${activeSpeech} speech utterance(s) still held` });
  }

  let hasCompletedScope = false;
  for (const [scopeId, scope] of streamScopes) {
    if (scope.closedAt === -1) {
      violations.push({ invariant: 'L8', detail: `live:stream scope ${scopeId} was never closed`, at: scope.openedAt });
    } else {
      hasCompletedScope = true;
      if (scope.streamClosedCount === 0) {
        violations.push({ invariant: 'L8', detail: `live:stream scope ${scopeId} closed without emitting stream:closed`, at: scope.closedAt });
      }
    }
  }

  if (connected && hasCompletedScope && channelClosedIndex === -1) {
    violations.push({ invariant: 'L8', detail: `connected live:stream scope closed without channel:close` });
  }

  if (liveClosedIndex !== -1 && [...streamScopes.values()].every((s) => s.streamClosedCount === 0)) {
    violations.push({ invariant: 'L8', detail: `live:closed emitted without a stream:closed trace event` });
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

export const ALL_LIVE_INVARIANTS: readonly [string, (run: StreamRun) => PredicateResult][] = [
  ['L1', L1_utteranceEndsOnce],
  ['L2', L2_trackAnnouncedBeforeSamples],
  ['L3', L3_unbrokenSampleCountPerParticipant],
  ['L4', L4_nothingFollowsCancelledOrHushed],
  ['L5', L5_recordAndViewSayOneThing],
  ['L6', L6_viewTrackEndOnceAfterListeners],
  ['L7', L7_heardAdmittedAndRefusedRoots],
  ['L8', L8_closingOrder],
];
