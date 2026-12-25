import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditWorkspaceRelease, loadWorkspaceRelease } from './workspace-release.lib.mjs';

type Manifest = { name: string; version: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const pkg = (name: string, version: string, deps: Record<string, string> = {}): Manifest => ({
  name,
  version,
  dependencies: deps,
});
const fixture = (): { manifests: Array<{ dir: string; pkg: Manifest }>; lock: { packages: Record<string, any> } } => {
  const manifests = [
    { dir: 'packages/a', pkg: pkg('@x/a', '2.0.0') },
    { dir: 'packages/b', pkg: pkg('@x/b', '1.0.0', { '@x/a': '^2.0.0' }) },
    { dir: 'packages/abilities/c', pkg: { name: '@x/c', version: '1.0.0', peerDependencies: { '@x/a': '>=2.0.0-0 <3.0.0' } } },
  ];
  const lock = {
    packages: {
      '': {},
      'packages/a': { version: '2.0.0' },
      'packages/b': { version: '1.0.0', dependencies: { '@x/a': '^2.0.0' } },
      'packages/abilities/c': { version: '1.0.0', peerDependencies: { '@x/a': '>=2.0.0-0 <3.0.0' } },
      'node_modules/@x/a': { resolved: 'packages/a', link: true },
      'node_modules/@x/b': { resolved: 'packages/b', link: true },
      'node_modules/@x/c': { resolved: 'packages/abilities/c', link: true },
      'node_modules/@lloyal-labs/lloyal.node': {
        version: '4.5.0',
        optionalDependencies: { '@lloyal-labs/lloyal.node-linux-x64': '4.4.0' },
      },
      'node_modules/@lloyal-labs/lloyal.node-linux-x64': { version: '4.4.0' },
    },
  };
  return { manifests, lock };
};

describe('workspace release audit', () => {
  it('fails when an explicitly listed workspace manifest is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-audit-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/missing'] }));
      writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: {} }));
      expect(() => loadWorkspaceRelease(root)).toThrow(/packages[\\/]missing[\\/]package\.json/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a closed graph', () => {
    const { manifests, lock } = fixture();
    expect(auditWorkspaceRelease({ manifests, lock })).toEqual([]);
  });

  it('reports stale ranges, lock versions, nested copies and missing platform packages', () => {
    const { manifests, lock } = fixture();
    (manifests[1]!.pkg.dependencies ??= {})['@x/a'] = '^1.0.0';
    lock.packages['packages/b']!.version = '0.9.0';
    lock.packages['packages/b/node_modules/@x/a'] = { version: '1.0.0' };
    delete lock.packages['node_modules/@lloyal-labs/lloyal.node-linux-x64'];
    const violations = auditWorkspaceRelease({ manifests, lock });
    expect(violations.some((v) => v.includes('does not admit workspace 2.0.0'))).toBe(true);
    expect(violations.some((v) => v.includes('lockfile version 0.9.0'))).toBe(true);
    expect(violations.some((v) => v.includes('nested stale package'))).toBe(true);
    expect(violations.some((v) => v.includes('platform @lloyal-labs/lloyal.node-linux-x64@4.4.0'))).toBe(true);

    const stale = fixture();
    stale.lock.packages['packages/b']!.dependencies['@x/a'] = '^1.0.0';
    expect(auditWorkspaceRelease(stale).some((v) => v.includes('lockfile dependencies @x/a'))).toBe(true);

    const unlinked = fixture();
    unlinked.lock.packages['node_modules/@x/a'] = { version: '2.0.0' };
    expect(auditWorkspaceRelease(unlinked).some((v) => v.includes('is not a workspace link'))).toBe(true);

    const staleNative = fixture();
    staleNative.lock.packages['node_modules/@lloyal-labs/lloyal.node'].peerDependencies = { '@x/a': '>=1.0.0 <2.0.0' };
    expect(auditWorkspaceRelease(staleNative).some((v) => v.includes('does not admit workspace 2.0.0'))).toBe(true);

    const nestedNative = fixture();
    nestedNative.lock.packages['packages/b/node_modules/@lloyal-labs/lloyal.node'] = { version: '4.4.0' };
    expect(auditWorkspaceRelease(nestedNative).some((v) => v.includes('nested stale package'))).toBe(true);
  });
});
