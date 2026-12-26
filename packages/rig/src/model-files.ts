/**
 * The files a multi-file model is made of, and how an archive becomes them.
 *
 * A transducer is an encoder, a decoder, a joiner, a token list and the bpe vocabulary it biases through; a whisper is
 * three files. Every other archive
 * the resolver knows is one file, so the multiplicity is expressed here and nowhere else: the artifact stays one
 * `.tar.gz` with one digest, and the resolver materialises it *as part of resolving a slot* — with the same
 * partial-then-rename, the same sweep and the same cancellation as a download.
 *
 * **The archive describes itself**, and its first entry is `manifest.json`:
 *
 * ```json
 * { "version": 1, "family": "transducer",
 *   "files": { "encoder": "encoder.int8.onnx", "decoder": "…", "joiner": "…",
 *              "tokens": "tokens.txt", "bpeVocab": "bpe.vocab" } }
 * ```
 *
 * `family` is what picks an engine's flag set; `files` names what may be extracted, and **nothing else is written**
 * — no directory walking, no symlinks, no `..` — because the entries to take are named rather than discovered.
 *
 * Bytes stream through `tar-stream`: a 662 MB model held in one buffer is a gigabyte of peak memory.
 *
 * @category Rig
 */
import { createGunzip } from 'node:zlib';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { z } from 'zod';
import { extract as untar } from 'tar-stream';
import { isStop, stopped } from './stops';
import { stage, sweepAbandonedPartials } from './partials';
import type { ModelRole } from './models';

/** What a bundle may serve: a service, or the file a service's runtime pairs with its model. */
type Served = Exclude<ModelRole, 'llm'>;

/**
 * What each family is: the service it serves and the files it is made of. The reader of `family`, and the reason a
 * bundle must say which it is. A transducer without a joiner and a whisper with one are both wrong, and saying so
 * here is better than an engine failing to load a directory that looked complete. A speech bundle carries the voice
 * it speaks in and the licence that voice and its weights are shared under, so neither is fetched or lost apart
 * from the model. What a family serves is a service, or the file a service's runtime pairs with its model.
 */
const FAMILIES = {
  transducer: { serves: 'transcription', files: ['encoder', 'decoder', 'joiner', 'tokens', 'bpeVocab'] },
  whisper: { serves: 'transcription', files: ['encoder', 'decoder', 'tokens'] },
  pocket: { serves: 'speech', files: ['lmFlow', 'lmMain', 'encoder', 'decoder', 'textConditioner', 'vocabJson', 'tokenScoresJson', 'voice', 'licence'] },
  silero: { serves: 'transcription.detector', files: ['model', 'licence'] },
  'smart-turn': { serves: 'transcription-turn-detection', files: ['model', 'licence'] },
  'pp-ocrv6': { serves: 'ocr', files: ['det', 'rec', 'dict', 'licence'] },
} as const satisfies Record<string, { serves: Served; files: readonly string[] }>;

/** A family a bundle may say it is. */
export type Family = keyof typeof FAMILIES;
/** The families that serve one thing: what its reader states a configuration for. */
export type FamilyServing<S extends Served> = { [F in Family]: (typeof FAMILIES)[F]['serves'] extends S ? F : never }[Family];


/** What an archive says about itself. */
const ManifestSchema = z.object({
  version: z.literal(1),
  /** What the bundle is, and therefore which files it must hold. */
  family: z.enum(Object.keys(FAMILIES) as [Family, ...Family[]]),
  /** Role → file name inside the archive. Only these are extracted. */
  files: z.record(z.string().min(1), z.string().min(1)),
});
export type Manifest = z.infer<typeof ManifestSchema>;

/** Written beside the files, so a materialised directory says what it is without being unpacked again. */
const MANIFEST_FILE = 'manifest.json';

/** Whether a manifest names everything its family is made of, and nothing it invents. */
function checkFamily(manifest: Manifest): void {
  const required: readonly string[] = FAMILIES[manifest.family].files;
  const missing = required.filter(role => manifest.files[role] === undefined);
  const extra = Object.keys(manifest.files).filter(role => !required.includes(role));
  if (missing.length > 0) throw new Error(`a ${manifest.family} bundle is missing: ${missing.join(', ')}`);
  if (extra.length > 0) throw new Error(`a ${manifest.family} bundle does not know: ${extra.join(', ')}`);
}
/** One refusal, one wording: a bundle without its manifest cannot say what to take. */
const refuseNoManifest = (): Error => new Error('archive does not begin with manifest.json, so nothing can be extracted');

/** What a materialised directory records about the archive it came from, under a name only the resolver writes: a
 *  folder carrying it is the resolver's to replace, and a folder without it is never touched. */
const MARKER_FILE = '.lloyal-rig-unpacked';

/** A manifest is read whole; anything this size claiming to be one is not. */
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** What opening a slot is told about the run. */
export interface OpenOpts {
  /** Ends the wait: a resolved slot whose files are still being written is a stop, not a failure. */
  readonly signal?: AbortSignal;
  /** The catalog entry the slot was fetched from, when it was: its digest is the archive's identity. A file that
   *  came by `path:` has no catalog, and says what it is by where it is, its size and its mtime. */
  readonly from?: { readonly sha256: string };
}

/**
 * The identity of an archive, for the marker that decides whether a materialised directory is current.
 *
 * The catalog's digest when there is one, and otherwise the file itself: where it is, its size and its mtime.
 * Rehashing a 662 MB archive on every boot is a second integrity check nobody asked for, and a file given by `path:`
 * was never checked against a catalog digest in the first place. Where it is counts because archives of one name,
 * given from different places, share a directory.
 */
function markerOf(slot: string, from: { sha256: string } | undefined): string {
  if (from !== undefined) return from.sha256;
  const stat = statSync(slot);
  return `${slot}:${stat.size}:${Math.round(stat.mtimeMs)}`;
}

/**
 * The files a bundle is made of, materialised once into `dir`, the directory the resolver owns for the archive,
 * answering the **directory** a multi-file engine opens.
 *
 * A partial named for the writing process, renamed into place only when complete, and swept when that process is
 * gone: the same discipline a download has, because it is the same resolver answering both. What it replaces is only
 * what it wrote: a directory carrying the marker of an older archive. An unpack takes a while and the directory is not
 * one writer's alone meanwhile, so what stands there is asked again as it publishes: a writer of the same archive that
 * finished first is kept, and something the resolver did not write is refused whenever it appeared.
 *
 * @throws {Stopped} when the caller's signal ends the wait.
 * @throws {Error} when something the resolver did not write stands at `dir`, or the archive does not begin with a
 * manifest, names a file it does not hold, or carries an entry that could escape the directory.
 */
export async function openBundle(slot: string, dir: string, opts: OpenOpts): Promise<string> {
  if (opts.signal?.aborted) throw stopped(opts.signal);
  // Every open sweeps the partials nobody owns beside the directory, unpacked or not, as every resolve of a slot
  // does: a directory one writer published is not unpacked again, so a writer that died beside it would otherwise
  // leave its partial there at model size for good.
  sweepAbandonedPartials(dir);
  const marker = markerOf(slot, opts.from);
  const before = standing(dir, marker);
  if (before === 'current') return dir;
  if (before === 'foreign') throw notWritten(dir, slot);

  // The same staging a download uses: a partial that says who is writing, published by rename, discarded on a
  // failure or a stop, and swept when that writer is gone.
  const staging = stage(dir, opts.signal);
  mkdirSync(staging.partial, { recursive: true });
  try {
    await materialise(slot, staging.partial, opts.signal);
    writeFileSync(join(staging.partial, MARKER_FILE), `${marker}\n`);
    const now = standing(dir, marker);
    if (now === 'foreign') throw notWritten(dir, slot);
    // A directory of an older archive is stale by definition, and replaced. One that a writer of the same archive
    // published first wins, as a download's does, and the publish discards ours: every way out passes the stop check.
    staging.publish({ replace: now === 'stale' });
  } catch (err) {
    staging.discard();
    throw err;
  }
  // What appeared in the moment before the rename is kept by the publish, and is the answer only if it holds this
  // archive.
  if (standing(dir, marker) !== 'current') {
    throw new Error(`${dir} is where ${slot} is unpacked, and something else took its place as it was published: nothing was replaced`);
  }
  return dir;
}

/** Where a materialised directory stands against the archive asked for: not there yet, holding it, holding another
 *  archive the resolver unpacked, or holding something the resolver did not write. Read from its marker alone. */
type Standing = 'absent' | 'current' | 'stale' | 'foreign';

function standing(dir: string, marker: string): Standing {
  const seen = seenMarker(dir);
  if (seen === marker) return 'current';
  if (seen !== null) return 'stale';
  return existsSync(dir) ? 'foreign' : 'absent';
}

/** One refusal, one wording: what the resolver did not write is never moved, replaced or removed. */
const notWritten = (dir: string, slot: string): Error =>
  new Error(`${dir} is where ${slot} is unpacked, and something the resolver did not write is there: move it aside`);

/** The marker a materialised directory carries, or nothing when it is not one. */
function seenMarker(dir: string): string | null {
  try {
    return readFileSync(join(dir, MARKER_FILE), 'utf8').trim();
  } catch {
    return null;
  }
}

/** A role's file in a materialised bundle, as an absolute path. {@link readManifest} has already refused a bundle
 *  that lacks a role its family requires, so there is nothing left to check here. */
export function at(dir: string, files: Manifest['files'], role: string): string {
  return join(dir, files[role]!);
}

/** What a materialised directory claims to be, or nothing when it is not one. A provider asks this, naming what
 *  the bundle must serve, to learn which flags its engine takes and which files it must hand over. */
export function readManifest<S extends Served>(dir: string, service: S): (Manifest & { family: FamilyServing<S> }) | null {
  let text: string;
  try {
    text = readFileSync(resolve(dir, MANIFEST_FILE), 'utf8');
  } catch {
    return null; // no manifest at all: not a bundle
  }
  // A manifest that is there and wrong is a fault, not an absence: the schema says what is wrong with it, and the
  // family check says what it is missing — so a reader can trust what it is handed.
  const manifest = ManifestSchema.parse(JSON.parse(text));
  checkFamily(manifest);
  // A bundle of another service's family is whole and still not this provider's to load.
  const serves: Served = FAMILIES[manifest.family].serves;
  if (serves !== service) throw new Error(`a ${manifest.family} bundle serves ${serves}, not ${service}`);
  return manifest as Manifest & { family: FamilyServing<S> };
}

/**
 * Unpack `archive` into `dir`, which the caller made as a partial and will rename into place.
 *
 * @throws {Stopped} when the caller's signal ends the wait.
 */
async function materialise(archive: string, dir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let manifest: Manifest | null = null;
  const written = new Set<string>();
  const unpacker = untar();
  const names = (): readonly string[] => Object.values(manifest?.files ?? {});

  const unpacked = new Promise<void>((resolveAll, reject) => {
    unpacker.on('entry', (header, entryStream, next) => {
      // tar-stream types its entry stream as its own `Source`; at runtime it is a Node readable.
      const stream = entryStream as unknown as Readable;
      void (async () => {
        try {
          if (header.type === 'symlink' || header.type === 'link') {
            throw new Error(`archive entry is a link, which a model may not be: ${header.name}`);
          }
          if (header.type === 'directory') {
            drain(stream, next);
            return;
          }
          if (header.name === MANIFEST_FILE) {
            const bytes = await collect(stream);
            manifest = ManifestSchema.parse(JSON.parse(bytes.toString('utf8')));
            checkFamily(manifest);
            writeFileSync(resolve(dir, MANIFEST_FILE), bytes);
            next();
            return;
          }
          // AppleDouble sidecars: what `tar` on macOS writes for each file's metadata. Not model material.
          if (header.name.startsWith('._') || header.name.includes('/._')) {
            drain(stream, next);
            return;
          }
          if (manifest === null) throw refuseNoManifest();
          if (!names().includes(header.name)) {
            // Carried, but nothing this reader needs: its bytes are dropped rather than written.
            drain(stream, next);
            return;
          }
          const target = safeName(header.name, dir);
          if (target === null) throw new Error(`archive entry escapes its directory: ${header.name}`);
          mkdirSync(dirname(target), { recursive: true });
          await pipeTo(stream, createWriteStream(target));
          written.add(header.name);
          signal?.throwIfAborted();
          next();
        } catch (err) {
          reject(err as Error);
        }
      })();
    });
    unpacker.on('finish', () => resolveAll());
    unpacker.on('error', reject);
  });

  // The gzip stream is stopped the moment the caller says so, rather than being read to the end for nothing.
  const interrupted = new Transform({
    transform(chunk, _encoding, callback) {
      callback(signal?.aborted ? stopped(signal) : null, chunk);
    },
  });

  const source = createReadStream(archive);
  try {
    await Promise.all([
      pipeline(source, createGunzip(), interrupted, unpacker),
      unpacked,
    ]);
  } catch (err) {
    source.destroy();
    unpacker.destroy();
    // A stop is a stop however the stream reports it: the transform throws ours, a destroyed stream an AbortError.
    if (isStop(err, signal)) throw stopped(signal);
    throw err;
  }

  const found = manifest as Manifest | null;
  if (found === null) throw refuseNoManifest();
  const missing = Object.values(found.files).filter(file => !written.has(file));
  if (missing.length > 0) throw new Error(`archive names and does not hold: ${missing.join(', ')}`);
}

const drain = (stream: Readable, next: () => void): void => {
  stream.resume();
  stream.on('end', next);
};

const collect = (stream: Readable): Promise<Buffer> =>
  new Promise((resolveBytes, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MANIFEST_BYTES) reject(new Error('archive manifest is implausibly large'));
      else chunks.push(chunk);
    });
    stream.on('end', () => resolveBytes(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

const pipeTo = (from: Readable, to: NodeJS.WritableStream): Promise<void> => pipeline(from, to);

/**
 * A file name from the archive, or nothing when it could escape the directory: absolute paths and `..` segments are
 * refused as a **rule**, not as a check to remember.
 */
function safeName(name: string, dir: string): string | null {
  if (name === '' || name.startsWith('/')) return null;
  const target = resolve(dir, name);
  return target.startsWith(resolve(dir) + sep) ? target : null;
}
