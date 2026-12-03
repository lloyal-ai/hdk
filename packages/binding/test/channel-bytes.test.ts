/**
 * Pins the engine wire in **both** directions over a real fork: the shell's handle and the engine's `channel()` are two
 * ends of one encoding, and a byte frame must survive each way. A shell-to-engine-only test would not have caught the
 * engine end framing a frame twice, which closed the channel that sent it.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channel, engineChildOf } from '../src/node';

const CHILD = `
import { channel } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'node.ts'))};
const wire = channel();
wire.onMessage((m) => {
  if (!m || m.t !== 'ask') return;
  // Echo the bytes back, and report what they were here: the engine end must see a Uint8Array too.
  wire.send({ t: 'echo', bytes: m.bytes, saw: m.bytes instanceof Uint8Array ? 'Uint8Array' : typeof m.bytes });
});
process.send({ t: 'ready' });
`;

describe('the wire, both ways', () => {
  it('carries a byte frame down and back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-bytes-'));
    const file = join(dir, 'child.ts');
    writeFileSync(file, CHILD);
    const child = engineChildOf(
      // A real fork with the same encoding the opener uses, run through tsx so the child loads the TypeScript.
      (await import('node:child_process')).fork(file, [], {
        execPath: process.execPath,
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }) as never,
    );
    child.onOutput(() => {});

    try {
      const echo = await new Promise<{ bytes: Uint8Array; saw: string }>((resolve, reject) => {
        child.onMessage((m) => {
          const frame = m as { t?: string; bytes?: Uint8Array; saw?: string };
          if (frame?.t !== 'echo' || !frame.bytes) return;
          resolve({ bytes: frame.bytes, saw: frame.saw ?? '' });
        });
        child.onEnd((end) => reject(end.error ?? new Error(`child ended: ${end.code}`)));
        child.send({ t: 'ask', bytes: Uint8Array.from([7, 8, 9]) });
      });

      expect(echo.saw).toBe('Uint8Array');   // the engine end saw bytes, not a record of indices
      expect([...echo.bytes]).toEqual([7, 8, 9]); // and the shell got them back as bytes
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
