import type { CaptureStatus } from '@lloyal-labs/media';
import { isCount, isName } from './live-rules';

/** What happened on the view's side of a stream, as the view saw it. */
export const PHASES = ['starting', 'listening', 'idle', 'error'] as const;
export type LiveViewPhase = (typeof PHASES)[number];
const MICROPHONE_STATES = ['opening', 'open', 'refused', 'lost', 'released'] as const;
const OUTPUT_STATES = ['opened', 'closed'] as const;

export type LiveViewEvent =
  | { kind: 'phase'; phase: LiveViewPhase; detail?: string }
  | { kind: 'microphone'; state: (typeof MICROPHONE_STATES)[number]; detail?: string }
  | { kind: 'mute'; muted: boolean; by: string }
  | { kind: 'output'; state: (typeof OUTPUT_STATES)[number]; sampleRate?: number; baseLatency?: number; outputLatency?: number }
  | { kind: 'scheduled'; track: string; startSample: number; samples: number; startsIn: number; queuedAhead: number }
  | { kind: 'dropped'; track: string; playedTo: number; samples: number; queuedAhead: number }
  | ({ kind: 'capture'; track: string } & CaptureStatus)
  | { kind: 'idle' };

/** What the view reports on the stream's own channel, with its wall clock and, where it has one, its audio device's
 *  clock. */
export type LiveViewReport = { type: 'view'; at: number; audioTime?: number } & LiveViewEvent;

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNonNegative = (value: unknown): value is number => isFiniteNumber(value) && value >= 0;
const isPositive = (value: unknown): value is number => isFiniteNumber(value) && value > 0;
const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === 'string';
const isOptionalFinite = (value: unknown): boolean => value === undefined || isFiniteNumber(value);
const isOptionalNonNegative = (value: unknown): boolean => value === undefined || isNonNegative(value);
const isOptionalPositive = (value: unknown): boolean => value === undefined || isPositive(value);
const isOneOf = (value: unknown, allowed: readonly string[]): boolean => typeof value === 'string' && allowed.includes(value);

const VIEW_EVENTS: { [K in LiveViewEvent['kind']]: (message: Record<string, unknown>) => boolean } = {
  phase: (m) => isOneOf(m.phase, PHASES) && isOptionalString(m.detail),
  microphone: (m) => isOneOf(m.state, MICROPHONE_STATES) && isOptionalString(m.detail),
  mute: (m) => typeof m.muted === 'boolean' && typeof m.by === 'string' && m.by.trim() !== '',
  output: (m) => isOneOf(m.state, OUTPUT_STATES)
    && isOptionalPositive(m.sampleRate) && isOptionalNonNegative(m.baseLatency) && isOptionalNonNegative(m.outputLatency),
  scheduled: (m) => isName(m.track) && isCount(m.startSample, 0) && isCount(m.samples, 0)
    && isNonNegative(m.startsIn) && isNonNegative(m.queuedAhead),
  dropped: (m) => isName(m.track) && isCount(m.playedTo, 0) && isCount(m.samples, 0) && isNonNegative(m.queuedAhead),
  capture: (m) => isName(m.track) && isCount(m.sampled, 0) && isCount(m.rejected, 0) && isCount(m.lastSampleAt, 0)
    && isOptionalNonNegative(m.lastEmitAt) && isOptionalNonNegative(m.lastChangedPixels) && isOptionalNonNegative(m.lastChangedAt),
  idle: () => true,
};

/** Whether a message is a valid view report. */
export function isLiveViewReport(message: unknown): message is LiveViewReport {
  if (typeof message !== 'object' || message === null) return false;
  const fields = message as Record<string, unknown>;
  return fields.type === 'view' && isFiniteNumber(fields.at) && isOptionalFinite(fields.audioTime)
    && typeof fields.kind === 'string' && Object.hasOwn(VIEW_EVENTS, fields.kind)
    && VIEW_EVENTS[fields.kind as LiveViewEvent['kind']](fields);
}
