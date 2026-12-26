/**
 * The generic live video feeder: the source-parameterized pixel gate before JPEG, grouping at 1 fps, uploads of
 * the group at its frame edge (640 px camera and OCR screen, 1280 px screen fallback), the latest frame at 1280 px
 * detail, and clean teardown.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { suspend } from 'effection';
import { beginScope } from '../src/scope';
import { countChangedPixels, gateFrame, gateProfileAtEdge } from '@lloyal-labs/media';
import { DEFAULT_CAMERA_GATE, SCREEN_GATE, videoCapture } from '../src/video-capture';
import type { VideoCaptureOptions } from '../src/video-capture';
import type { LiveFrames } from '@lloyal-labs/binding';
import { ingestMedia } from '@lloyal-labs/media';

vi.mock('@lloyal-labs/media', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lloyal-labs/media')>();
  return { ...actual, ingestMedia: vi.fn() };
});

const ROOT_TYPE = 'application/vnd.oci.image.manifest.v1+json';

interface FakeFrame {
  id: number;
  timestamp: number;
  displayWidth: number;
  displayHeight: number;
  luma: number;
  closes: number;
  close(): void;
}

class FakeCanvas {
  static made: FakeCanvas[] = [];
  width: number;
  height: number;
  frame: FakeFrame | undefined;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    FakeCanvas.made.push(this);
  }
  getContext() {
    return {
      drawImage: (frame: FakeFrame) => { this.frame = frame; },
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        const v = this.frame?.luma ?? 0;
        for (let i = 0; i < data.length; i += 4) { data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255; }
        return { data, width: w, height: h };
      },
    };
  }
  async convertToBlob(): Promise<Blob> {
    const w = this.width, h = this.height, id = this.frame?.id ?? 0;
    return new Blob([new Uint8Array([w & 255, w >> 8, h & 255, h >> 8, id])]);
  }
}

function frame(id: number, timestamp: number, luma: number): FakeFrame {
  return { id, timestamp, displayWidth: 1280, displayHeight: 720, luma, closes: 0, close() { this.closes += 1; } };
}

/** Install Chromium's frame processor and canvas on fakes; frames may be fed now or held open for an OS stop. */
function installFrames(frames: readonly FakeFrame[], { stall = false } = {}) {
  let controller: ReadableStreamDefaultController<FakeFrame> | undefined;
  (globalThis as Record<string, unknown>).MediaStreamTrackProcessor = class {
    readable: ReadableStream<FakeFrame>;
    constructor() {
      this.readable = new ReadableStream({
        start(c) {
          controller = c;
          if (!stall) { frames.forEach((f) => c.enqueue(f)); c.close(); }
        },
      });
    }
  };
  (globalThis as Record<string, unknown>).OffscreenCanvas = FakeCanvas;
  return {
    push(f: FakeFrame) { controller!.enqueue(f); },
  };
}

function fakeTrack() {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    readyState: 'live',
    stop: vi.fn(() => { track.readyState = 'ended'; }),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => { listeners.get(type)?.delete(listener); }),
    end() {
      track.readyState = 'ended';
      for (const listener of [...(listeners.get('ended') ?? [])]) listener();
    },
  };
  return track as unknown as MediaStreamTrack & { end(): void; stop: ReturnType<typeof vi.fn> };
}

async function until(seen: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (seen()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('condition was never met');
}

const widthOf = (bytes: Uint8Array): number => (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
const digest = (n: number): string => `sha256:${n.toString(16).padStart(64, '0')}`;

let uploads: { origin: string; bytes: Uint8Array; signal: AbortSignal | undefined }[] = [];

function installIngest() {
  uploads = [];
  vi.mocked(ingestMedia).mockImplementation((origin, bytes, options) => {
    uploads.push({ origin, bytes, signal: options?.signal });
    return Promise.resolve({ mediaType: ROOT_TYPE, digest: digest(uploads.length), size: bytes.length });
  });
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).MediaStreamTrackProcessor;
  delete (globalThis as Record<string, unknown>).OffscreenCanvas;
  FakeCanvas.made = [];
  vi.clearAllMocks();
});

describe('the pixel-difference gate', () => {
  it('skips a screen caret-sized change and passes a changed sender domain', () => {
    const before = new Uint8Array(1000);
    const caret = new Uint8Array(1000);
    for (let i = 0; i < 16; i += 1) caret[i] = 255;
    const domain = new Uint8Array(1000);
    for (let i = 0; i < 73; i += 1) domain[i] = 255;
    expect(countChangedPixels(before, caret, SCREEN_GATE.lumaStep)).toBe(16);
    expect(gateFrame(before, caret, SCREEN_GATE).passed).toBe(false);
    expect(countChangedPixels(before, domain, SCREEN_GATE.lumaStep)).toBe(73);
    expect(gateFrame(before, domain, SCREEN_GATE).passed).toBe(true);
  });

  it('preserves an explicit zero threshold when scaling', () => {
    expect(gateProfileAtEdge({ lumaStep: 16, minPixels: 0 }, 1280).minPixels).toBe(0);
  });

  it('scales the screen gate threshold to the actual 640 px frame edge', () => {
    const scaled = gateProfileAtEdge(SCREEN_GATE, 640);
    expect(scaled.minPixels).toBe(40);
    const before = new Uint8Array(640 * 360);
    const partial = new Uint8Array(before.length);
    for (let i = 0; i < 20; i += 1) partial[i] = 255;
    expect(gateFrame(before, partial, scaled).passed).toBe(false);
    for (let i = 0; i < 40; i += 1) partial[i] = 255;
    expect(gateFrame(before, partial, scaled).passed).toBe(true);
  });

  it('has a camera profile more tolerant of noise, skipping subtle noise and passing large motion', () => {
    expect(DEFAULT_CAMERA_GATE.lumaStep).toBeGreaterThan(SCREEN_GATE.lumaStep);
    expect(DEFAULT_CAMERA_GATE.minPixels).toBeGreaterThan(SCREEN_GATE.minPixels);
    const before = new Uint8Array(1000);
    const noise = new Uint8Array(1000);
    for (let i = 0; i < 120; i += 1) noise[i] = 20;
    const motion = new Uint8Array(1000);
    for (let i = 0; i < 400; i += 1) motion[i] = 80;
    expect(gateFrame(before, noise, DEFAULT_CAMERA_GATE).passed).toBe(false);
    expect(gateFrame(before, motion, DEFAULT_CAMERA_GATE).passed).toBe(true);
  });
});

describe('capturing a live video track', () => {
  it('sends the first screen group at 640 px plus 1280 px detail, skips an unchanged group, and sends a changed one', async () => {
    installIngest();
    const frames = [
      frame(1, 0, 10), frame(2, 1_000_000, 10),
      frame(3, 2_000_000, 10), frame(4, 3_000_000, 10),
      frame(5, 4_000_000, 200), frame(6, 5_000_000, 10),
    ];
    installFrames(frames);
    const track = fakeTrack();
    const sent: Omit<LiveFrames, 'type' | 'track'>[] = [];
    let now = 1000;
    const scope = beginScope();
    const task = scope.run(function* () { yield* videoCapture({
      source: { source: 'screen', track },
      origin: 'http://content',
      groupSize: 2,
      ocr: true,
      startedAt: 1000,
      now: () => { const value = now; now += 1000; return value; },
      onFrames: (payload) => sent.push(payload),
      onEnded: () => {},
    }); yield* suspend(); });
    await until(() => sent.length === 2);
    await scope.halt();
    await task.catch(() => {});

    expect(sent).toHaveLength(2);
    expect(sent[0]!.times).toEqual([0, 1000]);
    expect(sent[0]!.roots).toHaveLength(2);
    expect(sent[0]!.changedPixels).toBeUndefined();
    expect(sent[1]!.times).toEqual([4000, 5000]);
    expect(sent[1]!.roots).toHaveLength(2);
    expect(sent[1]!.changedPixels).toBe(1280 * 720);
    expect(uploads.map((upload) => widthOf(upload.bytes))).toEqual([640, 640, 1280, 640, 640, 1280]);
    expect(sent[0]!.detail).not.toBe(sent[0]!.roots.at(-1));
    expect(sent[1]!.detail).not.toBe(sent[1]!.roots.at(-1));
    expect(uploads.every((upload) => upload.origin === 'http://content' && upload.signal !== undefined)).toBe(true);
    expect(frames.every((f) => f.closes === 1)).toBe(true);
  });

  it('keeps 1280 px screen frames when the harness has no OCR service', async () => {
    installIngest();
    const frames = [frame(1, 0, 10), frame(2, 1_000_000, 10), frame(3, 2_000_000, 200), frame(4, 3_000_000, 10)];
    installFrames(frames);
    const track = fakeTrack();
    const sent: Omit<LiveFrames, 'type' | 'track'>[] = [];
    let now = 1000;
    const scope = beginScope();
    const task = scope.run(function* () { yield* videoCapture({
      source: { source: 'screen', track },
      origin: 'http://content',
      groupSize: 2,
      startedAt: 1000,
      now: () => { const value = now; now += 1000; return value; },
      onFrames: (payload) => sent.push(payload),
      onEnded: () => {},
    }); yield* suspend(); });
    await until(() => sent.length === 2);
    await scope.halt();
    await task.catch(() => {});
    expect(uploads.map((upload) => widthOf(upload.bytes))).toEqual([1280, 1280, 1280, 1280]);
    expect(sent[0]!.detail).toBe(sent[0]!.roots.at(-1));
    expect(sent[1]!.changedPixels).toBe(1280 * 720);
  });

  it('supports single-frame groups and a camera source', async () => {
    installIngest();
    const frames = [frame(1, 0, 10), frame(2, 1_000_000, 10), frame(3, 2_000_000, 200)];
    installFrames(frames);
    const track = fakeTrack();
    const sent: { times: readonly number[]; roots: readonly unknown[]; detail: unknown; changedPixels?: number }[] = [];
    let now = 1000;
    const scope = beginScope();
    const task = scope.run(function* () { yield* videoCapture({
      source: { source: 'camera', track },
      origin: 'http://content',
      groupSize: 1,
      startedAt: 1000,
      now: () => { const value = now; now += 1000; return value; },
      onFrames: (payload) => sent.push(payload),
      onEnded: () => {},
    }); yield* suspend(); });
    await until(() => sent.length === 2);
    await scope.halt();
    await task.catch(() => {});
    expect(sent.map((p) => p.times)).toEqual([[0], [2000]]);
    expect(sent.every((p) => p.roots.length === 1)).toBe(true);
    expect(sent[0]!.changedPixels).toBeUndefined();
    expect(sent[1]!.changedPixels).toBe(640 * 360);
    expect(uploads.map((upload) => widthOf(upload.bytes))).toEqual([640, 1280, 640, 1280]);
  });

  it('clamps frame times to stay non-decreasing when the wall clock jitters', async () => {
    installIngest();
    const frames = [frame(1, 0, 10), frame(2, 1_000_000, 200)];
    installFrames(frames);
    const track = fakeTrack();
    const sent: { times: readonly number[] }[] = [];
    const readings = [2000, 1500];
    const scope = beginScope();
    const task = scope.run(function* () { yield* videoCapture({
      source: { source: 'screen', track },
      origin: 'http://content',
      groupSize: 1,
      startedAt: 1000,
      now: () => readings.shift() ?? 1500,
      onFrames: (payload) => sent.push(payload),
      onEnded: () => {},
    }); yield* suspend(); });
    await until(() => sent.length === 2);
    await scope.halt();
    await task.catch(() => {});
    expect(sent.map((p) => p.times)).toEqual([[1000], [1001]]);
  });

  it('resets the baseline on start and stop, so the first group of a new track always sends', async () => {
    installIngest();
    const run = async (source: 'screen' | 'camera') => {
      installFrames([frame(1, 0, 100)]);
      const track = fakeTrack();
      const sent: unknown[] = [];
      const scope = beginScope();
      const task = scope.run(function* () { yield* videoCapture({
        source: { source, track }, origin: 'http://content', groupSize: 1, startedAt: 1000, now: () => 1000,
        onFrames: (payload) => sent.push(payload), onEnded: () => {},
      }); yield* suspend(); });
      await until(() => sent.length === 1);
      await scope.halt();
      await task.catch(() => {});
      return sent.length;
    };
    expect(await run('screen')).toBe(1);
    expect(await run('camera')).toBe(1);
  });

  it('aborts an in-flight upload when the scope halts, and sends nothing after it', async () => {
    let aborted = false;
    let started = false;
    vi.mocked(ingestMedia).mockImplementation(((_origin, _bytes, options) => new Promise((_, reject) => {
      started = true;
      options?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    })) as typeof ingestMedia);
    installFrames([frame(1, 0, 10)]);
    const track = fakeTrack();
    const sent: unknown[] = [];
    const scope = beginScope();
    const task = scope.run(function* () { yield* videoCapture({
      source: { source: 'screen', track }, origin: 'http://content', groupSize: 1, startedAt: 1000, now: () => 1000,
      onFrames: (payload) => sent.push(payload), onEnded: () => {},
    }); yield* suspend(); });
    await until(() => started);
    await scope.halt();
    await task.catch(() => {});
    expect(aborted).toBe(true);
    expect(sent).toEqual([]);
    expect(track.stop).toHaveBeenCalled();
  });

  it('discards a partial group and cleans up when the OS ends the track', async () => {
    installIngest();
    installFrames([], { stall: true });
    const track = fakeTrack();
    const sent: unknown[] = [];
    const ended: unknown[] = [];
    const scope = beginScope();
    const task = scope.run(function* () { yield* videoCapture({
      source: { source: 'screen', track }, origin: 'http://content', groupSize: 2, startedAt: 1000, now: () => 1000,
      onFrames: (payload) => sent.push(payload), onEnded: (why) => ended.push(why),
    }); yield* suspend(); });
    await new Promise((resolve) => setTimeout(resolve, 5));
    track.end();
    await until(() => ended.length === 1);
    await scope.halt();
    await task.catch(() => {});
    expect(sent).toEqual([]);
    expect(track.stop).toHaveBeenCalled();
  });
});
