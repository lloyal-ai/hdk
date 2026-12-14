import { describe, it, expect } from 'vitest';
import { byName } from '../src/reference';

describe('byName', () => {
  it('finds what a name passed back answers to, whatever its case and the spaces around it', () => {
    const items = [{ id: 'a1b2c3d4e5f6', title: 'A Paper' }, { id: '0f0f0f0f0f0f', title: 'Another' }];
    expect(byName(items, '  A1B2C3D4E5F6 ', (item) => [item.id])?.title).toBe('A Paper');
    expect(byName(items, 'a paper', (item) => [item.id, item.title])?.id).toBe('a1b2c3d4e5f6');
    expect(byName(items, 'nothing', (item) => [item.id])).toBeUndefined();
  });

  it('reads the names it finds by as it reads the name asked for, so a title with spaces around it is found as it was shown', () => {
    const items = [{ id: 'a1b2c3d4e5f6', title: '  A Paper  ' }];
    expect(byName(items, 'A Paper', (item) => [item.id, item.title])?.id).toBe('a1b2c3d4e5f6');
    expect(byName(items, '  A Paper  ', (item) => [item.id, item.title])?.id).toBe('a1b2c3d4e5f6');
  });

  it('finds by any item\'s first name before any item\'s second, so an earlier title never shadows a later id', () => {
    const items = [{ id: 'a1b2c3d4e5f6', title: '0f0f0f0f0f0f' }, { id: '0f0f0f0f0f0f', title: 'Another' }];
    expect(byName(items, '0f0f0f0f0f0f', (item) => [item.id, item.title])?.title).toBe('Another');
  });
});
