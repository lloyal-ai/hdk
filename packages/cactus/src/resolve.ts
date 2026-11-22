/**
 * Where the engine binary is. The same chain `lloyal.node` uses for its addon, for the same reason: a
 * project resolves the platform package, a packaged app points at the executable's path inside the bundle,
 * and the two must agree.
 *
 * @packageDocumentation
 * @category Cactus
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CactusError } from './types';

export interface CactusBinary {
  readonly bin: string;
  /** Which step of the chain answered — the only thing worth logging when a build is wrong. */
  readonly from: 'env' | 'package';
}

/** The npm package that carries this platform's engine, named as `lloyal.node` names its own. */
export function platformPackage(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `@lloyal-labs/cactus-${platform}-${arch}`;
}

/** The executable's name inside a platform package. */
export function binaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'cactus.exe' : 'cactus';
}

/**
 * The binary, in this order:
 *
 * 1. `LLOYAL_CACTUS_BIN` — the executable's own path, which is what a packaged shell computes from a
 *    directory it controls inside the application bundle (`process.resourcesPath`), and what a test points
 *    at a fake. The path, not the directory: a directory is a layout this package does not own.
 * 2. the platform package for this OS and architecture.
 *
 * @throws {CactusError} `no-binary` when neither answers. Never returns a path that does not exist.
 */
export function resolveCactus(env: NodeJS.ProcessEnv = process.env): CactusBinary {
  const explicit = env.LLOYAL_CACTUS_BIN;
  if (explicit !== undefined && explicit.length > 0) {
    if (!existsSync(explicit)) throw new CactusError('no-binary');
    return { bin: explicit, from: 'env' };
  }
  const pkg = platformPackage();
  let manifest: string;
  try {
    manifest = require.resolve(`${pkg}/package.json`);
  } catch {
    throw new CactusError('no-binary');
  }
  const bin = join(dirname(manifest), 'bin', binaryName());
  if (!existsSync(bin)) throw new CactusError('no-binary');
  return { bin, from: 'package' };
}
