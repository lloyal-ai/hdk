import { describe, it, expect } from 'vitest';
import { pack, unpack } from '../src/wire';

describe('the wire', () => {
  it('carries bytes through JSON, at any depth, and lands them as bytes again', () => {
    const frame = {
      t: 'ingest',
      id: 1,
      bytes: Uint8Array.from([1, 2, 3, 4]),
      nested: { list: [Uint8Array.from([255])] },
      text: 'plain',
    };
    const onTheWire = JSON.parse(JSON.stringify(pack(frame)));
    const back = unpack(onTheWire) as typeof frame;

    expect(back.bytes).toBeInstanceOf(Uint8Array);
    expect([...back.bytes]).toEqual([1, 2, 3, 4]);
    expect([...back.nested.list[0]]).toEqual([255]);
    expect(back.text).toBe('plain');
  });

  it('leaves a frame without bytes exactly as it was', () => {
    const frame = { t: 'command', payload: { type: 'x', n: [1, 2] } };
    expect(unpack(JSON.parse(JSON.stringify(pack(frame))))).toEqual(frame);
  });
});
