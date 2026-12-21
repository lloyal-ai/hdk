/**
 * A microphone captured for as long as it is wanted, at the rate whoever hears it hears at.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { suspend } from 'effection';
import { liveCapture } from '../src/live-capture';
import type { LiveCapture } from '../src/live-capture';
import { beginScope } from '../src/scope';
import type { ScopeHandle } from '../src/scope';
import { fakeMicrophone } from './microphone-fake';

const scopes: ScopeHandle[] = [];
const scope = (): ScopeHandle => { const s = beginScope(); scopes.push(s); return s; };
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(async () => { await Promise.all(scopes.splice(0).map((s) => s.halt())); vi.unstubAllGlobals(); });

async function capture(opts: Partial<Parameters<typeof liveCapture>[0]> = {}, s = scope()): Promise<{ capture: LiveCapture; scope: ScopeHandle }> {
  let opened!: LiveCapture;
  await new Promise<void>((resolve, reject) => {
    s.run(function* () {
      try {
        opened = yield* liveCapture({
          workletUrl: '/w.js', sampleRate: 16_000, onSound: () => {}, onLost: () => {}, ...opts,
        });
        resolve();
        yield* suspend();
      } catch (error) { reject(error); }
    }).catch(() => {});
  });
  return { capture: opened, scope: s };
}

describe('capturing a microphone live', () => {
  it('captures at the rate asked for, in pieces of a tenth of a second, and hands each on with how loud it was', async () => {
    const page = fakeMicrophone();
    const heard: [number, number][] = [];
    await capture({ onSound: (samples, level) => heard.push([samples.length, level]) });
    expect(page.contexts[0]!.asked).toBe(16_000);
    expect(page.nodes[0]).toMatchObject({ name: 'lloyal-pcm-stream', options: { chunkFrames: 1600 } });
    page.nodes[0]!.posts({ samples: new Float32Array(1600), level: 0.3 });
    expect(heard).toEqual([[1600, 0.3]]);
  });

  it('mutes where the sound is captured: the processor is told, and hears again when told so', async () => {
    const page = fakeMicrophone();
    const { capture: live } = await capture();
    live.mute(true);
    live.mute(false);
    expect(page.nodes[0]!.posted).toEqual([{ muted: true }, { muted: false }]);
  });

  it('lets the microphone go when its scope halts, and hands on nothing after', async () => {
    const page = fakeMicrophone();
    const heard: number[] = [];
    const { scope: s } = await capture({ onSound: (samples) => heard.push(samples.length) });
    await s.halt();
    page.nodes[0]!.posts({ samples: new Float32Array(1600), level: 0 });
    expect(heard).toEqual([]);
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('refuses a browser that will not capture at that rate, leaving nothing open', async () => {
    const page = fakeMicrophone(44_100);
    const s = scope();
    await expect(s.run(() => liveCapture({ workletUrl: '/w.js', sampleRate: 16_000, onSound: () => {}, onLost: () => {} })))
      .rejects.toThrow('This browser cannot capture at 16000 samples a second.');
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('says when the device goes away under it', async () => {
    const page = fakeMicrophone();
    const lost: string[] = [];
    await capture({ onLost: (error) => lost.push(error.message) });
    page.track.ends();
    await tick();
    expect(lost).toEqual(['The microphone disconnected.']);
  });
});
