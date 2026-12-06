/**
 * `@lloyal-labs/conversation-ability`: the agent a person talks to on a call. It holds the conversation, hands work
 * to sub-agents, keeps the person company while they work, and tells them what came back.
 *
 * Its prompt is two templates: how it carries itself (`personality.eta`) and how it holds a call (`skill.eta`). A
 * harness renders them once, as the header its turns fork from, with the sources a sub-agent can reach as
 * `sources`, and may hand in a personality of its own as `personality`. The four tools ask the call's
 * {@link Tasks}, which the harness provides.
 *
 * @packageDocumentation
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderTemplate } from '@lloyal-labs/lloyal-agents';
import type { Tool } from '@lloyal-labs/lloyal-agents';
import { defineAbility } from '@lloyal-labs/rig';
import type { AbilityManifest, AgentRenderCtx, SkillTemplateFn } from '@lloyal-labs/rig';
import { ConversationSource } from './source';
import { CreateTasks, DeleteTasks, ReadTasks, UpdateTasks } from './tools';

export { Tasks } from './tasks';
export { ConversationSource } from './source';
export { CreateTasks, ReadTasks, UpdateTasks, DeleteTasks } from './tools';

// The manifest and the two templates, read once at module load.
const dir = join(__dirname, '..');
const read = (file: string): string => readFileSync(join(dir, file), 'utf8');
const manifest = JSON.parse(read('ability.json')) as AbilityManifest;
const SKILL = read('skill.eta');
const PERSONALITY = read('personality.eta');

/** The skill: the harness's own personality when it hands one in as `personality`, else the ability's, then how the
 *  call is held. */
const skill: SkillTemplateFn = (params) => {
  const given = params as AgentRenderCtx & { personality?: unknown };
  const personality = typeof given.personality === 'string'
    ? given.personality
    : renderTemplate(PERSONALITY, { ...given }, { name: 'conversation personality' }).trim();
  return renderTemplate(SKILL, { ...given, personality }, { name: 'conversation skill' }).trim();
};

/** Construct the conversation ability: its four tools, its source, and its templates. */
export const createConversationAbility = defineAbility(manifest, function* () {
  const tools: Tool[] = [new CreateTasks(), new ReadTasks(), new UpdateTasks(), new DeleteTasks()];
  return { source: new ConversationSource(tools), tools: Object.fromEntries(tools.map((tool) => [tool.name, tool])), skill };
});
