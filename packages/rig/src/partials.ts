/**
 * The partials nobody owns.
 *
 * A download's partial is a file and a materialise's is a directory, but the naming is the same — `<dest>.<pid>.<hex>
 * .partial` — so one sweep removes either whose writing process is gone. It lives in its own module because the
 * resolver and the formats it opens both need it without importing each other.
 *
 * @category Rig
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { stopped } from './stops';

/** Whether a process is alive: the zero signal probes without sending. `EPERM` is a live process we may not signal. */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Remove the partials nobody owns: a partial is named for the process writing it, so one whose process is gone —
 * killed mid-write, crashed, the machine off — belongs to nobody and would sit beside its destination at model size
 * for good. Swept whenever the destination is looked at, full or not — every resolve of a slot and every open of a
 * materialised directory — and before every write into it. A partial whose process is alive is another write in
 * flight and is left alone. Returns what was removed.
 *
 * @category Rig
 */
export function sweepAbandonedPartials(dest: string): string[] {
  const dir = path.dirname(dest);
  const base = path.basename(dest);
  const removed: string[] = [];
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return removed; }
  for (const name of names) {
    const m = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d+)\\.[0-9a-f]+\\.partial$`).exec(name);
    if (!m || alive(Number(m[1]))) continue;
    try {
      // A download's partial is a file; a materialise's is a directory. The naming is the same, so the sweep is.
      if (fs.lstatSync(path.join(dir, name)).isDirectory()) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      else fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch { /* gone already, or not ours to remove */ }
  }
  return removed;
}


/** A partial being written: publish it by rename, or discard it. Both are idempotent enough to call in a `finally`. */
export interface Staging {
  /** Where the payload is written. A file for a download, a directory for a materialise. */
  readonly partial: string;
  /**
   * Move it into place, never while the caller has stopped.
   *
   * By default an existing destination wins: a concurrent writer may already have published a verified copy, and the
   * download's answer is that copy rather than an error. `replace` is for a destination known to be stale — a
   * materialised directory whose archive changed — where keeping the old bytes would be the bug. The stale one is
   * moved aside whole, under a partial's name, before the new one takes its place, and removed after. A publish that
   * throws leaves the destination as it was: one that cannot be moved stays, and one whose replacement cannot take
   * its place is put back.
   */
  publish(opts?: { replace?: boolean }): void;
  /** Remove it: a failed attempt, or a stop. */
  discard(): void;
}

/**
 * Stage a write beside its destination.
 *
 * One primitive for the two things that acquire bytes: a download streams into a file and a materialise unpacks into
 * a directory, but both stage under a name that says who is writing, publish by rename, clean up when they fail, and
 * are swept when the writer dies. Sharing the primitive is what makes "the same discipline" true rather than a claim
 * two call sites keep by hand.
 */
export function stage(dest: string, signal?: AbortSignal): Staging {
  sweepAbandonedPartials(dest);
  const partial = partialOf(dest);
  return {
    partial,
    publish(opts: { replace?: boolean } = {}): void {
      if (signal?.aborted) throw stopped(signal);
      // Moved, not removed in place: a removal that fails part-way would leave neither the old one nor the new.
      const stale = opts.replace === true ? moveAside(dest) : undefined;
      try {
        fs.renameSync(partial, dest);
      } catch (err) {
        // Nothing took its place: the stale one goes back, so a publish that fails leaves the destination as it was.
        if (!fs.existsSync(dest)) {
          if (stale !== undefined) putBack(stale, dest);
          throw err;
        }
        // A rename onto a destination that exists fails on Windows, and onto a directory that holds files fails
        // everywhere. A concurrent writer may have published a verified copy there, so a destination that appeared is
        // kept rather than reported as an error.
        rm(partial);
      }
      // Named as a partial of this writer, so what cannot be removed now is swept once this writer is gone.
      if (stale !== undefined) rm(stale);
    },
    discard(): void {
      rm(partial);
    },
  };
}

/** The name a write beside `dest` goes by while it is not finished: the process writing it, so the sweep can tell
 *  whose it is, and a random part, so two writes in one process never share one. */
function partialOf(dest: string): string {
  return `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.partial`;
}

/** Move a destination out of the way whole, under a partial's name; nothing when there is none. A move that fails
 *  throws, and the destination is where it was. */
function moveAside(dest: string): string | undefined {
  const aside = partialOf(dest);
  try {
    fs.renameSync(dest, aside);
    return aside;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Return what was moved aside to its place. When something has taken the place meanwhile, it stays aside under its
 *  partial's name, for the sweep. */
function putBack(aside: string, dest: string): void {
  try {
    fs.renameSync(aside, dest);
  } catch {
    /* the place is taken: left for the sweep */
  }
}

/** Remove a partial, file or directory, without caring which it turned out to be. */
function rm(partial: string): void {
  try {
    fs.rmSync(partial, { recursive: true, force: true });
  } catch {
    /* best effort: gone already, or not ours to remove */
  }
}
