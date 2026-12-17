import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectPcmWav } from '@lloyal-labs/media';
import * as capture from '../src/audio-capture';
import { fakeMicrophone } from './microphone-fake';

afterEach(() => vi.unstubAllGlobals());
describe('microphone capture', () => {
  it('encodes mono PCM16 at its actual rate and bounds allocation before assembling WAV', () => {
    const bytes = capture.encodePcmWav([new Int16Array([1000, -1000, 0])], 48000, 100);
    expect(inspectPcmWav(bytes)).toMatchObject({ sampleRate: 48000, channels: 1, frames: 3, bitsPerSample: 16, silent: false });
    expect(() => capture.encodePcmWav([new Int16Array(100)], 48000, 100)).toThrow(/limit/);
  });
  it('turns the browser\'s refusal codes into one sentence a person can act on', async () => {
    const refusal = (name: string) => Object.assign(new Error('Permission denied'), { name });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => Promise.reject(refusal('NotAllowedError')) } });
    await expect(capture.startAudioCapture({ workletUrl: '/w.js', signal: new AbortController().signal, onLevel: () => {} }))
      .rejects.toThrow('Microphone access was refused. Allow it for this app, then try again.');
  });
  it('records what the processor posts into one WAV at the captured rate, then lets the microphone go', async () => {
    const page = fakeMicrophone();
    const levels: number[] = [];
    const recording = await capture.startAudioCapture({ workletUrl: '/w.js', signal: new AbortController().signal, onLevel: (level) => levels.push(level) });
    const processor = page.nodes[0]!;
    expect(processor).toMatchObject({ name: 'lloyal-pcm-capture', options: { maxFrames: expect.any(Number) } });
    processor.posts({ samples: new Int16Array([1000, -1000]), level: 0.5, elapsed: 0.1 });
    recording.stop();
    expect(processor.posted).toEqual([{ stop: true }]);
    processor.posts({ samples: new Int16Array([500]), level: 0.2, elapsed: 0.2 });
    processor.posts({ done: true });
    expect(inspectPcmWav(await recording.result)).toMatchObject({ sampleRate: page.contexts[0]!.sampleRate, channels: 1, frames: 3 });
    expect(levels).toEqual([0.5, 0.2]);
    expect(page.contexts[0]!.closed).toBe(1);
    expect(processor.portClosed).toBe(1);
  });

  it('fails the recording, letting the microphone go, when the caller cancels or the device goes away', async () => {
    for (const goes of [
      (page: ReturnType<typeof fakeMicrophone>, controller: AbortController) => { void page; controller.abort(); },
      (page: ReturnType<typeof fakeMicrophone>) => page.track.ends(),
    ]) {
      const page = fakeMicrophone();
      const controller = new AbortController();
      const recording = await capture.startAudioCapture({ workletUrl: '/w.js', signal: controller.signal, onLevel: () => {} });
      goes(page, controller);
      await expect(recording.result).rejects.toThrow();
      expect(page.contexts[0]!.closed).toBe(1);
    }
  });

  it('stops a permission grant that arrives after cancellation', async () => {
    let grant!: (stream: MediaStream) => void;
    const stop = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise<MediaStream>(r => { grant = r; }) } });
    const controller = new AbortController();
    const pending = capture.startAudioCapture({ workletUrl: '/assets/pcm-worklet.js', signal: controller.signal, onLevel: () => {} });
    controller.abort();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await expect(pending).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
  });
});
