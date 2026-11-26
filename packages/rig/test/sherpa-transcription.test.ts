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
import { run } from 'effection';
import { createSherpaTranscriber } from '../src/providers/sherpa-transcription';
import type { SherpaModule } from '../src/providers/sherpa-transcription';
import type { Attachment } from '@lloyal-labs/media';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { FileAttachmentStore } from '../../media/src/file-store';
import { createAudioIngress } from '../../media/src/audio-ingress';
import { pcmWav } from '../../media/test/fixtures/audio';

/** A bundle on disk, as the resolver would have materialised it. */
function materialised(family: 'transducer' | 'whisper' | 'pocket', files: Record<string, string>, contents: Record<string, string> = {}): string {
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
