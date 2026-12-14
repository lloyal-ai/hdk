/**
 * A microphone captured for as long as it is wanted, at the rate whoever hears it hears at.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveCapture } from '../src/live-capture';
import { fakeMicrophone } from './microphone-fake';

afterEach(() => vi.unstubAllGlobals());

describe('capturing a microphone live', () => {
  it('captures at the rate asked for, in pieces of a tenth of a second, and hands each on with how loud it was', async () => {
    const page = fakeMicrophone();
    const heard: [number, number][] = [];
    await liveCapture({ workletUrl: '/w.js', signal: new AbortController().signal, sampleRate: 16_000, onSound: (samples, level) => heard.push([samples.length, level]), onLost: () => {} });
    expect(page.contexts[0]!.asked).toBe(16_000);
    expect(page.nodes[0]).toMatchObject({ name: 'lloyal-pcm-stream', options: { chunkFrames: 1600 } });
    page.nodes[0]!.posts({ samples: new Float32Array(1600), level: 0.3 });
    expect(heard).toEqual([[1600, 0.3]]);
  });

  it('mutes where the sound is captured: the processor is told, and hears again when told so', async () => {
    const page = fakeMicrophone();
    const capture = await liveCapture({ workletUrl: '/w.js', signal: new AbortController().signal, sampleRate: 16_000, onSound: () => {}, onLost: () => {} });
    capture.mute(true);
    capture.mute(false);
    expect(page.nodes[0]!.posted).toEqual([{ muted: true }, { muted: false }]);
  });

  it('lets the microphone go when its signal aborts, and hands on nothing after', async () => {
    const page = fakeMicrophone();
    const controller = new AbortController();
    const heard: number[] = [];
    await liveCapture({ workletUrl: '/w.js', signal: controller.signal, sampleRate: 16_000, onSound: (samples) => heard.push(samples.length), onLost: () => {} });
    controller.abort();
    page.nodes[0]!.posts({ samples: new Float32Array(1600), level: 0 });
    expect(heard).toEqual([]);
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('refuses a browser that will not capture at that rate, leaving nothing open', async () => {
    const page = fakeMicrophone(44_100);
    await expect(liveCapture({ workletUrl: '/w.js', signal: new AbortController().signal, sampleRate: 16_000, onSound: () => {}, onLost: () => {} }))
      .rejects.toThrow('This browser cannot capture at 16000 samples a second.');
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('says when the device goes away under it', async () => {
    const page = fakeMicrophone();
    const lost: string[] = [];
    await liveCapture({ workletUrl: '/w.js', signal: new AbortController().signal, sampleRate: 16_000, onSound: () => {}, onLost: (error) => lost.push(error.message) });
    page.track.ends();
    expect(lost).toEqual(['The microphone disconnected.']);
  });
});
