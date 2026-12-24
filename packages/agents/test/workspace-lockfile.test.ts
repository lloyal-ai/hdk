/**
 * The committed lockfile must describe the committed manifests and form one
 * closed release graph across every workspace package.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { auditWorkspaceRelease, loadWorkspaceRelease } from '../../../scripts/workspace-release.lib.mjs';

const ROOT = join(__dirname, '..', '..', '..');

describe('workspace lockfile', () => {
  it('forms a closed release graph with no stale lockfile versions or nested workspace copies', () => {
    const { manifests, lock } = loadWorkspaceRelease(ROOT);
    expect(auditWorkspaceRelease({ manifests, lock })).toEqual([]);
  });
});
