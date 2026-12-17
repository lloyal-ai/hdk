/**
 * R6 — a run handed attachments as it runs takes every source that reads them.
 *
 * A source whose catalog is empty for a run is left out, so its tools are not on the spine: documents with none
 * attached, a corpus with no files. A run whose attachments are known when it opens is right to leave them out. A
 * run handed attachments while it runs, a call whose chat takes files, has none when it opens: it says so, and takes
 * every source that reads attachments though none is staged yet, so its tools are there when something arrives.
 * Whether a source reads them is the source's own to say. A source of its own files does not join that way, and a
 * source switched off stays out.
 */
import { describe, it, expect } from 'vitest';
import { run } from 'effection';
import { numberedAbility, world } from '../harness';
import type { Enable } from '../harness';

const scene = () => {
  const built: Enable[] = [], torn: number[] = [];
  return [
    numberedAbility({ name: 'web', built, torn }),                                                   // advertises nothing: always in
    numberedAbility({ name: 'documents', built, torn, readsAttachments: true, toc: (a) => a.map(() => 'paper').join('\n') }),
    numberedAbility({ name: 'notes', built, torn, toc: () => '' }),                                  // its own files, and none
  ];
};

describe('R6: a run handed attachments as it runs takes every source that reads them', () => {
  it('takes the source that reads attachments with none staged yet; leaves out a source of its own files with nothing in it, and one switched off', async () => {
    const taken = await run(function* () {
      const abilities = scene();
      const w = yield* world({ abilities, enable: ['web', 'documents', 'notes'] });
      const names = (sources: readonly { manifest: { name: string } }[]) => sources.map((s) => s.manifest.name);
      const later = yield* w.startRun([], { stagedLater: true });
      const now = yield* w.startRun();
      const off = yield* w.startRun(['documents'], { stagedLater: true });
      const out = { later: names(later.sources), now: names(now.sources), off: names(off.sources) };
      for (const r of [later, now, off]) yield* r.end();
      return out;
    });
    expect(taken.later).toEqual(['web', 'documents']);
    expect(taken.now).toEqual(['web']);
    expect(taken.off).toEqual(['web']);
  });
});
