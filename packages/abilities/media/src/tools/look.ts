import type { Operation } from 'effection';
import { Attachments, CallingAgent, Tool, TOOL_ATTACHMENTS_KEY } from '@lloyal-labs/lloyal-agents';
import type { JsonSchema, ToolContext } from '@lloyal-labs/lloyal-agents';
import { itemNamed, itemsIn, unknownItem } from '../items';

/**
 * Put an image in front of the model. The result names the image's root under
 * the framework's attachment key, a descriptor the pool resolves through the
 * store and admits on the media rail, so nothing of it is serialized.
 *
 * A repeat by the same lineage carries the image again, with a note: the tool
 * cannot see whether its last result was admitted, so admission is the only
 * gate on what an image costs.
 */
export class LookTool extends Tool<{ image: string }> {
  readonly name = 'look';
  readonly protected = false;
  readonly description = 'Look at an image shared or attached here, by its id from your briefing: it is put in front of you.';
  readonly parameters: JsonSchema = {
    type: 'object',
    properties: { image: { type: 'string', description: "The image's id" } },
    required: ['image'],
  };

  *execute(args: { image: string }, context?: ToolContext): Operation<unknown> {
    const items = itemsIn(yield* Attachments.expect(), context?.attachments ?? []);
    const item = itemNamed(items, args.image);
    if (!item) return unknownItem(args.image, items);
    if (item.asset.kind !== 'image') return { error: `${item.id} is a video: watch it, or watch a span of it.` };
    // "Before" means the model received it, which only the lineage's booked history knows.
    const agent = yield* CallingAgent.get();
    const seen = !!agent && agent.attendedResults(this.name).some((a) => itemNamed([item], a.image) !== undefined);
    return { id: item.id, ...(seen ? { note: 'You looked at this image before.' } : {}), [TOOL_ATTACHMENTS_KEY]: [item.root] };
  }
}
