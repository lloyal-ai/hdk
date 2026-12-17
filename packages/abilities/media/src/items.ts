/**
 * @file The images and videos a run may look at, by the names its tools take.
 *
 * The one place a name becomes a root: the table of contents and every tool
 * resolve through it, so a name means the same thing in the briefing and in a
 * call.
 */
import { byName, namedRoots, readAsset } from '@lloyal-labs/media';
import type { Asset, Attachment, AttachmentStore } from '@lloyal-labs/media';

/** An image or a video a run may look at: the name its tools take, its root, and what it is. */
export interface Item {
  id: string;
  root: Attachment;
  asset: Extract<Asset, { kind: 'image' | 'video' }>;
}

/** The images and videos among a run's assets, each once and by its name in an address, in the order they were
 *  handed over. */
export function itemsIn(store: AttachmentStore, attachments: readonly Attachment[]): Item[] {
  return namedRoots(attachments).flatMap(({ id, root }) => {
    const asset = readAsset(store, root);
    return asset?.kind === 'image' || asset?.kind === 'video' ? [{ id, root, asset }] : [];
  });
}

/** The item a name the model passed answers to. */
export const itemNamed = (items: readonly Item[], name: unknown): Item | undefined => byName(items, name, (item) => [item.id]);

/** What a tool answers a name that nothing shared answers to: what was shared, each by the name it takes. */
export const unknownItem = (name: unknown, items: readonly Item[]): { error: string; shared: { id: string; kind: Item['asset']['kind'] }[] } => ({
  error: `No image or video shared here has the id ${String(name ?? '')}. Pass one of the ids below.`,
  shared: items.map(({ id, asset }) => ({ id, kind: asset.kind })),
});
