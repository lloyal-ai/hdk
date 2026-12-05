import { describe, it, expect } from 'vitest';
import { byName } from '../src/reference';

describe('byName', () => {
  it('finds what a name passed back answers to, whatever its case and the spaces around it', () => {
    const items = [{ id: 'a1b2c3d4e5f6', title: 'A Paper' }, { id: '0f0f0f0f0f0f', title: 'Another' }];
    expect(byName(items, '  A1B2C3D4E5F6 ', (item) => [item.id])?.title).toBe('A Paper');
    expect(byName(items, 'a paper', (item) => [item.id, item.title])?.id).toBe('a1b2c3d4e5f6');
    expect(byName(items, 'nothing', (item) => [item.id])).toBeUndefined();
  });
});
