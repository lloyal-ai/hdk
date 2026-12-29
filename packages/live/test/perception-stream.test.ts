import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep, suspend } from 'effection';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import type { FrameObservation } from '../src/hot-window';
import type { LiveJoinContext } from '../src/stream';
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
      options: { perception: { onObservation: (observation) => { observations.push(observation); } } },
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

  it('isolates the join observation channel from observer mutation', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: {
          onObservation: (observation) => {
            observation.endMs = -1;
            (observation.timesMs as number[])[0] = -1;
            (observation.roots as unknown[])[0] = { ...observation.roots[0]!, digest: `sha256:${'f'.repeat(64)}` };
          },
        },
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      yield* sleep(5);
      const next = yield* joined!.observations!.next();
      expect(next.done).toBe(false);
      if (!next.done) {
        expect(next.value.endMs).toBeGreaterThanOrEqual(0);
        expect(next.value.timesMs[0]).toBeGreaterThanOrEqual(0);
        expect(next.value.roots[0]!.digest).toBe(image.digest);
      }
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
  });

  it('does not replace a newer pending observation with a delayed older frame', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: {},
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [2000], detail });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [1000], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      yield* sleep(5);
      const next = yield* joined!.observations!.next();
      expect(next.done).toBe(false);
      if (!next.done) expect(next.value.id).toBe('obs-1');
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
  });

  it('routes async observation handoff rejections to onHandoffError', async () => {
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
          onObservation: async () => {
            calls += 1;
            throw new Error('async index failed');
          },
          onHandoffError: (error) => { errors.push(error); },
        },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      for (let i = 0; i < 200 && errors.length === 0; i++) yield* sleep(1);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(calls).toBe(1);
    expect(errors).toHaveLength(1);
  });

  it('delivers change triggers latest-only through the join surface', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: { triggerPolicy: { cooldownMs: 0 } },
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [1000], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      expect(joined?.triggers).toBeDefined();
      yield* sleep(5);
      const next = yield* joined!.triggers!.next();
      expect(next.done).toBe(false);
      if (!next.done) expect(next.value.trigger).toMatchObject({ track: 'camera', observationId: 'obs-2' });
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
      expect((yield* joined!.triggers!.next()).done).toBe(true);
    });
  });

  it('closes the trigger subscription and cancels pending debounce when the stream closes', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: { triggerPolicy: { debounceMs: 50, cooldownMs: 0 } },
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
      yield* sleep(60);
      expect((yield* joined!.triggers!.next()).done).toBe(true);
    });
  });

  it('drops unread requests from an ended track generation across restarts', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: { triggerPolicy: { cooldownMs: 0 } },
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      view.say({ type: 'end', track: 'camera' });
      view.say({ type: 'track', track: 'camera-2', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' });
      view.say({ type: 'frames', track: 'camera-2', roots: [image], times: [1000], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      yield* sleep(5);
      const next = yield* joined!.triggers!.next();
      expect(next.done).toBe(false);
      if (!next.done) expect(next.value.trigger).toMatchObject({ track: 'camera-2' });
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
  });

  it('delivers observations latest-only per track through the join surface', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: {},
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [1000], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      expect(joined?.observations).toBeDefined();
      yield* sleep(5);
      const next = yield* joined!.observations!.next();
      expect(next.done).toBe(false);
      if (!next.done) expect(next.value).toMatchObject({ id: 'obs-2', track: 'camera' });
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
      expect((yield* joined!.observations!.next()).done).toBe(true);
    });
  });

  it('drops unread observations from an ended track generation across restarts', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: {},
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      view.say({ type: 'end', track: 'camera' });
      view.say({ type: 'track', track: 'camera-2', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' });
      view.say({ type: 'frames', track: 'camera-2', roots: [image], times: [1000], detail });
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      yield* sleep(5);
      const next = yield* joined!.observations!.next();
      expect(next.done).toBe(false);
      if (!next.done) expect(next.value).toMatchObject({ id: 'obs-2', track: 'camera-2' });
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
  });

  it('closes the observation subscription when the stream closes', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-perception-stream-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    let joined: LiveJoinContext | undefined;
    await session({
      speech: false,
      vision: SIGHT,
      attachments: store,
      options: {
        perception: {},
        *join(_stream, context) { joined = context; yield* suspend(); },
      },
    }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(CAMERA);
      for (let i = 0; i < 200 && !joined; i++) yield* sleep(1);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
      expect((yield* joined!.observations!.next()).done).toBe(true);
    });
  });
});
