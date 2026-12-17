/**
 * A model that is several files, arriving as one artifact.
 *
 * The resolver's discipline is what is under test, not a helper beside it: a bundle is materialised as part of
 * resolving a slot, with the same partial-then-rename and the same sweep as a download, cancellable by the same
 * signal. Archives are built with the real `tar`, in the order our repack writes them — manifest first — so the
 * reader meets pax/ustar headers rather than a writer invented for the test.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Stopped, resolveModel, sweepAbandonedPartials, slotOf } from '../src/models';
import { stage } from '../src/partials';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

/** A throwaway project root, with `models/transcription/` ready for an artifact. */
const project = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-e2e-'));
  roots.push(dir);
  mkdirSync(join(dir, 'models', 'transcription'), { recursive: true });
  return dir;
};

const manifest = (files: Record<string, string>, family = 'whisper'): string =>
  JSON.stringify({ version: 1, family, files });

/** What a whisper bundle is made of: the family whose file set is smallest, so each test names what it needs. */
const WHISPER = { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', tokens: 'tokens.txt' };
const whisperFiles = (body = 'x') => [
  ['manifest.json', manifest(WHISPER)] as const,
  ['encoder.int8.onnx', body] as const,
  ['decoder.int8.onnx', body] as const,
  ['tokens.txt', body] as const,
];

/**
 * A `.tar.gz` written the way our repack writes one: the manifest first, then each file, in that order. `tar`
 * takes the list in the order given, so the archive's first entry is the one a reader needs first.
 */
function bundle(root: string, id: string, entries: readonly (readonly [string, string])[]): string {
  const staging = mkdtempSync(join(tmpdir(), 'bundle-stage-'));
  roots.push(staging);
  for (const [name, body] of entries) writeFileSync(join(staging, name.replace(/^\.\.?\//, 'x-')), body);
  const out = join(root, 'models', 'transcription', `${id}.tar.gz`);
  const args = ['-czf', out, '-C', staging, ...entries.map(([name]) => name.replace(/^\.\.?\//, 'x-'))];
  // `COPYFILE_DISABLE` keeps macOS's AppleDouble `._name` sidecars out, so the archive is what a Linux repack writes.
  const tar = spawnSync('tar', args, { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
  return out;
}

const spec = (path: string) => ({ path });

/**
 * An archive written by hand, because the task here is what a hostile one can do: `tar` sanitises `..` on the way in,
 * so a traversal case cannot be produced by the tool whose behaviour it exercises.
 */
function rawBundle(root: string, id: string, entries: readonly (readonly [string, string])[]): string {
  const block = (name: string, size: number): Buffer => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 'utf8');
    header.write('0000644\0', 100, 'utf8');
    header.write('0000000\0', 108, 'utf8');
    header.write('0000000\0', 116, 'utf8');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
    header.write('00000000000\0', 136, 'utf8');
    header.write('0', 156, 'utf8');
    header.write('ustar\0', 257, 'utf8');
    header.write('00', 263, 'utf8');
    // The checksum is computed with its own field as spaces, which is what makes a hand-written header valid.
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8');
    return header;
  };
  const parts: Buffer[] = [];
  for (const [name, body] of entries) {
    const bytes = Buffer.from(body, 'utf8');
    parts.push(block(name, bytes.length), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const out = join(root, 'models', 'transcription', `${id}.tar.gz`);
  writeFileSync(out, gzipSync(Buffer.concat(parts)));
  return out;
}

/**
 * A bundle in its slot that arrives only when the test sends it: the slot is a named pipe, so an unpack that opens it
 * waits there, and the test can change the directory while it does.
 */
function arriving(root: string, id: string, entries: readonly (readonly [string, string])[]): { slot: string; send: () => Promise<void> } {
  const slot = bundle(root, id, entries);
  const bytes = readFileSync(slot);
  unlinkSync(slot);
  const fifo = spawnSync('mkfifo', [slot], { encoding: 'utf8' });
  if (fifo.status !== 0) throw new Error(`mkfifo failed: ${fifo.stderr}`);
  return { slot, send: () => writeFile(slot, bytes) };
}

/** Long enough for an open to have looked at the directory and be waiting on its archive. */
const waitingOnTheArchive = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 50));

/** The same archive stored rather than compressed, so its size follows from the sizes of its entries alone. */
const stored = (archive: string): string => {
  writeFileSync(archive, gzipSync(gunzipSync(readFileSync(archive)), { level: 0 }));
  return archive;
};

describe('a model that is several files', () => {
  it('materialises beside its slot as part of resolving it, taking only what the manifest names', async () => {
    const root = project();
    const archive = bundle(root, 'parakeet', [
      ['manifest.json', manifest(WHISPER)],
      ['encoder.int8.onnx', 'ENCODER'],
      ['decoder.int8.onnx', 'DECODER'],
      ['tokens.txt', 'a 0\nb 1\n'],
      ['unused.int8.onnx', 'CARRIED BUT NOT NAMED'],
    ]);

    expect(archive).toBe(join(root, slotOf('transcription', 'parakeet', 'bundle')));
    const resolved = await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'parakeet' }, format: 'bundle' });
    const dir = join(root, slotOf('transcription', 'parakeet', 'bundle').replace(/\.tar\.gz$/, ''));
    // What the runtime opens is the directory, not the tarball.
    expect(resolved).toBe(dir);
    expect(readFileSync(join(dir, 'encoder.int8.onnx'), 'utf8')).toBe('ENCODER');
    expect(readFileSync(join(dir, 'decoder.int8.onnx'), 'utf8')).toBe('DECODER');
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('a 0\nb 1\n');
    expect(existsSync(join(dir, 'unused.int8.onnx'))).toBe(false);
    expect(existsSync(join(dir, '.lloyal-rig-unpacked'))).toBe(true);
  });

  it('refuses an archive that names a file it does not hold, and leaves nothing behind', async () => {
    const root = project();
    // The manifest names its whole family and the archive holds only part of it.
    const archive = bundle(root, 'partial', [
      ['manifest.json', manifest(WHISPER)],
      ['encoder.int8.onnx', 'ENCODER'],
    ]);
    expect(archive).toBe(join(root, 'models', 'transcription', 'partial.tar.gz'));
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'partial' }, format: 'bundle' }))
      .rejects.toThrow(/names and does not hold: decoder\.int8\.onnx, tokens\.txt/);
    // No directory, and no partial: a refused bundle is not a half-materialised one.
    expect(existsSync(join(root, 'models', 'transcription', 'partial'))).toBe(false);
    expect(existsSync(join(root, 'models', 'transcription', 'partial.tar.gz'))).toBe(true);
  });

  it('refuses a bundle whose files do not match the family it claims', async () => {
    const root = project();
    // A transducer without a joiner: the statement and the contents disagree, and an engine would fail to load it.
    const archive = bundle(root, 'family', [
      ['manifest.json', JSON.stringify({ version: 1, family: 'transducer', files: { encoder: 'e.onnx', decoder: 'd.onnx', tokens: 't.txt' } })],
      ['e.onnx', 'E'], ['d.onnx', 'D'], ['t.txt', 'T'],
    ]);
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: spec(archive), format: 'bundle' }))
      .rejects.toThrow(/a transducer bundle is missing: joiner/);
  });

  it('a speech bundle carries the voice it speaks in and its licence as named files, and is refused without them', async () => {
    const root = project();
    const model = {
      lmFlow: 'lm_flow.onnx', lmMain: 'lm_main.onnx', encoder: 'encoder.onnx', decoder: 'decoder.onnx',
      textConditioner: 'text_conditioner.onnx', vocabJson: 'vocab.json', tokenScoresJson: 'token_scores.json',
    };
    const files = Object.values(model).map(name => [name, name.toUpperCase()] as const);
    const whole = bundle(root, 'pocket', [
      ['manifest.json', manifest({ ...model, voice: 'voice.wav', licence: 'LICENSE' }, 'pocket')],
      ...files, ['voice.wav', 'A VOICE'], ['LICENSE', 'CC BY 4.0'],
    ]);
    const dir = await resolveModel({ projectRoot: root, role: 'speech', spec: spec(whole), format: 'bundle' });
    expect(readFileSync(join(dir, 'voice.wav'), 'utf8')).toBe('A VOICE');
    expect(readFileSync(join(dir, 'LICENSE'), 'utf8')).toBe('CC BY 4.0');

    const voiceless = bundle(root, 'voiceless', [['manifest.json', manifest(model, 'pocket')], ...files]);
    await expect(resolveModel({ projectRoot: root, role: 'speech', spec: spec(voiceless), format: 'bundle' }))
      .rejects.toThrow(/a pocket bundle is missing: voice, licence/);
  });

  it('a turn detection bundle carries its model and the licence it is shared under', async () => {
    const root = project();
    const whole = bundle(root, 'smart-turn', [
      ['manifest.json', manifest({ model: 'smart-turn.onnx', licence: 'LICENSE' }, 'smart-turn')],
      ['smart-turn.onnx', 'WEIGHTS'], ['LICENSE', 'BSD 2-Clause'],
    ]);
    const dir = await resolveModel({ projectRoot: root, role: 'transcription-turn-detection', spec: spec(whole), format: 'bundle' });
    expect(readFileSync(join(dir, 'LICENSE'), 'utf8')).toBe('BSD 2-Clause');

    const unlicensed = bundle(root, 'unlicensed', [['manifest.json', manifest({ model: 'smart-turn.onnx' }, 'smart-turn')], ['smart-turn.onnx', 'WEIGHTS']]);
    await expect(resolveModel({ projectRoot: root, role: 'transcription-turn-detection', spec: spec(unlicensed), format: 'bundle' }))
      .rejects.toThrow(/a smart-turn bundle is missing: licence/);
  });

  it('refuses an entry that would escape the directory it is extracted into', async () => {
    const root = project();
    const archive = rawBundle(root, 'escape', [
      ['manifest.json', JSON.stringify({ version: 1, family: 'whisper', files: { ...WHISPER, tokens: '../outside.txt' } })],
      ['encoder.int8.onnx', 'E'], ['decoder.int8.onnx', 'D'], ['../outside.txt', 'ESCAPED'],
    ]);
    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: spec(archive), format: 'bundle' }))
      .rejects.toThrow(/escapes its directory/);
    expect(existsSync(join(root, 'models', 'transcription', 'outside.txt'))).toBe(false);
  });

  it('materialises once, and again when the archive changes underneath it', async () => {
    const root = project();
    const archive = bundle(root, 'model', whisperFiles('first'));
    const dir = join(root, 'models', 'transcription', 'model');
    await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'model' }, format: 'bundle' });
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('first');

    // Same archive, same marker: the files on disk are the answer, not a rewrite.
    writeFileSync(join(dir, 'tokens.txt'), 'edited by hand');
    await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'model' }, format: 'bundle' });
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('edited by hand');

    // A different archive at the same path re-materialises: a new quant must not load the old bytes.
    bundle(root, 'model', whisperFiles('second'));
    await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'model' }, format: 'bundle' });
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('second');
  });

  it('carries a transducer vocabulary as a named file, replaced with the archive like everything else', async () => {
    const root = project();
    const files = { encoder: 'e.onnx', decoder: 'd.onnx', joiner: 'j.onnx', tokens: 'tokens.txt', bpeVocab: 'bpe.vocab' };
    const archive = bundle(root, 'vocab', [
      ['manifest.json', JSON.stringify({ version: 1, family: 'transducer', files })],
      ['e.onnx', 'E'], ['d.onnx', 'D'], ['j.onnx', 'J'],
      ['tokens.txt', 'loyal 1\nlloyal 2\n'],
      ['bpe.vocab', 'loyal\t-1.0\nlloyal\t-1.0\n'],
    ]);
    const dir = await resolveModel({ projectRoot: root, role: 'transcription', spec: spec(archive), format: 'bundle' });
    expect(readFileSync(join(dir, 'bpe.vocab'), 'utf8')).toBe('loyal\t-1.0\nlloyal\t-1.0\n');

    // Different tokens at the same path: the vocabulary is materialised with them, never left over.
    bundle(root, 'vocab', [
      ['manifest.json', JSON.stringify({ version: 1, family: 'transducer', files })],
      ['e.onnx', 'E2'], ['d.onnx', 'D2'], ['j.onnx', 'J2'],
      ['tokens.txt', 'hello 1\n'], ['bpe.vocab', 'hello\t-1.0\n'],
    ]);
    const fresh = await resolveModel({ projectRoot: root, role: 'transcription', spec: spec(archive), format: 'bundle' });
    expect(readFileSync(join(fresh, 'bpe.vocab'), 'utf8')).toBe('hello\t-1.0\n');
    expect(readFileSync(join(fresh, 'e.onnx'), 'utf8')).toBe('E2');
  });

  it('never removes a folder it did not write, beside an archive given by a path', async () => {
    const root = project();
    const archive = join(root, 'elsewhere', 'parakeet.tar.gz');
    mkdirSync(join(root, 'elsewhere', 'parakeet'), { recursive: true });
    // The reader unpacked the archive by hand once, into the folder named for it.
    writeFileSync(join(root, 'elsewhere', 'parakeet', 'notes.txt'), 'mine');
    renameSync(bundle(root, 'parakeet', whisperFiles()), archive);

    await resolveModel({ projectRoot: root, role: 'transcription', spec: spec(archive), format: 'bundle' }).catch(() => undefined);
    expect(readFileSync(join(root, 'elsewhere', 'parakeet', 'notes.txt'), 'utf8')).toBe('mine');
    expect(statSync(archive).isFile()).toBe(true);
  });

  it('unpacks a bundle given by a path under its block\'s role, named for the file, and answers each archive of that name with its own files', async () => {
    const root = project();
    const [one, two] = [join(root, 'one', 'speech.tar.gz'), join(root, 'two', 'speech.tar.gz')];
    mkdirSync(join(root, 'one'));
    mkdirSync(join(root, 'two'));
    // Two files of one name, one size and one modification time, holding different models.
    renameSync(stored(rawBundle(root, 'a', whisperFiles('one'))), one);
    renameSync(stored(rawBundle(root, 'b', whisperFiles('two'))), two);
    const when = new Date(2026, 0, 1);
    for (const file of [one, two]) utimesSync(file, when, when);
    expect(statSync(two).size).toBe(statSync(one).size);
    // And an id of the same name, in its slot.
    bundle(root, 'speech', whisperFiles('id!'));

    const dir = join(root, 'models', 'transcription', 'speech');
    for (const [selected, tokens] of [[spec(one), 'one'], [spec(two), 'two'], [{ id: 'speech' }, 'id!'], [spec(one), 'one']] as const) {
      expect(await resolveModel({ projectRoot: root, role: 'transcription', spec: selected, format: 'bundle' })).toBe(dir);
      expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe(tokens);
    }
    // Nothing is written beside a file given by path.
    expect(readdirSync(join(root, 'one'))).toEqual(['speech.tar.gz']);
  });

  it('refuses a bundle given by a path unless it is named <name>.tar.gz with a plain name, and touches nothing', async () => {
    const root = project();
    const models = join(root, 'models', 'transcription');
    mkdirSync(join(root, 'elsewhere'));
    const at = (file: string): string => {
      renameSync(bundle(root, 'any', whisperFiles()), file);
      return file;
    };
    // Ones not named for their format, one of them where its directory would be the archive itself, and ones whose
    // directory would be the role's or the models'.
    const archives = [
      at(join(models, 'speech.tgz')),
      ...['speech.tgz', '..tar.gz', '...tar.gz', '.tar.gz'].map(name => at(join(root, 'elsewhere', name))),
    ];
    for (const archive of archives) {
      await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: spec(archive), format: 'bundle' }))
        .rejects.toThrow(/named <name>\.tar\.gz|a plain name/);
      expect(statSync(archive).isFile()).toBe(true);
    }
    expect(readdirSync(join(root, 'models'))).toEqual(['transcription']);
    expect(readdirSync(models)).toEqual(['speech.tgz']);
  });

  it('takes a folder for its own only by the marker it writes: one holding a .digest of its own is refused and left alone', async () => {
    const root = project();
    bundle(root, 'marked', whisperFiles());
    const dir = join(root, 'models', 'transcription', 'marked');
    mkdirSync(dir);
    writeFileSync(join(dir, '.digest'), '');
    writeFileSync(join(dir, 'notes.txt'), 'mine');

    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'marked' }, format: 'bundle' }))
      .rejects.toThrow(/something the resolver did not write is there/);
    expect(readdirSync(dir).sort()).toEqual(['.digest', 'notes.txt']);
  });

  it('refuses to unpack over what it did not write, and leaves it where it is', async () => {
    const root = project();
    bundle(root, 'occupied', whisperFiles());
    mkdirSync(join(root, 'models', 'transcription', 'occupied'));
    writeFileSync(join(root, 'models', 'transcription', 'occupied', 'notes.txt'), 'mine');

    await expect(resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'occupied' }, format: 'bundle' }))
      .rejects.toThrow(/something the resolver did not write is there/);
    expect(readFileSync(join(root, 'models', 'transcription', 'occupied', 'notes.txt'), 'utf8')).toBe('mine');
  });

  it.skipIf(process.getuid?.() === 0)('replaces a stale directory whose files cannot be removed, rather than answering with the old model', async () => {
    const root = project();
    const models = join(root, 'models', 'transcription');
    bundle(root, 'locked', whisperFiles('first'));
    const dir = join(models, 'locked');
    await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'locked' }, format: 'bundle' });
    // A directory whose files cannot be removed one by one, as when it is read-only.
    chmodSync(dir, 0o555);
    bundle(root, 'locked', whisperFiles('second'));
    try {
      expect(await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'locked' }, format: 'bundle' })).toBe(dir);
      expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('second');
      // What could not be removed is left under a partial's name, for the sweep to collect once this writer is gone.
      const left = readdirSync(models).filter(name => !['locked', 'locked.tar.gz'].includes(name));
      expect(left.every(name => /^locked\.\d+\.[0-9a-f]+\.partial$/.test(name))).toBe(true);
    } finally {
      for (const name of readdirSync(models)) chmodSync(join(models, name), 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)('leaves a stale directory whole, and says so, when it cannot be moved aside for its replacement', () => {
    const root = project();
    const models = join(root, 'models', 'transcription');
    const dir = join(models, 'stale');
    mkdirSync(dir);
    writeFileSync(join(dir, 'tokens.txt'), 'old');
    const staging = stage(dir);
    mkdirSync(staging.partial);
    writeFileSync(join(staging.partial, 'tokens.txt'), 'new');
    // Nothing in the directory that holds them can be renamed or removed now.
    chmodSync(models, 0o555);
    try {
      expect(() => staging.publish({ replace: true })).toThrow();
      expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('old');
    } finally {
      chmodSync(models, 0o755);
    }
  });

  it('puts a stale directory back, and says so, when its replacement cannot take its place', () => {
    const root = project();
    const dir = join(root, 'models', 'transcription', 'stale');
    mkdirSync(dir);
    writeFileSync(join(dir, 'tokens.txt'), 'old');
    // A replacement that is not there to rename into place.
    const staging = stage(dir);
    expect(() => staging.publish({ replace: true })).toThrow();
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('old');
    expect(readdirSync(join(root, 'models', 'transcription'))).toEqual(['stale']);
  });

  it.skipIf(process.platform === 'win32')('refuses, and leaves alone, what appears at the directory while the bundle is unpacking', async () => {
    const root = project();
    const { slot, send } = arriving(root, 'appeared', whisperFiles());
    const dir = slot.replace(/\.tar\.gz$/, '');
    const opened = resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'appeared' }, format: 'bundle' });
    await waitingOnTheArchive();
    mkdirSync(dir);
    writeFileSync(join(dir, 'notes.txt'), 'mine');
    await send();

    await expect(opened).rejects.toThrow(/something the resolver did not write is there/);
    expect(readdirSync(dir)).toEqual(['notes.txt']);
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('mine');
  });

  it.skipIf(process.platform === 'win32')('keeps what a writer of the same archive published while this one was unpacking, and leaves no partial', async () => {
    const root = project();
    const { slot, send } = arriving(root, 'raced', whisperFiles('ours'));
    const dir = slot.replace(/\.tar\.gz$/, '');
    const marker = `${slot}:${statSync(slot).size}:${Math.round(statSync(slot).mtimeMs)}`;
    const opened = resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'raced' }, format: 'bundle' });
    await waitingOnTheArchive();
    // The other writer finished first: the same archive, its marker, its files.
    mkdirSync(dir);
    writeFileSync(join(dir, '.lloyal-rig-unpacked'), `${marker}\n`);
    writeFileSync(join(dir, 'tokens.txt'), 'theirs');
    await send();

    expect(await opened).toBe(dir);
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('theirs');
    expect(readdirSync(join(root, 'models', 'transcription')).sort()).toEqual(['raced', 'raced.tar.gz']);
  });

  it.skipIf(process.platform === 'win32')('stops when its caller says so as the unpack completes, even when a writer of the same archive finished first', async () => {
    const root = project();
    const models = join(root, 'models', 'transcription');
    const { slot, send } = arriving(root, 'late', whisperFiles('ours'));
    const dir = slot.replace(/\.tar\.gz$/, '');
    const marker = `${slot}:${statSync(slot).size}:${Math.round(statSync(slot).mtimeMs)}`;
    // A stop that arrives the moment this writer's unpack is complete, its marker written: nothing inside the unpack
    // can see it, only what the open does next.
    const unpacked = (): boolean =>
      readdirSync(models).some(name => name.endsWith('.partial') && existsSync(join(models, name, '.lloyal-rig-unpacked')));
    const signal = {
      get aborted() { return unpacked(); },
      throwIfAborted() { if (unpacked()) throw new Stopped(); },
      addEventListener() {}, removeEventListener() {},
    } as unknown as AbortSignal;
    const opened = resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'late' }, format: 'bundle', signal });
    await waitingOnTheArchive();
    mkdirSync(dir);
    writeFileSync(join(dir, '.lloyal-rig-unpacked'), `${marker}\n`);
    writeFileSync(join(dir, 'tokens.txt'), 'theirs');
    await send();

    await expect(opened).rejects.toBeInstanceOf(Stopped);
    expect(readFileSync(join(dir, 'tokens.txt'), 'utf8')).toBe('theirs');
    expect(readdirSync(models).sort()).toEqual(['late', 'late.tar.gz']);
  });

  it('sweeps a partial whose process is gone on a resolve that finds the bundle already unpacked, as it does for a download', async () => {
    const root = project();
    bundle(root, 'cached', whisperFiles());
    const dir = await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'cached' }, format: 'bundle' });
    // A second writer that died mid-way, after the first had published.
    const dead = join(root, 'models', 'transcription', 'cached.999999.deadbeef.partial');
    mkdirSync(dead);
    writeFileSync(join(dead, 'tokens.txt'), 'half');

    expect(await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'cached' }, format: 'bundle' })).toBe(dir);
    expect(existsSync(dead)).toBe(false);
  });

  it('sweeps a partial directory whose process is gone, as it does for a download', async () => {
    const root = project();
    const archive = bundle(root, 'swept', whisperFiles());
    // A materialise that died mid-way: named for a process that no longer exists.
    const dead = join(root, 'models', 'transcription', 'swept.999999.deadbeef.partial');
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, 'tokens.txt'), 'half');

    expect(sweepAbandonedPartials(join(root, 'models', 'transcription', 'swept'))).toContain('swept.999999.deadbeef.partial');
    expect(existsSync(dead)).toBe(false);
    expect(await resolveModel({ projectRoot: root, role: 'transcription', spec: { id: 'swept' }, format: 'bundle' }))
      .toBe(archive.replace(/\.tar\.gz$/, ''));
  });

  it('stops when its caller says so, and leaves no partial behind', async () => {
    const root = project();
    const archive = bundle(root, 'stopped', whisperFiles());
    const controller = new AbortController();
    controller.abort();

    expect(archive).toBe(join(root, 'models', 'transcription', 'stopped.tar.gz'));
    await expect(resolveModel({
      projectRoot: root, role: 'transcription', spec: { id: 'stopped' }, format: 'bundle', signal: controller.signal,
    })).rejects.toBeInstanceOf(Stopped);

    const dir = join(root, 'models', 'transcription', 'stopped');
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(root, 'models', 'transcription'))).toBe(true);
  });
});
