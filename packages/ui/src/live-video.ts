/**
 * The call's video source lifecycle: one active source at a time, announced on the live stream, fed by
 * `videoCapture` in a scope of its own, and stopped on source switch, call hang-up, or OS track end.
 *
 * @category UI
 */
import { suspend } from 'effection';
import { beginScope } from './scope.js';
import { videoCapture } from './video-capture.js';
import type { VideoGateProfile } from '@lloyal-labs/media';
import type { VideoSource, VideoSourceKind } from './video-capture.js';
import type { LiveStreamHandle } from './live-stream.js';

export interface LiveVideoCaptureOptions {
  groupSize?: 1 | 2;
  gates?: Partial<Record<VideoSourceKind, VideoGateProfile>>;
  ocr?: boolean;
}

export interface LiveVideoOptions {
  live: LiveStreamHandle;
  video?: LiveVideoCaptureOptions;
  /** The active source, or null when video is off. */
  onState(source: VideoSourceKind | null): void;
  /** A capture that failed while the source was still active. */
  onError?(error: unknown): void;
}

export interface LiveVideo {
  /** Start a source on a live call; takes ownership of its track. */
  start(source: VideoSource, origin: string, live: boolean): void;
  /** Stop active video, ending its live track when `endLive` is true. */
  stop(endLive?: boolean): void;
  /** The stream ended a track of ours: clear it without ending it again. */
  ended(track: string): void;
  /** Release without ending a live track. */
  close(): void;
}

interface Active {
  track: string;
  source: VideoSourceKind;
  scope: ReturnType<typeof beginScope>;
}

export function liveVideo({ live, video, onState, onError }: LiveVideoOptions): LiveVideo {
  let active: Active | undefined;
  const names = new Map<VideoSourceKind, number>();
  const nameOf = (source: VideoSourceKind): string => {
    const n = (names.get(source) ?? 0) + 1;
    names.set(source, n);
    return n === 1 ? source : `${source}-${n}`;
  };

  const stopActive = (endLive: boolean, deferHalt = false): void => {
    const entry = active;
    active = undefined;
    if (!entry) return;
    if (endLive) live.end(entry.track);
    const halt = (): void => { void entry.scope.halt().catch(() => undefined); };
    if (deferHalt) queueMicrotask(halt);
    else halt();
    onState(null);
  };

  return {
    start(source, origin, liveCall) {
      if (!liveCall) { source.track.stop(); return; }
      if (active) {
        if (active.source === source.source) { source.track.stop(); return; }
        stopActive(true);
      }
      const track = nameOf(source.source);
      const meta = { track, participant: 'user', kind: 'video' as const, source: source.source };
      const startedAt = live.announce(meta);
      const scope = beginScope();
      const entry: Active = { track, source: source.source, scope };
      active = entry;
      onState(source.source);
      scope.run(function* () {
        yield* videoCapture({
          source,
          origin,
          ...(video?.groupSize !== undefined ? { groupSize: video.groupSize } : {}),
          ...(video?.gates?.[source.source] !== undefined ? { profile: video.gates[source.source] } : {}),
          ...(video?.ocr ? { ocr: true } : {}),
          startedAt,
          onFrames: (payload) => { if (active === entry) live.frames(meta, payload); },
          onCaptureStatus: (status) => { if (active === entry) live.report({ kind: 'capture', track: meta.track, ...status }); },
          onEnded: () => { if (active === entry) stopActive(true, true); },
        });
        yield* suspend();
      }).then(undefined, (error: unknown) => {
        if (active !== entry) return;
        stopActive(true, true);
        onError?.(error);
      });
    },
    stop(endLive = true) { stopActive(endLive); },
    ended(track) { if (active?.track === track) stopActive(false, true); },
    close() { stopActive(false); },
  };
}
