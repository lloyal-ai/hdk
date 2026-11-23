/**
 * Transcription on the Cactus engine: one `.cact` archive, a child process, no projector.
 *
 * The engine takes a WAV path and resamples whatever it is given, so this provider's only work is to write
 * the bytes `resolveAudio` already admitted, run the child, and hand its answer back. `transcriberOf` owns
 * everything else a transcriber must do — limits, the result skeleton, silence, the bias count — so the two
 * runtimes differ in one step and cannot drift.
 *
 * **`bias: 'decode'`.** The engine reweights the decoder from a list of words and phrases
 * (`--audio-keywords`), and it does so on the one-shot path this provider calls. It cannot produce a spelling
 * the decoder cannot emit, so a dictionary's last resort stays the replacement step after `formatTranscript`.
 *
 * @category Rig
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, ensure, scoped } from 'effection';
import type { Operation } from 'effection';
import { resolveCactus } from './cactus/resolve';
import { transcribe } from './cactus/run';
import type { Transcriber } from '../transcription';
import { transcriberOf } from './transcriber-frame';
import type { ModelBlock } from './index';

export type CactusTranscriberLoadOpts = Partial<ModelBlock<'transcription'>>;

/**
 * Why this machine cannot run the Cactus runtime: the engine is not shipped with the HDK, so someone has to have
 * downloaded one. The environment is passed in, the way `machine.ts` states every other machine fact, so a test
 * says which machine it is judging; the message is the resolver's own rather than a second wording of it.
 *
 * `createCactusTranscriber` takes the same environment, because the gate that judged this machine and the
 * constructor that runs on it must be judging one machine; a direct caller who passes none gets the process's.
 */
export function cactusNeeds(of: { env: NodeJS.ProcessEnv }): string | undefined {
  try {
    resolveCactus(of.env);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** The engine decodes at this rate whatever the recording was. */
const CACTUS_SAMPLE_RATE = 16_000;
/** Whistle caps a transcript at 320 tokens, and that is its honest context and output ceiling. */
const CACTUS_MAX_TOKENS = 320;

/**
 * One transcription service backed by the engine binary.
 *
 * The binary is resolved once, at bind time, so a missing engine — the HDK ships none — is a refusal with a code
 * at start-up rather than a failure in the middle of a dictation.
 */
export function createCactusTranscriber(
  modelPath: string,
  opts: CactusTranscriberLoadOpts = {},
  env: NodeJS.ProcessEnv = process.env,
): Operation<Transcriber> {
  return call(function* () {
    const { bin } = resolveCactus(env);
    const provenance = Object.freeze({
      model: opts.id ?? 'local',
      projector: 'none',
      sampleRate: CACTUS_SAMPLE_RATE,
      context: CACTUS_MAX_TOKENS,
      maxTokens: CACTUS_MAX_TOKENS,
    });
    return transcriberOf({
      tuning: opts,
      bias: 'decode',
      provenance,
      // The engine reads a path, so the admitted bytes are written for it once per call, in a scope of their
      // own: a halted transcription removes them, and the child dies with the scope that started it.
      decode: (audio, hint) => scoped(function* () {
        const dir = mkdtempSync(join(tmpdir(), 'lloyal-cactus-audio-'));
        yield* ensure(() => {
          rmSync(dir, { recursive: true, force: true });
        });
        const path = join(dir, 'audio.wav');
        writeFileSync(path, audio.bytes);
        // Word timestamps are not asked for: `Transcription` has no `words` field, so the probabilities would
        // be decoded and discarded (§9). The adapter still parses them when a caller asks.
        const heard = yield* transcribe({
          bin,
          model: modelPath,
          audio: path,
          ...(hint !== undefined ? { bias: hint } : {}),
        });
        return { text: heard.text, ...(heard.language ? { language: heard.language } : {}) };
      }),
    });
  });
}
