/**
 * Single-stream recording harness for live stream invariant tests.
 *
 * Composes `../harness` (`session`, `CapturingTrace`, typed `HarnessMark`s, and fakes), owns the single
 * stream's `open` + `hand` so concurrent streams are never conflated, and captures every structured
 * observation, wire event, stream event, harness `LiveFact`, and trace event on one `StreamRun`.
 */
import { expect } from 'vitest';
import { createQueue, each, spawn, suspend } from 'effection';
import type { Operation } from 'effection';
import type { LiveCommand, LiveEvent, LiveStreamEvent } from '@lloyal-labs/binding';
import type { TraceEvent } from '@lloyal-labs/lloyal-agents';
import type { AttachmentStore } from '@lloyal-labs/media';
import type { CommandGroup, Transcriber, Trunk, TurnDetector } from '@lloyal-labs/rig';
import type { LiveCommandsOptions } from '../../src/commands';
import type { LiveFact, LiveStream } from '../../src/stream';
import { CapturingTrace, isHarnessMark, session } from '../harness';
import type { HarnessMark, Plan, Session } from '../harness';
import { ALL_LIVE_INVARIANTS, formatResult } from './predicates';

export type { HarnessMark, Plan } from '../harness';
export { fakeTurns, has, isHarnessMark, listeningTranscriber, quiet, shown, spoken } from '../harness';

/** One structured entry on the single-stream observation timeline. */
export type StreamObservation = HarnessMark | LiveEvent | LiveStreamEvent;

/** Handle passed to `drive` for the one stream opened by `runStream`. */
export interface StreamDriver {
  readonly stream: string;
  readonly view: ReturnType<Session['hand']>;
  readonly group: CommandGroup<LiveCommand>;
  readonly until: Session['until'];
  /** Close the stream on the command wire (`live:close`). */
  closeWire(): Operation<void>;
}

export interface StreamRunSpec {
  speech?: Plan | Record<string, Plan> | false;
  transcription?: Transcriber;
  turns?: TurnDetector;
  vision?: Trunk;
  attachments?: AttachmentStore;
  /** Digests known to be valid and held in `attachments`, for L7 checking. */
  heldDigests?: Iterable<string>;
  options?: Omit<LiveCommandsOptions, 'wire' | 'join'>;
  /** Harness body run on the joined stream; its `facts` subscription is teed after recording. */
  join?: (stream: LiveStream) => Operation<void>;
  /** View and command-wire script run against the single opened stream. */
  drive: (d: StreamDriver) => Operation<void>;
}

export interface StreamRun {
  /** Address of the single stream this run observed. */
  readonly stream: string;
  /** Structured observations (harness marks, wire events, stream events) in exact order. */
  readonly observations: readonly StreamObservation[];
  /** Wire events emitted by `useLiveCommands` (`live:*`). */
  readonly wireEvents: readonly LiveEvent[];
  /** Stream events sent by the engine on the stream channel. */
  readonly streamEvents: readonly LiveStreamEvent[];
  /** Facts delivered to the harness on `stream.facts`, in delivery order. */
  readonly facts: readonly LiveFact[];
  /** Trace events written under the session trace writer. */
  readonly traceEvents: readonly TraceEvent[];
  /** Store digests the test declared valid and held, for L7. */
  readonly heldDigests: ReadonlySet<string>;
  /** Any error thrown by `drive`. */
  readonly error?: unknown;
}

const WIRE_TYPES: Record<LiveEvent['type'], true> = {
  'live:capabilities': true,
  'live:opened': true,
  'live:closed': true,
  'live:error': true,
};
const STREAM_TYPES: Record<LiveStreamEvent['type'], true> = {
  track: true,
  audio: true,
  spoken: true,
  cancelled: true,
  error: true,
  hushed: true,
  hearing: true,
  heard: true,
  end: true,
  closed: true,
};

function isWireEvent(entry: unknown): entry is LiveEvent {
  return typeof entry === 'object' && entry !== null && Object.prototype.hasOwnProperty.call(WIRE_TYPES, (entry as { type?: string }).type ?? '');
}

function isStreamEvent(entry: unknown): entry is LiveStreamEvent {
  return typeof entry === 'object' && entry !== null && Object.prototype.hasOwnProperty.call(STREAM_TYPES, (entry as { type?: string }).type ?? '');
}

function isObservation(entry: unknown): entry is StreamObservation {
  return isHarnessMark(entry) || isWireEvent(entry) || isStreamEvent(entry);
}

/** Run one live stream end-to-end and return everything observable by the view, harness, and trace. */
export async function runStream(spec: StreamRunSpec): Promise<StreamRun> {
  const trace = new CapturingTrace();
  const facts: LiveFact[] = [];
  let timeline: unknown[] = [];
  let stream = '';
  let error: unknown;

  try {
    await session(
      {
        ...(spec.speech !== undefined ? { speech: spec.speech } : {}),
        ...(spec.transcription ? { transcription: spec.transcription } : {}),
        ...(spec.turns ? { turns: spec.turns } : {}),
        ...(spec.vision ? { vision: spec.vision } : {}),
        ...(spec.attachments ? { attachments: spec.attachments } : {}),
        trace,
        options: {
          ...spec.options,
          *join(joined) {
            const forwarded = createQueue<LiveFact, void>();
            yield* spawn(function* () {
              for (const fact of yield* each(joined.facts)) {
                facts.push(fact);
                forwarded.add(fact);
                yield* each.next();
              }
              forwarded.close();
            });
            if (spec.join) yield* spec.join({ ...joined, facts: forwarded });
            yield* suspend();
          },
        },
      },
      function* (s) {
        timeline = s.timeline;
        stream = yield* s.open();
        const view = s.hand(stream);
        yield* spec.drive({
          stream,
          view,
          group: s.group,
          until: s.until,
          *closeWire() {
            yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
          },
        });
      },
    );
  } catch (caught) {
    error = caught;
  }

  return {
    stream,
    observations: timeline.filter(isObservation),
    wireEvents: timeline.filter(isWireEvent),
    streamEvents: timeline.filter(isStreamEvent),
    facts,
    traceEvents: trace.events,
    heldDigests: new Set(spec.heldDigests ?? []),
    ...(error !== undefined ? { error } : {}),
  };
}

/** Assert every live stream invariant (L1-L8) on a completed `StreamRun`. */
export function expectAllLiveInvariants(run: StreamRun): void {
  expect(run.error, `drive threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
  for (const [name, check] of ALL_LIVE_INVARIANTS) {
    expect(formatResult(name, check(run))).toBe(`${name}: ok`);
  }
}
