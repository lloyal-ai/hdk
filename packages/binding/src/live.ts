import type { Attachment, Descriptor } from '@lloyal-labs/media';
import { isRequestId } from './request';

/**
 * A live stream: sound that is heard and spoken as it happens, on a channel of its own.
 *
 * The command wire only describes, opens and closes a stream. Everything addressed to an open stream, samples and
 * control alike, travels on that stream's channel, so audio never rides the command wire.
 *
 * **Tracks.** A stream carries tracks. Every frame and every fact names its track, and a position is a count of
 * samples on that track. A track is announced, with whose it is and its rate, before its first frame. The agent is a
 * participant with a track of its own.
 */

const ADDRESS = 'live://';

/** A stream's address: `live://` and an id the engine mints. */
export const liveAddress = (id: string): string => `${ADDRESS}${id}`;

/** Whether a value is a stream's address. */
export const isLiveAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^live:\/\/[A-Za-z0-9_-]{1,128}$/.test(value);

const SOCKET = /\/live\/([A-Za-z0-9-]{1,64})\/([A-Za-z0-9_-]{1,128})$/;

/**
 * Where a stream's socket connects on a host that serves several sessions: the host's own path, then the session
 * that opened the stream, then the stream. Both are ids only their own view was told, so the path is what admits
 * the socket.
 */
export const liveSocketPath = (session: string, stream: string): string => `/live/${session}/${stream.slice(ADDRESS.length)}`;

/** The path in a socket's request address, which may carry a query or be a whole URL, or none where it cannot be
 *  read as an address. */
const pathOf = (address: string | undefined): string | undefined => {
  if (address === undefined) return undefined;
  try {
    return new (globalThis as unknown as { URL: new (url: string, base: string) => { pathname: string } }).URL(address, 'ws://host').pathname;
  } catch {
    return undefined;
  }
};

/** The session and stream a socket's request address names, or `undefined` for one that is not a stream's. */
export const readLiveSocketPath = (address: string | undefined): { session: string; stream: string } | undefined => {
  const [, session, id] = SOCKET.exec(pathOf(address) ?? '') ?? [];
  return session !== undefined && id !== undefined ? { session, stream: liveAddress(id) } : undefined;
};

/** The frame a shell posts to hand its engine one end of a stream's channel. The port travels with it. */
export interface LiveHandOff {
  t: 'live';
  stream: string;
}

/** Whether a frame on the shell's channel is that hand-off. */
export const isLiveHandOff = (frame: unknown): frame is LiveHandOff => {
  const { t, stream } = (frame ?? {}) as { t?: unknown; stream?: unknown };
  return t === 'live' && isLiveAddress(stream);
};

export type LiveCommand =
  | { type: 'live:describe' }
  /** `retain` asks for the stream's sound to be kept when it closes. Refused unless capabilities permit it. */
  | { type: 'live:open'; requestId: string; retain?: boolean }
  | { type: 'live:close'; stream: string };

export type LiveCapabilities =
  | { enabled: false }
  | {
      enabled: true;
      /** Whether a view may ask for a stream to be retained. */
      retain: boolean;
      /** Present when the harness can speak. `voice` says whether a view may give `speak` a voice of its own. */
      speech?: { model: string; sampleRate: number; voice: boolean };
    };

export type LiveEvent =
  | { type: 'live:capabilities'; capabilities: LiveCapabilities }
  | { type: 'live:opened'; requestId: string; stream: string }
  /** `root` is the retained stream, when it was retained. `message` says why a stream closed that nobody closed. */
  | { type: 'live:closed'; stream: string; root?: Attachment; message?: string }
  | { type: 'live:error'; requestId: string; message: string };

/** What a view sends on a stream's own channel. */
export type LiveStreamCommand =
  /** `voice` is a recording to speak in, for this utterance alone. Refused unless capabilities permit it.
   *  `pauseAfterMs` is silence left on the track after the words, which is part of the utterance's place on it. */
  | { type: 'speak'; requestId: string; text: string; voice?: Descriptor; pauseAfterMs?: number }
  | { type: 'cancel'; requestId: string };

/** The longest silence one utterance may ask for after its words. */
const LONGEST_PAUSE_MS = 60_000;

const isPause = (value: unknown): boolean =>
  value === undefined || (typeof value === 'number' && value >= 0 && value <= LONGEST_PAUSE_MS);

/** What a view may send, by verb: each says whether a message that names it has what the verb needs. */
const VERBS: { [K in LiveStreamCommand['type']]: (message: Record<string, unknown>) => boolean } = {
  speak: (message) => typeof message.text === 'string' && message.text.trim() !== '' && isPause(message.pauseAfterMs),
  cancel: () => true,
};

/** Whether a message is something a view may send on a stream: a view's word is checked before it is acted on. */
export const isLiveStreamCommand = (message: unknown): message is LiveStreamCommand => {
  if (typeof message !== 'object' || message === null) return false;
  const fields = message as Record<string, unknown>;
  const verb = typeof fields.type === 'string' && Object.hasOwn(VERBS, fields.type) ? VERBS[fields.type as LiveStreamCommand['type']] : undefined;
  return verb !== undefined && isRequestId(fields.requestId) && verb(fields);
};

/** What the engine sends on a stream's own channel. */
export type LiveStreamEvent =
  | { type: 'track'; track: string; participant: string; sampleRate: number }
  | { type: 'audio'; track: string; startSample: number; pcm: Float32Array }
  | { type: 'spoken'; requestId: string; track: string; startSample: number; endSample: number }
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string };
