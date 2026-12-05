import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { run } from 'effection';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { createMediaAbility } from '../src/index';
import { makeFixture } from './helpers/fixture';

const pkg = join(__dirname, '..');

describe('createMediaAbility', () => {
  it('builds media with look and watch and the media source, needing sight', async () => {
    const { store } = await makeFixture();
    const ability = await run(function* () {
      yield* Attachments.set(store);
      return yield* createMediaAbility();
    });
    expect(ability.manifest.protocol.name).toBe('media');
    expect(ability.manifest.services).toEqual(['vision']);
    expect(ability.source.name).toBe('media');
    expect(ability.source.readsAttachments).toBe(true);
    expect(ability.tools.map((t) => t.name)).toEqual(['look', 'watch']);
  });

  it('constructs with the default store and nothing handed over, and its table of contents is empty', async () => {
    const source = await run(function* () { return (yield* createMediaAbility()).source; });
    expect(source.promptData()).toEqual({ toc: '' });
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
    expect(files.length).toBeGreaterThan(3);
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/lloyal\.node|@lloyal-labs\/(rig|media)\/node/);
  });
});
