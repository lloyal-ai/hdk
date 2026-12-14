/**
 * The worklet's processors, driven as the audio thread drives them: blocks of 128 samples, one after another.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

type Processor = { process(inputs: Float32Array[][]): boolean; port: { onmessage: ((event: { data: unknown }) => void) | null } };
const registered = new Map<string, new (options: { processorOptions: unknown }) => Processor>();
const posted: { samples?: Float32Array | Int16Array; level?: number; done?: boolean }[] = [];

beforeAll(async () => {
  vi.stubGlobal('sampleRate', 16_000);
  vi.stubGlobal('AudioWorkletProcessor', class { port = { postMessage: (data: (typeof posted)[number]) => { posted.push(data); }, onmessage: null }; });
  vi.stubGlobal('registerProcessor', (name: string, processor: new (options: { processorOptions: unknown }) => Processor) => { registered.set(name, processor); });
  await import('../src/pcm-worklet');
});

const block = (value: number): Float32Array[][] => [[new Float32Array(128).fill(value)]];

describe('the processor that streams sound', () => {
  it('posts float samples in pieces of the size asked for, each with its loudest sample, for as long as sound comes', () => {
    posted.length = 0;
    const stream = new (registered.get('lloyal-pcm-stream')!)({ processorOptions: { chunkFrames: 320 } });
    // 128 at a time: the first piece fills in the third block, and what is over starts the next.
    for (const value of [0.25, -0.5, 0.25, 0.25, 0.25]) expect(stream.process(block(value))).toBe(true);
    expect(posted.map(({ samples, level }) => [samples!.length, samples!.constructor.name, level])).toEqual([[320, 'Float32Array', 0.5], [320, 'Float32Array', 0.25]]);
    expect([...posted[0]!.samples!.slice(126, 130)]).toEqual([0.25, 0.25, -0.5, -0.5]);
  });

  it('keeps going through silence and through a block with no input, and bounds what is not a sample', () => {
    posted.length = 0;
    const stream = new (registered.get('lloyal-pcm-stream')!)({ processorOptions: { chunkFrames: 128 } });
    expect(stream.process([[]])).toBe(true);
    expect(stream.process(block(Number.NaN))).toBe(true);
    expect(stream.process(block(4))).toBe(true);
    expect(posted.map(({ samples, level }) => [samples![0], level])).toEqual([[0, 0], [1, 1]]);
  });

  it('takes silence in place of what it hears from the block after it is muted, and sound again from the block after it is not, so the count goes on', () => {
    posted.length = 0;
    const stream = new (registered.get('lloyal-pcm-stream')!)({ processorOptions: { chunkFrames: 256 } });
    const told = (muted: boolean): void => stream.port.onmessage!({ data: { muted } });
    stream.process(block(0.5));
    told(true);
    for (let i = 0; i < 3; i += 1) stream.process(block(0.5));
    told(false);
    for (let i = 0; i < 2; i += 1) stream.process(block(0.25));
    // A piece that spans a change holds both: what was heard before it, and silence after.
    const [spanned, muted, heard] = posted;
    expect([spanned!.samples![127], spanned!.samples![128], spanned!.level]).toEqual([0.5, 0, 0.5]);
    expect([muted!.samples!.every((sample) => sample === 0), muted!.level]).toEqual([true, 0]);
    expect([heard!.samples!.every((sample) => sample === 0.25), heard!.level]).toEqual([true, 0.25]);
    expect(posted.map(({ samples }) => samples!.length)).toEqual([256, 256, 256]);
  });
});

describe('the processor that records', () => {
  it('still posts 16-bit samples up to its ceiling, then says it is done', () => {
    posted.length = 0;
    const capture = new (registered.get('lloyal-pcm-capture')!)({ processorOptions: { maxFrames: 200 } });
    expect(capture.process(block(0.5))).toBe(true);
    expect(capture.process(block(0.5))).toBe(false);
    expect(posted.map(({ samples, done }) => samples ? [samples.length, samples.constructor.name] : done)).toEqual([[200, 'Int16Array'], true]);
  });
});
