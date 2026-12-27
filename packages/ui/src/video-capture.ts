/**
 * A live video track uploaded to the content plane: the call's view side composes media's gated capture with
 * `ingestMedia` and hands each admitted group to the live stream.
 *
 * The capture, pixel gate, JPEG encoding and frame-lifetime rule belong to `@lloyal-labs/media/client`; this
 * resource owns only the upload lifetime: its scope aborts in-flight uploads, stops the handed-over track, and
 * discards a partial group. An OS-initiated track end is reported once through `onEnded`.
 *
 * @category UI
 */
import { ensure, resource, spawn, until, useAbortSignal } from 'effection';
import type { Operation } from 'effection';
import { asAttachment, ingestMedia } from '@lloyal-labs/media';
import type { Attachment, VideoGateProfile } from '@lloyal-labs/media';
import type { LiveFrames, LiveTrack } from '@lloyal-labs/binding';
import { captureLiveFrames } from '@lloyal-labs/media/client';
import type { CaptureStatus } from '@lloyal-labs/media/client';

/** The screen's gate, stated at the 640 px reference edge and run at the 1280 px detail edge: skips a caret blink
 * (12-16 px) and catches a changed sender domain (73 px) at the reference edge. */
export const SCREEN_GATE: VideoGateProfile = { lumaStep: 16, minPixels: 40 };

/** A noise-tolerant default for a camera, overridable by the harness. */
export const DEFAULT_CAMERA_GATE: VideoGateProfile = { lumaStep: 32, minPixels: 240 };

/** Frame edge sent into the visual attention window: 640 px when OCR reads the 1280 detail, 1280 px screen fallback
 * without OCR; detail stays 1280 for look. */
const CAMERA_FRAME_EDGE_PX = 640;
const SCREEN_FRAME_EDGE_PX = 1280;
const OCR_SCREEN_FRAME_EDGE_PX = 640;
const DETAIL_EDGE_PX = 1280;

/** A source kind, as the protocol names it. */
export type VideoSourceKind = NonNullable<LiveTrack['source']>;

/** A live video track and where its frames come from. */
export interface VideoSource {
  source: VideoSourceKind;
  track: MediaStreamTrack;
}

export interface VideoCaptureOptions {
  source: VideoSource;
  /** Where frames are uploaded; `ingestMedia` needs the content plane's origin. */
  origin: string;
  /** Consecutive frames in one group: 1 for a single-frame model, 2 for a fused pair. Default 2. */
  groupSize?: 1 | 2;
  /** Override the source's gate profile. */
  profile?: VideoGateProfile;
  /** Whether the harness reads screen text from the detail frame; without it screen frames stay at 1280. */
  ocr?: boolean;
  /** The track's clock origin in milliseconds; `announce()` records it at capture start. */
  startedAt: number;
  /** Wall clock reading used to stamp frames; tests hand in a clock. */
  now?: () => number;
  /** A complete, admitted group of frames ready to send on the live stream. */
  onFrames(payload: Omit<LiveFrames, 'type' | 'track'>): void;
  /** Capture-side telemetry, including when no group passes the gate. */
  onCaptureStatus?(status: CaptureStatus): void;
  /** The track ended under the feeder, or failed; the scope is expected to end. */
  onEnded(error?: unknown): void;
}

const attachmentOf = (descriptor: Awaited<ReturnType<typeof ingestMedia>>): Attachment => {
  const root = asAttachment(descriptor);
  if (!root) throw new Error('The uploaded frame was not an attachment root.');
  return root;
};

/** Capture a live video track for the lifetime of the caller's scope. */
export function videoCapture(opts: VideoCaptureOptions): Operation<void> {
  return resource(function* (provide) {
    const { source, origin } = opts;
    const track = source.track;
    const signal = yield* useAbortSignal();
    const screen = source.source === 'screen';
    const frameEdgePx = screen ? (opts.ocr ? OCR_SCREEN_FRAME_EDGE_PX : SCREEN_FRAME_EDGE_PX) : CAMERA_FRAME_EDGE_PX;
    const gateEdgePx = screen ? DETAIL_EDGE_PX : CAMERA_FRAME_EDGE_PX;
    const iterator = captureLiveFrames(track, {
      fps: 1,
      groupSize: opts.groupSize ?? 2,
      frameEdgePx,
      detailEdgePx: DETAIL_EDGE_PX,
      gateEdgePx,
      profile: opts.profile ?? (screen ? SCREEN_GATE : DEFAULT_CAMERA_GATE),
      startedAt: opts.startedAt,
      ...(opts.now ? { now: opts.now } : {}),
      signal,
      onEnded: () => { if (!signal.aborted) opts.onEnded(new Error('The video track ended.')); },
      ...(opts.onCaptureStatus ? { onCaptureStatus: opts.onCaptureStatus } : {}),
    })[Symbol.asyncIterator]();

    yield* ensure(function* () {
      track.stop();
      yield* until(Promise.resolve(iterator.return?.(undefined)).catch(() => undefined));
    });

    yield* spawn(function* () {
      try {
        for (;;) {
          const next = yield* until(iterator.next());
          if (next.done) break;
          const group = next.value;
          const roots: Attachment[] = [];
          for (const frame of group.frames) {
            roots.push(attachmentOf(yield* until(ingestMedia(origin, frame.bytes, { signal }))));
          }
          const detail = group.detail === undefined
            ? roots.at(-1)!
            : attachmentOf(yield* until(ingestMedia(origin, group.detail, { signal })));
          if (!signal.aborted) {
            opts.onFrames({
              roots,
              times: group.frames.map((frame) => frame.tMs),
              detail,
              ...(group.changedPixels !== undefined ? { changedPixels: group.changedPixels } : {}),
              ...(group.changedAt !== undefined ? { changedAt: group.changedAt } : {}),
            });
          }
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    });

    yield* provide(undefined);
  });
}
