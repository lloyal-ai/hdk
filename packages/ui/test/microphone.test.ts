/**
 * A microphone feeding one worklet processor: what is opened for it, and that all of it is let go, once, however
 * the capture ends.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explainDenial, openMicrophone } from '../src/microphone';
import { fakeMicrophone } from './microphone-fake';

afterEach(() => vi.unstubAllGlobals());

const open = (over: Partial<Parameters<typeof openMicrophone>[0]> = {}) => openMicrophone({
  workletUrl: '/assets/pcm-worklet.js',
  signal: new AbortController().signal,
  sampleRate: 16_000,
  processor: 'a-processor',
  onLost: () => {},
  ...over,
});

describe('a microphone feeding a processor', () => {
  it('captures at the rate asked for, and makes the processor\'s options from the rate it got', async () => {
    const page = fakeMicrophone();
    const microphone = await open({ processorOptions: (sampleRate) => ({ chunk: sampleRate / 10 }) });
    expect(page.contexts).toMatchObject([{ asked: 16_000, modules: ['/assets/pcm-worklet.js'] }]);
    expect(microphone.sampleRate).toBe(16_000);
    expect(page.nodes).toMatchObject([{ name: 'a-processor', options: { chunk: 1600 } }]);
  });

  it('lets go of the device, the graph, the processor and the context when it is closed, once', async () => {
    const page = fakeMicrophone();
    const microphone = await open();
    microphone.close();
    microphone.close();
    expect(page.track.stopped).toBe(1);
    expect(page.nodes[0]).toMatchObject({ disconnected: 1, portClosed: 1 });
    expect(page.contexts[0]!.closed).toBe(1);
  });

  it('stops taking sound when it is muted, and keeps the processor to post what it holds', async () => {
    const page = fakeMicrophone();
    const microphone = await open();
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
      await open({ onLost: (error) => lost.push(error.message) });
      goes(page);
      expect(lost).toEqual([sentence]);
      expect(page.contexts[0]!.closed).toBe(1);
      expect(page.track.stopped).toBe(1);
    }
  });

  it('refuses, leaving nothing open, when the processor cannot be given options at the rate the browser chose', async () => {
    const page = fakeMicrophone(44_100);
    await expect(open({ processorOptions: (sampleRate) => { throw new Error(`cannot capture at ${sampleRate}`); } }))
      .rejects.toThrow('cannot capture at 44100');
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
    expect(page.nodes).toEqual([]);
  });

  it('lets everything go at once when it is cancelled while the processor or the device is still starting', async () => {
    for (const stalls of ['addModule', 'resume'] as const) {
      const page = fakeMicrophone(undefined, { stalls });
      const cancel = new AbortController();
      let refused: unknown;
      open({ signal: cancel.signal }).catch((error: unknown) => { refused = error; });
      await new Promise((resolve) => setTimeout(resolve, 0));
      cancel.abort();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(refused, stalls).toBeDefined();
      expect(page.track.stopped, stalls).toBe(1);
      expect(page.contexts[0]!.closed, stalls).toBe(1);
    }
  });

  it('lets everything go when it is cancelled after it has opened, so a cancel that comes as the caller takes it is not lost', async () => {
    const page = fakeMicrophone();
    const cancel = new AbortController();
    await open({ signal: cancel.signal });
    cancel.abort();
    expect(page.track.stopped).toBe(1);
    expect(page.contexts[0]!.closed).toBe(1);
    expect(page.nodes[0]!.portClosed).toBe(1);
  });

  it('turns the browser\'s refusal codes into one sentence a person can act on', () => {
    const refusal = (name: string) => Object.assign(new Error('Permission denied'), { name });
    expect(explainDenial(refusal('NotAllowedError'))).toBe('Microphone access was refused. Allow it for this app, then try again.');
    expect(explainDenial(refusal('NotFoundError'))).toBe('No microphone was found.');
    expect(explainDenial(refusal('NotReadableError'))).toBe('The microphone is in use by another app.');
    expect(explainDenial(new Error('something else'))).toBe('something else');
  });
});
