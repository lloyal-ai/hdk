/**
 * Tests for the verified, project-local model resolver ({@link resolveModel})
 * and the streaming digest-verified download ({@link fetchVerified}).
 *
 * Behaviours verified:
 *  1. `path:` resolution (as-is, no copy) + missing-path error.
 *  2. `id:` with an existing slot → used without a fetch.
 *  3. No-spec adoption: sole `.gguf` adopted; `>1` → ambiguous error; empty → clear error.
 *  4. Path-traversal guard on `id`/`role` (no escape from `models/`).
 *  5. `fetchVerified`: digest match writes the slot; **digest mismatch deletes the
 *     `.partial` and throws** (nothing written); URL fallback; all-fail aggregation.
 *
 * @category Testing
 */
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  resolveModel,
  fetchVerified,
  sweepAbandonedPartials,
  modelSlot,
  slotOf,
  isModelPresent,
  MODEL_CATALOG,
  Stopped,
  type ModelCatalogEntry,
  type ModelRole,
} from '../src/models';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-models-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** What every GGUF file opens with. */
const GGUF = 'GGUF\u0003\u0000\u0000\u0000';
function put(rel: string, content = 'x'): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** A `fetch` stub: each url maps to bytes (200 OK) or an Error (thrown). */
function mockFetch(map: Record<string, Uint8Array | Error>): typeof fetch {
  return (async (input: unknown): Promise<Response> => {
    const url = String(input);
    const v = map[url];
    if (v instanceof Error) throw v;
    if (v === undefined) throw new Error(`no mock for ${url}`);
    return new Response(v as unknown as BodyInit);
  }) as unknown as typeof fetch;
}

describe('resolveModel — filesystem walk', () => {
  it('explicit path: resolves absolute, no copy', async () => {
    put('weights/my.gguf', GGUF);
    const out = await resolveModel({ projectRoot: root, role: 'llm', spec: { path: 'weights/my.gguf' } });
    expect(out).toBe(path.join(root, 'weights/my.gguf'));
  });

  it('explicit path: a single-file archive keeps whatever name it has; only a bundle is unpacked into a directory named for it', async () => {
    for (const name of ['weights/My Model (q4).gguf', 'weights/...gguf']) {
      put(name, GGUF);
      expect(await resolveModel({ projectRoot: root, role: 'llm', spec: { path: name } })).toBe(path.join(root, name));
    }
  });

  it('explicit path: missing → throws', async () => {
    await expect(
      resolveModel({ projectRoot: root, role: 'llm', spec: { path: 'nope.gguf' } }),
    ).rejects.toThrow(/not found/);
  });

  it('explicit path: a file that is not a GGUF model is refused by name — the one thing a reader can be told before the load fails', async () => {
    put('weights/notes.txt', 'these are not weights');
    await expect(
      resolveModel({ projectRoot: root, role: 'llm', spec: { path: 'weights/notes.txt' } }),
    ).rejects.toThrow(/is not a GGUF model file/);
    put('weights/real.gguf', GGUF);
    expect(await resolveModel({ projectRoot: root, role: 'llm', spec: { path: 'weights/real.gguf' } })).toBe(path.join(root, 'weights/real.gguf'));
  });

  it('explicit path: pointing at a directory → rejected (must be a file)', async () => {
    fs.mkdirSync(path.join(root, 'weights'), { recursive: true });
    await expect(
      resolveModel({ projectRoot: root, role: 'llm', spec: { path: 'weights' } }),
    ).rejects.toThrow(/not a file/);
  });

  it('id with an existing slot → used without a fetch', async () => {
    put('models/llm/qwen3.5-4b.gguf');
    const out = await resolveModel({ projectRoot: root, role: 'llm', spec: { id: 'qwen3.5-4b' } });
    expect(out).toBe(path.join(root, 'models/llm/qwen3.5-4b.gguf'));
  });

  it('no spec + sole .gguf → adopted', async () => {
    put('models/llm/whatever.gguf');
    const out = await resolveModel({ projectRoot: root, role: 'llm' });
    expect(out).toBe(path.join(root, 'models/llm/whatever.gguf'));
  });

  it('no spec + >1 .gguf → fails clearly (never guesses)', async () => {
    put('models/llm/a.gguf');
    put('models/llm/b.gguf');
    await expect(resolveModel({ projectRoot: root, role: 'llm' })).rejects.toThrow(/Ambiguous/);
  });

  it('no spec + empty role dir → clear error', async () => {
    await expect(resolveModel({ projectRoot: root, role: 'llm' })).rejects.toThrow(/No model configured/);
  });

  it('id with path traversal → rejected (no escape from models/)', async () => {
    await expect(
      resolveModel({ projectRoot: root, role: 'llm', spec: { id: '../../etc/passwd' } }),
    ).rejects.toThrow(/Invalid model id/);
  });

  it('role with path traversal → rejected', async () => {
    await expect(
      resolveModel({ projectRoot: root, role: '../evil' as ModelRole }),
    ).rejects.toThrow(/Invalid model role/);
  });

  it('id containing ".." → rejected (matches the docstring)', async () => {
    await expect(
      resolveModel({ projectRoot: root, role: 'llm', spec: { id: 'a..b' } }),
    ).rejects.toThrow(/Invalid model id/);
  });

  it('role path is a file (not a directory) → clear error, no ENOTDIR crash', async () => {
    fs.mkdirSync(path.join(root, 'models'), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'llm'), 'oops'); // models/llm is a FILE
    await expect(resolveModel({ projectRoot: root, role: 'llm' })).rejects.toThrow(/No model configured/);
  });

  it('a directory named *.gguf is not adopted (regular files only)', async () => {
    fs.mkdirSync(path.join(root, 'models', 'llm', 'notamodel.gguf'), { recursive: true });
    await expect(resolveModel({ projectRoot: root, role: 'llm' })).rejects.toThrow(/No model configured/);
  });
});

describe('the slot: one derivation of where a catalog id lives', () => {
  it('names the file the resolver would fetch into, and says whether it is already there', () => {
    expect(modelSlot(root, 'reranker', 'r1')).toBe(path.join(root, 'models/reranker/r1.gguf'));
    expect(isModelPresent(root, 'reranker', 'r1')).toBe(false);
    put('models/reranker/r1.gguf');
    expect(isModelPresent(root, 'reranker', 'r1')).toBe(true);
    expect(() => modelSlot(root, 'llm', '../x')).toThrow(/Invalid model id/);
  });
});

describe('the archive format: one table decides the slot, the scan and the check', () => {
  const write = (rel: string, bytes: Buffer): void => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bytes);
  };
  /** A Minimal file that announces itself the way the format says: GGUF by name, `.cact` by tag. */
  const gguf = (): Buffer => Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(60)]);
  const cact = (tag = 0x05e12a84): Buffer => {
    const head = Buffer.alloc(64);
    head.writeUInt32LE(tag, 0);
    return head;
  };

  it('derives a catalog id\'s slot from its entry, so every caller agrees without passing a format', () => {
    // `whistle` is a `cact` entry; `qwen3-asr-0.6b-q8` is a GGUF one. Neither caller names a format.
    expect(modelSlot(root, 'transcription', 'whistle')).toBe(path.join(root, 'models/transcription/whistle.cact'));
    expect(modelSlot(root, 'transcription', 'qwen3-asr-0.6b-q8')).toBe(path.join(root, 'models/transcription/qwen3-asr-0.6b-q8.gguf'));
    expect(isModelPresent(root, 'transcription', 'whistle')).toBe(false);
    write('models/transcription/whistle.cact', cact());
    expect(isModelPresent(root, 'transcription', 'whistle')).toBe(true);
    expect(isModelPresent(root, 'transcription', 'qwen3-asr-0.6b-q8')).toBe(false);
  });

  it('accepts both published `.cact` tags, and refuses a file that carries neither', async () => {
    write('models/transcription/a.cact', cact(0x05e12a83));
    write('models/transcription/b.cact', cact());
    write('models/transcription/bad.cact', Buffer.from('not a cactus archive'));
    expect(await resolveModel({ projectRoot: root, role: 'transcription', spec: { path: 'models/transcription/a.cact' }, format: 'cact' }))
      .toBe(path.join(root, 'models/transcription/a.cact'));
    expect(await resolveModel({ projectRoot: root, role: 'transcription', spec: { path: 'models/transcription/b.cact' }, format: 'cact' }))
      .toBe(path.join(root, 'models/transcription/b.cact'));
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { path: 'models/transcription/bad.cact' }, format: 'cact' }))
      .rejects.toThrow(/not a \.cact archive/);
    // And a `.cact` named as a GGUF path is refused the same way round.
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { path: 'models/transcription/b.cact' } }))
      .rejects.toThrow(/not a GGUF model file/);
  });

  it('adopts the sole file of the format it was asked for, ignoring the other format', async () => {
    write('models/transcription/only.cact', cact());
    write('models/transcription/other.gguf', gguf());
    expect(await resolveModel({ projectRoot: root, role: 'transcription', format: 'cact' }))
      .toBe(path.join(root, 'models/transcription/only.cact'));
  });

  it('refuses a catalog id of another format, naming both, before fetching anything', async () => {
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'whistle' } }))
      .rejects.toThrow(/whistle.*is a \.cact archive.*opens GGUF/s);
  });

  it('a catalog entry that names no format is GGUF whichever runtime asks: refused, before fetching, by one that opens another', async () => {
    // Only an id the catalog does not know takes the format of the runtime that asks for it.
    expect(slotOf('transcription', 'qwen3-asr-0.6b-q8', 'cact')).toBe('models/transcription/qwen3-asr-0.6b-q8.gguf');
    expect(slotOf('transcription', 'not-in-the-catalog', 'cact')).toBe('models/transcription/not-in-the-catalog.cact');
    let fetched = 0;
    const fetchImpl = (async () => { fetched++; throw new Error('nothing is fetched for a refused id'); }) as unknown as typeof fetch;
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'qwen3-asr-0.6b-q8' }, format: 'cact', fetchImpl }))
      .rejects.toThrow(/qwen3-asr-0\.6b-q8.*is a GGUF archive.*opens \.cact/s);
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'qwen3-asr-0.6b-q8' }, format: 'bundle', fetchImpl }))
      .rejects.toThrow(/qwen3-asr-0\.6b-q8.*is a GGUF archive.*opens bundle/s);
    expect(fetched).toBe(0);
  });

  it('the catalog carries Whistle as a `.cact` whose digest and size are pinned', () => {
    const entry = MODEL_CATALOG.find((e) => e.id === 'whistle');
    expect(entry?.format).toBe('cact');
    expect(entry?.role).toBe('transcription');
    expect(entry?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(entry?.sizeBytes).toBe(16_919_407);
    expect(entry?.urls[0]).toBe('https://models.lloyal.ai/whistle.cact');
  });
});

describe('the catalog names its projectors by the service they back', () => {
  it('every projector has the `vision` role, and every llm that pairs one names a vision entry', () => {
    const roles = new Set(MODEL_CATALOG.map((e) => e.role));
    expect(roles.has('mmproj' as ModelRole)).toBe(false);
    for (const llm of MODEL_CATALOG.filter((e) => e.role === 'llm' && e.vision)) {
      expect(MODEL_CATALOG.find((e) => e.role === 'vision' && e.id === llm.vision), llm.id).toBeDefined();
    }
  });
});

describe('a bundle in the catalog is served under a name that carries its digest', () => {
  it('every bundle has one address on our mirror, named for its id and the bytes it serves', () => {
    const bundles = MODEL_CATALOG.filter((e) => e.format === 'bundle');
    expect(bundles.length).toBeGreaterThan(0);
    // A replaced artifact must get a new address, or an edge that kept the old bytes serves them under the new digest.
    for (const entry of bundles) {
      expect(entry.urls, entry.id).toEqual([`https://models.lloyal.ai/${entry.id}-${entry.sha256.slice(0, 8)}.tar.gz`]);
    }
  });
});

describe('the partials nobody owns', () => {
  const bytes = new TextEncoder().encode('GGUF-TEST-BYTES');
  const entry: ModelCatalogEntry = { id: 't', role: 'llm', label: 'Test Model', urls: ['mock://ok'], sha256: sha256(bytes), sizeBytes: bytes.length };
  /** A pid that is certainly not alive: the one a process that has already exited had. */
  const deadPid = (): number => {
    const { pid } = spawnSync('true');
    if (typeof pid !== 'number') throw new Error('no pid');
    return pid;
  };

  it('a partial whose process is gone is removed before the fetch into that slot; one whose process is alive, and a file of another shape, are left alone', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const abandoned = `${dest}.${deadPid()}.deadbeef.partial`;
    const inFlight = `${dest}.${process.pid}.cafef00d.partial`;
    const other = path.join(path.dirname(dest), 'other.gguf.1.abcd.partial');
    for (const f of [abandoned, inFlight, other]) fs.writeFileSync(f, 'x'.repeat(16));
    expect(sweepAbandonedPartials(dest)).toEqual([path.basename(abandoned)]);
    expect(fs.existsSync(abandoned)).toBe(false);
    expect(fs.existsSync(inFlight)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    // The fetch itself sweeps: a second abandoned partial planted before it is gone once the slot is written.
    const again = `${dest}.${deadPid()}.00000001.partial`;
    fs.writeFileSync(again, 'y');
    await fetchVerified(entry, dest, { fetchImpl: mockFetch({ 'mock://ok': bytes }) });
    expect(fs.existsSync(again)).toBe(false);
    expect(fs.existsSync(inFlight)).toBe(true);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from(bytes));
  });

  it('a slot already full is swept too, on the resolve that adopts it — a partial left by a killed download does not outlive the download that later completed', async () => {
    const dest = put('models/llm/qwen3.5-4b.gguf');
    const abandoned = `${dest}.${deadPid()}.0badf00d.partial`;
    fs.writeFileSync(abandoned, 'z');
    const out = await resolveModel({ projectRoot: root, role: 'llm', spec: { id: 'qwen3.5-4b' } });
    expect(out).toBe(dest);
    expect(fs.existsSync(abandoned)).toBe(false);
  });

  it('a slot directory that does not exist yet sweeps nothing and throws nothing', () => {
    expect(sweepAbandonedPartials(path.join(root, 'models/nowhere/t.gguf'))).toEqual([]);
  });
});

describe('fetchVerified — streaming digest verification', () => {
  const bytes = new TextEncoder().encode('GGUF-TEST-BYTES');
  const entry = (sha: string, urls: string[]): ModelCatalogEntry => ({
    id: 't',
    role: 'llm',
    label: 'Test Model',
    urls,
    sha256: sha,
    sizeBytes: bytes.length,
  });

  it('digest match → writes the slot, returns its path', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    const out = await fetchVerified(entry(sha256(bytes), ['mock://ok']), dest, {
      fetchImpl: mockFetch({ 'mock://ok': bytes }),
    });
    expect(out).toBe(dest);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from(bytes));
  });

  it('digest mismatch → throws + deletes .partial (nothing written)', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    await expect(
      fetchVerified(entry('de'.repeat(32), ['mock://bad']), dest, {
        fetchImpl: mockFetch({ 'mock://bad': bytes }),
      }),
    ).rejects.toThrow(/Digest mismatch/);
    expect(fs.existsSync(dest)).toBe(false);
    const leftover = fs.readdirSync(path.dirname(dest)).filter((f) => f.includes('.partial'));
    expect(leftover).toHaveLength(0);
  });

  it('URL fallback → first fails, second succeeds', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    const out = await fetchVerified(entry(sha256(bytes), ['mock://down', 'mock://up']), dest, {
      fetchImpl: mockFetch({ 'mock://down': new Error('ECONNREFUSED'), 'mock://up': bytes }),
    });
    expect(out).toBe(dest);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from(bytes));
  });

  it('dest already present (concurrent winner) → resolves without error', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(bytes)); // a prior/concurrent verified copy
    const out = await fetchVerified(entry(sha256(bytes), ['mock://ok']), dest, {
      fetchImpl: mockFetch({ 'mock://ok': bytes }),
    });
    expect(out).toBe(dest);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from(bytes));
  });

  it('a stop ends the walk: the fetch sees the signal, the partial goes, and no other mirror is tried', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    const controller = new AbortController();
    const tried: string[] = [];
    const fetchImpl = (async (input: unknown, init?: { signal?: AbortSignal }) => {
      tried.push(String(input));
      // A body that never ends until the signal says so — a download in flight.
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(bytes.slice(0, 4));
          init?.signal?.addEventListener('abort', () => ctrl.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body);
    }) as unknown as typeof fetch;
    const walk = fetchVerified(entry(sha256(bytes), ['mock://slow', 'mock://next']), dest, { fetchImpl, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    await expect(walk).rejects.toBeInstanceOf(Stopped);
    expect(tried).toEqual(['mock://slow']);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.readdirSync(path.dirname(dest)).filter((f) => f.includes('.partial'))).toHaveLength(0);
  });

  it('all URLs fail → aggregated error naming each source', async () => {
    const dest = path.join(root, 'models/llm/t.gguf');
    await expect(
      fetchVerified(entry(sha256(bytes), ['mock://a', 'mock://b']), dest, {
        fetchImpl: mockFetch({ 'mock://a': new Error('boom-a'), 'mock://b': new Error('boom-b') }),
      }),
    ).rejects.toThrow(/Failed to fetch[\s\S]*boom-a[\s\S]*boom-b/);
  });
});
