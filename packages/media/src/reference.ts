/**
 * @file What a reference a model passes back answers to.
 *
 * A model copies a name from what it was shown (an id, a title) and passes it
 * back in a tool call. One rule matches it, so every tool finds the same thing
 * by the same name.
 */

/** What a name a model passed back answers to: the item one of whose names
 *  it is, whatever its case and the spaces around it. */
export function byName<T>(items: readonly T[], name: unknown, namesOf: (item: T) => readonly string[]): T | undefined {
  const wanted = String(name ?? '').trim().toLowerCase();
  return items.find((item) => namesOf(item).some((own) => own.toLowerCase() === wanted));
}
