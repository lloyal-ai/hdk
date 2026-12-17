/**
 * `@lloyal-labs/media-ability`: agents look at the images and watch the videos
 * shared or attached to a conversation.
 *
 * Images and videos reach the ability as the assets available to a run: every
 * tool reads `ToolContext.attachments` at the call, and the content store from
 * the scope the call runs in. The table of contents the harness places on the
 * spine comes from `Source.promptData(attachments)`. Nothing here touches the
 * native addon or a node-only entry of a sibling package.
 *
 * @packageDocumentation
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import type { Tool } from '@lloyal-labs/lloyal-agents';
import { defineAbility } from '@lloyal-labs/rig';
import type { AbilityManifest } from '@lloyal-labs/rig';
import { MediaSource } from './source';
import { LookTool } from './tools/look';
import { WatchTool } from './tools/watch';

export { MediaSource } from './source';
export type { MediaPromptData } from './source';
export { LookTool } from './tools/look';
export { WatchTool } from './tools/watch';

// The declarative manifest and skill template, read once at module load and
// handed to defineAbility, which advertises the manifest on the factory.
const dir = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(dir, 'ability.json'), 'utf8')) as AbilityManifest;
const skill = readFileSync(join(dir, 'skill.eta'), 'utf8');

/**
 * Construct the media ability: its two tools, and the source that lists what
 * they reach, its table of contents read from the content store in
 * `Attachments`. Under `lloyal describe` the default store holds nothing and
 * the table is empty.
 */
export const createMediaAbility = defineAbility(manifest, function* () {
  const store = yield* Attachments.expect();
  const tools: Tool[] = [new LookTool(), new WatchTool()];
  return { source: new MediaSource(store, tools), tools: Object.fromEntries(tools.map((tool) => [tool.name, tool])), skill };
});
