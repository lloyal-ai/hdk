import { Source } from '@lloyal-labs/rig';
import type { Tool } from '@lloyal-labs/lloyal-agents';
import type { Attachment, AttachmentStore } from '@lloyal-labs/media';
import { itemsIn } from './items';
import { seconds } from './time';
import type { Item } from './items';

/** Data for the harness to place, once, in shared KV. */
export type MediaPromptData = {
  /** One line per image and video handed over: its id, and for a video its length and what of its sound was heard. */
  toc: string;
};

/** What of a video's sound the model can read: what was said, a soundtrack nobody transcribed, or none. */
const sound = (asset: Extract<Item['asset'], { kind: 'video' }>): string =>
  asset.transcript ? 'with what was said in it' : asset.meta.soundtrack ? 'its sound not transcribed' : 'silent';

const line = ({ id, asset }: Item): string =>
  (asset.kind === 'image' ? `${id}: image` : `${id}: video, ${seconds(asset.meta.durationMs)} long, ${sound(asset)}`);

/**
 * The media source: `look` and `watch` over the images and videos available
 * to a run. The tools read the run's assets and the store at each call; this
 * class holds what is per session, the store its table of contents is read
 * from and the tools.
 */
export class MediaSource extends Source {
  /** @inheritDoc */
  readonly name = 'media';
  private readonly _store: AttachmentStore;
  private readonly _tools: Tool[];

  constructor(store: AttachmentStore, tools: Tool[]) {
    super();
    this._store = store;
    this._tools = tools;
  }

  /** @inheritDoc */
  get tools(): Tool[] {
    return this._tools;
  }

  /** The images and videos it reads are the ones a run is handed. */
  override get readsAttachments(): boolean {
    return true;
  }

  /**
   * The table of contents of the images and videos among `attachments`, the
   * assets the run is being staged with, for the harness to place on the
   * spine: empty when there are none, so a run without them leaves the source out.
   */
  override promptData(attachments: readonly Attachment[] = []): MediaPromptData {
    return { toc: itemsIn(this._store, attachments).map(line).join('\n') };
  }
}
