// @vitest-environment jsdom
/**
 * Video on a call: camera off by default, starting and stopping a source, switching sources, and OS-initiated
 * track end clearing video without dropping the call's audio.
 */
import { act, createElement } from 'react';
import { ensure, resource, until } from 'effection';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LiveCapabilities, LiveFrames } from '@lloyal-labs/binding';
import { asAttachment } from '@lloyal-labs/media';
import { HarnessProvider } from '../src/provider';
import { useListening } from '../src/listening';
import type { Listening } from '../src/listening';
import { liveCapture } from '../src/live-capture';
import type { LiveCapture } from '../src/live-capture';
import { livePlayback } from '../src/live-playback';
import { videoCapture } from '../src/video-capture';
import type { VideoCaptureOptions, VideoSource } from '../src/video-capture';
import { liveHarness } from './live-harness';

vi.mock('../src/live-capture', () => ({ liveCapture: vi.fn() }));
vi.mock('../src/live-playback', () => ({ livePlayback: vi.fn() }));
vi.mock('../src/video-capture', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/video-capture')>();
  return { ...actual, videoCapture: vi.fn() };
});

const HEARS: LiveCapabilities = { enabled: true, retain: false, transcription: { model: 'Transcription', sampleRate: 16_000, bias: 'decode' } };
const VISION: LiveCapabilities = { ...HEARS, vision: true };
const ROOT = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 })!;
const DETAIL = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 20 })!;

let drawn: Listening | undefined;

function Call({ camera, screen }: { camera: MediaStreamTrack; screen: MediaStreamTrack }) {
  const listening = useListening({ workletUrl: '/assets/pcm-worklet.js', video: { groupSize: 2 } });
  drawn = listening;
  const on = listening.phase === 'starting' || listening.phase === 'listening';
  return createElement('div', null,
    createElement('button', { 'aria-label': on ? 'End' : 'Call', onClick: () => (on ? listening.stop() : listening.start()) }),
    createElement('button', { 'aria-label': 'Camera', onClick: () => listening.startVideo({ source: 'camera', track: camera }) }),
    createElement('button', { 'aria-label': 'Screen', onClick: () => listening.startVideo({ source: 'screen', track: screen }) }),
    createElement('button', { 'aria-label': 'Stop video', onClick: () => listening.stopVideo() }),
    createElement('span', {
      'data-video': String(listening.video),
      'data-video-enabled': String(listening.videoEnabled),
      'data-video-available': String(listening.videoAvailable),
    }),
  );
}

function microphone() {
  const captures: { aborted: boolean; opens(): void }[] = [];
  vi.mocked(liveCapture).mockImplementation((opts) => resource(function* (provide) {
    const capture = { aborted: false, opens: () => {} };
    captures.push(capture);
    yield* ensure(() => { capture.aborted = true; });
    const opened = yield* until(new Promise<LiveCapture>((resolve) => {
      capture.opens = () => resolve({ mute: () => {} });
    }));
    yield* provide(opened);
  }));
  return captures;
}

function speaker() {
  vi.mocked(livePlayback).mockImplementation(() => ({
    play: () => {}, played: () => 0, sounding: () => false, level: () => 0,
    onPlayed: () => () => {}, onIdle: () => () => {}, onScheduled: () => () => {}, onDropped: () => () => {},
    device: {}, stop: () => {}, close: () => {},
  }));
}

function fakeTrack() {
  const track = { stop: vi.fn(), readyState: 'live' } as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
  return track;
}

function captures() {
  const all: { opts: VideoCaptureOptions; aborted: boolean }[] = [];
  vi.mocked(videoCapture).mockImplementation((opts) => resource<void>(function* (provide) {
    const capture = { opts, aborted: false };
    all.push(capture);
    yield* ensure(() => { capture.aborted = true; opts.source.track.stop(); });
    yield* provide(undefined);
  }));
  return all;
}

describe('video on a call', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
  afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); drawn = undefined; });

  async function setup(
    answer: LiveCapabilities | null = VISION,
    { contentOrigin = 'http://content' as string | null } = {},
  ) {
    const tracks = { camera: fakeTrack(), screen: fakeTrack() };
    const harness = liveHarness({ answer, contentOrigin });
    const captures_ = captures();
    const mics = microphone();
    speaker();
    container = document.createElement('div'); document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(HarnessProvider, {
      bridge: harness.bridge, initialState: {}, reduce: (s: object) => s,
      children: createElement(Call, tracks),
    })));
    return { ...harness, tracks, videoCaptures: captures_, mics };
  }

  const button = (label: string): HTMLButtonElement => container.querySelector(`button[aria-label="${label}"]`)!;
  const press = (label: string): Promise<void> => act(async () => button(label).click());
  const state = () => container.querySelector('span')!;
  const said = (stream: { said: unknown[] }) => (stream.said as ({ type: string } & Record<string, unknown>)[]).filter((message) => message.type !== 'view');
  async function calling() {
    const page = await setup();
    await press('Call');
    await act(async () => page.mics[0]!.opens());
    return page;
  }

  it('starts with camera off, and enables video only when vision and a content origin are available', async () => {
    const noVision = await setup(HEARS);
    await press('Call');
    expect(state().getAttribute('data-video')).toBe('null');
    expect(state().getAttribute('data-video-enabled')).toBe('false');
    expect(state().getAttribute('data-video-available')).toBe('false');
    await press('Camera');
    expect(noVision.tracks.camera.stop).toHaveBeenCalled();
    expect(noVision.videoCaptures).toHaveLength(0);
    act(() => root.unmount());

    const noOrigin = await setup(VISION, { contentOrigin: null });
    await press('Call');
    expect(state().getAttribute('data-video-enabled')).toBe('true');
    expect(state().getAttribute('data-video-available')).toBe('false');
    await press('Camera');
    expect(noOrigin.tracks.camera.stop).toHaveBeenCalled();
    expect(noOrigin.videoCaptures).toHaveLength(0);
    act(() => root.unmount());

    const page = await calling();
    expect(state().getAttribute('data-video')).toBe('null');
    expect(state().getAttribute('data-video-enabled')).toBe('true');
    expect(state().getAttribute('data-video-available')).toBe('true');
    expect(page.videoCaptures).toHaveLength(0);
  });

  it('starts camera on the call stream, sends frames, and stops it without ending audio', async () => {
    const page = await calling();
    await press('Camera');
    expect(state().getAttribute('data-video')).toBe('camera');
    expect(said(page.streams[0]!)[0]).toEqual({ type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' });
    expect(page.videoCaptures).toHaveLength(1);
    expect(page.videoCaptures[0]!.opts).toMatchObject({ origin: 'http://content', groupSize: 2, startedAt: expect.any(Number) });
    expect(page.videoCaptures[0]!.opts.source).toEqual({ source: 'camera', track: page.tracks.camera });

    await act(async () => page.videoCaptures[0]!.opts.onFrames({ roots: [ROOT], times: [0], detail: DETAIL, changedPixels: 73 }));
    expect(said(page.streams[0]!).find((message) => message.type === 'frames')).toEqual({
      type: 'frames', track: 'camera', roots: [ROOT], times: [0], detail: DETAIL, changedPixels: 73,
    });

    await press('Stop video');
    expect(page.tracks.camera.stop).toHaveBeenCalled();
    expect(page.videoCaptures[0]!.aborted).toBe(true);
    expect(said(page.streams[0]!).at(-1)).toEqual({ type: 'end', track: 'camera' });
    expect(state().getAttribute('data-video')).toBe('null');
    expect(state().getAttribute('data-video-enabled')).toBe('true');
    expect(page.mics[0]!.aborted).toBe(false);
    expect(button('End')).toBeTruthy();
  });

  it('clears video state on an OS-initiated track end without ending the call', async () => {
    const page = await calling();
    await press('Camera');
    await act(async () => page.videoCaptures[0]!.opts.onEnded());
    expect(state().getAttribute('data-video')).toBe('null');
    expect(said(page.streams[0]!).at(-1)).toEqual({ type: 'end', track: 'camera' });
    expect(page.tracks.camera.stop).toHaveBeenCalled();
    expect(page.videoCaptures[0]!.aborted).toBe(true);
    expect(page.mics[0]!.aborted).toBe(false);
    expect(button('End')).toBeTruthy();
  });

  it('switches sources by ending the old track before announcing the new one, and names re-activations uniquely', async () => {
    const page = await calling();
    await press('Camera');
    await press('Screen');
    const messages = said(page.streams[0]!);
    expect(messages.filter((m) => m.type === 'track' || m.type === 'end').map((m) => `${m.type} ${String(m.track)}`)).toEqual([
      'track camera', 'end camera', 'track screen',
    ]);
    expect(page.tracks.camera.stop).toHaveBeenCalled();
    expect(page.videoCaptures[0]!.aborted).toBe(true);
    expect(state().getAttribute('data-video')).toBe('screen');
    expect(page.videoCaptures[1]!.opts.source).toEqual({ source: 'screen', track: page.tracks.screen });

    // A late callback from the ended source sends nothing.
    await act(async () => page.videoCaptures[0]!.opts.onFrames({ roots: [ROOT], times: [0], detail: DETAIL }));
    expect(messages.filter((m) => m.type === 'frames')).toHaveLength(0);

    await press('Stop video');
    await press('Camera');
    expect(said(page.streams[0]!).filter((m) => m.type === 'track').at(-1)).toMatchObject({ track: 'camera-2', source: 'camera' });
  });

  it('stops active video on hang-up and on unmount', async () => {
    const page = await calling();
    await press('Camera');
    await press('End');
    expect(page.tracks.camera.stop).toHaveBeenCalled();
    expect(page.videoCaptures[0]!.aborted).toBe(true);
    expect(said(page.streams[0]!).some((m) => m.type === 'end' && m.track === 'camera')).toBe(true);
    expect(state().getAttribute('data-video')).toBe('null');
    act(() => root.unmount());

    const second = await calling();
    await press('Camera');
    act(() => root.unmount());
    expect(second.tracks.camera.stop).toHaveBeenCalled();
    expect(second.videoCaptures[0]!.aborted).toBe(true);
  });

  it('stops a handed-over track immediately when there is no live call', async () => {
    const page = await setup();
    await press('Camera');
    expect(page.tracks.camera.stop).toHaveBeenCalled();
    expect(page.videoCaptures).toHaveLength(0);
    expect(state().getAttribute('data-video')).toBe('null');
  });
});
