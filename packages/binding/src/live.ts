import type { Attachment, Descriptor } from '@lloyal-labs/media';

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

const SOCKET = /\/live\/([A-Za-z0-9-]{1,64})\/([A-Za-z0-9_-]{1,128})(?:\?.*)?$/;

/**
 * Where a stream's socket connects on a host that serves several sessions: the host's own path, then the session
 * that opened the stream, then the stream. Both are ids only their own view was told, so the path is what admits
 * the socket.
 */
export const liveSocketPath = (session: string, stream: string): string => `/live/${session}/${stream.slice(ADDRESS.length)}`;

/** The session and stream a socket's request path names, or `undefined` for a path that is not a stream's. */
export const readLiveSocketPath = (path: string | undefined): { session: string; stream: string } | undefined => {
  const [, session, id] = SOCKET.exec(path ?? '') ?? [];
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
  /** `voice` is a recording to speak in, for this utterance alone. Refused unless capabilities permit it. */
  | { type: 'speak'; requestId: string; text: string; voice?: Descriptor }
  | { type: 'cancel'; requestId: string };

/** What the engine sends on a stream's own channel. */
export type LiveStreamEvent =
  | { type: 'track'; track: string; participant: string; sampleRate: number }
  | { type: 'audio'; track: string; startSample: number; pcm: Float32Array }
  | { type: 'spoken'; requestId: string; track: string; startSample: number; endSample: number }
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string };
