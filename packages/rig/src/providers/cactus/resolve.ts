/**
 * Where the engine binary is: `LLOYAL_CACTUS_BIN`, the executable's own path.
 *
 * There is deliberately no other answer: shipping the engine would be redistribution, and the terms it arrives
 * under are not ours to pass on (rig's README states them, under "Transcription runtimes"). Whoever wants this
 * runtime downloads it and accepts those terms for themselves.
 *
 * @category Rig
 */
import { accessSync, constants, statSync } from 'node:fs';
import { CactusError } from './types';

export interface CactusBinary {
  readonly bin: string;
}

/** Whether a path is a file this process may run: a regular file, executable where the platform marks files so. */
function runnable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The binary, from `LLOYAL_CACTUS_BIN`.
 *
 * @throws {CactusError} `no-binary` when it is unset or names nothing this process may run, so a machine without a
 * usable engine is refused before any model is downloaded for it. Never returns a path that cannot be run.
 */
export function resolveCactus(env: NodeJS.ProcessEnv = process.env): CactusBinary {
  const explicit = env.LLOYAL_CACTUS_BIN;
  if (explicit === undefined || explicit.length === 0 || !runnable(explicit)) {
    throw new CactusError('no-binary', 'set LLOYAL_CACTUS_BIN to an engine you downloaded; the HDK does not ship it, '
      + 'and its terms are in @lloyal-labs/rig\'s README under "Transcription runtimes"');
  }
  return { bin: explicit };
}
