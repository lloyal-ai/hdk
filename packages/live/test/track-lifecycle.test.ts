import { describe, expect, it } from 'vitest';
import { createTrackLifecycle } from '../src/track-lifecycle';

describe('createTrackLifecycle', () => {
  it('records ended generations and notifies subscribers once', () => {
    const lifecycle = createTrackLifecycle();
    const ended: string[] = [];
    lifecycle.onEnd((track) => ended.push(track));
    expect(lifecycle.ended('camera')).toBe(false);
    lifecycle.end('camera');
    lifecycle.end('camera');
    expect(lifecycle.ended('camera')).toBe(true);
    expect(ended).toEqual(['camera']);
  });
});
