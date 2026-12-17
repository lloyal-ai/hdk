/**
 * A trace writer is best-effort: a record it cannot serialize is dropped, and the writer keeps working.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlTraceWriter } from '../src/trace-writer';
import type { TraceEvent } from '../src/trace-types';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('JsonlTraceWriter', () => {
  it('drops an event JSON.stringify cannot serialize without throwing, and writes the next one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trace-writer-'));
    dirs.push(dir);
    const path = join(dir, 'trace.jsonl');
    const fd = openSync(path, 'w');
    const writer = new JsonlTraceWriter(fd);
    const cyclic: Record<string, unknown> = { type: 'stream:received' };
    cyclic.self = cyclic;
    const event = cyclic as unknown as TraceEvent;

    expect(() => writer.write(event)).not.toThrow();
    expect(() => writer.write({ type: 'stream:received', self: 1n } as unknown as TraceEvent)).not.toThrow();
    writer.write({ type: 'trace:clock', ts: 1, traceId: 1, parentTraceId: null } as TraceEvent);
    writer.flush();
    closeSync(fd);

    expect(readFileSync(path, 'utf8')).toContain('"type":"trace:clock"');
  });
});
