import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findNode } from '../src/node-runtime';

describe('which Node runs the engine', () => {
  it('takes the shipped runtime first, then the environment, then one beside itself', () => {
    const mine = process.execPath;
    expect(findNode({ nodeExec: mine, execPath: '/nowhere/electron', env: { LLOYAL_ENGINE_NODE: mine } })).toBe(mine);
    expect(findNode({ execPath: '/nowhere/electron', env: { LLOYAL_ENGINE_NODE: mine } })).toBe(mine);
    // Nothing shipped, nothing named and no sibling: PATH is the last resort, and for a project run that is right.
    expect(findNode({ execPath: '/nowhere/electron', env: {} })).toBe('node');
  });

  it('prefers the runtime beside the executable over PATH', () => {
    const beside = join(dirname(process.execPath), 'node');
    if (!existsSync(beside)) return; // a Node install without a sibling `node` says nothing
    expect(findNode({ execPath: process.execPath, env: {} })).toBe(beside);
  });
});
