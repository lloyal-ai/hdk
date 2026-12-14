/**
 * @file What a reference a model passes back answers to.
 *
 * A model copies a name from what it was shown (an id, a title) and passes it
 * back in a tool call. One rule matches it, so every tool finds the same thing
 * by the same name.
 */

/** A name as it is compared: whatever its case and the spaces around it. */
const compared = (name: unknown): string => String(name ?? '').trim().toLowerCase();

/** What a name a model passed back answers to: the item one of whose names
 *  it is, both read alike. `namesOf` gives an item's names in the order they
 *  count, and every item's first name counts before any item's second, so a
 *  later name (a title) never shadows an earlier one (another item's id). */
export function byName<T>(items: readonly T[], name: unknown, namesOf: (item: T) => readonly string[]): T | undefined {
  const wanted = compared(name);
  const matches = items.flatMap((item) => namesOf(item).flatMap((own, rank) => (compared(own) === wanted ? [{ item, rank }] : [])));
  return matches.sort((a, b) => a.rank - b.rank)[0]?.item;
}
