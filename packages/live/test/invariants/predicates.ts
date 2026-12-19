/**
 * Pure lifecycle invariant predicates for `@lloyal-labs/live` (L1-L8).
 *
 * Each predicate consumes a single-stream `StreamRun` with structured observations (never parsed display
 * strings or copied production wording) and returns `{ ok, violations }`.
 */
import type { LiveStreamEvent, LiveTrack } from '@lloyal-labs/binding';
import type { LiveFact } from '../../src/stream';
import { isHarnessMark } from '../harness';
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

const SAID_TYPES = new Set(['track', 'end', 'hearing', 'heard', 'spoken', 'hushed']);

type UtteranceTrace = Extract<StreamRun['traceEvents'][number], { type: 'stream:utterance' }>;
type HushTrace = Extract<StreamRun['traceEvents'][number], { type: 'stream:hush' }>;
type ReceivedTrace = Extract<StreamRun['traceEvents'][number], { type: 'stream:received' }>;

/**
 * L1 Utterance-ends-once:
 * - Every accepted utterance (`stream:utterance` step `asked`) emits at most one trace `ended`.
 * - Each `requestId` emits at most one `spoken` or `cancelled` wire event, matching its trace `ended`.
 * - An extra wire `error` alongside a `spoken`/`cancelled` ending is valid only when multiple `speak`
 *   commands arrived for that `requestId` (structural refusal of a duplicate request, with no second `asked`).
 */
export function L1_utteranceEndsOnce(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const askedCount = new Map<string, number>();
  const receivedSpeakCount = new Map<string, number>();
  const traceEndings = new Map<string, ('spoken' | 'cancelled' | 'failed')[]>();

  for (let i = 0; i < run.traceEvents.length; i++) {
    const ev = run.traceEvents[i]!;
    if (ev.type === 'stream:received') {
      const rec = ev as ReceivedTrace;
      const msg = rec.message as { type?: string; requestId?: string } | undefined;
      if (rec.valid && msg?.type === 'speak' && typeof msg.requestId === 'string') {
        receivedSpeakCount.set(msg.requestId, (receivedSpeakCount.get(msg.requestId) ?? 0) + 1);
      }
    } else if (ev.type === 'stream:utterance') {
      const u = ev as UtteranceTrace;
      if (u.step === 'asked') {
        askedCount.set(u.requestId, (askedCount.get(u.requestId) ?? 0) + 1);
      } else if (u.step === 'ended') {
        const list = traceEndings.get(u.requestId) ?? [];
        list.push(u.ending);
        traceEndings.set(u.requestId, list);
        if (list.length > 1) {
          violations.push({ invariant: 'L1', detail: `utterance ${u.requestId} ended ${list.length} times in trace (${list.join(', ')})`, at: i });
        }
      }
    }
  }

  const wireSpokenOrCancelled = new Map<string, ('spoken' | 'cancelled')[]>();
  const wireErrors = new Map<string, number>();

  for (let i = 0; i < run.streamEvents.length; i++) {
    const ev = run.streamEvents[i]!;
    if (ev.type === 'spoken' || ev.type === 'cancelled') {
      const list = wireSpokenOrCancelled.get(ev.requestId) ?? [];
      list.push(ev.type);
      wireSpokenOrCancelled.set(ev.requestId, list);
      if (list.length > 1) {
        violations.push({ invariant: 'L1', detail: `requestId ${ev.requestId} emitted ${list.length} wire endings (${list.join(', ')})`, at: i });
      }
      if (!askedCount.has(ev.requestId)) {
        violations.push({ invariant: 'L1', detail: `wire ${ev.type} for requestId ${ev.requestId} was never asked`, at: i });
      }
    } else if (ev.type === 'error') {
      wireErrors.set(ev.requestId, (wireErrors.get(ev.requestId) ?? 0) + 1);
    }
  }

  for (const [requestId, endings] of traceEndings) {
    const ending = endings[0]!;
    const sc = wireSpokenOrCancelled.get(requestId) ?? [];
    const errors = wireErrors.get(requestId) ?? 0;
    const duplicateRefusalsAllowed = Math.max(0, (receivedSpeakCount.get(requestId) ?? 0) - (askedCount.get(requestId) ?? 0));

    if (ending === 'failed') {
      if (sc.length > 0) {
        violations.push({ invariant: 'L1', detail: `utterance ${requestId} failed in trace but also emitted wire ${sc.join(', ')}` });
      }
      if (errors < 1) {
        violations.push({ invariant: 'L1', detail: `utterance ${requestId} failed in trace without a wire error event` });
      }
      if (errors > 1 + duplicateRefusalsAllowed) {
        violations.push({ invariant: 'L1', detail: `utterance ${requestId} emitted ${errors} wire errors (expected at most ${1 + duplicateRefusalsAllowed})` });
      }
    } else {
      if (sc[0] !== ending) {
        violations.push({ invariant: 'L1', detail: `utterance ${requestId} trace ended as ${ending} but wire had ${sc[0] ?? 'none'}` });
      }
      if (errors > duplicateRefusalsAllowed) {
        violations.push({ invariant: 'L1', detail: `utterance ${requestId} ended as ${ending} but also emitted ${errors} unrefused wire error(s)` });
      }
    }
  }

  for (const [requestId, sc] of wireSpokenOrCancelled) {
    if (askedCount.has(requestId) && !traceEndings.has(requestId)) {
      violations.push({ invariant: 'L1', detail: `utterance ${requestId} emitted wire ${sc[0]} without a trace ended event` });
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L2 Track-announced-before-samples:
 * - On `streamEvents`, every app-spoken `audio` or `spoken` on `track` is preceded by a single
 *   `{ type: 'track', track }` event.
 * - On `facts`, every `hearing`, `heard`, `end`, or `spoken` on a track is preceded by `{ type: 'track', track }`.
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
    } else if ((ev.type === 'audio' || ev.type === 'spoken') && !announcedOnWire.has(ev.track)) {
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
    } else if ((fact.type === 'hearing' || fact.type === 'heard' || fact.type === 'end' || fact.type === 'spoken') && !announcedOnFacts.has(fact.track)) {
      violations.push({ invariant: 'L2', detail: `fact ${fact.type} on "${fact.track}" preceded its track fact`, at: i });
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L3 Unbroken-sample-count-per-participant:
 * - Each app-spoken track advances contiguously from sample 0 (`audio.startSample === cursor`,
 *   then `cursor += audio.pcm.length`).
 * - Every `spoken` event on `track` has `0 <= startSample <= endSample === cursor` at emission
 *   and never overlaps the previous `spoken` range on that track.
 */
export function L3_unbrokenSampleCountPerParticipant(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];
  const cursor = new Map<string, number>();
  const lastSpokenEnd = new Map<string, number>();

  for (let i = 0; i < run.streamEvents.length; i++) {
    const ev = run.streamEvents[i]!;
    if (ev.type === 'audio') {
      const expected = cursor.get(ev.track) ?? 0;
      if (ev.startSample !== expected) {
        violations.push({ invariant: 'L3', detail: `audio on "${ev.track}" started at ${ev.startSample}, expected ${expected}`, at: i });
      }
      cursor.set(ev.track, ev.startSample + ev.pcm.length);
    } else if (ev.type === 'spoken') {
      const current = cursor.get(ev.track) ?? 0;
      const prevEnd = lastSpokenEnd.get(ev.track) ?? 0;
      if (ev.startSample < 0 || ev.endSample < ev.startSample) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" has invalid range [${ev.startSample}, ${ev.endSample})`, at: i });
      } else if (ev.endSample !== current) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" ended at ${ev.endSample}, but track cursor is ${current}`, at: i });
      } else if (ev.startSample < prevEnd) {
        violations.push({ invariant: 'L3', detail: `spoken on "${ev.track}" [${ev.startSample}, ${ev.endSample}) overlaps previous end ${prevEnd}`, at: i });
      }
      lastSpokenEnd.set(ev.track, ev.endSample);
    }
  }

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L4 Nothing-follows-cancelled-or-hushed:
 * - For every cancelled utterance: no `firstAudioSent` or wire `spoken`/`error` follows `cancelled`;
 *   if no subsequent utterance is queued on that track, no wire `audio` follows `cancelled`;
 *   and if the speech service started that utterance, its `speech:release` mark precedes `cancelled`.
 * - For every `stream:hush` (`step: 'asked'`): every pre-hush utterance of that participant ends
 *   before `{ type: 'hushed', track: participant }` and `stream:hush` `done`, and no wire `audio`
 *   for that track appears after `hushed` until a new post-hush utterance is asked.
 */
export function L4_nothingFollowsCancelledOrHushed(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];

  const askedText = new Map<string, string>();
  const askedParticipant = new Map<string, string>();
  const cancelledAt = new Map<string, number>();
  const unendedByParticipant = new Map<string, Set<string>>();
  const activeHush = new Map<string, { pending: Set<string>; hushedSeen: boolean }>();
  // Tracks where a `hushed` or terminal `cancelled` left zero queued utterances: no `audio` may appear until a new `asked`.
  const silentTracks = new Set<string>();

  for (let i = 0; i < run.traceEvents.length; i++) {
    const ev = run.traceEvents[i]!;
    if (ev.type === 'stream:utterance') {
      const u = ev as UtteranceTrace;
      if (u.step === 'asked') {
        askedText.set(u.requestId, u.text);
        askedParticipant.set(u.requestId, u.participant);
        silentTracks.delete(u.participant);
        const set = unendedByParticipant.get(u.participant) ?? new Set<string>();
        set.add(u.requestId);
        unendedByParticipant.set(u.participant, set);
      } else if (u.step === 'firstAudioSent') {
        if (cancelledAt.has(u.requestId)) {
          violations.push({ invariant: 'L4', detail: `firstAudioSent for cancelled utterance ${u.requestId} appeared after cancel ending`, at: i });
        }
      } else if (u.step === 'ended') {
        if (u.ending === 'cancelled') cancelledAt.set(u.requestId, i);
        const remaining = unendedByParticipant.get(u.participant);
        remaining?.delete(u.requestId);
        if (u.ending === 'cancelled' && (remaining?.size ?? 0) === 0) {
          silentTracks.add(u.participant);
        }
        const hush = activeHush.get(u.participant);
        if (hush?.pending.has(u.requestId)) {
          if (hush.hushedSeen) {
            violations.push({ invariant: 'L4', detail: `pre-hush utterance ${u.requestId} on "${u.participant}" ended after hushed was sent`, at: i });
          }
          hush.pending.delete(u.requestId);
        }
      }
    } else if (ev.type === 'stream:hush') {
      const h = ev as HushTrace;
      if (h.step === 'asked') {
        const pending = new Set(unendedByParticipant.get(h.participant) ?? []);
        activeHush.set(h.participant, { pending, hushedSeen: false });
      } else if (h.step === 'done') {
        const hush = activeHush.get(h.participant);
        if (hush) {
          if (hush.pending.size > 0) {
            violations.push({ invariant: 'L4', detail: `hush done on "${h.participant}" while pre-hush utterances remained unended: ${[...hush.pending].join(', ')}`, at: i });
          }
          if (!hush.hushedSeen) {
            violations.push({ invariant: 'L4', detail: `hush done on "${h.participant}" without sending hushed`, at: i });
          }
          activeHush.delete(h.participant);
        }
      }
    } else if (ev.type === 'stream:sent') {
      const msg = (ev as { message?: { type?: string; track?: string; requestId?: string } }).message;
      if (msg?.type === 'hushed' && typeof msg.track === 'string') {
        const hush = activeHush.get(msg.track);
        if (hush) {
          if (hush.pending.size > 0) {
            violations.push({ invariant: 'L4', detail: `hushed sent on "${msg.track}" before pre-hush utterances ended: ${[...hush.pending].join(', ')}`, at: i });
          }
          hush.hushedSeen = true;
        }
        if ((unendedByParticipant.get(msg.track)?.size ?? 0) === 0) {
          silentTracks.add(msg.track);
        }
      } else if (msg?.type === 'cancelled' && typeof msg.requestId === 'string') {
        const participant = askedParticipant.get(msg.requestId);
        if (participant !== undefined) {
          const others = [...(unendedByParticipant.get(participant) ?? [])].filter((id) => id !== msg.requestId);
          if (others.length === 0) silentTracks.add(participant);
        }
      } else if (msg?.type === 'audio' && typeof msg.track === 'string' && silentTracks.has(msg.track)) {
        violations.push({ invariant: 'L4', detail: `wire audio on "${msg.track}" followed cancelled/hushed with no new utterance asked`, at: i });
      }
    }
  }

  // Structured observation ordering: `speech:release` precedes `cancelled`, and nothing follows `cancelled` on wire.
  const cancelledOnWire = new Set<string>();
  const openStarts = new Map<string, number>();

  for (let i = 0; i < run.observations.length; i++) {
    const entry = run.observations[i]!;
    if (isHarnessMark(entry)) {
      if (entry.mark === 'speech:start') openStarts.set(entry.text, (openStarts.get(entry.text) ?? 0) + 1);
      else if (entry.mark === 'speech:release') openStarts.set(entry.text, Math.max(0, (openStarts.get(entry.text) ?? 0) - 1));
      continue;
    }
    const ev = entry as LiveStreamEvent;
    if (ev.type === 'cancelled') {
      cancelledOnWire.add(ev.requestId);
      const text = askedText.get(ev.requestId);
      if (text !== undefined && (openStarts.get(text) ?? 0) > 0) {
        const participant = askedParticipant.get(ev.requestId);
        const sameTextOther = [...askedText.entries()].some(
          ([id, t]) => id !== ev.requestId && t === text && askedParticipant.get(id) !== participant,
        );
        if (!sameTextOther) {
          violations.push({ invariant: 'L4', detail: `cancelled sent for ${ev.requestId} ("${text}") while speech service still held it`, at: i });
        }
      }
    } else if ((ev.type === 'spoken' || ev.type === 'error') && cancelledOnWire.has(ev.requestId)) {
      violations.push({ invariant: 'L4', detail: `wire ${ev.type} followed cancelled for ${ev.requestId}`, at: i });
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
  const viewTrackNames = new Set<string>();
  const engineTrackNames = new Set<string>();
  for (const ev of run.traceEvents) {
    if (ev.type === 'stream:sent') {
      const msg = (ev as { message?: { type?: string; track?: string } }).message;
      if (msg?.type === 'track' && typeof msg.track === 'string') engineTrackNames.add(msg.track);
    } else if (ev.type === 'stream:received') {
      const rec = ev as ReceivedTrace;
      const msg = rec.message as { type?: string; track?: string } | undefined;
      if (rec.valid && msg?.type === 'track' && typeof msg.track === 'string' && !engineTrackNames.has(msg.track)) {
        viewTrackNames.add(msg.track);
      }
    }
  }

  const fromWire = run.streamEvents.filter((ev) => SAID_TYPES.has(ev.type));
  const fromRecord = run.facts.filter((fact) => {
    if (!SAID_TYPES.has(fact.type)) return false;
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
 * - For every track, `{ type: 'end', track }` appears at most once on `streamEvents` and on `facts`.
 * - No `hearing` or `heard` on that track ever appears after `{ type: 'end', track }`.
 */
export function L6_viewTrackEndOnceAfterListeners(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];

  const checkSeries = (label: string, events: readonly { type: string; track?: string }[]): void => {
    const ended = new Set<string>();
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.type === 'end' && ev.track !== undefined) {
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

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L7 Heard-admitted-and-refused-roots:
 * - Every `heard` event carries only store-held digests in `attachments` and only non-held digests in `refused`.
 * - Neither list contains duplicates, the two lists are disjoint, and empty lists are omitted.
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
        if (!run.heldDigests.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} admitted unheld root ${root.digest}`, at });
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
        if (run.heldDigests.has(root.digest)) {
          violations.push({ invariant: 'L7', detail: `${label}: heard ${ev.id} refused held root ${root.digest}`, at });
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

  return violations.length === 0 ? ok() : { ok: false, violations };
}

/**
 * L8 Closing-order:
 * - Every started speech utterance emits `speech:release` before `channel:close` and before `live:closed`.
 * - Any `{ type: 'closed' }` message precedes `channel:close`.
 * - When a stream connected, `channel:close` precedes `live:closed` on the wire.
 * - For each opened stream that closed, `stream:closed` is emitted once inside its `live:stream` trace scope.
 */
export function L8_closingOrder(run: StreamRun): PredicateResult {
  const violations: Violation[] = [];

  const connected = run.traceEvents.some((e) => e.type === 'stream:connected');
  let activeSpeech = 0;
  let channelClosedIndex = -1;
  let closedEventIndex = -1;
  let liveClosedIndex = -1;

  for (let i = 0; i < run.observations.length; i++) {
    const entry = run.observations[i]!;
    if (isHarnessMark(entry)) {
      if (entry.mark === 'speech:start') activeSpeech += 1;
      else if (entry.mark === 'speech:release') activeSpeech = Math.max(0, activeSpeech - 1);
      else if (entry.mark === 'channel:close') {
        if (channelClosedIndex === -1) channelClosedIndex = i;
        if (activeSpeech > 0) {
          violations.push({ invariant: 'L8', detail: `channel closed while ${activeSpeech} speech utterance(s) were still held by the engine`, at: i });
        }
      }
      continue;
    }
    if (entry.type === 'closed') {
      closedEventIndex = i;
      if (channelClosedIndex !== -1 && i > channelClosedIndex) {
        violations.push({ invariant: 'L8', detail: `stream closed event arrived after channel close`, at: i });
      }
    } else if (entry.type === 'live:closed') {
      liveClosedIndex = i;
      if (activeSpeech > 0) {
        violations.push({ invariant: 'L8', detail: `live:closed sent while ${activeSpeech} speech utterance(s) were still held`, at: i });
      }
      if (connected && channelClosedIndex === -1) {
        violations.push({ invariant: 'L8', detail: `live:closed sent on a connected stream before channel closed`, at: i });
      } else if (channelClosedIndex !== -1 && i < channelClosedIndex) {
        violations.push({ invariant: 'L8', detail: `live:closed (index ${i}) preceded channel close (index ${channelClosedIndex})`, at: i });
      }
    }
  }

  if (closedEventIndex !== -1 && channelClosedIndex === -1) {
    violations.push({ invariant: 'L8', detail: `stream sent closed message without closing the channel`, at: closedEventIndex });
  }
  if (activeSpeech > 0) {
    violations.push({ invariant: 'L8', detail: `session ended with ${activeSpeech} speech utterance(s) still held` });
  }

  const streamScopes = new Map<number, { openedAt: number; closedAt: number; streamClosedCount: number }>();
  for (let i = 0; i < run.traceEvents.length; i++) {
    const ev = run.traceEvents[i]!;
    if (ev.type === 'scope:open' && ev.name === 'live:stream') {
      streamScopes.set(ev.traceId, { openedAt: i, closedAt: -1, streamClosedCount: 0 });
    } else if (ev.type === 'scope:close' && ev.parentTraceId !== null && streamScopes.has(ev.parentTraceId)) {
      streamScopes.get(ev.parentTraceId)!.closedAt = i;
    } else if (ev.type === 'stream:closed') {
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
