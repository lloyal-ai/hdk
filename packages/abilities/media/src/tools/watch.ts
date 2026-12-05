import type { Operation } from 'effection';
import { Attachments, CallingAgent, Tool, TOOL_ATTACHMENTS_KEY } from '@lloyal-labs/lloyal-agents';
import type { JsonSchema, ToolContext } from '@lloyal-labs/lloyal-agents';
import { momentAddress, readAsset, videoWindow } from '@lloyal-labs/media';
import { itemNamed, itemsIn, unknownItem } from '../items';
import { seconds } from '../time';

type Watch = { video: string; from?: number; to?: number };

/**
 * Put a video, or a span of it, in front of the model: its frames on their
 * timeline, with what was said in it. The whole video is its own root; a span
 * is the window media cuts from it, at the video's own times, half-open, so
 * the moments the model reads are the ones the video plays. Either goes under
 * the framework's attachment key, and the result cites the moment the span
 * starts at in the video that was shared, which a view already holds.
 *
 * A repeat by the same lineage carries the video again, with a note, as
 * `look` does an image.
 */
export class WatchTool extends Tool<Watch> {
  readonly name = 'watch';
  readonly protected = false;
  readonly description =
    'Watch a video shared or attached here, by its id from your briefing: its frames and what was said in it are put in front of you. ' +
    'Give `from` and `to` in seconds to watch a span of it; a span holds its start and not its end.';
  readonly parameters: JsonSchema = {
    type: 'object',
    properties: {
      video: { type: 'string', description: "The video's id" },
      from: { type: 'number', description: 'Where the span starts, in seconds' },
      to: { type: 'number', description: 'Where the span ends, in seconds' },
    },
    required: ['video'],
  };

  *execute(args: Watch, context?: ToolContext): Operation<unknown> {
    const store = yield* Attachments.expect();
    const items = itemsIn(store, context?.attachments ?? []);
    const item = itemNamed(items, args.video);
    if (!item) return unknownItem(args.video, items);
    if (item.asset.kind !== 'video') return { error: `${item.id} is an image: look at it.` };

    const { meta } = item.asset;
    const runs = seconds(meta.durationMs);
    const whole = args.from === undefined && args.to === undefined;
    const fromMs = Math.round((args.from ?? 0) * 1000);
    // A span given no end runs to the end of the video.
    const toMs = args.to === undefined ? undefined : Math.round(args.to * 1000);
    if (!(Number.isSafeInteger(fromMs) && fromMs >= 0 && (toMs === undefined || (Number.isSafeInteger(toMs) && toMs > fromMs)))) {
      return { error: `A span of ${item.id} runs from a time to a later one, in seconds; it runs ${runs}.` };
    }
    let root = item.root;
    if (!whole) {
      try {
        root = videoWindow(store, item.root, { fromMs, ...(toMs === undefined ? {} : { toMs }) });
      } catch (error) {
        // A span media cannot cut is a RangeError; anything else is the store's failure and the run's to see.
        if (!(error instanceof RangeError)) throw error;
        const where = toMs === undefined ? `after ${seconds(fromMs)}` : `between ${seconds(fromMs)} and ${seconds(toMs)}`;
        return { error: `No frame of ${item.id} falls ${where}; it runs ${runs}.` };
      }
    }
    const shown = whole ? item.asset : readAsset(store, root);
    const agent = yield* CallingAgent.get();
    const seen = !!agent && agent.attendedResults(this.name).some((a) => itemNamed([item], a.video) !== undefined);
    return {
      id: item.id,
      from: fromMs / 1000,
      to: Math.min(toMs ?? meta.durationMs, meta.durationMs) / 1000,
      frames: shown?.kind === 'video' ? shown.meta.frames.length : 0,
      said: shown?.kind === 'video' && shown.transcript !== undefined,
      cite: momentAddress(item.root, fromMs),
      ...(seen ? { note: 'You watched this video before.' } : {}),
      [TOOL_ATTACHMENTS_KEY]: [root],
    };
  }
}
