/**
 * Live's writes into the session trace, under the stream's own scope.
 */
import { useTraceScope, Trace, TraceParent, NullTraceWriter, writeTrace } from '@lloyal-labs/lloyal-agents';
import type { Operation } from 'effection';
import type { EngineChannel, LiveStreamEvent } from '@lloyal-labs/binding';
import type { TraceBody, TraceWriter } from '@lloyal-labs/lloyal-agents';
import './trace-types';

/** One trace event without the writer's envelope. */
export type LiveTraceBody = TraceBody;

export interface StreamTrace {
  write(event: LiveTraceBody): void;
}

function sink(writer: TraceWriter, parent: number | null): StreamTrace {
  return { write(event) { writeTrace(writer, parent, event); } };
}

/** The trace writer and parent scope currently in force, or a no-op writer when no trace is installed. */
export function* currentTrace(): Operation<StreamTrace> {
  const writer = (yield* Trace.get()) ?? new NullTraceWriter();
  const parent = (yield* TraceParent.get()) ?? null;
  return sink(writer, parent);
}

/** Open the stream's own trace scope, set as the parent of everything the stream writes and starts. */
export function* openStreamTrace(stream: string): Operation<StreamTrace> {
  const writer = (yield* Trace.get()) ?? new NullTraceWriter();
  const parent = (yield* TraceParent.get()) ?? null;
  const scope = yield* useTraceScope(writer, parent, 'live:stream', { stream });
  yield* TraceParent.set(scope);
  return sink(writer, scope);
}

/** The one outbound path: every message the engine sends is traced in order, then sent. */
/** A stream message as the trace carries it: audio by its count, never its samples. */
export function liveMessageForTrace(message: unknown): unknown {
  if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'audio') {
    const audio = message as { track?: unknown; startSample?: unknown; pcm?: unknown };
    return { type: 'audio', track: audio.track, startSample: audio.startSample, samples: audio.pcm instanceof Float32Array ? audio.pcm.length : 0 };
  }
  return message;
}

export function sendStreamEvent(channel: EngineChannel, trace: StreamTrace, event: LiveStreamEvent): void {
  trace.write({ type: 'stream:sent', message: liveMessageForTrace(event) });
  channel.send(event);
}
