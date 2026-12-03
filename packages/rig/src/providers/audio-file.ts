/**
 * The admitted bytes, as a file an engine can open.
 *
 * An engine that reads a path and one that reads a file share this: the audio the resolver admitted is written once,
 * inside a scope of its own, so a halted transcription removes it and nothing plaintext outlives the call. It is one
 * operation because two runtimes need it and neither should own it — the same reason `transcriberOf` owns the rest of
 * what a transcriber shares.
 *
 * @category Rig
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensure, scoped } from 'effection';
import type { Operation } from 'effection';

/** Write `bytes` beside a private directory, hand the path to `use`, and remove it however `use` ends. */
export function audioFile<T>(bytes: Uint8Array, use: (path: string) => Operation<T>): Operation<T> {
  return scoped(function* () {
    const dir = mkdtempSync(join(tmpdir(), 'lloyal-audio-'));
    yield* ensure(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const path = join(dir, 'audio.wav');
    writeFileSync(path, bytes);
    return yield* use(path);
  });
}
