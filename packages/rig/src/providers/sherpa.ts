/**
 * The sherpa-onnx runtime, as every service it serves meets it: where its addon is, what a machine without it is
 * told, and how a bundle's roles become the paths its engines open.
 *
 * The engine is an addon the app installs, not something this repository ships: `sherpa-onnx-node` is an optional
 * peer dependency, so a harness that names no sherpa runtime pays nothing. Its absence is declared through a
 * runtime's `needs`, which the machine step asks before any download.
 *
 * @category Rig
 */
import { join } from 'node:path';
import type { Manifest } from '../model-files';

/**
 * What a caller may substitute: the environment the boot was given, and a module in place of the installed addon.
 * `M` is the part of the addon one provider uses.
 */
export interface SherpaDeps<M> {
  /** The environment the boot was given, so the addon is resolved the way the gate answered it. */
  readonly env?: NodeJS.ProcessEnv;
  /** A module in place of the installed one — a test's fake, never a second rule for finding it. */
  readonly load?: () => M;
}

/** A recording as the addon reads it. */
export interface SherpaWave {
  readonly samples: Float32Array;
  readonly sampleRate: number;
}

/** The addon's reader of a recording on disk. `enableExternalBuffer` is passed as `false` by every caller: the
 *  default hands back memory the addon owns, which an Electron host refuses, and a provider must not depend on
 *  which host runs it. */
export type SherpaReadWave = (file: string, enableExternalBuffer?: boolean) => SherpaWave;

/** Why this machine cannot run the sherpa runtime: the addon is a peer dependency, so someone has to install it. */
export function sherpaNeeds(of: { env: NodeJS.ProcessEnv }): string | undefined {
  try {
    resolveAddon(of.env);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** The part of the addon a provider uses: the caller's substitute, else the installed one. */
export function sherpaModule<M>(deps: SherpaDeps<M>): M {
  return deps.load ? deps.load() : loadSherpa<M>(deps.env ?? process.env);
}

/** A role's file, as an absolute path. `readManifest` has already refused a bundle that lacks a role its family
 *  requires, so there is nothing left to check here. */
export function at(dir: string, files: Manifest['files'], role: string): string {
  return join(dir, files[role]!);
}

/**
 * Where the addon is: **the application's**, not this package's.
 *
 * A peer dependency is the consumer's to install, and this package may be linked or hoisted somewhere else entirely
 * (a workspace, a `link-local` checkout), so resolution starts from the working directory the harness runs in — the
 * same one its own `node_modules` sits in — and falls back to this file's own position for a hoisted install.
 * `LLOYAL_SHERPA_MODULE` names a package installed elsewhere: a packaging step, a CI image that installs it once, or a
 * developer trying a new pin before the peer range moves.
 */
function resolveAddon(env: NodeJS.ProcessEnv): string {
  const from = env.LLOYAL_SHERPA_MODULE;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return from
      ? require.resolve(from, { paths: [process.cwd()] })
      : require.resolve('sherpa-onnx-node', { paths: [process.cwd(), __dirname] });
  } catch {
    // The one place that says what is missing, and why *this* machine is missing it.
    throw new Error(
      from
        ? `sherpa: no-addon (LLOYAL_SHERPA_MODULE names ${from}, which does not resolve as sherpa-onnx-node)`
        : 'sherpa: no-addon (the sherpa runtime needs the sherpa-onnx-node addon: npm i sherpa-onnx-node, or set ' +
          'LLOYAL_SHERPA_MODULE to one installed elsewhere)',
    );
  }
}

/** Load the addon, or say what to install — the plan says so earlier, and this is the backstop. */
function loadSherpa<M>(env: NodeJS.ProcessEnv): M {
  // Resolution's own failure speaks for itself; this only wraps a package that resolves and will not load.
  const where = resolveAddon(env);
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(where) as M;
  } catch (err) {
    throw new Error(`sherpa: no-addon (${where} is not loadable: ${err instanceof Error ? err.message : String(err)})`);
  }
}
