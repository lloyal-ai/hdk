/**
 * Which Node the engine will run on.
 *
 * Electron's `utilityProcess` is not an option: N-API's external buffers are forbidden there, so an addon that hands
 * back native memory — a model's weights, a decode result — fails inside it and works in a plain child. That makes the
 * runtime a thing this package must find rather than inherit, and the order matters more than it looks: a packaged app
 * ships its own, a developer names one for a debug run, then one beside the app, and PATH last for everyone: a packaged
 * app that ships no runtime still starts if the machine happens to have `node`, which is worth more than a window that
 * refuses to open.
 *
 * @category Desktop
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface NodeRuntimeSearch {
  /** The runtime this build ships, if it ships one. */
  nodeExec?: string;
  /** The executable to look beside — the app's own, in a packaged build. */
  execPath?: string;
  env?: NodeJS.ProcessEnv;
}

export function findNode(opts: NodeRuntimeSearch = {}): string {
  const env = opts.env ?? process.env;
  const beside = join(dirname(opts.execPath ?? process.execPath), 'node');
  return [opts.nodeExec, env.LLOYAL_ENGINE_NODE, beside].find(
    (c) => typeof c === 'string' && c !== '' && existsSync(c),
  ) ?? 'node';
}
