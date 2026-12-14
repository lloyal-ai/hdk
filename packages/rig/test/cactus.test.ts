import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { run, sleep, spawn } from 'effection';
import { createCactusTranscriber } from '../src/providers/cactus-transcription';
import { CactusError } from '../src/providers/cactus/types';
import { resolveCactus } from '../src/providers/cactus/resolve';
import { transcribe } from '../src/providers/cactus/run';
import type { TranscribeOptions } from '../src/providers/cactus/run';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

/** A stand-in for the engine: a shell script that does what the test needs and nothing else. */
function fake(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cactus-test-'));
  roots.push(dir);
  const path = join(dir, 'cactus');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const ok = (json: string) => fake(`printf '%s\\n' '${json}'`);
const wav = '/dev/null';

/** A run of the engine, as a caller would have it: an operation, interpreted here. */
const asr = (options: TranscribeOptions) => run(function* () { return yield* transcribe(options); });

describe.skipIf(process.platform === 'win32')('the engine as a child process', () => {
  it('resolves an explicit binary from the environment', () => {
    const bin = fake('exit 0');
    expect(resolveCactus({ LLOYAL_CACTUS_BIN: bin })).toEqual({ bin });
  });

  it('refuses a path that is not there, rather than returning it', () => {
    expect(() => resolveCactus({ LLOYAL_CACTUS_BIN: '/nope/cactus' })).toThrow(CactusError);
    try {
      resolveCactus({ LLOYAL_CACTUS_BIN: '/nope/cactus' });
    } catch (e) {
      expect((e as CactusError).code).toBe('no-binary');
    }
  });

  it('gives back the engine it checked: a relative path is made absolute, so the file checked is the file run', () => {
    // A bare or relative name would be looked up on PATH when spawned, not where it was checked.
    const bin = fake('exit 0');
    expect(resolveCactus({ LLOYAL_CACTUS_BIN: relative(process.cwd(), bin) })).toEqual({ bin });
  });

  it('refuses a folder, or a file it may not run, as the engine: before anything is downloaded for it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cactus-test-'));
    roots.push(dir);
    const unrunnable = join(dir, 'cactus');
    writeFileSync(unrunnable, '#!/bin/sh\nexit 0\n');
    const refusal = (bin: string): string | undefined => {
      try { resolveCactus({ LLOYAL_CACTUS_BIN: bin }); return undefined; } catch (e) { return (e as CactusError).code; }
    };
    expect([refusal(dir), refusal(unrunnable)]).toEqual(['no-binary', 'no-binary']);
  });

  it('reads a transcript, its language and its timing', async () => {
    const bin = ok('{"text":"turn off the lights","language":"en","ttft_ms":11.7,"decode_tps":895.1}');
    const result = await asr({ bin, model: 'whistle.cact', audio: wav });
    expect(result).toEqual({ text: 'turn off the lights', language: 'en', ttftMs: 11.7, decodeTps: 895.1 });
  });

  it('reads a silent clip as an empty transcript with no language', async () => {
    const bin = ok('{"text":"","language":"","ttft_ms":3.1,"decode_tps":0}');
    const result = await asr({ bin, model: 'whistle.cact', audio: wav });
    expect(result.text).toBe('');
    expect(result.language).toBeUndefined();
  });

  it('reads word times when they were asked for', async () => {
    const bin = ok('{"text":"hi there","language":"en","words":[{"word":"hi","start":0,"end":0.32,"probability":0.98},{"word":"there","start":0.32,"end":0.64,"probability":0.44}]}');
    const result = await asr({ bin, model: 'whistle.cact', audio: wav, wordTimestamps: true });
    expect(result.words).toEqual([
      { word: 'hi', start: 0, end: 0.32, probability: 0.98 },
      { word: 'there', start: 0.32, end: 0.64, probability: 0.44 },
    ]);
  });

  it('classifies a refused model as no-model, and keeps its sentence out of the error', async () => {
    const bin = fake(`echo 'cactus: cannot load weights/: unreadable'; exit 1`);
    await expect(asr({ bin, model: 'weights', audio: wav })).rejects.toMatchObject({ code: 'no-model' });
    try {
      await asr({ bin, model: 'weights', audio: wav });
    } catch (e) {
      expect((e as Error).message).toBe('cactus: no-model');
    }
  });

  it('reports a non-zero exit without a model refusal as exit', async () => {
    const bin = fake('exit 3');
    await expect(asr({ bin, model: 'whistle.cact', audio: wav })).rejects.toMatchObject({ code: 'exit' });
  });

  it('reports success without a transcript as parse', async () => {
    const bin = ok('not json at all');
    await expect(asr({ bin, model: 'whistle.cact', audio: wav })).rejects.toMatchObject({ code: 'parse' });
  });

  it('reports a child that outlives its deadline as timeout', async () => {
    const bin = fake('sleep 5');
    await expect(asr({ bin, model: 'whistle.cact', audio: wav, timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout' });
  });

  it('passes the bias as a file, one term a line, trimmed', async () => {
    // $6 is the path after `--audio-keywords`; the fake reports how many lines it holds.
    const bin = fake(`n=$(wc -l < "$6" | tr -d ' ')\nprintf '{"text":"%s","language":"en"}\\n' "$n"`);
    const result = await asr({ bin, model: 'whistle.cact', audio: wav, bias: { terms: ['Siobhan', ' Krzysztof '] } });
    expect(result.text).toBe('2');
  });

  it('kills the child when its caller halts, long before the deadline', async () => {
    const bin = fake('sleep 30');
    const began = Date.now();
    await run(function* () {
      const task = yield* spawn(function* () {
        return yield* transcribe({ bin, model: 'whistle.cact', audio: wav, timeoutMs: 60_000 });
      });
      yield* sleep(50);
      yield* task.halt();
    });
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it('ends a run only once its child has exited, at its deadline and when its caller halts', async () => {
    /** A child that says its process id, then sleeps as that process. */
    const sleeper = (): { bin: string; pid: () => number | undefined } => {
      const dir = mkdtempSync(join(tmpdir(), 'cactus-pid-'));
      roots.push(dir);
      const file = join(dir, 'pid');
      const said = (): string => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } };
      return { bin: fake(`echo $$ > '${file}'\nexec sleep 30`), pid: () => (said() === '' ? undefined : Number(said())) };
    };
    /** Whether the process is still there: running, or killed and not yet waited for. */
    const there = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    // A script written a moment ago can take a few hundred milliseconds to start, so the deadline leaves it room.
    const timed = sleeper();
    await expect(asr({ bin: timed.bin, model: 'whistle.cact', audio: wav, timeoutMs: 1_500 })).rejects.toMatchObject({ code: 'timeout' });
    expect(there(timed.pid()!)).toBe(false);
    const halted = sleeper();
    await run(function* () {
      const task = yield* spawn(() => transcribe({ bin: halted.bin, model: 'whistle.cact', audio: wav, timeoutMs: 60_000 }));
      while (halted.pid() === undefined) yield* sleep(10);
      yield* task.halt();
    });
    expect(there(halted.pid()!)).toBe(false);
  }, 10_000);
});

describe('binding from a machine the caller names', () => {
  it('resolves the engine from the environment it is given, never the process\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cactus-env-'));
    const bin = join(dir, 'cactus');
    writeFileSync(bin, '');
    chmodSync(bin, 0o755);
    const previous = process.env.LLOYAL_CACTUS_BIN;
    process.env.LLOYAL_CACTUS_BIN = bin;      // the process has one…
    try {
      // …and a caller that names an empty machine still gets the refusal: the gate that judged this machine and
      // the constructor that runs on it are judging the same one.
      await expect(run(function* () {
        return yield* createCactusTranscriber('/w.cact', {}, {});
      })).rejects.toMatchObject({ code: 'no-binary' });

      const bound = await run(function* () {
        return yield* createCactusTranscriber('/w.cact', {}, { LLOYAL_CACTUS_BIN: bin });
      });
      expect(bound.bias).toBe('decode');
    } finally {
      if (previous === undefined) delete process.env.LLOYAL_CACTUS_BIN;
      else process.env.LLOYAL_CACTUS_BIN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
