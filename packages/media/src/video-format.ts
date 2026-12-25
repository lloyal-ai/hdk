/**
 * @file What a stored video IS: its config type, the shapes of its timeline and
 * transcript, and the guards that read them back.
 *
 * Pure data and guards, kept apart from the module that composes and resolves
 * videos, so that anything reading what a root is can know a video without
 * depending on the operations over one.
 */

export const VIDEO_CONFIG_TYPE = 'application/vnd.lloyal.video.v1+json' as const;
export const TRANSCRIPT_MEDIA_TYPE = 'application/vnd.lloyal.transcript.v1+json' as const;

/** How a clip was sampled into frames. */
export interface VideoSampling {
  fps: number;
  /** A timestamp joins the layout after the frame that crosses each interval; 0 disables them. In a
   *  stored timeline it is the interval the marks were laid out at, which {@link markInterval} may
   *  have widened past the policy's. */
  timestampIntervalMs: number;
  maxFrames: number;
}

/** A video's timeline: what each representation is, and when. */
export interface VideoMeta {
  width: number;
  height: number;
  durationMs: number;
  /** Frames in time order; `frame` indexes the manifest's representations. */
  frames: { tMs: number; frame: number }[];
  /** The representation shown before playback, a frame index. */
  poster: number;
  sampling: VideoSampling;
  /** The soundtrack's windows in time order; `audio` indexes the manifest's
   *  representations. The original plays with sound; these are what a model
   *  that hears is given. Absent when the clip had no soundtrack. */
  soundtrack?: { startMs: number; endMs: number; audio: number }[];
}

/** What a transcription service heard, segment by segment, on the clip's timeline. */
export interface Transcript {
  provenance: Record<string, string>;
  segments: { startMs: number; endMs: number; text: string; language?: string }[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
export const isMs = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** Strictly increasing times, the order the native video input requires. */
export const increasing = (times: readonly unknown[]): boolean => {
  for (let i = 0; i < times.length; i++) {
    if (!(i in times)) return false;
    const t = times[i];
    if (!isMs(t) || (i > 0 && t <= (times[i - 1] as number))) return false;
  }
  return true;
};
/** Why times are not a video timeline: whole milliseconds, strictly increasing. Undefined when they are. */
export function timelineRefusal(times: readonly unknown[]): string | undefined {
  return increasing(times) ? undefined : 'frame times must increase';
}
/** Spans in time order, each starting where or after the one before it ends. */
export const followOneAnother = (spans: readonly { startMs: number; endMs: number }[]): boolean =>
  spans.every((s, i) => i === 0 || s.startMs >= spans[i - 1].endMs);
/** A span inside a clip of `durationMs`. */
export const withinClip = (startMs: unknown, endMs: unknown, durationMs: number): boolean =>
  isMs(startMs) && isMs(endMs) && startMs <= endMs && endMs <= durationMs;
/** Narrow parsed JSON to a {@link Transcript}, or refuse it. */
export function asTranscript(json: unknown): Transcript | null {
  if (!isObj(json) || !isObj(json.provenance) || !Array.isArray(json.segments)) return null;
  const segmentOk = (s: unknown): boolean =>
    isObj(s) && isMs(s.startMs) && isMs(s.endMs) && s.startMs <= s.endMs && typeof s.text === 'string' &&
    (s.language === undefined || typeof s.language === 'string');
  return Object.values(json.provenance).every(v => typeof v === 'string') && json.segments.every(segmentOk)
    ? json as unknown as Transcript
    : null;
}

/** Narrow parsed JSON to a {@link VideoMeta}, or refuse it. */
export function asVideoMeta(json: unknown): VideoMeta | null {
  if (!isObj(json)) return null;
  const { width, height, durationMs, frames, poster, sampling } = json;
  const positive = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
  const frameOk = (f: unknown): boolean => isObj(f) && isMs(f.tMs) && isMs(f.frame);
  const timesOk = (fs: unknown[]): boolean => {
    const times = fs.map(f => (f as { tMs: unknown }).tMs);
    return increasing(times) && isMs(durationMs) && (times[times.length - 1] as number) <= durationMs;
  };
  const samplingOk = isObj(sampling) && typeof sampling.fps === 'number' && Number.isFinite(sampling.fps) && sampling.fps > 0 &&
    isMs(sampling.timestampIntervalMs) && positive(sampling.maxFrames);
  const soundtrackOk = json.soundtrack === undefined || (Array.isArray(json.soundtrack) && isMs(durationMs) &&
    json.soundtrack.every(w => isObj(w) && withinClip(w.startMs, w.endMs, durationMs) && isMs(w.audio)) &&
    followOneAnother(json.soundtrack as { startMs: number; endMs: number }[]));
  return positive(width) && positive(height) && isMs(durationMs) && Array.isArray(frames) && frames.length > 0 &&
    frames.every(frameOk) && timesOk(frames) && isMs(poster) &&
    samplingOk && soundtrackOk
    ? json as unknown as VideoMeta
    : null;
}
