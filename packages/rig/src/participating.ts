/**
 * The sources a run can research with, and what each advertises.
 *
 * `abilityToc` is an ability's own content advert — one line per file for a
 * corpus, one per document for the documents ability, absent for a source that
 * advertises nothing (the web). It is keyed on the run's assets: a source that
 * reads attachments lists those; the others ignore the argument.
 *
 * `participating` is the enabled abilities minus the ones the reader switched
 * off, minus any whose catalog is EMPTY for this run — documents with none
 * attached, a corpus with no files. Such a source has nothing to research and
 * is left out, so it draws neither a coverage probe nor a planner route, and its
 * tools are not on the spine.
 *
 * Some runs are handed attachments while they run. A call is one: a pool that
 * lasts as long as the person is on it, whose chat takes a file at any moment
 * and hands it to the run as it arrives (`PoolContext.stage`). The pool's tools
 * are decoded into the spine's shared header once, when it opens, before
 * anything is attached, so the sources that will read those files must be
 * taken then. Such a run says so, `stagedLater`, and the rule is the same one:
 * a source takes part when it has something to read for the run, and a source
 * that reads attachments has something to read in a run that will be handed
 * them, though none is staged yet. A source of its own files does not, so a
 * corpus with no files stays out of a call as it stays out of anything else.
 *
 * @category Rig
 */
import type { Operation } from 'effection';
import { AbilityRegistryCtx } from './ability-types';
import type { Ability } from './ability-types';
import { holdAbilities } from './registry';
import type { Attachment } from '@lloyal-labs/media';

/** An ability's `toc` prompt datum for this run's assets, or `null` when it advertises none. */
export function abilityToc(ability: Ability, attachments: readonly Attachment[] = []): string | null {
  const toc = ability.source.promptData(attachments)['toc'];
  return typeof toc === 'string' ? toc : null;
}

/**
 * The enabled abilities that can take part in a run: not switched off (`excluded`, by manifest name), with
 * something to read for this run, or, for a run that will be handed attachments while it runs (`stagedLater`),
 * reading the attachments a run is staged with. The calling scope HOLDS what it took: every entry behind these handles, and
 * every entry a save enables under their names meanwhile, lives until that scope ends — so whatever spread
 * their tools keeps working tools. Call it in the run's own operation, where a Stop reaches. A save reaches
 * the next take of the sources; a value a tool reads from its ability's store at the call, it reaches at once.
 */
export function* participating(
  excluded: readonly string[] = [],
  attachments: readonly Attachment[] = [],
  { stagedLater = false }: { stagedLater?: boolean } = {},
): Operation<Ability[]> {
  const registry = yield* AbilityRegistryCtx.expect();
  const off = new Set(excluded);
  const taking = registry.enabled().filter((a) => !off.has(a.manifest.name)
    && (abilityToc(a, attachments) !== '' || (stagedLater && a.source.readsAttachments)));
  yield* holdAbilities(registry, taking.map((a) => a.manifest.name));   // only what this run takes
  return taking;
}
