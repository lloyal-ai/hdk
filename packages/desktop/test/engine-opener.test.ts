/**
 * How the shell opens its engine when nobody hands it an opener: as an Electron utility process, on the engine wire.
 *
 * Every other engine test injects a child, so this is the one place that holds the default — the process a packaged
 * application actually starts.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const electron = vi.hoisted(() => ({
  forks: [] as { bin: string; args: string[]; opts: Record<string, unknown>; posted: unknown[]; emit(event: string, ...a: unknown[]): void }[],
}));

vi.mock('electron', () => ({
  utilityProcess: {
    fork(bin: string, args: string[], opts: Record<string, unknown>) {
      const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
      const posted: unknown[] = [];
      const proc = {
        postMessage(m: unknown) { posted.push(m); },
        on(event: string, l: (...a: unknown[]) => void) { (listeners[event] ??= []).push(l); return proc; },
        off(event: string, l: (...a: unknown[]) => void) { listeners[event] = (listeners[event] ?? []).filter((x) => x !== l); return proc; },
        kill: () => true,
        stdout: null,
        stderr: null,
      };
      electron.forks.push({ bin, args, opts, posted, emit: (event, ...a) => { for (const l of listeners[event] ?? []) l(...a); } });
      return proc;
    },
  },
}));

import { createEngine } from '../src/engine';

describe('the default opener', () => {
  it('forks the engine as a utility process, its output piped, and speaks the engine wire to it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'engine-opener-'));
    const bin = join(dir, 'run.js');
    writeFileSync(bin, '');
    try {
      const phases: string[] = [];
      const engine = createEngine<{ type: 'n' }, { type: 'x' }, { n: number }>({
        bin, cwd: dir, projectRoot: dir, initialState: { n: 0 }, reduce: (s) => s, forward: () => {},
      });
      engine.onSession((s) => phases.push(s.phase));

      expect(electron.forks).toHaveLength(1);
      const fork = electron.forks[0]!;
      expect(fork.bin).toBe(bin);
      expect(fork.opts).toMatchObject({ serviceName: 'harness-engine', stdio: 'pipe', cwd: dir });
      expect(fork.opts.env).toMatchObject({ RR_BRIDGE: '1', LLOYAL_PROJECT_ROOT: dir });

      fork.emit('message', { t: 'ready' });
      expect(phases.at(-1)).toBe('ready');

      expect(engine.send({ type: 'x' })).toBe(true);
      expect(fork.posted.at(-1)).toEqual({ t: 'command', payload: { type: 'x' } });

      fork.emit('exit', 1);
      expect(phases.at(-1)).toBe('died');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names a missing engine binary rather than opening a window onto silence', () => {
    const logged: string[] = [];
    const before = electron.forks.length;
    const engine = createEngine<{ type: 'n' }, never, { n: number }>({
      bin: join(tmpdir(), 'no-such-engine', 'run.js'), initialState: { n: 0 }, reduce: (s) => s, forward: () => {},
      log: (_stream, text) => logged.push(text),
    });
    expect(engine.session().phase).toBe('died');
    expect(logged.join('\n')).toMatch(/engine not built/);
    expect(electron.forks.length).toBe(before);
  });
});
