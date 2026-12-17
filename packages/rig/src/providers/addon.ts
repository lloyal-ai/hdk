/**
 * A runtime's engine as an addon the application installs.
 *
 * An engine this repository does not ship is an optional peer dependency: a harness that names no runtime of it pays
 * nothing, and one that does installs it. This says where such an addon is, what a machine without it is told, and
 * how a provider is handed it. Each runtime states its own three names once; nothing else about finding an addon is
 * a runtime's.
 *
 * @category Rig
 */

/**
 * What a caller may substitute: the environment the boot was given, and a module in place of the installed addon.
 * `M` is the part of the addon one provider uses.
 */
export interface AddonDeps<M> {
  /** The environment the boot was given, so the addon is resolved the way the gate answered it. */
  readonly env?: NodeJS.ProcessEnv;
  /** A module in place of the installed one — a test's fake, never a second rule for finding it. */
  readonly load?: () => M;
}

/** An addon a runtime needs, by the names it is known by. */
export interface PeerAddon {
  /** Why this machine cannot run the runtime: the addon is a peer dependency, so someone has to install it. A
   *  runtime's `needs`, which the machine step asks before any download. */
  needs(of: { env: NodeJS.ProcessEnv }): string | undefined;
  /** The part of the addon a provider uses: the caller's substitute, else the installed one. */
  module<M>(deps: AddonDeps<M>): M;
}

/**
 * The addon of one runtime: `runtime` as a block names it, `pkg` as npm does, and `override`, the environment
 * variable that names one installed elsewhere.
 *
 * Where the addon is: **the application's**, not this package's. A peer dependency is the consumer's to install, and
 * this package may be linked or hoisted somewhere else entirely (a workspace, a `link-local` checkout), so
 * resolution starts from the working directory the harness runs in — the same one its own `node_modules` sits in —
 * and falls back to this file's own position for a hoisted install. The override names a package installed
 * elsewhere: a packaging step, a CI image that installs it once, or a developer trying a new pin before the peer
 * range moves.
 */
export function peerAddon({ runtime, pkg, override }: { runtime: string; pkg: string; override: string }): PeerAddon {
  const resolveAddon = (env: NodeJS.ProcessEnv): string => {
    const from = env[override];
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return from
        ? require.resolve(from, { paths: [process.cwd()] })
        : require.resolve(pkg, { paths: [process.cwd(), __dirname] });
    } catch {
      // The one place that says what is missing, and why *this* machine is missing it.
      throw new Error(
        from
          ? `${runtime}: no-addon (${override} names ${from}, which does not resolve as ${pkg})`
          : `${runtime}: no-addon (the ${runtime} runtime needs the ${pkg} addon: npm i ${pkg}, or set ` +
            `${override} to one installed elsewhere)`,
      );
    }
  };
  /** Load the addon, or say what to install — the plan says so earlier, and this is the backstop. */
  const load = <M>(env: NodeJS.ProcessEnv): M => {
    // Resolution's own failure speaks for itself; this only wraps a package that resolves and will not load.
    const where = resolveAddon(env);
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require(where) as M;
    } catch (err) {
      throw new Error(`${runtime}: no-addon (${where} is not loadable: ${err instanceof Error ? err.message : String(err)})`);
    }
  };
  return {
    needs({ env }) {
      try {
        resolveAddon(env);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    module: deps => (deps.load ? deps.load() : load(deps.env ?? process.env)),
  };
}
