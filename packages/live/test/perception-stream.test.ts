import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep } from 'effection';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import type { FrameObservation } from '../src/hot-window';
import { has, session } from './harness';

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const png = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
const CAMERA = { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' } as const;
const SIGHT = { artifact: '/models/vision/projector.gguf' };

describe('stream perception wiring', () => {
  it('keeps the stream open and reports errors when a perception handoff callback throws', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let calls = 0;
    const errors: unknown[] = [];
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: {
          onObservation: () => {
            calls += 1;
            if (calls === 1) throw new Error('index failed');
          },
          onHandoffError: (error) => { errors.push(error); },
        },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      for (let i = 0; i < 200 && calls < 1; i++) yield* sleep(1);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [1], detail });
      for (let i = 0; i < 200 && calls < 2; i++) yield* sleep(1);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(calls).toBe(2);
    expect(errors).toHaveLength(1);
  });

  it('creates an observer for callback-only perception without a join handler', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const observations: FrameObservation[] = [];
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: { perception: { onObservation: (observation) => observations.push(observation) } },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      for (let i = 0; i < 200 && observations.length === 0; i++) yield* sleep(1);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ track: 'camera', source: 'camera' });
  });
});
