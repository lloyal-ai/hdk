import { asAttachment, frameGroupRefusal } from '@lloyal-labs/media';
import type { Attachment, Descriptor } from '@lloyal-labs/media';
import { isRequestId } from './request';
import type { BiasMechanism } from './voice';
import { isCount, isName } from './live-rules';

/**
 * A live stream: sound that is heard and spoken as it happens, on a channel of its own.
 *
 * The command wire only describes, opens and closes a stream. Everything addressed to an open stream, samples and
 * control alike, travels on that stream's channel, so audio never rides the command wire.
 *
 * **Tracks.** A stream carries tracks. Every frame and every fact names its track, and a position is a count of
 * samples on that track. A track is announced, with whose it is and its rate, before its first frame. Every
 * participant the harness speaks as has a track of its own, named for it.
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
      /** Present when the harness can hear a view's track and say what is being said on it. `sampleRate` is the
       *  rate it hears at, which a view's track is sent at; `bias` is how the reader's dictionary reaches it. */
      transcription?: { model: string; sampleRate: number; bias: BiasMechanism };
      /** Present when the harness can see a view's video tracks. */
      vision?: true;
      /** Present when the harness reads screen text from the 1280 detail frame; views may send 640px screen frames. */
      ocr?: true;
    };

/** One track kept when a retained stream closed, as it passed: a view's track as the engine received it, a voice's
 *  as the engine sent it. `root` is the recording in the content store. */
export interface LiveRetainedTrack {
  track: string;
  participant: string;
  sampleRate: number;
  samples: number;
  root: Attachment;
}

export type LiveEvent =
  | { type: 'live:capabilities'; capabilities: LiveCapabilities }
  | { type: 'live:opened'; requestId: string; stream: string }
  /** `retained` lists each track kept when the stream closed, empty when none was. Why it closed, where someone gave
   *  a reason, is said on the stream itself. */
  | { type: 'live:closed'; stream: string; retained: readonly LiveRetainedTrack[] }
  | { type: 'live:error'; requestId: string; message: string };

/** A track announced on a stream, by whichever end it belongs to: whose it is and its rate, said before its first
 *  samples. */
export interface LiveTrack {
  type: 'track';
  track: string;
  participant: string;
  sampleRate: number;
  /** What the track carries. Omitted means sound, as it always has. A video track counts its positions in
   *  milliseconds, at a rate of 1000. */
  kind?: 'audio' | 'video';
  /** Where a video track's frames come from. Present only on a video track. */
  source?: 'screen' | 'camera';
}

/** Samples of a track, by whichever end it belongs to: where they sit on it, as a count of samples. */
export interface LiveAudio {
  type: 'audio';
  track: string;
  startSample: number;
  pcm: Float32Array;
}

/** A track's end: nothing more is sent on it. A view ends a track of its own; the engine says so back once
 *  everything heard on it has been said. */
export interface LiveTrackEnd {
  type: 'end';
  track: string;
}

/** How far a view has sounded one of the engine's tracks, as a count of its samples: said as it sounds, and when a
 *  track is hushed. */
export interface LivePlayed {
  type: 'played';
  track: string;
  sample: number;
}

/** Words a view's participant typed rather than said, on that participant's own track: the stream hears them as if
 *  they had been said there, where the track has got to. `attachments` are what was handed over with them, as roots
 *  in the content store; the words may be empty when something was handed over. */
export interface LiveWrite {
  type: 'write';
  track: string;
  text: string;
  attachments?: readonly Attachment[];
}

/** A group of stored video frames on a video track: the frame roots of the group, their times on the track's
 *  clock in milliseconds, the latest frame as the detail root, and how many pixels changed when the group was
 *  sent, for telemetry only. */
export interface LiveFrames {
  type: 'frames';
  track: string;
  roots: readonly Attachment[];
  times: readonly number[];
  detail: Attachment;
  /** Changed pixels for the sent group; absent when the gate had no comparable baseline (first group or after a resize). */
  changedPixels?: number;
  /** Track-clock time of the first frame in the group that passed the gate; telemetry only. */
  changedAt?: number;
}

/** Commands a view sends on a stream's own channel; view reports are `LiveViewReport`, validated separately. */
export type LiveStreamCommand =
  /** `participant` is who says it, on that participant's track: the harness's own voice, `agent`, unless it names
   *  another. `voice` is a recording to speak in, for this utterance alone. Refused unless capabilities permit it.
   *  `pauseAfterMs` is silence left on the track after the words, which is part of the utterance's place on it. */
  | { type: 'speak'; requestId: string; text: string; participant?: string; voice?: Descriptor; pauseAfterMs?: number }
  | { type: 'cancel'; requestId: string }
  /** The view's own sound: a microphone's track, to be heard, and its end. */
  | LiveTrack
  | LiveAudio
  | LiveTrackEnd
  | LivePlayed
  | LiveWrite
  | LiveFrames;

/** The longest silence one utterance may ask for after its words. */
const LONGEST_PAUSE_MS = 60_000;
const isPause = (value: unknown): boolean => value === undefined || (typeof value === 'number' && value >= 0 && value <= LONGEST_PAUSE_MS);
const isRoots = (value: unknown): value is unknown[] => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!(i in value) || asAttachment(value[i]) === null) return false;
  }
  return true;
};
const saysSomething = (text: string, handed: unknown): boolean => text.trim() !== '' || (Array.isArray(handed) && handed.length > 0);
const isTrackKind = (value: unknown): boolean => value === undefined || value === 'audio' || value === 'video';
const isVideoSource = (value: unknown): boolean => value === undefined || value === 'screen' || value === 'camera';
/** Frame times must form a video timeline: whole milliseconds, strictly increasing, with changedAt one of them. */
const isTimes = (value: unknown, length: number, changedAt?: unknown): value is number[] =>
  frameGroupRefusal(length, value, changedAt) === undefined;

/** What a view may send, by verb: each says whether a message that names it has what the verb needs. */
const VERBS: { [K in LiveStreamCommand['type']]: (message: Record<string, unknown>) => boolean } = {
  speak: (message) => isRequestId(message.requestId) && typeof message.text === 'string' && message.text.trim() !== ''
    && (message.participant === undefined || isName(message.participant)) && isPause(message.pauseAfterMs),
  cancel: (message) => isRequestId(message.requestId),
  track: (message) => {
    if (!isName(message.track) || !isName(message.participant) || !isTrackKind(message.kind) || !isVideoSource(message.source)) return false;
    if (message.kind === 'video') return message.source !== undefined && message.sampleRate === 1000;
    return message.source === undefined && isCount(message.sampleRate, 1);
  },
  audio: (message) => isName(message.track) && isCount(message.startSample, 0) && message.pcm instanceof Float32Array,
  end: (message) => isName(message.track),
  played: (message) => isName(message.track) && isCount(message.sample, 0),
  write: (message) => isName(message.track) && typeof message.text === 'string'
    && (message.attachments === undefined || isRoots(message.attachments)) && saysSomething(message.text, message.attachments),
  frames: (message) => isName(message.track)
    && Array.isArray(message.roots) && message.roots.length > 0
    && isTimes(message.times, message.roots.length, message.changedAt)
    && isRoots(message.roots)
    && asAttachment(message.detail) !== null
    && (message.changedPixels === undefined || isCount(message.changedPixels, 0)),
};

/** Whether a message is something a view may send on a stream: a view's word is checked before it is acted on. */
export const isLiveStreamCommand = (message: unknown): message is LiveStreamCommand => {
  if (typeof message !== 'object' || message === null) return false;
  const fields = message as Record<string, unknown>;
  const verb = typeof fields.type === 'string' && Object.hasOwn(VERBS, fields.type) ? VERBS[fields.type as LiveStreamCommand['type']] : undefined;
  return verb !== undefined && verb(fields);
};

/** What is being said on a track, as far as it has been heard. Each one under an id replaces the last, since what
 *  was heard a moment ago is read again as more follows it, until `heard` says the same stretch for good. */
export interface LiveHearing {
  type: 'hearing';
  id: string;
  track: string;
  startSample: number;
  endSample: number;
  text: string;
  language?: string;
}

/** What was said on a track, once it has stopped: the last word on the stretch its `hearing`s were about. Words a
 *  view typed on its track are heard the same way, on no stretch of sound, where the track had got to. */
export interface LiveHeard extends Omit<LiveHearing, 'type'> {
  type: 'heard';
  /** What was handed over with the words, where they were typed, that the host admitted: roots in the content store. */
  attachments?: readonly Attachment[];
  /** What was handed over with the words that the host did not admit, so nothing is handed it to read. */
  refused?: readonly Attachment[];
  /** How likely the app's turn detector judged this turn to have ended where it stopped, from 0 to 1, where one is
   *  bound. A turn it was not sure had ended was said only after a longer quiet. */
  ended?: number;
}

/** What the engine sends on a stream's own channel. */
export type LiveStreamEvent =
  | LiveTrack
  | LiveAudio
  /** What a participant the harness speaks as said, and where on its track it sat, as `heard` is for what was said
   *  to it. */
  | { type: 'spoken'; requestId: string; track: string; startSample: number; endSample: number; text: string }
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string }
  | LiveHearing
  | LiveHeard
  | LiveTrackEnd
  /** A participant the harness speaks as has been hushed: whatever of its track the view has not sounded is dropped.
   *  Nothing of what it was saying follows. */
  | { type: 'hushed'; track: string }
  /** Why the engine closed the stream, where it was given a reason: the last thing said on it. */
  | { type: 'closed'; message: string };
