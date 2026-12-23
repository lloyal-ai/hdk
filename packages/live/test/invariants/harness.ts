/**
 * Single-stream recording harness for live stream invariant tests.
 *
 * Composes `../harness` (`session`, `CapturingTrace`, typed `HarnessMark`s, and fakes), owns the single
 * stream's `open` + `hand` so concurrent streams are never conflated, and records every harness mark,
 * wire event, stream event, and trace event onto one causal timeline (`entries`).
 */
import { expect } from 'vitest';
import { createQueue, each, scoped, spawn, suspend } from 'effection';
import type { Operation } from 'effection';
import type { LiveCommand, LiveEvent, LiveStreamEvent } from '@lloyal-labs/binding';
import type { TraceEvent, TraceId, TraceWriter } from '@lloyal-labs/lloyal-agents';
import type { AttachmentStore } from '@lloyal-labs/media';
import type { CommandGroup, Transcriber, Trunk, TurnDetector } from '@lloyal-labs/rig';
import type { LiveCommandsOptions } from '../../src/commands';
import type { LiveFact, LiveJoinContext, LiveStream } from '../../src/stream';
import { isHarnessMark, session } from '../harness';
import type { HarnessMark, Plan, Session } from '../harness';
import { ALL_LIVE_INVARIANTS, formatResult } from './predicates';

export type { HarnessMark, Plan } from '../harness';
export { fakeTurns, has, isHarnessMark, listeningTranscriber, quiet, shown, spoken } from '../harness';

/** Exhaustive record membership check shared across binding and live event-type tables. */
export function isIn<K extends string>(table: Record<K, true>, key: string): key is K {
  return Object.prototype.hasOwnProperty.call(table, key);
}

/** One entry on the single-stream unified causal timeline. */
export type StreamEntry =
  | { readonly kind: 'mark'; readonly mark: HarnessMark }
  | { readonly kind: 'wire'; readonly event: LiveEvent }
  | { readonly kind: 'stream'; readonly event: LiveStreamEvent }
  | { readonly kind: 'trace'; readonly event: TraceEvent };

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
  speech?: Record<string, Plan> | false;
  transcription?: Transcriber;
  turns?: TurnDetector;
  vision?: Trunk;
  attachments?: AttachmentStore;
  /** Digests admissible under this run's store and bound capabilities (e.g. images require `vision`), for L7. */
  admissibleDigests?: Iterable<string>;
  options?: Omit<LiveCommandsOptions, 'wire' | 'join'>;
  /** Harness body run on the joined stream; its `facts` subscription is teed after recording. */
  join?: (stream: LiveStream, context?: LiveJoinContext) => Operation<void>;
  /** View and command-wire script run against the single opened stream. */
  drive: (d: StreamDriver) => Operation<void>;
}

export interface StreamRun {
  /** Address of the single stream this run observed. */
  readonly stream: string;
  /** Unified causal timeline of harness marks, wire events, stream events, and trace events. */
  readonly entries: readonly StreamEntry[];
  /** Wire events emitted by `useLiveCommands` (`live:*`), derived from `entries`. */
  readonly wireEvents: readonly LiveEvent[];
  /** Stream events sent by the engine on the stream channel, derived from `entries`. */
  readonly streamEvents: readonly LiveStreamEvent[];
  /** Facts delivered to the harness on `stream.facts`, in delivery order. */
  readonly facts: readonly LiveFact[];
  /** Trace events written under the session trace writer, derived from `entries`. */
  readonly traceEvents: readonly TraceEvent[];
  /** Digests expected to pass `admitted([root])` under this run's store and capabilities, for L7. */
  readonly admissibleDigests: ReadonlySet<string>;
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
  return typeof entry === 'object' && entry !== null && isIn(WIRE_TYPES, (entry as { type?: string }).type ?? '');
}

function isStreamEvent(entry: unknown): entry is LiveStreamEvent {
  return typeof entry === 'object' && entry !== null && isIn(STREAM_TYPES, (entry as { type?: string }).type ?? '');
}

/** Derive a `StreamRun` from a unified causal timeline and optional `facts` / `admissibleDigests`. */
export function buildStreamRun(
  entries: readonly StreamEntry[],
  extra: { stream?: string; facts?: readonly LiveFact[]; admissibleDigests?: Iterable<string>; error?: unknown } = {},
): StreamRun {
  const wireEvents: LiveEvent[] = [];
  const streamEvents: LiveStreamEvent[] = [];
  const traceEvents: TraceEvent[] = [];
  for (const entry of entries) {
    if (entry.kind === 'wire') wireEvents.push(entry.event);
    else if (entry.kind === 'stream') streamEvents.push(entry.event);
    else if (entry.kind === 'trace') traceEvents.push(entry.event);
  }
  return {
    stream: extra.stream ?? 'live://1',
    entries,
    wireEvents,
    streamEvents,
    facts: extra.facts ?? [],
    traceEvents,
    admissibleDigests: new Set(extra.admissibleDigests ?? []),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  };
}

/** Run one live stream end-to-end and return everything observable on one causal timeline. */
export async function runStream(spec: StreamRunSpec): Promise<StreamRun> {
  const entries: StreamEntry[] = [];
  const facts: LiveFact[] = [];
  let nextTraceId = 1;
  const trace: TraceWriter = {
    nextId(): TraceId { return nextTraceId++; },
    write(event: TraceEvent): void { entries.push({ kind: 'trace', event }); },
    flush(): void {},
  };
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
        observe(entry) {
          if (isHarnessMark(entry)) entries.push({ kind: 'mark', mark: entry });
          else if (isWireEvent(entry)) entries.push({ kind: 'wire', event: entry });
          else if (isStreamEvent(entry)) entries.push({ kind: 'stream', event: entry });
        },
        options: {
          ...spec.options,
          *join(joined, context) {
            const forwarded = createQueue<LiveFact, void>();
            yield* spawn(function* () {
              for (const fact of yield* each(joined.facts)) {
                facts.push(fact);
                forwarded.add(fact);
                yield* each.next();
              }
              forwarded.close();
            });
            if (spec.join) yield* scoped(() => spec.join!({ ...joined, facts: forwarded }, context));
            yield* suspend();
          },
        },
      },
      function* (s) {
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

  return buildStreamRun(entries, {
    stream,
    facts,
    admissibleDigests: spec.admissibleDigests,
    error,
  });
}

/** Assert every live stream invariant (L1-L8) on a completed `StreamRun`. */
export function expectAllLiveInvariants(run: StreamRun): void {
  expect(run.error, `drive threw: ${String((run.error as Error)?.message ?? run.error)}`).toBeUndefined();
  for (const [name, check] of ALL_LIVE_INVARIANTS) {
    expect(formatResult(name, check(run))).toBe(`${name}: ok`);
  }
}
