// @vitest-environment jsdom
/**
 * Listening on a page, as a call's controls see it: off until the harness says it hears, the microphone captured at
 * the rate the harness hears at and sent on the page's stream, what is being said shown as it is said, and what
 * the harness says on that stream heard.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LiveCapabilities, LiveStreamEvent } from '@lloyal-labs/binding';
import { HarnessProvider } from '../src/provider';
import { useListening } from '../src/listening';
import { liveCapture } from '../src/live-capture';
import { livePlayback } from '../src/live-playback';
import type { TrackSamples } from '../src/live-playback';
import { liveHarness } from './live-harness';

vi.mock('../src/live-capture', () => ({ liveCapture: vi.fn() }));
vi.mock('../src/live-playback', () => ({ livePlayback: vi.fn() }));

const HEARS: LiveCapabilities = { enabled: true, retain: false, transcription: { model: 'Transcription', sampleRate: 16_000, bias: 'decode' } };

/** The smallest call: one control and the captions, drawn from the hook's state as a real one would be. */
function Call() {
  const listening = useListening({ workletUrl: '/assets/pcm-worklet.js' });
  const on = listening.phase === 'starting' || listening.phase === 'listening';
  return createElement('div', null,
    createElement('button', {
      'aria-label': on ? 'End' : 'Call',
      'data-enabled': String(listening.enabled),
      'data-phase': listening.phase,
      'data-level': String(listening.level),
      disabled: !listening.available,
      onClick: () => (on ? listening.stop() : listening.start()),
    }),
    createElement('ol', null, listening.captions.map((caption) => createElement('li', { key: caption.id, 'data-final': String(caption.final) }, caption.text))),
    listening.error && createElement('span', { role: 'alert' }, listening.error),
  );
}

/** The microphone the test watches: each capture asked for, and how it opens, sounds, fails or is lost. */
function microphone() {
  const captures: { opts: Parameters<typeof liveCapture>[0]; opens(): void; refuses(error: Error): void }[] = [];
  vi.mocked(liveCapture).mockImplementation((opts) => new Promise<void>((opens, refuses) => { captures.push({ opts, opens, refuses }); }));
  return captures;
}

/** The audio device the test watches: each one taken, what it was given to play, and when it was let go. */
function speaker() {
  const devices: { played: { track: string; samples: TrackSamples; rate: number }[]; closed: boolean }[] = [];
  vi.mocked(livePlayback).mockImplementation(() => {
    const device = { played: [] as { track: string; samples: TrackSamples; rate: number }[], closed: false };
    devices.push(device);
    return {
      play: (track, samples, rate) => { device.played.push({ track, samples, rate }); },
      played: () => 0,
      onIdle: () => () => {},
      stop: () => {},
      close: () => { device.closed = true; },
    };
  });
  return devices;
}

const AGENT: LiveStreamEvent = { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 };
const spoken = (startSample: number): LiveStreamEvent => ({ type: 'audio', track: 'agent', startSample, pcm: new Float32Array(480) });

const said = (id: string, text: string, type: 'hearing' | 'heard' = 'hearing'): LiveStreamEvent =>
  ({ type, id, track: 'user', startSample: 0, endSample: 1600, text });

describe('listening on a page', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
  afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

  async function setup(answer: LiveCapabilities | null = HEARS) {
    const harness = liveHarness({ answer });
    const captures = microphone();
    const devices = speaker();
    container = document.createElement('div'); document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(HarnessProvider, { bridge: harness.bridge, initialState: {}, reduce: (s: object) => s, children: createElement(Call) })));
    return { ...harness, captures, devices };
  }
  const control = (): HTMLButtonElement => container.querySelector('button')!;
  const press = (): Promise<void> => act(async () => control().click());
  const captions = (): [string, string][] => [...container.querySelectorAll('li')].map((li) => [li.textContent ?? '', li.getAttribute('data-final') ?? '']);
  const sound = (stream: { said: { type: string }[] }) => stream.said.map((message) => {
    const m = message as { type: string; startSample?: number; pcm?: Float32Array };
    return m.type === 'audio' ? `audio ${m.startSample}+${m.pcm!.length}` : m.type;
  });
  /** A call that is under way: the control pressed and the microphone open. */
  async function calling() {
    const page = await setup();
    await press();
    await act(async () => page.captures[0]!.opens());
    return page;
  }

  it('keeps the control off until the harness answers, and on only where it hears', async () => {
    const { push } = await setup(null);
    expect(control().disabled).toBe(true);
    expect(control().getAttribute('data-enabled')).toBe('undefined');
    await act(async () => push({ type: 'live:capabilities', capabilities: HEARS }));
    expect(control().disabled).toBe(false);
    act(() => root.unmount());
    await setup({ enabled: true, retain: false, speech: { model: 'Speech', sampleRate: 24_000, voice: false } });
    expect(control().getAttribute('data-enabled')).toBe('false');
  });

  it('captures at the rate the harness hears at, and is listening once the microphone is open', async () => {
    const { captures } = await setup();
    await press();
    expect(control().getAttribute('data-phase')).toBe('starting');
    expect(captures[0]!.opts).toMatchObject({ workletUrl: '/assets/pcm-worklet.js', sampleRate: 16_000 });
    await act(async () => captures[0]!.opens());
    expect(control().getAttribute('data-phase')).toBe('listening');
  });

  it('sends what the microphone hears on the page\'s stream as its own track, and shows how loud it is', async () => {
    const { captures, streams } = await calling();
    await act(async () => { captures[0]!.opts.onSound(new Float32Array(1600), 0.4); captures[0]!.opts.onSound(new Float32Array(1600), 0.2); });
    expect(streams[0]!.said[0]).toEqual({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 });
    expect(sound(streams[0]!)).toEqual(['track', 'audio 0+1600', 'audio 1600+1600']);
    expect(control().getAttribute('data-level')).toBe('0.2');
  });

  it('shows what is being said as it is said, each telling replacing the last, and marks what was said for good', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say(said('user-1', 'A lot of')));
    await act(async () => streams[0]!.say(said('user-1', 'A latte has more')));
    expect(captions()).toEqual([['A latte has more', 'false']]);
    await act(async () => { streams[0]!.say(said('user-1', 'A latte has more milk.', 'heard')); streams[0]!.say(said('user-2', 'And')); });
    expect(captions()).toEqual([['A latte has more milk.', 'true'], ['And', 'false']]);
  });

  it('on End: lets the microphone go, sends no more sound, and still shows what was said, the last of it included', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say(said('user-1', 'Goodbye')));
    await press();
    expect(captures[0]!.opts.signal.aborted).toBe(true);
    expect(control().getAttribute('data-phase')).toBe('idle');
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    expect(sound(streams[0]!)).toEqual(['track', 'audio 0+1600']);
    await act(async () => streams[0]!.say(said('user-1', 'Goodbye.', 'heard')));
    expect(captions()).toEqual([['Goodbye.', 'true']]);
  });

  it('on the next call: starts with nothing shown, and goes on with the same track where it left off', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say(said('user-1', 'First call.', 'heard')));
    await press();
    await press();
    expect(captions()).toEqual([]);
    await act(async () => { captures[1]!.opens(); captures[1]!.opts.onSound(new Float32Array(800), 0.1); });
    expect(sound(streams[0]!)).toEqual(['track', 'audio 0+1600', 'audio 1600+800']);
  });

  it('plays what the harness says on the call\'s stream, on an audio device taken by the press that started the call', async () => {
    const { captures, streams, devices } = await setup();
    expect(devices).toHaveLength(0);
    await press();
    expect(devices).toHaveLength(1);
    await act(async () => { captures[0]!.opens(); captures[0]!.opts.onSound(new Float32Array(1600), 0.1); });
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(spoken(0)); streams[0]!.say(spoken(480)); });
    expect(devices[0]!.played.map(({ samples, rate }) => [samples.startSample, samples.pcm.length, rate])).toEqual([[0, 480, 24_000], [480, 480, 24_000]]);
  });

  it('plays each participant the harness speaks as on its own track, so two sound together', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => {
      streams[0]!.say(AGENT);
      streams[0]!.say({ type: 'track', track: 'guide', participant: 'guide', sampleRate: 24_000 });
      streams[0]!.say(spoken(0));
      streams[0]!.say({ type: 'audio', track: 'guide', startSample: 0, pcm: new Float32Array(240) });
    });
    expect(devices[0]!.played.map(({ track, samples }) => [track, samples.startSample, samples.pcm.length])).toEqual([['agent', 0, 480], ['guide', 0, 240]]);
  });

  it('on End: lets the audio device go with the microphone, and plays nothing the harness says after it', async () => {
    const { streams, captures, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(spoken(0)); });
    await press();
    expect(devices[0]!.closed).toBe(true);
    await act(async () => streams[0]!.say(spoken(480)));
    expect(devices[0]!.played).toHaveLength(1);
    await press();
    expect(devices).toHaveLength(2);
    await act(async () => streams[0]!.say(spoken(960)));
    expect(devices[1]!.played.map(({ samples }) => samples.startSample)).toEqual([960]);
  });

  it('lets the audio device go when the stream ends under the call', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.end());
    expect(devices[0]!.closed).toBe(true);
  });

  it('says why in a sentence when the microphone is refused, and when it goes away under the call', async () => {
    const { captures } = await setup();
    await press();
    await act(async () => captures[0]!.refuses(new Error('Microphone access was refused. Allow it for this app, then try again.')));
    expect(container.querySelector('[role=alert]')?.textContent).toBe('Microphone access was refused. Allow it for this app, then try again.');
    expect(control().getAttribute('data-phase')).toBe('error');
    await press();
    await act(async () => captures[1]!.opens());
    expect(container.querySelector('[role=alert]')).toBeNull();
    await act(async () => captures[1]!.opts.onLost(new Error('The microphone disconnected.')));
    expect(container.querySelector('[role=alert]')?.textContent).toBe('The microphone disconnected.');
  });

  it('lets the microphone go and says so when the stream ends under the call', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.end());
    expect(captures[0]!.opts.signal.aborted).toBe(true);
    expect(control().getAttribute('data-phase')).toBe('error');
    expect(container.querySelector('[role=alert]')?.textContent).toBe('The live stream ended.');
  });
});
