import { describe, expect, it } from 'vitest';
import { createWatermark } from '../src/watermark';

describe('createWatermark', () => {
  it('forgets a key and recomputes the global mark', () => {
    const w = createWatermark();
    w.advance('camera', 100);
    w.advance('screen', 200);
    w.forget('screen');
    expect(w.get('screen')).toBe(-Infinity);
    expect(w.get()).toBe(100);
    w.advance('screen', 300);
    expect(w.get('screen')).toBe(300);
    expect(w.get()).toBe(300);
  });
});
