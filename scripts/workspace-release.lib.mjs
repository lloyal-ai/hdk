import fs from 'node:fs';
import path from 'node:path';
import { satisfies } from 'semver';
import { EXTERNAL } from './cut-alpha.lib.mjs';

export function loadWorkspaceRelease(root) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const dirs = [];
  for (const pattern of rootPkg.workspaces) {
    if (!pattern.endsWith('/*')) {
      dirs.push(pattern);
      continue;
    }
    const parent = pattern.slice(0, -2);
    for (const entry of fs.readdirSync(path.join(root, parent), { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(root, parent, entry.name, 'package.json'))) {
        dirs.push(`${parent}/${entry.name}`);
      }
    }
  }
  const manifests = dirs.map((dir) => ({
    dir,
    pkg: JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')),
  }));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  return { manifests, lock };
}

const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'];
/** The native binding is always audited as an external, even in an arc that does not cut it. */
const ALWAYS_AUDITED_EXTERNAL = '@lloyal-labs/lloyal.node';

export function auditWorkspaceRelease({ manifests, lock, externals = EXTERNAL }) {
  const violations = [];
  const byName = new Map(manifests.map(({ pkg }) => [pkg.name, pkg]));
  const externalNames = new Set([ALWAYS_AUDITED_EXTERNAL, ...Object.keys(externals)]);
  const lockEntry = (name) => lock.packages[`node_modules/${name}`];

  const checkEdge = (where, field, name, range) => {
    const target = byName.get(name);
    if (target) {
      if (!satisfies(target.version, range)) {
        violations.push(`${where}: ${field} ${name} "${range}" does not admit workspace ${target.version}`);
      }
      return;
    }
    if (!externalNames.has(name)) return;
    const resolved = lockEntry(name)?.version;
    if (!resolved || !satisfies(resolved, range)) {
      violations.push(`${where}: ${field} ${name} "${range}" does not admit lockfile ${resolved ?? 'missing'}`);
    }
  };

  const workspaceNames = new Set(manifests.map(({ pkg }) => pkg.name));
  const edges = [];
  for (const { dir, pkg } of manifests) {
    const locked = lock.packages[dir] ?? {};
    if (locked.version !== pkg.version) {
      violations.push(`${dir}: lockfile version ${locked.version ?? 'missing'} != manifest ${pkg.version}`);
    }
    for (const field of DEPENDENCY_FIELDS) {
      const expected = pkg[field] ?? {};
      const actual = locked[field] ?? {};
      for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        if (expected[key] !== actual[key]) {
          violations.push(`${dir}: lockfile ${field} ${key} is ${actual[key] ?? 'missing'}, manifest declares ${expected[key] ?? 'missing'}`);
        }
      }
    }
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, range] of Object.entries(pkg[field] || {})) edges.push({ where: dir, field, name, range });
    }
  }

  for (const [lockPath, entry] of Object.entries(lock.packages)) {
    const parsed = /^(?:(.*)\/)?node_modules\/(@[^/]+\/[^/]+)$/.exec(lockPath);
    if (!parsed) continue;
    const [, parent, name] = parsed;
    if (!parent && externalNames.has(name)) {
      for (const [peer, range] of Object.entries(entry.peerDependencies ?? {})) {
        edges.push({ where: `package-lock.json ${name}@${entry.version}`, field: 'peer', name: peer, range });
      }
    }
    if (parent && (workspaceNames.has(name) || externalNames.has(name))) {
      violations.push(`package-lock.json: nested stale package at ${lockPath}`);
    }
  }
  for (const edge of edges) checkEdge(edge.where, edge.field, edge.name, edge.range);

  for (const { dir, pkg } of manifests) {
    const link = lockEntry(pkg.name);
    if (!link?.link || link.resolved !== dir) {
      violations.push(`${dir}: node_modules/${pkg.name} is not a workspace link to ${dir}`);
    }
  }

  const native = lock.packages['node_modules/@lloyal-labs/lloyal.node'];
  const platforms = Object.entries(native?.optionalDependencies ?? {});
  if (platforms.length === 0) violations.push('package-lock.json: lloyal.node has no pinned platform packages');
  for (const [name, version] of platforms) {
    if (lock.packages[`node_modules/${name}`]?.version !== version) {
      violations.push(`package-lock.json: platform ${name}@${version} is not resolved`);
    }
  }
  return violations;
}
