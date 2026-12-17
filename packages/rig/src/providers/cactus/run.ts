/**
 * One run of the engine: start it, collect what it prints, classify how it ended.
 *
 * A run is an {@link Operation}, so its lifetime is its caller's: halting the scope kills the child and
 * removes the keyword file, with no deadline involved. Cancellation is what a harness does when a session
 * ends, so this is the ordinary path, not the exceptional one.
 *
 * @category Rig
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { action, ensure, race, resource, scoped, sleep } from 'effection';
import type { Operation } from 'effection';
import { z } from 'zod';
import { normalizeBiasTerms } from '@lloyal-labs/binding';
import type { TranscriptBias } from '@lloyal-labs/binding';
import { CactusError } from './types';
import type { CactusTranscript } from './types';

/** A transcript cannot be larger than this; beyond it the child is printing something that is not one. */
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
/** Enough of the child's complaint to tell a rejected model from any other failure, and no more. */
const MAX_STDERR_BYTES = 8 * 1024;
/** The engine's own words when it cannot read the file it was given. */
const REFUSED_MODEL = /cannot (?:load|read)|unreadable/i;

export interface TranscribeOptions {
  /** The binary, as {@link resolveCactus} found it. */
  readonly bin: string;
  /** A `.cact` archive carrying the speech model. */
  readonly model: string;
  /** A WAV the caller has already admitted and written. The engine resamples it. */
  readonly audio: string;
  /** Force the language instead of detecting it. */
  readonly language?: string;
  /** Words and phrases to favour while decoding. */
  readonly bias?: TranscriptBias;
  /** Ask for each word's start, end and probability. */
  readonly wordTimestamps?: boolean;
  /** How long the child may run. A clip is transcribed in well under a second; this is a backstop. */
  readonly timeoutMs?: number;
}

/** What the engine prints, before it is checked. */
const Printed = z.object({
  text: z.string(),
  language: z.string().optional(),
  ttft_ms: z.number().optional(),
  decode_tps: z.number().optional(),
  words: z.array(z.object({
    word: z.string(),
    start: z.number(),
    end: z.number(),
    probability: z.number(),
  })).optional(),
});

/** How a run ended, before it becomes a value or a code. */
type Outcome =
  | { readonly kind: 'exit'; readonly code: number | null; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'overflow' }
  | { readonly kind: 'timeout' };

/**
 * Transcribe one WAV.
 *
 * @throws {CactusError} `no-model` when the engine refuses the model, `exit` when it fails for any other
 * reason, `parse` when it succeeds without printing a transcript, `start` when it cannot be run, and
 * `timeout` when it outlives `timeoutMs`.
 */
export function transcribe(options: TranscribeOptions): Operation<CactusTranscript> {
  return scoped(function* () {
    const terms = normalizeBiasTerms(options.bias);
    const timeoutMs = options.timeoutMs ?? 60_000;
    const work = terms.length > 0 ? mkdtempSync(join(tmpdir(), 'lloyal-cactus-')) : undefined;
    yield* ensure(() => {
      if (work !== undefined) rmSync(work, { recursive: true, force: true });
    });

    const args = ['--model', options.model, '--audio', options.audio];
    if (options.language !== undefined) args.push('--audio-language', options.language);
    if (options.wordTimestamps === true) args.push('--audio-word-timestamps');
    if (work !== undefined) {
      const file = join(work, 'keywords.txt');
      writeFileSync(file, `${terms.join('\n')}\n`);
      args.push('--audio-keywords', file);
    }

    const child = yield* started(options.bin, args);
    return read(yield* race([collected(child), slept(timeoutMs)]));
  });
}

/** The child, alive for as long as this operation's scope is and no longer: the scope ends once it has exited, so
 *  nothing it was given is removed from under it and no next run starts beside it. */
function* started(bin: string, args: readonly string[]): Operation<ChildProcess> {
  return yield* resource(function* (provide) {
    const child = spawn(bin, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    yield* ensure(() => gone(child));
    yield* spawnSignal(child);
    yield* provide(child);
  });
}

/** The child killed, if it still runs, and waited for until it has exited. One that never started, or has exited
 *  already, is gone. */
function* gone(child: ChildProcess): Operation<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  yield* action<void>((resolve) => {
    const exited = (): void => resolve();
    child.once('exit', exited);
    child.kill('SIGKILL');
    return () => { child.off('exit', exited); };
  });
}

/** `spawn` reports failure asynchronously, so a missing or unrunnable binary arrives here. */
function* spawnSignal(child: ChildProcess): Operation<void> {
  return yield* action<void>((resolve, reject) => {
    const cleanup = (): void => {
      child.off('spawn', onSpawn);
      child.off('error', onError);
    };
    const onSpawn = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new CactusError('start'));
    };
    child.on('spawn', onSpawn);
    child.on('error', onError);
    return cleanup;
  });
}

/** Everything the child printed, and how it exited. */
function* collected(child: ChildProcess): Operation<Outcome & { kind: 'exit' } | { kind: 'overflow' }> {
  return yield* action<Outcome & { kind: 'exit' } | { kind: 'overflow' }>(resolve => {
    const out: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    const onOut = (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > MAX_STDOUT_BYTES) resolve({ kind: 'overflow' });
      else out.push(chunk);
    };
    const onErr = (chunk: Buffer): void => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
    };
    const onExit = (code: number | null): void => resolve({
      kind: 'exit',
      code,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr,
    });
    child.stdout?.on('data', onOut);
    child.stderr?.on('data', onErr);
    child.on('exit', onExit);
    return () => {
      child.stdout?.off('data', onOut);
      child.stderr?.off('data', onErr);
      child.off('exit', onExit);
    };
  });
}

/** The deadline, as an operation that a race can lose to. */
function* slept(ms: number): Operation<{ kind: 'timeout' }> {
  yield* sleep(ms);
  return { kind: 'timeout' };
}

/** The engine's answer, or the code that stands for its absence. */
function read(outcome: Outcome): CactusTranscript {
  if (outcome.kind === 'timeout') throw new CactusError('timeout');
  if (outcome.kind === 'overflow') throw new CactusError('parse');
  if (outcome.code !== 0) {
    const refusal = REFUSED_MODEL.test(outcome.stderr) || REFUSED_MODEL.test(outcome.stdout);
    throw new CactusError(refusal ? 'no-model' : 'exit');
  }
  const printed = lastObject(outcome.stdout);
  if (printed === null) throw new CactusError('parse');
  const parsed = Printed.safeParse(printed);
  if (!parsed.success) throw new CactusError('parse');
  const { text, language, words, ttft_ms: ttftMs, decode_tps: decodeTps } = parsed.data;
  return {
    text,
    ...(language !== undefined && language.length > 0 ? { language } : {}),
    ...(words !== undefined ? { words } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(decodeTps !== undefined ? { decodeTps } : {}),
  };
}

/** The last line that parses as an object: the engine narrates on stderr and answers on stdout. */
function lastObject(stdout: string): unknown {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (line === undefined || line.length === 0) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === 'object' && value !== null) return value;
    } catch {
      // A line that is not JSON is not the answer; the one before it may be.
    }
  }
  return null;
}
