#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditWorkspaceRelease, loadWorkspaceRelease } from './workspace-release.lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { manifests, lock } = loadWorkspaceRelease(root);
const violations = auditWorkspaceRelease({ manifests, lock });
if (violations.length) {
  console.error(`[audit-workspace-release] ${violations.length} violation(s):`);
  for (const violation of violations) console.error(`  - ${violation}`);
  process.exit(1);
}
console.log(`[audit-workspace-release] ${manifests.length} workspace packages form a closed release graph`);
