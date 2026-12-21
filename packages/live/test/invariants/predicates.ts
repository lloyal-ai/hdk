/**
 * Pure lifecycle invariant predicates for `@lloyal-labs/live` (L1-L8).
 *
 * Each predicate consumes a traced single-stream `StreamRun` over one unified causal timeline
 * (`entries`), reading recorded trace, wire, stream, and harness marks directly.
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
type EndingType = 'spoken' | 'cancelled' | 'error';

/** Shape of `stream:sent.message` as written by `liveMessageForTrace` (`src/trace.ts`). */
type TracedSentMessage =
  | Exclude<LiveStreamEvent, { type: 'audio' }>
  | { type: 'audio'; track: string; startSample: number; samples: number };

/** Single typed accessor for `stream:sent` trace payloads, composed by L1, L4, L5, L6, and L7. */
function sentMessage(ev: StreamRun['traceEvents'][number]): TracedSentMessage | undefined {
  if (ev.type !== 'stream:sent') return undefined;
  const msg = (ev as { message?: unknown }).message;
  if (typeof msg !== 'object' || msg === null || typeof (msg as { type?: unknown }).type !== 'string') return undefined;
  return msg as TracedSentMessage;
}

interface RequestLedger {
  active: boolean;
  wireEnding?: EndingType;
  pendingReceivedSpeak: boolean;
  pendingRefusalSent: boolean;
  /** Outbound `stream:sent` endings/refusals waiting for their optional wire `stream` echo. */
  pendingEchoes: ('refusal' | EndingType)[];
}

/**
 * Chronological request-lifecycle analysis over the unified timeline (`entries`), reading
 * `stream:utterance` (`asked`, `refused`, `ended`) and `stream:sent` directly. Owned once and
 * composed by L1 (reporting violations) and L4 (skipping refusal `error` outbound sends).
 */
function analyzeRequests(entries: readonly StreamRun['entries'][number][]): {
  violations: Violation[];
  refusalSentIndices: ReadonlySet<number>;
} {
  const violations: Violation[] = [];
  const refusalSentIndices = new Set<number>();
  const ledgers = new Map<string, RequestLedger>();
  const ledgerOf = (requestId: string): RequestLedger => {
    let entry = ledgers.get(requestId);
    if (!entry) {
      entry = { active: false, pendingReceivedSpeak: false, pendingRefusalSent: false, pendingEchoes: [] };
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
          if (entry.pendingReceivedSpeak) {
            violations.push({ invariant: 'L1', detail: `speak ${msg.requestId} arrived before prior speak was asked or refused`, at: i });
          }
          entry.pendingReceivedSpeak = true;
        }
      } else if (ev.type === 'stream:utterance') {
        const u = ev as UtteranceTrace;
        const entry = ledgerOf(u.requestId);
        if (u.step === 'asked') {
          if (entry.active) {
            violations.push({ invariant: 'L1', detail: `utterance ${u.requestId} was asked again while still active`, at: i });
          } else {
            entry.active = true;
            entry.wireEnding = undefined;
            entry.pendingReceivedSpeak = false;
          }
        } else if (u.step === 'refused') {
          if (entry.pendingRefusalSent) {
            violations.push({ invariant: 'L1', detail: `refused speak ${u.requestId} arrived before prior refusal sent error`, at: i });
          }
          entry.pendingReceivedSpeak = false;
          entry.pendingRefusalSent = true;
        } else if (u.step === 'ended') {
          if (!entry.active) {
            violations.push({ invariant: 'L1', detail: `utterance ${u.requestId} emitted trace ended (${u.ending}) without an active asked instance`, at: i });
          } else {
            const expected: EndingType = u.ending === 'failed' ? 'error' : u.ending;
            if (entry.wireEnding !== expected) {
              violations.push({
                invariant: 'L1',
                detail: `utterance ${u.requestId} trace ended as ${u.ending} but outbound ending was ${entry.wireEnding ?? 'none'}`,
                at: i,
              });
            }
            entry.active = false;
            entry.wireEnding = undefined;
          }
        }
      } else {
        const msg = sentMessage(ev);
        if (!msg || (msg.type !== 'spoken' && msg.type !== 'cancelled' && msg.type !== 'error')) continue;
        const entry = ledgerOf(msg.requestId);
        if (msg.type === 'error' && entry.pendingRefusalSent) {
          entry.pendingRefusalSent = false;
          entry.pendingEchoes.push('refusal');
          refusalSentIndices.add(i);
        } else if (!entry.active) {
          violations.push({ invariant: 'L1', detail: `outbound ${msg.type} for ${msg.requestId} sent without an active utterance or traced refusal`, at: i });
        } else if (entry.wireEnding !== undefined) {
          violations.push({ invariant: 'L1', detail: `utterance ${msg.requestId} sent ${msg.type} after ${entry.wireEnding}`, at: i });
        } else {
          entry.wireEnding = msg.type;
          entry.pendingEchoes.push(msg.type);
        }
      }
    } else if (item.kind === 'stream') {
      const ev = item.event;
      if (ev.type !== 'spoken' && ev.type !== 'cancelled' && ev.type !== 'error') continue;
      const entry = ledgerOf(ev.requestId);
      const expected = ev.type === 'error' && entry.pendingEchoes[0] === 'refusal' ? 'refusal' : ev.type;
      const idx = entry.pendingEchoes.indexOf(expected);
      if (idx !== -1) {
        entry.pendingEchoes.splice(idx, 1);
      } else {
        violations.push({ invariant: 'L1', detail: `wire ${ev.type} for ${ev.requestId} had no preceding stream:sent`, at: i });
      }
    }
  }

  for (const [requestId, entry] of ledgers) {
    if (entry.active && entry.wireEnding !== undefined) {
      violations.push({ invariant: 'L1', detail: `utterance ${requestId} sent ${entry.wireEnding} without a trace ended event` });
    }
    if (entry.pendingReceivedSpeak) {
      violations.push({ invariant: 'L1', detail: `received speak ${requestId} was neither asked nor refused` });
    }
    if (entry.pendingRefusalSent) {
      violations.push({ invariant: 'L1', detail: `refused speak ${requestId} emitted no stream:sent error` });
    }
  }

  return { violations, refusalSentIndices };
}

/** Collect all engine-announced track names from `stream:sent` (works even after `view.leave()`). */
function engineTracksOf(run: StreamRun): Set<string> {
  const tracks = new Set<string>();
  for (const ev of run.traceEvents) {
    const msg = sentMessage(ev);
    if (msg?.type === 'track') tracks.add(msg.track);
  }
  return tracks;
}

/**
 * L1 Utterance-ends-once:
 * Every received `speak` is either `asked` or `refused`; every `refused` emits a `stream:sent`
 * `error` (plus optional immediate wire echo); every accepted `asked` emits at most one outbound
 * ending (`spoken`, `cancelled`, `error`) matching its trace `ended` event. Sequential `requestId`
 * reuse after `ended` is permitted.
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
      (fact.type === 'hearing' || fact.type === 'heard' || fact.type === 'end' || fact.type === 'spoken' || fact.type === 'hushed' || fact.type === 'played' || fact.type === 'frames') &&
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
 * - Every `spoken` event belongs to an active traced utterance, has `0 <= startSample <= endSample
 *   === cursor`, never overlaps the previous `spoken` range on that track, and starts at
 *   `firstAudioSent.startSample` (or reports an empty `[p, p)` range when no audio was sent).
 */
export function L3_unbrokenSampleCountPerParticipant(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const cursor = new Map<string, number>();
  const lastSpokenEnd = new Map<string, number>();
  const activeUtterances = new Map<string, { firstAudio: number | null }>();

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'trace') {
      if (item.event.type !== 'stream:utterance') continue;
      const u = item.event as UtteranceTrace;
      if (u.step === 'asked') {
        activeUtterances.set(u.requestId, { firstAudio: null });
      } else if (u.step === 'firstAudioSent') {
        const state = activeUtterances.get(u.requestId);
        if (state && state.firstAudio === null) state.firstAudio = u.startSample;
      } else if (u.step === 'ended') {
        activeUtterances.delete(u.requestId);
      }
      continue;
    }
    if (item.kind !== 'stream') continue;
    const ev = item.event;
    if (ev.type === 'audio') {
      const expected = cursor.get(ev.track) ?? 0;
      if (ev.startSample !== expected) {
        violations.push({ invariant: 'L3', detail: `audio on "${ev.track}" started at ${ev.startSample}, expected ${expected}`, at: i });
      }
      cursor.set(ev.track, ev.startSample + ev.pcm.length);
    } else if (ev.type === 'spoken') {
      const current = cursor.get(ev.track) ?? 0;
      const prevEnd = lastSpokenEnd.get(ev.track) ?? 0;
      const traced = activeUtterances.get(ev.requestId);

      if (ev.startSample < 0 || ev.endSample < ev.startSample) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" has invalid range [${ev.startSample}, ${ev.endSample})`, at: i });
      } else if (ev.endSample !== current) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" ended at ${ev.endSample}, but track cursor is ${current}`, at: i });
      } else if (ev.startSample < prevEnd) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" [${ev.startSample}, ${ev.endSample}) overlaps previous end ${prevEnd}`, at: i });
      } else if (traced === undefined) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" for ${ev.requestId} had no active traced utterance`, at: i });
      } else if (traced.firstAudio !== null && ev.startSample !== traced.firstAudio) {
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
      lastSpokenEnd.set(ev.track, ev.endSample);
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

interface UtteranceSlot {
  readonly requestId: string;
  readonly participant: string;
  readonly text: string;
  started: boolean;
  finishedOnWire: boolean;
}

interface HushSnapshot {
  readonly pending: Set<string>;
  hushedSeen: boolean;
}

/**
 * L4 Nothing-follows-cancelled-or-hushed:
 * Walks the unified causal timeline (`entries`) once:
 * - Unreleased speech acquisitions for `text` (`heldByText`) never exceed unfinished queue heads
 *   with that text at `speech:start`, outbound endings (`spoken`/`cancelled`/`error`), or `ended`,
 *   and `speech:release` never underflows without a matching `speech:start`.
 * - Each `speech:start` grants one start credit (`startsAvailableByText`) claimed on an utterance's
 *   first audio or its `spoken`/`error` completion, so a single acquisition cannot authorize audio
 *   or completion for two concurrent same-text participants.
 * - Each `stream:hush` (`asked`) records its own pending snapshot so overlapping hushes on one
 *   participant do not overwrite each other; every `hushed` requires a ready snapshot.
 * - No `audio` is sent without an active queue head, after the head finished on the wire, or before
 *   speech started for that head; no `firstAudioSent` follows a cancelled utterance.
 */
export function L4_nothingFollowsCancelledOrHushed(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const { refusalSentIndices } = analyzeRequests(run.entries);

  const queues = new Map<string, UtteranceSlot[]>();
  const activeById = new Map<string, UtteranceSlot>();
  const cancelledWithoutReuse = new Set<string>();
  const hushesByParticipant = new Map<string, HushSnapshot[]>();
  const heldByText = new Map<string, number>();
  const startsAvailableByText = new Map<string, number>();

  const queueOf = (participant: string): UtteranceSlot[] => {
    let q = queues.get(participant);
    if (!q) {
      q = [];
      queues.set(participant, q);
    }
    return q;
  };

  const unfinishedHeads = (text: string): UtteranceSlot[] => {
    const out: UtteranceSlot[] = [];
    for (const q of queues.values()) {
      const head = q[0];
      if (head && head.text === text && !head.finishedOnWire) out.push(head);
    }
    return out;
  };

  const unstartedUnfinishedHeads = (text: string): UtteranceSlot[] =>
    unfinishedHeads(text).filter((h) => !h.started);

  const checkHeldBound = (text: string, context: string, at: number): void => {
    const held = heldByText.get(text) ?? 0;
    const heads = unfinishedHeads(text).length;
    if (held > heads) {
      violations.push({ invariant: 'L4', detail: `${context}: "${text}" still has ${held} unreleased speech acquisition(s) for ${heads} unfinished queue head(s)`, at });
    }
  };

  const claimStart = (slot: UtteranceSlot): boolean => {
    if (slot.started) return true;
    const avail = startsAvailableByText.get(slot.text) ?? 0;
    if (avail === 0) return false;
    startsAvailableByText.set(slot.text, avail - 1);
    slot.started = true;
    return true;
  };

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;

    if (item.kind === 'mark') {
      if (item.mark.mark === 'speech:start') {
        const text = item.mark.text;
        const held = (heldByText.get(text) ?? 0) + 1;
        heldByText.set(text, held);
        const avail = (startsAvailableByText.get(text) ?? 0) + 1;
        startsAvailableByText.set(text, avail);
        const heads = unfinishedHeads(text).length;
        const unstarted = unstartedUnfinishedHeads(text).length;
        if (held > heads || avail > unstarted) {
          violations.push({ invariant: 'L4', detail: `speech "${text}" started without an eligible unstarted queue head`, at: i });
        }
      } else if (item.mark.mark === 'speech:release') {
        const text = item.mark.text;
        const prev = heldByText.get(text) ?? 0;
        if (prev === 0) {
          violations.push({ invariant: 'L4', detail: `speech:release for "${text}" occurred without an open speech:start`, at: i });
        } else {
          heldByText.set(text, prev - 1);
        }
      }
      continue;
    }

    if (item.kind === 'trace') {
      const ev = item.event;
      const sent = sentMessage(ev);
      if (sent) {
        if (sent.type === 'spoken' || sent.type === 'cancelled' || sent.type === 'error') {
          if (sent.type === 'error' && refusalSentIndices.has(i)) continue;
          const slot = activeById.get(sent.requestId);
          if (slot) {
            slot.finishedOnWire = true;
            checkHeldBound(slot.text, `outbound ${sent.type} for ${sent.requestId}`, i);
            if (sent.type === 'spoken' || sent.type === 'error') {
              if (!claimStart(slot)) {
                violations.push({ invariant: 'L4', detail: `outbound ${sent.type} for ${sent.requestId} ("${slot.text}") completed without a speech:start`, at: i });
              }
            } else if (!slot.started) {
              const avail = startsAvailableByText.get(slot.text) ?? 0;
              const remaining = unstartedUnfinishedHeads(slot.text).length;
              if (avail > remaining) startsAvailableByText.set(slot.text, remaining);
            }
          }
        } else if (sent.type === 'hushed') {
          const hushes = hushesByParticipant.get(sent.track) ?? [];
          const ready = hushes.find((h) => !h.hushedSeen && h.pending.size === 0);
          if (!ready) {
            const remaining = hushes.length > 0
              ? `before any hush snapshot's utterances ended (pending: ${hushes.map((h) => `[${[...h.pending].join(', ')}]`).join(', ')})`
              : 'without a matching stream:hush asked';
            violations.push({ invariant: 'L4', detail: `hushed sent on "${sent.track}" ${remaining}`, at: i });
          } else {
            ready.hushedSeen = true;
          }
        } else if (sent.type === 'audio') {
          const head = queueOf(sent.track)[0];
          if (!head) {
            violations.push({ invariant: 'L4', detail: `audio on "${sent.track}" sent with no active utterance`, at: i });
          } else if (head.finishedOnWire) {
            violations.push({ invariant: 'L4', detail: `audio on "${sent.track}" sent after ${head.requestId} finished on the wire`, at: i });
          } else if (!claimStart(head)) {
            violations.push({ invariant: 'L4', detail: `audio on "${sent.track}" sent before queued utterance ${head.requestId} ("${head.text}") started speech`, at: i });
          }
        }
      } else if (ev.type === 'stream:utterance') {
        const u = ev as UtteranceTrace;
        if (u.step === 'asked') {
          const slot: UtteranceSlot = {
            requestId: u.requestId,
            participant: u.participant,
            text: u.text,
            started: false,
            finishedOnWire: false,
          };
          queueOf(u.participant).push(slot);
          activeById.set(u.requestId, slot);
          cancelledWithoutReuse.delete(u.requestId);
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
          for (const hush of hushesByParticipant.get(u.participant) ?? []) {
            hush.pending.delete(u.requestId);
          }
        }
      } else if (ev.type === 'stream:hush') {
        const h = ev as HushTrace;
        if (h.step === 'asked') {
          const list = hushesByParticipant.get(h.participant) ?? [];
          list.push({
            pending: new Set(queueOf(h.participant).map((s) => s.requestId)),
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
 * - On `streamEvents` (view wire), every engine-sent `Said` event (`track`, `end`, `hearing`,
 *   `heard`, `spoken`, `hushed`) emitted before `view:leave` must appear in exact length, order,
 *   and payload (no missing wire suffix on normal close).
 * - On `facts` (harness record), engine-sent `Said` facts match `stream:sent` in exact order and
 *   payload (exact length when unclosed, and an exact prefix of `stream:sent` when stream close
 *   halts `join`'s async `each(stream.facts)` reader mid-turn).
 */
export function L5_recordAndViewSayOneThing(run: StreamRun): PredicateResult {
  const engineTrackNames = engineTracksOf(run);
  const viewTrackNames = new Set<string>();
  for (const ev of run.traceEvents) {
    if (ev.type !== 'stream:received') continue;
    const rec = ev as ReceivedTrace;
    const msg = rec.message as { type?: string; track?: string } | undefined;
    if (rec.valid && msg?.type === 'track' && typeof msg.track === 'string' && !engineTrackNames.has(msg.track)) {
      viewTrackNames.add(msg.track);
    }
  }

  const fromEngine: TracedSentMessage[] = [];
  let expectedWireCount = 0;
  let viewLeft = false;
  for (const item of run.entries) {
    if (item.kind === 'mark' && item.mark.mark === 'view:leave') {
      viewLeft = true;
    } else if (item.kind === 'trace') {
      const msg = sentMessage(item.event);
      if (msg && isIn(SAID_TYPES, msg.type)) {
        fromEngine.push(msg);
        if (!viewLeft) expectedWireCount += 1;
      }
    }
  }
  const fromWire = run.streamEvents.filter((ev) => isIn(SAID_TYPES, ev.type));
  const fromRecord = run.facts.filter((fact) => {
    if (!isIn(SAID_TYPES, fact.type)) return false;
    if (fact.type === 'track' && viewTrackNames.has((fact as LiveTrack).track)) return false;
    return true;
  });

  if (fromWire.length !== expectedWireCount) {
    return fail('L5', `streamEvents has ${fromWire.length} Said event(s) but stream:sent emitted ${expectedWireCount} before view:leave`);
  }
  for (let i = 0; i < fromWire.length; i++) {
    const a = JSON.stringify(fromEngine[i]);
    const b = JSON.stringify(fromWire[i]);
    if (a !== b) {
      return fail('L5', `streamEvents Said entry #${i} diverged: stream:sent=${a} vs streamEvents=${b}`, i);
    }
  }

  const closed = run.traceEvents.some((ev) => ev.type === 'stream:closed');
  if (fromRecord.length > fromEngine.length) {
    return fail('L5', `facts has ${fromRecord.length} Said event(s) but stream:sent only emitted ${fromEngine.length}`);
  }
  if (!closed && fromRecord.length !== fromEngine.length) {
    return fail('L5', `facts has ${fromRecord.length} Said event(s) while stream:sent has ${fromEngine.length}`);
  }
  for (let i = 0; i < fromRecord.length; i++) {
    const a = JSON.stringify(fromEngine[i]);
    const b = JSON.stringify(fromRecord[i]);
    if (a !== b) {
      return fail('L5', `facts Said entry #${i} diverged: stream:sent=${a} vs facts=${b}`, i);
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
  const engineTracks = engineTracksOf(run);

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
      } else if ((ev.type === 'hearing' || ev.type === 'heard' || ev.type === 'frames') && ev.track !== undefined && ended.has(ev.track)) {
        violations.push({ invariant: 'L6', detail: `${label}: ${ev.type} on "${ev.track}" appeared after end`, at: i });
      }
    }
  };

  checkSeries('streamEvents', run.streamEvents as readonly { type: string; track?: string }[]);
  checkSeries('facts', run.facts as readonly { type: string; track?: string }[]);

  const endedOnTimeline = new Set<string>();
  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'trace') {
      const sent = sentMessage(item.event);
      if (sent?.type === 'end') {
        endedOnTimeline.add(sent.track);
      } else if (item.event.type === 'stream:reading' || item.event.type === 'stream:weighed') {
        const track = (item.event as { track: string }).track;
        if (endedOnTimeline.has(track)) {
          violations.push({ invariant: 'L6', detail: `listener trace ${item.event.type} on "${track}" appeared after end`, at: i });
        }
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
 * - For every attachment-bearing typed `write` on an open view track, a typed `heard` on that track
 *   must arrive in order before the next received command or run end, accounting for every unique
 *   root sent on `write.attachments` in `attachments` or `refused` (none silently dropped).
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
    if (fact.type === 'frames') {
      for (const root of [...fact.roots, fact.detail]) {
        if (!run.admissibleDigests.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `frames ${fact.track} admitted inadmissible root ${root.digest}`, at: i });
        }
      }
    }
  });

  // `fromView()` handles commands one at a time, so at most one write is pending at any instant.
  const viewTracks = new Map<string, 'open' | 'ended'>();
  let pendingWrite: { track: string; text: string; expectedDigests: string[] } | null = null;
  const checkedHeardIds = new Set<string>();
  const engineTracks = engineTracksOf(run);

  const checkWriteHeard = (heard: Extract<LiveFact, { type: 'heard' }>, at: number): void => {
    if (heard.startSample !== heard.endSample || checkedHeardIds.has(heard.id)) return;
    checkedHeardIds.add(heard.id);
    if (!pendingWrite || pendingWrite.track !== heard.track || pendingWrite.text !== heard.text) return;
    const write = pendingWrite;
    pendingWrite = null;
    const accounted = new Set([
      ...(heard.attachments ?? []).map((r) => r.digest),
      ...(heard.refused ?? []).map((r) => r.digest),
    ]);
    for (const digest of write.expectedDigests) {
      if (!accounted.has(digest)) {
        violations.push({ invariant: 'L7', detail: `heard ${heard.id} silently dropped write root ${digest}`, at });
      }
    }
  };

  const flushPendingWrite = (reason: string, at?: number): void => {
    if (!pendingWrite) return;
    const { track, expectedDigests } = pendingWrite;
    pendingWrite = null;
    if (expectedDigests.length > 0) {
      violations.push({
        invariant: 'L7',
        detail: `write on "${track}" with ${expectedDigests.length} root(s) had no matching heard ${reason}`,
        ...(at !== undefined ? { at } : {}),
      });
    }
  };

  for (let i = 0; i < run.entries.length; i++) {
    const item = run.entries[i]!;
    if (item.kind === 'trace' && item.event.type === 'stream:received') {
      flushPendingWrite('before next received message', i);
      const rec = item.event as ReceivedTrace;
      if (!rec.valid || typeof rec.message !== 'object' || rec.message === null) continue;
      const msg = rec.message as { type?: string; track?: string; text?: string; attachments?: Descriptor[] };
      if (msg.type === 'track' && typeof msg.track === 'string' && !engineTracks.has(msg.track)) {
        if (!viewTracks.has(msg.track)) viewTracks.set(msg.track, 'open');
      } else if (msg.type === 'end' && typeof msg.track === 'string') {
        if (viewTracks.get(msg.track) === 'open') viewTracks.set(msg.track, 'ended');
      } else if (msg.type === 'write' && typeof msg.track === 'string' && viewTracks.get(msg.track) === 'open') {
        pendingWrite = {
          track: msg.track,
          text: msg.text ?? '',
          expectedDigests: [...new Set((msg.attachments ?? []).map((r) => r.digest))],
        };
      }
    } else if (item.kind === 'trace') {
      const sent = sentMessage(item.event);
      if (sent?.type === 'heard') {
        checkHeard('stream:sent', sent, i);
        checkWriteHeard(sent, i);
      }
    } else if (item.kind === 'stream' && item.event.type === 'heard') {
      checkWriteHeard(item.event, i);
    }
  }

  flushPendingWrite('before the run ended');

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
      } else if (ev.type.startsWith('stream:') && ev.parentTraceId !== null) {
        const scope = streamScopes.get(ev.parentTraceId);
        if (scope && scope.closedAt !== -1 && i > scope.closedAt) {
          violations.push({ invariant: 'L8', detail: `${ev.type} emitted after its live:stream scope closed`, at: i });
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
