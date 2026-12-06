import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { run } from 'effection';
import { renderAgentPreamble } from '@lloyal-labs/rig';
import { createConversationAbility } from '../src/index';

const pkg = join(__dirname, '..');
const PERSONALITY = readFileSync(join(pkg, 'personality.eta'), 'utf8').trim();
const SOURCES = [{ name: 'web_research', useWhen: 'gathering evidence from the open web' }];
const build = () => run(function* () { return yield* createConversationAbility(); });

describe('createConversationAbility', () => {
  it('builds conversation with its four task tools, and a source that takes part in no run\'s research', async () => {
    const ability = await build();
    expect(ability.manifest.protocol.name).toBe('conversation');
    expect(ability.tools.map((t) => t.name)).toEqual(['create_task', 'read_tasks', 'update_task', 'delete_task']);
    expect(ability.source.name).toBe('conversation');
    // An empty table of contents keeps it out of `participating`: research never routes to it, nor a sub-agent.
    expect(ability.source.promptData()).toEqual({ toc: '' });
    expect(ability.source.readsAttachments).toBe(false);
  });

  it('opens with its personality, then the call\'s judgment with the sources a sub-agent can reach, and quotes no line to say', async () => {
    const text = renderAgentPreamble(await build(), { sources: SOURCES });
    expect(text.startsWith(`Apply the **conversation** protocol.\n\n${PERSONALITY}`)).toBe(true);
    expect(text).toContain('- web_research: for gathering evidence from the open web');
    expect(text).not.toMatch(/undefined|<%/);
    // A small model says what it is shown: nothing in its prompt is a line in quotes.
    expect(text).not.toMatch(/["“][^"”]+["”]/);
  });

  it('takes a personality of the harness\'s own in place of its own, and keeps its judgment', async () => {
    const text = renderAgentPreamble(await build(), { sources: SOURCES, personality: 'You are a ship\'s captain, gruff and kind.' });
    expect(text).toContain('You are a ship\'s captain, gruff and kind.');
    expect(text).not.toContain(PERSONALITY);
    expect(text).toContain('call `create_task`');
  });

  it('never reaches the native addon: no lloyal.node peer and no node-only sibling entry in src', () => {
    const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')) as { peerDependencies: Record<string, string> };
    expect(Object.keys(manifest.peerDependencies)).not.toContain('@lloyal-labs/lloyal.node');
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(join(pkg, 'src'));
    expect(files.length).toBeGreaterThan(2);
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/lloyal\.node|@lloyal-labs\/(rig|media)\/node/);
  });
});
