/**
 * Pins the engine's ingest boundary over a **real** fork: a request is answered, the bytes arrive as the `Uint8Array`
 * they were sent as, and a cancel reaches the work rather than the reply.
 *
 * A mock child cannot prove any of that — it is a transport fact, not a state transition — so the child runs the real
 * responder through the real channel on a plain Node process, opened with the shell's own encoding.
 */
import { describe, it, expect } from 'vitest';
import { forkEngine } from '@lloyal-labs/binding/node';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const responder = join(import.meta.dirname, '..', 'src', 'ingest-responder.ts');

/** A child that answers ingest requests through the real responder, and reports what it saw. */
const CHILD = `
import { serveIngest } from ${JSON.stringify(responder)};

serveIngest({
  async ingest(bytes, signal) {
    // Report what actually arrived: a Uint8Array under structured clone, an object of indices under JSON.
    process.send({ t: 'saw', id: -1, kind: bytes.constructor.name, length: bytes.length });
    signal.addEventListener('abort', () => process.send({ t: 'aborted', id: -2 }));
    await new Promise((done) => setTimeout(done, signal.aborted ? 0 : 120));
    return \`ingested \${bytes.length}\`;
  },
});
process.send({ t: 'child-ready' });
`;

function startChild(): Promise<{
  child: ReturnType<typeof forkEngine>;
  replies: unknown[];
  stop: () => void;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'ingest-fork-'));
  const file = join(dir, 'child.ts');
  writeFileSync(file, CHILD);
  // Opened the way a shell opens it, so the encoding under test is the real one. `--import tsx` runs the real
  // TypeScript rather than a stand-in.
  const child = forkEngine(file, {
    execPath: process.execPath,
    execArgv: ['--import', 'tsx'],
    cwd: join(import.meta.dirname, '..', '..', '..'),
    stdio: 'pipe',
  });
  // The opener pipes the child's output, and a pipe nobody reads eventually blocks the writer: subscribing drops it.
  child.onOutput(() => {});
  const replies: unknown[] = [];
  child.onMessage((m) => replies.push(m));
  return new Promise((resolve, reject) => {
    child.onEnd((end) => {
      if (end.error) reject(end.error);
    });
    const ready = setInterval(() => {
      if (replies.some((r) => (r as { t?: string }).t === 'child-ready')) {
        clearInterval(ready);
        resolve({
          child,
          replies,
          stop: () => {
            child.kill();
            rmSync(dir, { recursive: true, force: true });
          },
        });
      }
    }, 20);
    setTimeout(() => { clearInterval(ready); reject(new Error('child never said ready')); }, 5000);
  });
}

const waitFor = async (replies: unknown[], type: string, ms = 3000): Promise<Record<string, unknown>> => {
  const began = Date.now();
  for (;;) {
    const hit = replies.find((r) => (r as { t?: string }).t === type);
    if (hit) return hit as Record<string, unknown>;
    if (Date.now() - began > ms) throw new Error(`no ${type}: ${JSON.stringify(replies)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('ingest over a real Node fork', () => {
  it('answers, and the bytes arrive as the array they were sent as', async () => {
    const { child, replies, stop } = await startChild();
    try {
      child.send({ t: 'ingest', id: 1, bytes: Uint8Array.from([1, 2, 3, 4]) });

      // Pinned: the responder answers over a plain fork, which only holds if it subscribed to this channel.
      expect(await waitFor(replies, 'saw')).toMatchObject({ kind: 'Uint8Array', length: 4 });
      // …and it answers with the root the ingress committed.
      expect(await waitFor(replies, 'ingested')).toMatchObject({ id: 1, root: 'ingested 4' });
    } finally { stop(); }
  }, 20_000);

  it('a cancel reaches the work, not just the reply', async () => {
    const { child, replies, stop } = await startChild();
    try {
      child.send({ t: 'ingest', id: 2, bytes: Uint8Array.from([9]) });
      await waitFor(replies, 'saw');
      child.send({ t: 'ingestCancel', id: 2 });
      expect(await waitFor(replies, 'aborted')).toBeDefined();
    } finally { stop(); }
  }, 20_000);
});
