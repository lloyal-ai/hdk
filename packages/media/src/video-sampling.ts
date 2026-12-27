/**
 * Video in the page: the browser's decoder for a clip, and a camera's frames.
 *
 * The page decodes with WebCodecs, Mediabunny reading the container. That is
 * one {@link ClipDecoder}; what is sampled, stamped, mixed and cut is the
 * decoder-independent procedure in `./clip`, so what leaves the page is what
 * any other decoder would produce: JPEG frames and PCM WAV windows that the
 * content plane's ingress admits like any other image or recording.
 *
 * Browser-only: it needs WebCodecs and a canvas. `mediabunny` is an OPTIONAL
 * peer, needed only by this entry.
 *
 * @category Media
 */
import { ALL_FORMATS, AudioBufferSink, BlobSource, CanvasSink, Input } from 'mediabunny';
import { FRAME_JPEG_QUALITY } from './video';
import { gateFrame, gateProfileAtEdge, lumaFromRgba } from './video-gate';
import type { CaptureStatus } from './capture-status';
import type { VideoGateProfile } from './video-gate';
import type { VideoSampling } from './video-format';
import { clipDurationMs, fitEdge, sampleFrames, soundtrackWindows } from './clip';
import type { ClipDecoder, SampledFrame, SoundtrackWindow } from './clip';

async function jpeg(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<Uint8Array> {
  const blob = 'convertToBlob' in canvas
    ? await canvas.convertToBlob({ type: 'image/jpeg', quality: FRAME_JPEG_QUALITY })
    : await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('the frame could not be encoded'))), 'image/jpeg', FRAME_JPEG_QUALITY));
  return new Uint8Array(await blob.arrayBuffer());
}

/** One encoding operation for a group of canvases, optionally with its detail canvas, in parallel. */
async function encodeGroup(
  items: readonly { canvas: HTMLCanvasElement | OffscreenCanvas; tMs: number }[],
  detail?: HTMLCanvasElement | OffscreenCanvas,
): Promise<{ frames: SampledFrame[]; detail?: Uint8Array }> {
  const [frames, encodedDetail] = await Promise.all([
    Promise.all(items.map(async (item): Promise<SampledFrame> => ({ bytes: await jpeg(item.canvas), tMs: item.tMs }))),
    detail ? jpeg(detail) : Promise.resolve(undefined),
  ]);
  return { frames, ...(encodedDetail ? { detail: encodedDetail } : {}) };
}

/** Whether a decode failed because the platform's decoder refused the stream, rather than the file or the caller. */
const platformRefused = (e: unknown): boolean => e instanceof DOMException && e.name === 'EncodingError';

/**
 * The page's decoder: Mediabunny reading the file, WebCodecs decoding it.
 *
 * A platform decoder can refuse a stream partway that another decodes (macOS's
 * VideoToolbox rejects some H.264 frames as bad data, which Chrome raises as an
 * `EncodingError`), so frames it refuses are read on in software from where it
 * stopped.
 */
export function mediabunnyDecoder(file: Blob): ClipDecoder {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const readablePicture = async () => {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new Error('This browser cannot decode the video in that file.');
    return track;
  };
  return {
    duration: () => input.computeDuration(),
    async picture() {
      const track = await readablePicture();
      return { width: track.displayWidth, height: track.displayHeight, startS: await track.getFirstTimestamp() };
    },
    async *frames(times, size) {
      const track = await readablePicture();
      let next = 0;
      for (const decoding of ['no-preference', 'prefer-software'] as const) {
        const sink = new CanvasSink(track, { ...size, fit: 'fill', decoderOptions: { hardwareAcceleration: decoding } });
        try {
          for await (const wrapped of sink.canvasesAtTimestamps(times.slice(next))) {
            next++;
            yield wrapped && { shownS: wrapped.timestamp, bytes: await jpeg(wrapped.canvas) };
          }
          return;
        } catch (e) {
          if (decoding === 'prefer-software' || !platformRefused(e)) throw e;
        }
      }
    },
    async *sound() {
      const track = await input.getPrimaryAudioTrack();
      if (!track || !(await track.canDecode())) return;
      for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers()) {
        yield {
          shownS: timestamp,
          sampleRate: buffer.sampleRate,
          channels: Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)),
        };
      }
    },
    // Disposing rejects a decode still waiting, so an abort never waits for the next frame.
    dispose: () => input.dispose(),
  };
}

/**
 * Sample a clip's frames in the page, the way the host will compose them
 * ({@link sampleFrames} through {@link mediabunnyDecoder}).
 *
 * @throws If the file has no video track this browser can decode, or with
 *         the signal's reason once it aborts; no further frame is decoded.
 */
export async function sampleVideo(
  file: Blob,
  sampling: VideoSampling & { maxEdgePx: number },
  options: { signal?: AbortSignal } = {},
): Promise<{ frames: SampledFrame[]; durationMs: number }> {
  const decoder = mediabunnyDecoder(file);
  try {
    return await sampleFrames(decoder, sampling, options);
  } finally {
    decoder.dispose();
  }
}

/** A clip's length from its container, in whole milliseconds, read before any frame is decoded. */
export async function videoDurationMs(file: Blob): Promise<number> {
  const decoder = mediabunnyDecoder(file);
  try {
    return clipDurationMs(await decoder.duration());
  } finally {
    decoder.dispose();
  }
}

/**
 * The clip's soundtrack as mono windows of about `windowMs`, decoded with the
 * browser's own audio decoder ({@link soundtrackWindows} through
 * {@link mediabunnyDecoder}).
 *
 * @throws With the signal's reason once it aborts.
 */
export async function* extractAudioWindows(
  file: Blob,
  windowMs: number,
  options: { signal?: AbortSignal; maxSampleRate?: number } = {},
): AsyncGenerator<SoundtrackWindow> {
  const decoder = mediabunnyDecoder(file);
  try {
    yield* soundtrackWindows(decoder, windowMs, options);
  } finally {
    decoder.dispose();
  }
}

/** One sampled frame from a live track, after its frame has been copied and closed. */
interface SampledSource {
  /** Milliseconds from the track's first sampled frame. */
  tMs: number;
  /** Copy the open frame synchronously, then close it before this returns. */
  copy(draw: (frame: VideoFrame) => void): void;
}

/**
 * Read a live track at `fps`, handing each sampled frame to a synchronous copy callback and closing it at once.
 * The reader and frame pacing live here, so every live capture shares one frame-lifetime rule.
 */
async function* sampledFrames(
  track: MediaStreamTrack,
  policy: { fps: number; signal?: AbortSignal; onEnded?: () => void },
): AsyncGenerator<SampledSource> {
  if (track.readyState === 'ended') {
    policy.onEnded?.();
    return;
  }
  const Processor = (globalThis as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } }).MediaStreamTrackProcessor;
  if (!Processor) throw new Error('This browser cannot read frames from a camera track.');
  const reader = new Processor({ track }).readable.getReader();
  const interval = 1_000_000 / policy.fps;
  let first: number | null = null;
  let next = 0;
  let ended = false;
  // Cancelling settles a read still waiting on the track, so an abort or OS stop never waits for a frame.
  const stop = () => { void reader.cancel().catch(() => undefined); };
  const onEnded = () => {
    if (ended) return;
    ended = true;
    stop();
    policy.onEnded?.();
  };
  track.addEventListener?.('ended', onEnded);
  policy.signal?.addEventListener('abort', stop, { once: true });
  try {
    while (!policy.signal?.aborted && !ended) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) {
        if (!policy.signal?.aborted) onEnded();
        break;
      }
      let sampled = false;
      let tMs = 0;
      try {
        first ??= frame.timestamp;
        const elapsed = frame.timestamp - first;
        if (elapsed < next) continue;
        // The next sample time after this frame, so a late frame never lets a burst through behind it.
        next = (Math.floor(elapsed / interval) + 1) * interval;
        tMs = Math.round((frame.timestamp - first) / 1000);
        sampled = true;
      } finally {
        if (!sampled) frame.close();
      }
      let closed = false;
      const close = () => { if (!closed) { closed = true; frame.close(); } };
      try {
        yield {
          tMs,
          copy(draw: (frame: VideoFrame) => void) { try { draw(frame); } finally { close(); } },
        };
      } finally {
        close();
      }
    }
  } finally {
    track.removeEventListener?.('ended', onEnded);
    policy.signal?.removeEventListener('abort', stop);
    await reader.cancel().catch(() => undefined);
  }
}

type CaptureMode =
  | { kind: 'all' }
  | { kind: 'gated'; profile: VideoGateProfile; startedAt: number; now: () => number };

interface CaptureGroupPolicy {
  fps: number;
  groupSize: number;
  frameEdgePx: number;
  detailEdgePx?: number;
  gateEdgePx?: number;
  mode: CaptureMode;
  /** Whether a trailing group smaller than `groupSize` is yielded at the end (clip sampling), or dropped (live). */
  flushPartial: boolean;
  signal?: AbortSignal;
  onEnded?: () => void;
  onCaptureStatus?: (status: CaptureStatus) => void;
}

interface CapturedGroup {
  frames: SampledFrame[];
  detail?: Uint8Array;
  changedPixels?: number;
  /** Track-clock time of the first frame in this group that passed the gate. */
  changedAt?: number;
}

/** Paint one frame into a canvas of the given size; the only place captureGroups creates a canvas for drawing. */
function paintFrame(frame: CanvasImageSource, width: number, height: number, readFrequently: boolean): { canvas: OffscreenCanvas; context: OffscreenCanvasRenderingContext2D } {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', readFrequently ? { willReadFrequently: true } : undefined)!;
  context.drawImage(frame, 0, 0, width, height);
  return { canvas, context };
}

/** The one live capture procedure: sample frames, size and encode them, gate them when asked, and group them. */
async function* captureGroups(track: MediaStreamTrack, policy: CaptureGroupPolicy): AsyncGenerator<CapturedGroup> {
  let group: { tMs: number; width: number; height: number; gateWidth: number; gateHeight: number; luma?: Uint8Array; canvas: OffscreenCanvas; detail?: OffscreenCanvas; changedPixels: number; passed: boolean }[] = [];
  let baseline: { luma: Uint8Array; width: number; height: number } | undefined;
  let previousTime: number | undefined;
  let sampled = 0;
  let rejected = 0;
  let lastSampleAt = 0;
  let lastEmitAt: number | undefined;
  let lastChangedPixels: number | undefined;
  let lastChangedAt: number | undefined;
  const reportStatus = (): void => {
    policy.onCaptureStatus?.({
      sampled, rejected, lastSampleAt,
      ...(lastEmitAt !== undefined ? { lastEmitAt } : {}),
      ...(lastChangedPixels !== undefined ? { lastChangedPixels } : {}),
      ...(lastChangedAt !== undefined ? { lastChangedAt } : {}),
    });
  };
  for await (const sample of sampledFrames(track, {
    fps: policy.fps,
    ...(policy.signal ? { signal: policy.signal } : {}),
    ...(policy.onEnded ? { onEnded: policy.onEnded } : {}),
  })) {
    let canvas!: OffscreenCanvas;
    let detail: OffscreenCanvas | undefined;
    let luma: Uint8Array | undefined;
    let size!: { width: number; height: number };
    let gateSize!: { width: number; height: number };
    let resized = false;
    sample.copy((frame) => {
      size = fitEdge(frame.displayWidth, frame.displayHeight, policy.frameEdgePx);
      gateSize = policy.mode.kind === 'gated'
        ? fitEdge(frame.displayWidth, frame.displayHeight, policy.gateEdgePx ?? policy.frameEdgePx)
        : size;
      resized = (group.length > 0 && (group[0]!.width !== size.width || group[0]!.height !== size.height ||
          group[0]!.gateWidth !== gateSize.width || group[0]!.gateHeight !== gateSize.height))
        || (baseline !== undefined && (baseline.width !== gateSize.width || baseline.height !== gateSize.height));
      const sameGate = gateSize.width === size.width && gateSize.height === size.height;
      const painted = paintFrame(frame, size.width, size.height, policy.mode.kind === 'gated' && sameGate);
      canvas = painted.canvas;
      if (policy.mode.kind === 'gated') {
        const gate = sameGate ? painted : paintFrame(frame, gateSize.width, gateSize.height, true);
        luma = lumaFromRgba(gate.context.getImageData(0, 0, gateSize.width, gateSize.height).data);
      }
      const positionInGroup = resized ? 1 : group.length + 1;
      if (policy.detailEdgePx !== undefined && positionInGroup === policy.groupSize) {
        const detailSize = fitEdge(frame.displayWidth, frame.displayHeight, policy.detailEdgePx);
        if (detailSize.width !== size.width || detailSize.height !== size.height) {
          detail = paintFrame(frame, detailSize.width, detailSize.height, false).canvas;
        }
      }
    });
    if (resized) {
      group = [];
      baseline = undefined;
    }
    let tMs = sample.tMs;
    if (policy.mode.kind === 'gated') {
      tMs = Math.max(previousTime === undefined ? 0 : previousTime + 1, Math.max(0, Math.round(policy.mode.now() - policy.mode.startedAt)));
      previousTime = tMs;
    }
    const gateProfile = policy.mode.kind === 'gated' ? gateProfileAtEdge(policy.mode.profile, Math.max(gateSize.width, gateSize.height)) : undefined;
    const gate = policy.mode.kind === 'gated' && luma ? gateFrame(baseline?.luma, luma, gateProfile!) : { changedPixels: 0, passed: true };
    if (policy.mode.kind === 'gated') {
      lastChangedPixels = gate.changedPixels;
      if (gate.passed) lastChangedAt = tMs;
    }
    sampled += 1;
    lastSampleAt = tMs;
    group.push({ tMs, width: size.width, height: size.height, gateWidth: gateSize.width, gateHeight: gateSize.height, luma, canvas, detail, changedPixels: gate.changedPixels, passed: gate.passed });
    let out: CapturedGroup | undefined;
    if (group.length === policy.groupSize) {
      const sending = group;
      group = [];
      if (policy.mode.kind !== 'gated' || baseline === undefined || sending.some((item) => item.passed)) {
        const changedPixels = policy.mode.kind === 'gated' && baseline !== undefined ? Math.max(...sending.map((item) => item.changedPixels)) : undefined;
        const changedAt = policy.mode.kind === 'gated' ? sending.find((item) => item.passed)?.tMs : undefined;
        const latest = sending.at(-1)!;
        const encoded = await encodeGroup(sending, policy.detailEdgePx !== undefined ? latest.detail : undefined);
        const detail = encoded.detail;
        if (!policy.signal?.aborted) {
          lastEmitAt = latest.tMs;
          out = {
            frames: encoded.frames,
            ...(detail ? { detail } : {}),
            ...(changedPixels !== undefined ? { changedPixels } : {}),
            ...(changedAt !== undefined ? { changedAt } : {}),
          };
        }
        if (policy.mode.kind === 'gated' && latest.luma) baseline = { luma: latest.luma, width: latest.gateWidth, height: latest.gateHeight };
      } else {
        rejected += 1;
      }
    }
    reportStatus();
    if (out) yield out;
  }
  if (policy.flushPartial && group.length > 0) {
    yield { frames: (await encodeGroup(group)).frames };
  }
}

/**
 * The streaming seam: frames from a live track (a camera or screen share), in groups, each group to be ingested
 * and composed as one live capture with no source.
 *
 * @throws Where the browser cannot read frames from a track
 *         (`MediaStreamTrackProcessor` — Chromium and Electron have it).
 */
export async function* captureFrames(
  track: MediaStreamTrack,
  policy: { fps: number; groupSize: number; maxEdgePx: number; signal?: AbortSignal },
): AsyncGenerator<SampledFrame[]> {
  for await (const group of captureGroups(track, {
    fps: policy.fps,
    groupSize: policy.groupSize,
    frameEdgePx: policy.maxEdgePx,
    mode: { kind: 'all' },
    flushPartial: true,
    ...(policy.signal ? { signal: policy.signal } : {}),
  })) {
    yield group.frames;
  }
}

/** A group of live frames ready to upload: the frame-edge JPEGs, their times, the detail JPEG, and telemetry. */
export interface CapturedLiveGroup {
  frames: SampledFrame[];
  /** Detail JPEG when distinct from the latest frame; absent when the latest frame is the detail. */
  detail?: Uint8Array;
  changedPixels?: number;
  /** Track-clock time of the first frame in this group that passed the gate. */
  changedAt?: number;
}

export interface LiveCapturePolicy {
  fps: number;
  groupSize: number;
  frameEdgePx: number;
  detailEdgePx: number;
  gateEdgePx?: number;
  profile: VideoGateProfile;
  startedAt: number;
  now?: () => number;
  signal?: AbortSignal;
  onEnded?: () => void;
  onCaptureStatus?: (status: CaptureStatus) => void;
}

/**
 * Capture a live video track as gated groups: 1 fps frames grouped by `groupSize`, compared in luma before any
 * JPEG, with the latest frame of a sent group encoded at `detailEdgePx`. The first group always sends; later
 * groups send when any frame moved enough pixels. A partial group is dropped on stop or track end.
 */
export async function* captureLiveFrames(
  track: MediaStreamTrack,
  policy: LiveCapturePolicy,
): AsyncGenerator<CapturedLiveGroup> {
  if (!Number.isSafeInteger(policy.groupSize) || policy.groupSize < 1) {
    throw new RangeError(`captureLiveFrames: groupSize must be a positive whole number, not ${String(policy.groupSize)}`);
  }
  for await (const group of captureGroups(track, {
    fps: policy.fps,
    groupSize: policy.groupSize,
    frameEdgePx: policy.frameEdgePx,
    detailEdgePx: policy.detailEdgePx,
    ...(policy.gateEdgePx !== undefined ? { gateEdgePx: policy.gateEdgePx } : {}),
    mode: { kind: 'gated', profile: policy.profile, startedAt: policy.startedAt, now: policy.now ?? (() => Date.now()) },
    flushPartial: false,
    ...(policy.signal ? { signal: policy.signal } : {}),
    ...(policy.onEnded ? { onEnded: policy.onEnded } : {}),
    ...(policy.onCaptureStatus ? { onCaptureStatus: policy.onCaptureStatus } : {}),
  })) {
    yield {
      frames: group.frames,
      ...(group.detail ? { detail: group.detail } : {}),
      ...(group.changedPixels !== undefined ? { changedPixels: group.changedPixels } : {}),
      ...(group.changedAt !== undefined ? { changedAt: group.changedAt } : {}),
    };
  }
}
