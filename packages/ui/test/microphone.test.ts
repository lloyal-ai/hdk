/**
 * A microphone feeding one worklet processor: what is opened for it, and that all of it is let go, once, however
 * the capture ends.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { suspend } from 'effection';
import { explainDenial, openMicrophone } from '../src/microphone';
import type { Microphone } from '../src/microphone';
import { beginScope } from '../src/scope';
import type { ScopeHandle } from '../src/scope';
import { fakeMicrophone } from './microphone-fake';

const scopes: ScopeHandle[] = [];
const scope = (): ScopeHandle => { const s = beginScope(); scopes.push(s); return s; };
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(async () => { await Promise.all(scopes.splice(0).map((s) => s.halt())); vi.unstubAllGlobals(); });

async function open(over: Partial<Parameters<typeof openMicrophone>[0]> = {}, s = scope()): Promise<{ microphone: Microphone; scope: ScopeHandle }> {
  let microphone!: Microphone;
  const ready = new Promise<void>((resolve, reject) => {
    s.run(function* () {
      try {
        microphone = yield* openMicrophone({
          workletUrl: '/assets/pcm-worklet.js',
          sampleRate: 16_000,
          processor: 'a-processor',
          onLost: () => {},
          ...over,
        });
        resolve();
        yield* suspend();
      } catch (error) { reject(error); }
    }).catch(() => {});
  });
  await ready;
  return { microphone, scope: s };
}

describe('a microphone feeding a processor', () => {
  it('captures at the rate asked for, and makes the processor\'s options from the rate it got', async () => {
    const page = fakeMicrophone();
    const { microphone } = await open({ processorOptions: (sampleRate) => ({ chunk: sampleRate / 10 }) });
    expect(page.contexts).toMatchObject([{ asked: 16_000, modules: ['/assets/pcm-worklet.js'] }]);
    expect(microphone.sampleRate).toBe(16_000);
    expect(page.nodes).toMatchObject([{ name: 'a-processor', options: { chunk: 1600 } }]);
  });

  it('lets go of the device, the graph, the processor and the context when its scope halts, once', async () => {
    const page = fakeMicrophone();
    const { scope: s } = await open();
    await s.halt();
    await s.halt();
    expect(page.track.stopped).toBe(1);
    expect(page.nodes[0]).toMatchObject({ disconnected: 1, portClosed: 1 });
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('stops taking sound when it is muted, and keeps the processor to post what it holds', async () => {
    const page = fakeMicrophone();
    const { microphone } = await open();
    microphone.mute();
    expect(page.track.stopped).toBe(1);
    expect(page.nodes[0]).toMatchObject({ disconnected: 0, portClosed: 0 });
  });

  it('says so, having let everything go, when the device ends or the processor stops under it', async () => {
    for (const [goes, sentence] of [
      [(page: ReturnType<typeof fakeMicrophone>) => page.track.ends(), 'The microphone disconnected.'],
      [(page: ReturnType<typeof fakeMicrophone>) => page.nodes[0]!.fails(), 'The microphone processor stopped unexpectedly.'],
    ] as const) {
      const page = fakeMicrophone();
      const lost: string[] = [];
      const released: { stopped: number; closed: number }[] = [];
      await open({ onLost: (error) => {
        lost.push(error.message);
        released.push({ stopped: page.track.stopped, closed: page.contexts[0]!.closed });
      } });
      goes(page);
      await tick();
      expect(lost).toEqual([sentence]);
      expect(released).toEqual([{ stopped: 1, closed: 1 }]);
      expect(page.contexts[0]!.closed).toBe(1);
      expect(page.track.stopped).toBe(1);
    }
  });

  it('rejects a processor failure while context.resume() is still pending', async () => {
    const page = fakeMicrophone(undefined, { stalls: 'resume' });
    const s = scope();
    const task = s.run(() => openMicrophone({
      workletUrl: '/assets/pcm-worklet.js', sampleRate: 16_000, processor: 'a-processor', onLost: () => {},
    }));
    await tick();
    page.nodes[0]!.fails();
    await expect(task).rejects.toThrow('The microphone processor stopped unexpectedly.');
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('rejects a device that ends during a stalled opening without calling onLost', async () => {
    const page = fakeMicrophone(undefined, { stalls: 'addModule' });
    const lost: string[] = [];
    const s = scope();
    const task = s.run(() => openMicrophone({
      workletUrl: '/assets/pcm-worklet.js', sampleRate: 16_000, processor: 'a-processor',
      onLost: (error) => lost.push(error.message),
    }));
    await tick();
    page.track.ends();
    await expect(task).rejects.toThrow('The microphone disconnected.');
    expect(lost).toEqual([]);
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('refuses, leaving nothing open, when the processor cannot be given options at the rate the browser chose', async () => {
    const page = fakeMicrophone(44_100);
    await expect(open({ processorOptions: (sampleRate) => { throw new Error(`cannot capture at ${sampleRate}`); } }))
      .rejects.toThrow('cannot capture at 44100');
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
    expect(page.nodes).toEqual([]);
  });

  it('lets everything go at once when its scope halts while the processor or the device is still starting', async () => {
    for (const stalls of ['addModule', 'resume'] as const) {
      const page = fakeMicrophone(undefined, { stalls });
      const s = scope();
      const task = s.run(() => openMicrophone({
        workletUrl: '/assets/pcm-worklet.js', sampleRate: 16_000, processor: 'a-processor', onLost: () => {},
      }));
      await tick();
      await s.halt();
      await expect(task).rejects.toThrow();
      expect(page.track.stopped, stalls).toBe(1);
      expect(page.contexts[0]!.closed, stalls).toBe(1);
    }
  });

  it('lets everything go when its scope halts after it has opened', async () => {
    const page = fakeMicrophone();
    const { scope: s } = await open();
    await s.halt();
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
    expect(page.nodes[0]!.portClosed).toBe(1);
  });

  it('stops a permission grant that arrives after its scope halted', async () => {
    let grant!: (stream: MediaStream) => void;
    const stop = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise<MediaStream>((r) => { grant = r; }) } });
    const s = scope();
    const task = s.run(() => openMicrophone({ workletUrl: '/w.js', sampleRate: 16_000, processor: 'a', onLost: () => {} }));
    await s.halt();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await expect(task).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('turns the browser\'s refusal codes into one sentence a person can act on', () => {
    const refusal = (name: string) => Object.assign(new Error('Permission denied'), { name });
    expect(explainDenial(refusal('NotAllowedError'))).toBe('Microphone access was refused. Allow it for this app, then try again.');
    expect(explainDenial(refusal('NotFoundError'))).toBe('No microphone was found.');
    expect(explainDenial(refusal('NotReadableError'))).toBe('The microphone is in use by another app.');
    expect(explainDenial(new Error('something else'))).toBe('something else');
  });
});
