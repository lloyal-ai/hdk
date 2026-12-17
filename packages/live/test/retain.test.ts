/**
 * Keeping a stream's sound: when a stream is retained, each track is stored as a WAV when it closes and named on
 * `live:closed` and the stream's trace; when it is not, nothing is stored.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { sleep } from 'effection';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePcmWav, resolveAudio } from '../../media/src/audio';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { CapturingTrace, has, session } from './harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 };
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function store(): FileAttachmentStore {
  const folder = mkdtempSync(join(tmpdir(), 'live-retain-'));
  folders.push(folder);
  return new FileAttachmentStore(folder);
}

const closedEvent = (lines: string[]) =>
  JSON.parse(lines.find((line) => line.startsWith('{"type":"live:closed"'))!) as {
    retained: { track: string; participant: string; sampleRate: number; samples: number; root: Parameters<typeof resolveAudio>[1] }[];
  };

describe('keeping a stream', () => {
  it('stores each track when asked, names it on live:closed and stream:closed, and decodes to the samples that passed', async () => {
    const content = store();
    const trace = new CapturingTrace();
    const lines = await session({ speech: { hello: [2] }, attachments: content, trace, options: { retain: 'asked' } }, function* (s) {
      const stream = yield* s.open('open-1', true);
      const view = s.hand(stream);
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array([0.5, -0.5]) });
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', pauseAfterMs: 1 });
      yield* s.until(has('"spoken"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(trace.ofType('stream:opened')[0]).toMatchObject({ retained: true });
    const closed = closedEvent(lines);
    expect(closed.retained.map((r) => [r.track, r.participant, r.sampleRate, r.samples])).toEqual([
      ['user', 'user', 16_000, 2],
      ['agent', 'agent', 24_000, 26],
    ]);
    expect(trace.ofType('stream:closed')[0]?.retained).toEqual(closed.retained);
    const user = closed.retained.find((r) => r.track === 'user')!;
    const agent = closed.retained.find((r) => r.track === 'agent')!;
    const heardUser = decodePcmWav(resolveAudio(content, user.root).bytes).samples;
    expect(Array.from(heardUser)).toHaveLength(2);
    expect(heardUser[0]).toBeCloseTo(0.5, 3);
    expect(heardUser[1]).toBeCloseTo(-0.5, 3);
    const spoken = decodePcmWav(resolveAudio(content, agent.root).bytes).samples;
    expect(spoken).toHaveLength(26);
    expect(spoken[0]).toBeCloseTo(1, 3);
    expect(spoken[1]).toBeCloseTo(1, 3);
    expect(Array.from(spoken.slice(2))).toEqual(new Array(24).fill(0));
  });

  it('keeps every stream when the harness always keeps, and keeps none when it does not', async () => {
    const always = store();
    const kept = await session({ speech: { hello: [2] }, attachments: always, options: { retain: 'always' } }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array([0.25, 0.25]) });
      yield* sleep(5);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(closedEvent(kept).retained.map((r) => r.track)).toEqual(['user']);

    const never = store();
    const unkept = await session({ speech: { hello: [2] }, attachments: never, options: { retain: 'asked' } }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array([0.25, 0.25]) });
      yield* sleep(5);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    expect(closedEvent(unkept).retained).toEqual([]);
  });

  it('keeps a retained stream when the session ends without a close', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-retain-'));
    folders.push(folder);
    const content = new FileAttachmentStore(folder);
    await session({ attachments: content, options: { retain: 'always' } }, function* (s) {
      const stream = yield* s.open();
      const view = s.hand(stream);
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array([0.25, 0.25]) });
      yield* sleep(5);
    });
    // The FileAttachmentStore lays blobs under blobs/sha256; a session-ended stream still writes its track.
    expect(readdirSync(join(folder, 'blobs', 'sha256')).length).toBeGreaterThan(0);
  });
});
