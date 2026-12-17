// @vitest-environment jsdom
/**
 * Reading an answer aloud, as a view's control sees it: off until the harness says it speaks, one live stream
 * shared by every control on the page, one thing read at a time, and a stop that is heard at once.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LiveCapabilities, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import { HarnessProvider } from '../src/provider';
import { useReadAloud } from '../src/read-aloud';
import { livePlayback } from '../src/live-playback';
import type { TrackSamples } from '../src/live-playback';
import type { SpokenPassage } from '../src/prose';
import { liveHarness } from './live-harness';

vi.mock('../src/live-playback', () => ({ livePlayback: vi.fn() }));

const SPEAKS: LiveCapabilities = { enabled: true, retain: false, speech: { model: 'Speech', sampleRate: 24_000, voice: false } };
const AGENT: LiveStreamEvent = { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 };

/** The smallest answer: its text and one control, drawn from the hook's state as a real one would be. */
/** Passages as a body's structure gives them: words, and the silence after. */
const spoken = (...texts: string[]): SpokenPassage[] => texts.map((text) => ({ text, pauseAfterMs: 500 }));

function Answer({ id, passages }: { id: string; passages: readonly SpokenPassage[] }) {
  const aloud = useReadAloud();
  const mine = aloud.reading === id;
  return createElement('div', null,
    createElement('button', {
      'aria-label': mine ? `Stop reading ${id}` : `Read ${id} aloud`,
      'data-enabled': String(aloud.enabled),
      'data-phase': mine ? aloud.phase : 'idle',
      disabled: !aloud.available,
      onClick: () => (mine ? aloud.stop() : aloud.read(id, passages)),
    }),
    aloud.error && mine && createElement('span', { role: 'alert' }, aloud.error),
  );
}

const liveBridge = (answer: LiveCapabilities | null = SPEAKS, carries = true) => liveHarness({ answer, carries });

/** A player the test watches: what it was given to play, and when it was stopped or let go. */
function player() {
  const playedChunks: { samples: TrackSamples; rate: number }[] = [];
  const idle = new Set<() => void>();
  const calls = { stops: 0, closes: 0 };
  /** How many chunks it was given that have yet to sound. */
  let queued = 0;
  vi.mocked(livePlayback).mockImplementation(() => ({
    play: (_track, samples, rate) => { playedChunks.push({ samples, rate }); queued += 1; },
    played: () => 0,
    sounding: () => queued > 0,
    level: () => 0,
    onPlayed: () => () => {},
    onIdle: (listener) => { idle.add(listener); return () => { idle.delete(listener); }; },
    onScheduled: () => () => {},
    onDropped: () => () => {},
    device: {},
    stop: () => { calls.stops += 1; queued = 0; },
    close: () => { calls.closes += 1; queued = 0; },
  }));
  return { playedChunks, calls, runsOut: () => { queued = 0; idle.forEach((cb) => cb()); } };
}

const audio = (startSample: number): LiveStreamEvent => ({ type: 'audio', track: 'agent', startSample, pcm: new Float32Array(4) });

describe('reading an answer aloud', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
  afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

  async function setup(answer: LiveCapabilities | null = SPEAKS, carries = true) {
    const harness = liveBridge(answer, carries);
    const sound = player();
    container = document.createElement('div'); document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(HarnessProvider, {
      bridge: harness.bridge, initialState: {}, reduce: (s: object) => s,
      children: createElement('div', null,
        createElement(Answer, { id: 'one', passages: spoken('First passage.', 'Second passage.') }),
        createElement(Answer, { id: 'two', passages: spoken('Another answer.') }),
      ),
    })));
    return { ...harness, sound };
  }

  const button = (label: string): HTMLButtonElement | undefined =>
    [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label);
  async function click(label: string): Promise<void> {
    expect(button(label), label).toBeDefined();
    await act(async () => button(label)!.click());
  }
  const said = <T extends 'speak' | 'cancel'>(stream: { said: LiveStreamCommand[] }, type: T) =>
    stream.said.filter((c): c is Extract<LiveStreamCommand, { type: T }> => c.type === type);

  it('asks what the harness offers once, however many controls are in the view', async () => {
    const { sent } = await setup();
    expect(sent.filter((command) => command.type === 'live:describe')).toHaveLength(1);
  });

  it('keeps the control in place but off until the harness answers, then switches it on or leaves it off', async () => {
    const { push } = await setup(null);
    expect(button('Read one aloud')?.disabled).toBe(true);
    expect(button('Read one aloud')?.getAttribute('data-enabled')).toBe('undefined');
    await act(async () => push({ type: 'live:capabilities', capabilities: { enabled: false } }));
    expect(button('Read one aloud')?.disabled).toBe(true);
    expect(button('Read one aloud')?.getAttribute('data-enabled')).toBe('false');
    await act(async () => push({ type: 'live:capabilities', capabilities: SPEAKS }));
    expect(button('Read one aloud')?.disabled).toBe(false);
  });

  it('stays off where the harness offers streams but no speech, or the placement carries no stream', async () => {
    await setup({ enabled: true, retain: false });
    expect(button('Read one aloud')?.disabled).toBe(true);
    act(() => root.unmount()); container.remove();
    await setup(SPEAKS, false);
    expect(button('Read one aloud')?.disabled).toBe(true);
  });

  it('opens a stream, asks for each passage in order, and plays what arrives at the track\'s rate', async () => {
    const { sent, streams, sound } = await setup();
    await click('Read one aloud');

    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(1);
    expect(streams).toHaveLength(1);
    expect(said(streams[0]!, 'speak').map((c) => (c as { text: string }).text)).toEqual(['First passage.', 'Second passage.']);
    // The silence a passage asks for travels with it, so it is on the track and not a gap the page makes.
    expect(said(streams[0]!, 'speak').map((c) => (c as { pauseAfterMs?: number }).pauseAfterMs)).toEqual([500, 500]);
    expect(button('Stop reading one')?.getAttribute('data-phase')).toBe('starting');

    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(audio(0)); });
    expect(sound.playedChunks).toEqual([{ samples: { startSample: 0, pcm: new Float32Array(4) }, rate: 24_000 }]);
    expect(button('Stop reading one')?.getAttribute('data-phase')).toBe('reading');
  });

  it('is finished when every passage has been spoken and the last of it has sounded, not before', async () => {
    const { streams, sound } = await setup();
    await click('Read one aloud');
    const [first, second] = said(streams[0]!, 'speak');
    await act(async () => {
      streams[0]!.say(AGENT);
      streams[0]!.say(audio(0));
      streams[0]!.say({ type: 'spoken', requestId: first!.requestId, track: 'agent', startSample: 0, endSample: 4, text: 'said' });
    });
    // The sound ran out between passages: the second is still to come.
    await act(async () => sound.runsOut());
    expect(button('Stop reading one')).toBeDefined();

    await act(async () => {
      streams[0]!.say(audio(4));
      streams[0]!.say({ type: 'spoken', requestId: second!.requestId, track: 'agent', startSample: 4, endSample: 8, text: 'said' });
    });
    // Every passage is spoken, and the last of it is still sounding.
    expect(button('Stop reading one')).toBeDefined();
    await act(async () => sound.runsOut());
    expect(button('Read one aloud')).toBeDefined();
  });

  it('is finished when the harness hushes it after every passage was spoken, with the last of it still sounding', async () => {
    const { streams } = await setup();
    await click('Read one aloud');
    const [first, second] = said(streams[0]!, 'speak');
    await act(async () => {
      streams[0]!.say(AGENT);
      streams[0]!.say(audio(0));
      streams[0]!.say({ type: 'spoken', requestId: first!.requestId, track: 'agent', startSample: 0, endSample: 4, text: 'said' });
      streams[0]!.say(audio(4));
      streams[0]!.say({ type: 'spoken', requestId: second!.requestId, track: 'agent', startSample: 4, endSample: 8, text: 'said' });
    });
    expect(button('Stop reading one')).toBeDefined();
    await act(async () => streams[0]!.say({ type: 'hushed', track: 'agent' }));
    expect(button('Read one aloud')).toBeDefined();
  });

  it('stops at once: the sound stops, the engine is told, and what still arrives of it is not played', async () => {
    const { streams, sound } = await setup();
    await click('Read one aloud');
    const speaks = said(streams[0]!, 'speak');
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(audio(0)); });

    await click('Stop reading one');

    expect(sound.calls.stops).toBe(1);
    expect(said(streams[0]!, 'cancel').map((c) => c.requestId)).toEqual(speaks.map((c) => c.requestId));
    expect(button('Read one aloud')).toBeDefined();
    await act(async () => streams[0]!.say(audio(4)));
    expect(sound.playedChunks).toHaveLength(1);
  });

  it('reads one thing at a time on one stream: asking for another stops the first, and only the second is heard', async () => {
    const { sent, streams, sound } = await setup();
    await click('Read one aloud');
    const first = said(streams[0]!, 'speak');
    await act(async () => { streams[0]!.say(AGENT); streams[0]!.say(audio(0)); });

    await click('Read two aloud');

    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(1);
    expect(said(streams[0]!, 'cancel').map((c) => c.requestId)).toEqual(first.map((c) => c.requestId));
    expect(button('Read one aloud')).toBeDefined();
    expect(button('Stop reading two')).toBeDefined();
    const second = said(streams[0]!, 'speak').at(-1)!;
    // The first is still ending on the engine: its last samples arrive, then its endings, then the second's.
    await act(async () => {
      streams[0]!.say(audio(4));
      streams[0]!.say({ type: 'cancelled', requestId: first[0]!.requestId });
      streams[0]!.say({ type: 'cancelled', requestId: first[1]!.requestId });
      streams[0]!.say(audio(8));
    });
    expect(sound.playedChunks.map((c) => c.samples.startSample)).toEqual([0, 8]);
    await act(async () => { streams[0]!.say({ type: 'spoken', requestId: second.requestId, track: 'agent', startSample: 8, endSample: 12, text: 'said' }); sound.runsOut(); });
    expect(button('Read two aloud')).toBeDefined();
  });

  it('says why when a passage cannot be spoken, and stops', async () => {
    const { streams, sound } = await setup();
    await click('Read one aloud');
    const [first] = said(streams[0]!, 'speak');

    await act(async () => streams[0]!.say({ type: 'error', requestId: first!.requestId, message: 'The voice is not loaded.' }));

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('The voice is not loaded.');
    expect(sound.calls.stops).toBe(1);
    expect(said(streams[0]!, 'cancel')).toHaveLength(1);
  });

  it('says so when the harness refuses the stream', async () => {
    const harness = liveBridge();
    const original = harness.bridge.send;
    harness.bridge.send = (command) => {
      if (command.type === 'live:open') { harness.sent.push(command); harness.push({ type: 'live:error', requestId: command.requestId, message: 'Nothing live is available here.' }); return; }
      original(command);
    };
    player();
    container = document.createElement('div'); document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(HarnessProvider, {
      bridge: harness.bridge, initialState: {}, reduce: (s: object) => s,
      children: createElement(Answer, { id: 'one', passages: spoken('First passage.') }),
    })));

    await click('Read one aloud');

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Nothing live is available here.');
  });

  it('goes quiet when the stream ends under it, and opens another the next time it is asked', async () => {
    const { sent, streams } = await setup();
    await click('Read one aloud');
    await act(async () => streams[0]!.end());
    expect(button('Read one aloud')).toBeDefined();

    await click('Read one aloud');

    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(2);
    expect(streams).toHaveLength(2);
  });

  it('closes its stream and lets go of the audio device when the last control leaves the page', async () => {
    const { sent, streams, sound } = await setup();
    await click('Read one aloud');

    act(() => root.unmount());

    expect(streams[0]!.closed).toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'live:close', stream: 'live://s1' });
    expect(sound.calls.closes).toBe(1);
    expect((streams[0]!.said as unknown as { type: string; kind?: string; state?: string }[]).some((m) => m.type === 'view' && m.kind === 'output' && m.state === 'closed')).toBe(true);
  });
});
