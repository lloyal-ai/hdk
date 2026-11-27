/**
 * The sherpa runtime, on a fake engine: what it declares, which flags a family gets, and what reaches the decoder.
 *
 * The addon is a peer dependency, so it is passed in — the same shape Parrot uses for its own transcriber — and CI
 * needs no native module.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { all, race, run, sleep, spawn } from 'effection';
import { createSherpaTranscriber } from '../src/providers/sherpa-transcription';
import type { SherpaModule } from '../src/providers/sherpa-transcription';
import type { Attachment } from '@lloyal-labs/media';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { FileAttachmentStore } from '../../media/src/file-store';
import { createAudioIngress } from '../../media/src/audio-ingress';
import { pcmWav } from '../../media/test/fixtures/audio';

/** A bundle on disk, as the resolver would have materialised it. */
function materialised(family: 'transducer' | 'whisper' | 'pocket' | 'silero', files: Record<string, string>, contents: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'sherpa-bundle-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, family, files }));
  for (const [role, name] of Object.entries(files)) writeFileSync(join(dir, name), contents[role] ?? 'bytes');
  return dir;
}

/** An engine that records what it was configured with and what it was asked to bias. */
function fakeEngine(): { module: SherpaModule; configs: unknown[]; hotwords: (string | undefined)[]; reads: unknown[][] } {
  const configs: unknown[] = [];
  const hotwords: (string | undefined)[] = [];
  const reads: unknown[][] = [];
  class Recognizer {
    constructor(config: unknown) { configs.push(config); }
    createStream(hot?: string) { hotwords.push(hot); return { acceptWaveform(): void {} }; }
    decode(): void {}
    getResult(): { text: string; lang: string } { return { text: 'hello', lang: 'en' }; }
  }
  return {
    configs,
    hotwords,
    reads,
    module: {
      OfflineRecognizer: Recognizer as unknown as SherpaModule['OfflineRecognizer'],
      readWave: (...args: unknown[]) => { reads.push(args); return { samples: new Float32Array(16), sampleRate: 16000 }; },
    },
  };
}

const withAudio = async (dir: string) => {
  const store = new FileAttachmentStore(mkdtempSync(join(tmpdir(), 'sherpa-store-')));
  const attachment = await createAudioIngress(store).ingest(pcmWav());
  return { store, attachment };
};

describe('the sherpa runtime', () => {
  it('takes a transducer bundle as one whose flags name its three files, and biases at decode time', async () => {
    const dir = materialised(
      'transducer',
      { encoder: 'e.onnx', decoder: 'd.onnx', joiner: 'j.onnx', tokens: 't.txt', bpeVocab: 'bpe.vocab' },
      { tokens: 'a 0\nb 1\n' },
    );
    const engine = fakeEngine();
    const { store, attachment } = await withAudio(dir);

    const heard = await run(function* () {
      yield* Attachments.set(store);
      const transcriber = yield* createSherpaTranscriber(dir, {}, { load: () => engine.module });
      expect(transcriber.bias).toBe('decode');
      return yield* transcriber.transcribe(attachment as Attachment, { terms: ['lloyal'], strength: 'hint' });
    });

    const config = engine.configs[0] as {
      modelConfig: { transducer: Record<string, string>; tokens: string; bpeVocab: string };
      decodingMethod: string; hotwordsScore: number;
    };
    expect(config.modelConfig.transducer).toEqual({ encoder: join(dir, 'e.onnx'), decoder: join(dir, 'd.onnx'), joiner: join(dir, 'j.onnx') });
    expect(config.modelConfig.tokens).toBe(join(dir, 't.txt'));
    expect(config.decodingMethod).toBe('modified_beam_search');
    expect(config.hotwordsScore).toBe(1.5);
    // A NeMo transducer biases through a bpe vocabulary, which a transducer bundle carries as one of its files.
    expect(config.modelConfig.bpeVocab).toBe(join(dir, 'bpe.vocab'));
    expect(engine.hotwords[0]).toBe('lloyal');
    expect(heard.text).toBe('hello');
    expect(heard.bias).toEqual({ applied: 'decode', terms: 1 });
  });

  it('declares no bias for a whisper bundle, and never offers it a hotword list it cannot honour', async () => {
    const dir = materialised('whisper', { encoder: 'e.onnx', decoder: 'd.onnx', tokens: 't.txt' });
    const engine = fakeEngine();
    const { store, attachment } = await withAudio(dir);

    await run(function* () {
      yield* Attachments.set(store);
      const transcriber = yield* createSherpaTranscriber(dir, {}, { load: () => engine.module });
      expect(transcriber.bias).toBe('none');
      yield* transcriber.transcribe(attachment as Attachment, { terms: ['lloyal'] });
    });

    const config = engine.configs[0] as { decodingMethod?: string; whisper: unknown };
    expect(config.decodingMethod).toBeUndefined();
    expect(engine.hotwords[0]).toBeUndefined();
  });

  it('asks the engine for samples in memory the runtime owns, so it runs under a host that forbids external buffers', async () => {
    const dir = materialised('whisper', { encoder: 'e.onnx', decoder: 'd.onnx', tokens: 't.txt' });
    const engine = fakeEngine();
    const { store, attachment } = await withAudio(dir);

    await run(function* () {
      yield* Attachments.set(store);
      const transcriber = yield* createSherpaTranscriber(dir, {}, { load: () => engine.module });
      yield* transcriber.transcribe(attachment as Attachment);
    });

    // The addon hands back an external buffer unless told otherwise, and Electron refuses one outright.
    expect(engine.reads).toHaveLength(1);
    expect(engine.reads[0]![1]).toBe(false);
  });

  it('says what to install when the addon is not there, in a code rather than a native stack', async () => {
    const dir = materialised('transducer', { encoder: 'e.onnx', decoder: 'd.onnx', joiner: 'j.onnx', tokens: 't.txt', bpeVocab: 'bpe.vocab' });
    await expect(run(function* () {
      return yield* createSherpaTranscriber(dir, {}, { load: () => { throw new Error('sherpa: no-addon (install sherpa-onnx-node)'); } });
    })).rejects.toThrow(/no-addon/);
  });

  it('refuses a bundle whose family serves another service', async () => {
    const dir = materialised('pocket', {
      lmFlow: 'lm_flow.onnx', lmMain: 'lm_main.onnx', encoder: 'encoder.onnx', decoder: 'decoder.onnx',
      textConditioner: 'text_conditioner.onnx', vocabJson: 'vocab.json', tokenScoresJson: 'token_scores.json',
      voice: 'voice.wav', licence: 'LICENSE',
    });
    await expect(run(function* () {
      return yield* createSherpaTranscriber(dir, {}, { load: () => fakeEngine().module });
    })).rejects.toThrow(/a pocket bundle serves speech, not transcription/);
  });

  it('refuses a directory that is not a materialised bundle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-none-'));
    writeFileSync(join(dir, 'random.txt'), 'x');
    await expect(run(function* () {
      return yield* createSherpaTranscriber(dir, {}, { load: () => fakeEngine().module });
    })).rejects.toThrow(/not a materialised bundle/);
  });
});

/** An engine that can listen: a detector that calls any window speech whose first sample is not zero and ends it
 *  after two quiet windows, and a recogniser whose reading says how much sound it was handed. */
function listeningEngine() {
  const log: string[] = [];
  const hotwords: (string | undefined)[] = [];
  const detectors: { config: unknown; seconds: number }[] = [];
  let reading = 0;
  let most = 0;
  class Recognizer {
    createStream(hot?: string) {
      hotwords.push(hot);
      const stream = { length: 0, acceptWaveform(audio: { samples: Float32Array }): void { stream.length = audio.samples.length; } };
      return stream;
    }
    decode(): void { log.push('dictation'); }
    async decodeAsync(stream: { length: number }): Promise<{ text: string; lang: string }> {
      reading += 1;
      most = Math.max(most, reading);
      log.push(`start ${stream.length}`);
      await new Promise<void>(resolve => setTimeout(resolve, 2));
      reading -= 1;
      log.push(`settled ${stream.length}`);
      return { text: `${stream.length} samples`, lang: 'en' };
    }
    getResult(): { text: string; lang: string } { return { text: 'hello', lang: 'en' }; }
  }
  class Vad {
    private speaking = false;
    private quiet = 0;
    constructor(config: unknown, seconds: number) { detectors.push({ config, seconds }); }
    acceptWaveform(window: Float32Array): void {
      if (window[0] !== 0) { this.speaking = true; this.quiet = 0; }
      else if (this.speaking && ++this.quiet >= 2) this.speaking = false;
    }
    isDetected(): boolean { return this.speaking; }
    isEmpty(): boolean { return true; }
    pop(): void {}
  }
  const module = {
    OfflineRecognizer: Recognizer as unknown as SherpaModule['OfflineRecognizer'],
    Vad: Vad as unknown as SherpaModule['Vad'],
    readWave: () => ({ samples: new Float32Array(16), sampleRate: 16000 }),
  } satisfies SherpaModule;
  return { module, log, hotwords, detectors, most: () => most };
}

const TRANSDUCER = { encoder: 'e.onnx', decoder: 'd.onnx', joiner: 'j.onnx', tokens: 't.txt', bpeVocab: 'bpe.vocab' };
const DETECTOR = { model: 'silero_vad.onnx', licence: 'LICENSE' };
/** Sound the fake detector calls speech, and sound it calls quiet, by the window (512 samples at 16 kHz). */
const spoken = (windows: number): Float32Array => new Float32Array(windows * 512).fill(1);
const quiet = (windows: number): Float32Array => new Float32Array(windows * 512);
const joined = (...parts: Float32Array[]): Float32Array => {
  const out = new Float32Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

describe('the sherpa runtime, listening live', () => {
  it('offers no live listening where no detector is bound beside the model', async () => {
    const engine = listeningEngine();
    const live = await run(function* () {
      const transcriber = yield* createSherpaTranscriber(materialised('transducer', TRANSDUCER), {}, { load: () => engine.module });
      return transcriber.live;
    });
    expect(live).toBeUndefined();
  });

  it('refuses a detector it was bound with and cannot use, rather than quietly not listening', async () => {
    const model = materialised('transducer', TRANSDUCER);
    // Not a bundle at all.
    await expect(run(function* () {
      yield* createSherpaTranscriber(model, {}, { load: () => listeningEngine().module }, mkdtempSync(join(tmpdir(), 'not-a-bundle-')));
    })).rejects.toThrow(/speech detector is not a materialised bundle/);
    // An addon with no detector of speech.
    const { Vad: _none, ...deaf } = listeningEngine().module;
    await expect(run(function* () {
      yield* createSherpaTranscriber(model, {}, { load: () => deaf }, materialised('silero', DETECTOR));
    })).rejects.toThrow(/cannot listen live/);
  });

  it('says where speech starts and stops by position on the track, however the sound arrives', async () => {
    const engine = listeningEngine();
    const detector = materialised('silero', DETECTOR);
    const edges = await run(function* () {
      const transcriber = yield* createSherpaTranscriber(materialised('transducer', TRANSDUCER), {}, { load: () => engine.module }, detector);
      expect(transcriber.live!.sampleRate).toBe(16_000);
      const live = yield* transcriber.live!.listen();
      // Quiet, speech, quiet, a long quiet, speech again: handed over in pieces that fit no window.
      const track = joined(quiet(4), spoken(6), quiet(4), quiet(16), spoken(2));
      for (let at = 0; at < track.length; at += 700) live.hear(track.subarray(at, at + 700));
      const seen = [];
      for (let n = 0; n < 3; n += 1) seen.push((yield* live.edges.next()).value);
      return seen;
    });
    expect(edges).toEqual([
      // Speech is noticed a little after it begins, so its start is placed before that, never before the track.
      { speaking: true, startSample: 0 },
      // It is known to have stopped only once the quiet has lasted: the end is where the quiet began.
      { speaking: false, endSample: 6144 - 3200 },
      // A later start is placed 0.4 s before it was noticed, and never before the last end.
      { speaking: true, startSample: 15872 - 6400 },
    ]);
    const config = engine.detectors[0]!.config as { sileroVad: { model: string }; sampleRate: number };
    expect(config.sileroVad.model).toBe(join(detector, 'silero_vad.onnx'));
    expect(config.sampleRate).toBe(16_000);
  });

  it('reads a stretch of the track with the bias it was given, one reading at a time and in the order asked', async () => {
    const engine = listeningEngine();
    const texts = await run(function* () {
      const transcriber = yield* createSherpaTranscriber(materialised('transducer', TRANSDUCER), {}, { load: () => engine.module }, materialised('silero', DETECTOR));
      const live = yield* transcriber.live!.listen({ terms: ['lloyal'], strength: 'hint' });
      live.hear(spoken(8));
      return yield* all([live.read(0, 1000), live.read(1000, 4000)]);
    });
    expect(texts).toEqual([{ text: '1000 samples', language: 'en' }, { text: '3000 samples', language: 'en' }]);
    expect(engine.most()).toBe(1);
    expect(engine.log).toEqual(['start 1000', 'settled 1000', 'start 3000', 'settled 3000']);
    expect(engine.hotwords).toEqual(['lloyal', 'lloyal']);
  });

  it('a reader that leaves has left only once the engine has let go of its reading', async () => {
    const engine = listeningEngine();
    await run(function* () {
      const transcriber = yield* createSherpaTranscriber(materialised('transducer', TRANSDUCER), {}, { load: () => engine.module }, materialised('silero', DETECTOR));
      const live = yield* transcriber.live!.listen();
      live.hear(spoken(4));
      yield* race([live.read(0, 2000), sleep(0)]);
      engine.log.push('left');
    });
    expect(engine.log).toEqual(['start 2000', 'settled 2000', 'left']);
  });

  it('a recording transcribed during a live reading waits its turn on the one recogniser', async () => {
    const engine = listeningEngine();
    const { store, attachment } = await withAudio('');
    await run(function* () {
      yield* Attachments.set(store);
      const transcriber = yield* createSherpaTranscriber(materialised('transducer', TRANSDUCER), {}, { load: () => engine.module }, materialised('silero', DETECTOR));
      const live = yield* transcriber.live!.listen();
      live.hear(spoken(4));
      const reading = yield* spawn(() => live.read(0, 2000));
      yield* sleep(0);
      yield* transcriber.transcribe(attachment as Attachment);
      yield* reading;
    });
    expect(engine.log).toEqual(['start 2000', 'settled 2000', 'dictation']);
  });
});
