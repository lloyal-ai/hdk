// @vitest-environment jsdom
/**
 * Listening on a page, as a call's controls see it: off until the harness says it hears, the microphone captured at
 * the rate the harness hears at and sent on the page's stream, what is being said shown as it is said, and what
 * the harness says on that stream heard.
 */
import { act, createElement } from 'react';
import { ensure, resource, until } from 'effection';
import type { Operation } from 'effection';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LiveCapabilities, LiveStreamEvent } from '@lloyal-labs/binding';
import { HarnessProvider } from '../src/provider';
import { useListening } from '../src/listening';
import type { Listening } from '../src/listening';
import { liveCapture } from '../src/live-capture';
import type { LiveCapture } from '../src/live-capture';
import { livePlayback } from '../src/live-playback';
import type { TrackSamples } from '../src/live-playback';
import { liveHarness } from './live-harness';
import { asAttachment } from '@lloyal-labs/media';

vi.mock('../src/live-capture', () => ({ liveCapture: vi.fn() }));
vi.mock('../src/live-playback', () => ({ livePlayback: vi.fn() }));

/** A root in the content store, as the page has it once something was attached. */
const ROOT = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'c'.repeat(64)}`, size: 312 };

const HEARS: LiveCapabilities = { enabled: true, retain: false, transcription: { model: 'Transcription', sampleRate: 16_000, bias: 'decode' } };

/** The listening the call last drew from, for what a control reads as it draws rather than from state. */
let drawn: Listening | undefined;

/** The smallest call: one control and the captions, drawn from the hook's state as a real one would be. */
function Call() {
  const listening = useListening({ workletUrl: '/assets/pcm-worklet.js' });
  drawn = listening;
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
    createElement('button', { 'aria-label': 'Mute', 'data-muted': String(listening.muted), onClick: () => listening.mute(!listening.muted, 'button') }),
    createElement('button', { 'aria-label': 'Write', onClick: () => listening.write('take a look at this', [asAttachment(ROOT)!]) }),
    createElement('ol', null, listening.captions.map((caption) => createElement('li', {
      key: caption.id, 'data-final': String(caption.final), 'data-participant': caption.participant,
      'data-attachments': String(caption.attachments?.length ?? 0),
    }, caption.text))),
    listening.error && createElement('span', { role: 'alert' }, listening.error),
  );
}

/** The microphone the test watches: each capture asked for, how it opens, sounds, fails or is lost, and each time it
 *  was told to mute or to hear again. */
function microphone() {
  const captures: { opts: Parameters<typeof liveCapture>[0]; mutes: boolean[]; aborted: boolean; opens(): void; refuses(error: Error): void }[] = [];
  vi.mocked(liveCapture).mockImplementation((opts) => resource(function* (provide) {
    const capture: (typeof captures)[number] = {
      opts, mutes: [], aborted: false,
      refuses: () => {},
      opens: () => {},
    };
    captures.push(capture);
    yield* ensure(() => { capture.aborted = true; });
    const opened = yield* until(new Promise<LiveCapture>((resolve, reject) => {
      capture.opens = () => resolve({ mute: (muted: boolean) => { capture.mutes.push(muted); } });
      capture.refuses = reject;
    }));
    yield* provide(opened);
  }));
  return captures;
}

/** The audio device the test watches: each one taken, what it was given to play, and when it was let go. */
function speaker() {
  const devices: {
    played: { track: string; samples: TrackSamples; rate: number }[];
    stopped: (string | undefined)[];
    closed: boolean;
    /** Where each track has sounded to, as the test says. */
    at: Map<string, number>;
    /** How loud each track is sounding now, as the test says. */
    loud: Map<string, number>;
    /** A piece of a track ends, having sounded to `sample`. */
    sounds(track: string, sample: number): void;
  }[] = [];
  vi.mocked(livePlayback).mockImplementation(() => {
    const listeners = new Set<(track: string, sample: number) => void>();
    const device: (typeof devices)[number] = {
      played: [], stopped: [], closed: false, at: new Map(), loud: new Map(),
      sounds(track, sample) { device.at.set(track, sample); listeners.forEach((listener) => listener(track, sample)); },
    };
    devices.push(device);
    return {
      play: (track, samples, rate) => { device.played.push({ track, samples, rate }); },
      played: (track) => device.at.get(track) ?? 0,
      sounding: () => false,
      level: (track) => device.loud.get(track) ?? 0,
      onPlayed: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      onIdle: () => () => {},
      onScheduled: () => () => {},
      onDropped: () => () => {},
      device: {},
      stop: (track) => { device.stopped.push(track); },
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

  async function setup(answer: LiveCapabilities | null = HEARS, harness = liveHarness({ answer })) {
    const captures = microphone();
    const devices = speaker();
    container = document.createElement('div'); document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(HarnessProvider, { bridge: harness.bridge, initialState: {}, reduce: (s: object) => s, children: createElement(Call) })));
    return { ...harness, captures, devices };
  }
  const control = (): HTMLButtonElement => container.querySelector('button')!;
  const muteControl = (): HTMLButtonElement => container.querySelectorAll('button')[1]!;
  const writeControl = (): HTMLButtonElement => container.querySelectorAll('button')[2]!;
  const press = (): Promise<void> => act(async () => control().click());
  const captions = (): [string, string][] => [...container.querySelectorAll('li')].map((li) => [li.textContent ?? '', li.getAttribute('data-final') ?? '']);
  /** Who said each caption, in order. */
  const sayers = (): string[] => [...container.querySelectorAll('li')].map((li) => li.getAttribute('data-participant') ?? '');
  const sound = (stream: { said: unknown[] }) => (stream.said as { type: string }[]).filter((m) => m.type !== 'view').map((message) => {
    const m = message as { type: string; startSample?: number; pcm?: Float32Array };
    return m.type === 'audio' ? `audio ${m.startSample}+${m.pcm!.length}` : m.type;
  });
  const views = (stream: { said: unknown[] }) => (stream.said as { type: string }[]).filter((m) => m.type === 'view') as ({ type: 'view' } & Record<string, unknown>)[];
  /** A call that is under way: the control pressed and the microphone open. */
  async function calling() {
    const page = await setup();
    await press();
    await act(async () => page.captures[0]!.opens());
    expect(page.captures[0]!.aborted).toBe(false);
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
    expect(streams[0]!.said.find((m) => m.type === 'track')).toEqual({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 });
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

  it('captions what the harness says on the call too, once each thing is said, by the participant who said it', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say(said('user-1', 'What is the weather?', 'heard')));
    await act(async () => {
      // A track is named by its stream, and whose it is by its announcement.
      streams[0]!.say({ type: 'track', track: 'second', participant: 'guide', sampleRate: 24_000 });
      streams[0]!.say({ type: 'spoken', requestId: 'r-1', track: 'second', startSample: 0, endSample: 4800, text: 'Let me look.' });
    });
    expect(captions()).toEqual([['What is the weather?', 'true'], ['Let me look.', 'true']]);
    expect(sayers()).toEqual(['user', 'guide']);
  });

  it('on End: lets the microphone go and ends its track, shows the last of what was said, then lets the stream go', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say(said('user-1', 'Goodbye')));
    await press();
    expect(captures[0]!.aborted).toBe(true);
    expect(control().getAttribute('data-phase')).toBe('idle');
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    expect(sound(streams[0]!)).toEqual(['track', 'audio 0+1600', 'end']);
    // The harness has the last of what was being said to say before the call's track is over.
    expect(streams[0]!.closed).toBe(false);
    await act(async () => { streams[0]!.say(said('user-1', 'Goodbye.', 'heard')); streams[0]!.say({ type: 'end', track: 'user' }); });
    expect(captions()).toEqual([['Goodbye.', 'true']]);
    expect(streams[0]!.closed).toBe(true);
  });

  it('on the next call: starts with nothing shown, on a stream of its own, its track from its first sample', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say(said('user-1', 'First call.', 'heard')));
    await press();
    await act(async () => streams[0]!.say({ type: 'end', track: 'user' }));
    await press();
    expect(captions()).toEqual([]);
    await act(async () => { captures[1]!.opens(); captures[1]!.opts.onSound(new Float32Array(800), 0.1); });
    expect(streams).toHaveLength(2);
    expect(sound(streams[1]!)).toEqual(['track', 'audio 0+800']);
  });

  it('a call started before the last one has finished lets the last one go', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await press();
    expect(streams[0]!.closed).toBe(false);
    await press();
    expect(streams[0]!.closed).toBe(true);
    await act(async () => { captures[1]!.opens(); captures[1]!.opts.onSound(new Float32Array(800), 0.1); });
    expect(sound(streams[1]!)).toEqual(['track', 'audio 0+800']);
  });

  it('an end of the call\'s track it never asked for ends the call whole: the microphone, the audio device and the stream', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say({ type: 'end', track: 'user' }));
    expect(captures[0]!.aborted).toBe(true);
    expect(devices[0]!.closed).toBe(true);
    expect(streams[0]!.closed).toBe(true);
    expect(control().getAttribute('data-phase')).toBe('idle');
  });

  it('when the last control leaves, the call goes with it: the microphone, the audio device and the stream', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    act(() => root.unmount());
    expect(captures[0]!.aborted).toBe(true);
    expect(devices[0]!.closed).toBe(true);
    expect(streams[0]!.closed).toBe(true);
  });

  it('reports the call starting and the microphone opening first, opening the stream before any sound', async () => {
    const { sent, streams } = await calling();
    expect(sent.filter((command) => command.type === 'live:open')).toHaveLength(1);
    expect(views(streams[0]!)).toEqual([
      expect.objectContaining({ kind: 'phase', phase: 'starting' }),
      expect.objectContaining({ kind: 'microphone', state: 'opening' }),
      expect.objectContaining({ kind: 'output', state: 'opened' }),
      expect.objectContaining({ kind: 'microphone', state: 'open' }),
      expect.objectContaining({ kind: 'phase', phase: 'listening' }),
    ]);
  });

  it('sends what the person types on their own track, with what they hand over, and nothing once the call is over', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => writeControl().click());
    expect(streams[0]!.said.at(-1)).toEqual({ type: 'write', track: 'user', text: 'take a look at this', attachments: [ROOT] });
    await press();
    const sent = streams[0]!.said.length;
    await act(async () => writeControl().click());
    expect(streams[0]!.said).toHaveLength(sent);
  });

  it('sends what the person types before the microphone has sent anything, on their track announced for it', async () => {
    const { captures, streams } = await setup();
    // The microphone is still opening: the person types while the browser asks for it.
    await press();
    await act(async () => writeControl().click());
    expect(sound(streams[0]!)).toEqual(['track', 'write']);
    expect(streams[0]!.said.find((m) => m.type === 'track')).toEqual({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 });
    await act(async () => captures[0]!.opens());
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    expect(sound(streams[0]!)).toEqual(['track', 'write', 'audio 0+1600']);
  });

  it('ends a track that only carried what was typed, on End', async () => {
    const { streams } = await calling();
    await act(async () => writeControl().click());
    await press();
    expect(sound(streams[0]!)).toEqual(['track', 'write', 'end']);
  });

  it('captions what was typed as what was heard, with what was handed over with it', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.say({
      type: 'heard', id: 'typed-1', track: 'user', startSample: 1600, endSample: 1600, text: 'take a look at this', attachments: [asAttachment(ROOT)!],
    }));
    expect(captions()).toEqual([['take a look at this', 'true']]);
    expect([...container.querySelectorAll('li')].map((li) => li.getAttribute('data-attachments'))).toEqual(['1']);
  });

  it('mutes where the sound is recorded: muting and unmuting tell the microphone, and each piece it hands on is sent as it is, so the harness still counts the time', async () => {
    const { captures, streams } = await calling();
    expect(muteControl().getAttribute('data-muted')).toBe('false');
    await act(async () => muteControl().click());
    expect(muteControl().getAttribute('data-muted')).toBe('true');
    // Recorded before the microphone heard of the mute, so it was heard and goes as it is; then silence, recorded muted.
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600).fill(0.5), 0.5));
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0));
    expect(control().getAttribute('data-level')).toBe('0');
    await act(async () => muteControl().click());
    expect(captures[0]!.mutes).toEqual([true, false]);
    const pieces = streams[0]!.said.filter((message): message is Extract<typeof message, { type: 'audio' }> => message.type === 'audio');
    expect(pieces.map(({ startSample, pcm }) => [startSample, pcm[0]])).toEqual([[0, 0.5], [1600, 0]]);
  });

  it('tells the microphone of a mute made while it was still opening, as it opens', async () => {
    const { captures } = await setup();
    await press();
    await act(async () => muteControl().click());
    expect(muteControl().getAttribute('data-muted')).toBe('true');
    await act(async () => captures[0]!.opens());
    expect(captures[0]!.mutes).toEqual([true]);
  });

  it('starts a new call unmuted', async () => {
    const { captures } = await calling();
    await act(async () => muteControl().click());
    await press();
    await press();
    await act(async () => captures[1]!.opens());
    expect(muteControl().getAttribute('data-muted')).toBe('false');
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

  it('says how far it has sounded what the harness says, as each piece of it ends', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(spoken(0)); streams[0]!.say(spoken(480)); });
    await act(async () => { devices[0]!.sounds('agent', 480); devices[0]!.sounds('agent', 960); });
    expect(streams[0]!.said.filter((message) => message.type === 'played')).toEqual([
      { type: 'played', track: 'agent', sample: 480 },
      { type: 'played', track: 'agent', sample: 960 },
    ]);
  });

  it('knows how loud each voice the harness speaks as is sounding at the moment it is asked, and nothing once the call is over', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(spoken(0)); });
    devices[0]!.loud.set('agent', 0.6);
    expect(drawn!.voiceLevel('agent')).toBe(0.6);
    expect(drawn!.voiceLevel('guide')).toBe(0);
    await press();
    expect(drawn!.voiceLevel('agent')).toBe(0);
  });

  it('stops sounding a track the harness hushes, at once, and says how far it had sounded', async () => {
    const { captures, streams, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(spoken(0)); streams[0]!.say(spoken(480)); });
    await act(async () => devices[0]!.sounds('agent', 480));
    // Hushed partway through the second piece.
    devices[0]!.at.set('agent', 600);
    await act(async () => streams[0]!.say({ type: 'hushed', track: 'agent' }));
    expect(devices[0]!.stopped).toEqual(['agent']);
    expect(streams[0]!.said.filter((message) => message.type === 'played').at(-1)).toEqual({ type: 'played', track: 'agent', sample: 600 });
  });

  it('on End: lets the audio device go with the microphone, and plays nothing the harness says after it', async () => {
    const { streams, captures, devices } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(spoken(0)); });
    await press();
    expect(devices[0]!.closed).toBe(true);
    await act(async () => streams[0]!.say(spoken(480)));
    expect(devices[0]!.played).toHaveLength(1);
    // The next call takes a device of its own, and hears what is said on its own stream.
    await press();
    expect(devices).toHaveLength(2);
    await act(async () => { captures[1]!.opens(); captures[1]!.opts.onSound(new Float32Array(1600), 0.1); });
    await act(async () => { streams[1]!.say(AGENT); streams[1]!.say(spoken(0)); });
    expect(devices[1]!.played.map(({ samples }) => samples.startSample)).toEqual([0]);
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

  it('says in the engine\'s words why the stream ended under the call', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => { streams[0]!.say({ type: 'closed', message: 'A call can start once the run settles.' }); streams[0]!.end(); });
    expect(control().getAttribute('data-phase')).toBe('error');
    expect(container.querySelector('[role=alert]')?.textContent).toBe('A call can start once the run settles.');
  });

  it('lets the microphone go and says so when the stream ends under the call, without opening a replacement stream', async () => {
    const { captures, streams, sent } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => streams[0]!.end());
    expect(captures[0]!.aborted).toBe(true);
    expect(control().getAttribute('data-phase')).toBe('error');
    expect(container.querySelector('[role=alert]')?.textContent).toBe('The live stream ended.');
    expect(sent.filter((command) => command.type === 'live:open')).toHaveLength(1);
  });

  it('reports mute with its cause, microphone loss and phase, and sends the last observations before the track end', async () => {
    const { captures, streams } = await calling();
    await act(async () => captures[0]!.opts.onSound(new Float32Array(1600), 0.1));
    await act(async () => muteControl().click());
    expect(views(streams[0]!).at(-1)).toMatchObject({ kind: 'mute', muted: true, by: 'button' });
    await press();
    const said = streams[0]!.said as { type: string; kind?: string; phase?: string; state?: string }[];
    const endAt = said.findIndex((m) => m.type === 'end');
    expect(endAt).toBeGreaterThan(0);
    expect(said.slice(0, endAt).some((m) => m.type === 'view' && (m as { kind?: string }).kind === 'phase' && (m as { phase?: string }).phase === 'idle')).toBe(true);
    expect(said.slice(0, endAt).some((m) => m.type === 'view' && (m as { kind?: string }).kind === 'microphone' && (m as { state?: string }).state === 'released')).toBe(true);
    const failed = await setup();
    await press();
    await act(async () => failed.captures[0]!.refuses(new Error('No microphone.')));
    expect(views(failed.streams[0]!).map((v) => v.kind === 'microphone' ? `mic:${String(v.state)}` : v.kind === 'phase' ? `phase:${String(v.phase)}` : String(v.kind))).toEqual(expect.arrayContaining(['mic:opening', 'mic:refused', 'phase:error']));
  });

  it('keeps a synchronous live:open refusal as the error state and never opens the microphone', async () => {
    const page = await setup(HEARS, liveHarness({ answer: HEARS, refuses: 'Calls are closed.' }));
    await press();
    expect(control().getAttribute('data-phase')).toBe('error');
    expect(container.querySelector('[role=alert]')?.textContent).toBe('Calls are closed.');
    expect(page.captures).toHaveLength(0);
  });
});
