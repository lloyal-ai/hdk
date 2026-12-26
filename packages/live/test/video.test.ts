/**
 * Video on a live stream: video tracks beside audio listeners, frames recorded as facts, admission of every
 * frame root, and video tracks left out of WAV retention.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { each, sleep } from 'effection';
import type { Operation } from 'effection';
import { asAttachment } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import type { LiveCommandsOptions } from '../src/commands';
import type { LiveFact, LiveStream } from '../src/stream';
import { has, listeningTranscriber, session } from './harness';
import type { Session } from './harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;
const CAMERA = { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' } as const;
const SCREEN = { type: 'track', track: 'screen', participant: 'user', sampleRate: 1000, kind: 'video', source: 'screen' } as const;
const SIGHT = { artifact: '/models/vision/projector.gguf' };
const LOST = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'e'.repeat(64)}`, size: 256 })!;

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** A 1x1 PNG header: enough for media's imageSize to read one size without a decoder. */
const png = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);

/** A content store holding two images and a document: roots a view may hand over as frames, and one it may not. */
function storeHolding(): { store: FileAttachmentStore; image: Attachment; detail: Attachment; document: Attachment } {
  const folder = mkdtempSync(join(tmpdir(), 'live-video-'));
  folders.push(folder);
  const store = new FileAttachmentStore(folder);
  const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
  const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
  const document = store.putAttachment({ representations: [store.putBlob(new TextEncoder().encode('page one'), 'text/plain')] });
  return { store, image, detail, document };
}

/** A harness that records every fact the stream produces, for tests about frames, which the view is never sent. */
function recording() {
  const facts: LiveFact[] = [];
  return {
    facts,
    options: { join: (function* (stream) {
      for (const fact of yield* each(stream.facts)) {
        facts.push(fact);
        yield* each.next();
      }
    }) as NonNullable<LiveCommandsOptions['join']> },
  };
}

/** Wait until the record has what the test is about, without depending on an engine event the view never sees. */
function* untilFacts(facts: readonly LiveFact[], seen: (facts: readonly LiveFact[]) => boolean): Operation<void> {
  for (let turns = 0; turns < 200; turns += 1) {
    if (seen(facts)) return;
    yield* sleep(1);
  }
  throw new Error(`facts never matched; saw ${JSON.stringify(facts)}`);
}

describe('what a harness says it can see', () => {
  const describe = (s: Session): Operation<void> => s.group.handlers['live:describe']!({ type: 'live:describe' }) as Operation<void>;

  it('advertises vision from the bound service, and serves a stream with vision alone', async () => {
    expect(await session({ speech: false, vision: SIGHT }, describe)).toEqual([
      '{"type":"live:capabilities","capabilities":{"enabled":true,"retain":false,"vision":true}}',
    ]);
  });

  it('advertises OCR beside vision from the bound service', async () => {
    const ocr = { *read() { throw new Error('not read'); } };
    expect(await session({ speech: false, vision: SIGHT, ocr }, describe)).toEqual([
      '{"type":"live:capabilities","capabilities":{"enabled":true,"retain":false,"vision":true}}',
    ]);
    expect(await session({ speech: false, vision: SIGHT, ocr, options: { ocrDetail: true } }, describe)).toEqual([
      '{"type":"live:capabilities","capabilities":{"enabled":true,"retain":false,"vision":true,"ocr":true}}',
    ]);
  });

  it('does not advertise OCR without vision, even when speech serves and the consumer opts into detail', async () => {
    const ocr = { *read() { throw new Error('not read'); } };
    const [line] = await session({ ocr, options: { ocrDetail: true } }, describe);
    const { capabilities } = JSON.parse(line!) as { capabilities: { enabled: boolean; vision?: boolean; ocr?: boolean } };
    expect(capabilities.enabled).toBe(true);
    expect(capabilities.vision).toBeUndefined();
    expect(capabilities.ocr).toBeUndefined();
  });

  it('does not advertise vision when the service is unbound', async () => {
    expect(await session({ speech: false }, describe)).toEqual(['{"type":"live:capabilities","capabilities":{"enabled":false}}']);
  });
});

describe('video tracks and frames on a stream', () => {
  it('accepts camera and screen video tracks beside audio listeners without rate checks, and records them', async () => {
    const { store } = storeHolding();
    const record = recording();
    await session({ speech: false, vision: SIGHT, transcription: listeningTranscriber([]), attachments: store, options: record.options }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      view.say(CAMERA);
      view.say(SCREEN);
      view.say(CAMERA);
      yield* untilFacts(record.facts, (facts) => facts.filter((fact) => fact.type === 'track').length === 3);
    });
    expect(record.facts.filter((fact) => fact.type === 'track')).toEqual([
      USER,
      CAMERA,
      SCREEN,
    ]);
    expect(record.facts.some((fact) => fact.type === 'frames')).toBe(false);
  });

  it('keeps a video track name the view\'s, so nothing is spoken on it', async () => {
    const { store } = storeHolding();
    const lines = await session({ vision: SIGHT, attachments: store }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(CAMERA);
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello', participant: 'camera' });
      yield* s.until(has('"error"'));
    });
    expect(lines).toContain('{"type":"error","requestId":"say-1","message":"\\"camera\\" is a track of the view\'s, and nothing is spoken on it."}');
    expect(lines.some((line) => line.includes('engine starts'))).toBe(false);
  });

  it('records frames as a fact, never heard or sent to the view, for groups of one and two', async () => {
    const { store, image, detail } = storeHolding();
    const record = recording();
    const lines = await session({ speech: false, vision: SIGHT, attachments: store, options: record.options }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image, image], times: [0, 1000], detail, changedPixels: 73 });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [2000], detail });
      yield* untilFacts(record.facts, (facts) => facts.filter((fact) => fact.type === 'frames').length === 2);
    });
    expect(record.facts.filter((fact) => fact.type === 'frames')).toEqual([
      { type: 'frames', track: 'camera', roots: [image, image], times: [0, 1000], detail, changedPixels: 73 },
      { type: 'frames', track: 'camera', roots: [image], times: [2000], detail },
    ]);
    expect(record.facts.some((fact) => fact.type === 'heard')).toBe(false);
    expect(lines.some((line) => line.includes('"type":"frames"'))).toBe(false);
  });

  it('ignores frames for unknown, non-video and ended tracks, and ignores audio and writes on a video track', async () => {
    const { store, image, detail } = storeHolding();
    const record = recording();
    const lines = await session({ speech: false, vision: SIGHT, attachments: store, options: record.options }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'frames', track: 'nobody', roots: [image], times: [0], detail });
      view.say(USER);
      view.say({ type: 'frames', track: 'user', roots: [image], times: [0], detail });
      view.say(CAMERA);
      view.say({ type: 'write', track: 'camera', text: 'not typed on video' });
      view.say({ type: 'audio', track: 'camera', startSample: 0, pcm: new Float32Array(4) });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      yield* untilFacts(record.facts, (facts) => facts.filter((fact) => fact.type === 'frames').length === 1);
      view.say({ type: 'end', track: 'camera' });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [1000], detail });
      view.say({ type: 'end', track: 'camera' });
      view.say({ type: 'write', track: 'camera', text: 'after end' });
      yield* s.until(has('{"type":"end","track":"camera"}'));
      yield* sleep(5);
    });
    expect(record.facts.filter((fact) => fact.type === 'frames')).toHaveLength(1);
    expect(record.facts.filter((fact) => fact.type === 'end')).toEqual([{ type: 'end', track: 'camera' }]);
    expect(record.facts.some((fact) => fact.type === 'heard')).toBe(false);
    expect(lines.filter((line) => line === '{"type":"end","track":"camera"}')).toHaveLength(1);
  });

  it('drops frames with a missing, unreadable or non-visual root, and records a later valid group', async () => {
    const { store, image, detail, document } = storeHolding();
    const record = recording();
    await session({ speech: false, vision: SIGHT, attachments: store, options: record.options }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [LOST], times: [0], detail });
      view.say({ type: 'frames', track: 'camera', roots: [document], times: [0], detail });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail: document });
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      yield* untilFacts(record.facts, (facts) => facts.some((fact) => fact.type === 'frames'));
      yield* sleep(5);
    });
    expect(record.facts.filter((fact) => fact.type === 'frames')).toEqual([
      { type: 'frames', track: 'camera', roots: [image], times: [0], detail },
    ]);
  });

  it('keeps only audio tracks in WAV retention when a video track also streamed', async () => {
    const { store, image, detail } = storeHolding();
    const lines = await session({ speech: false, vision: SIGHT, attachments: store, options: { retain: 'asked' } }, function* (s) {
      const stream = yield* s.open('open-1', true);
      const view = s.hand(stream);
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: new Float32Array([0.5, -0.5]) });
      view.say(CAMERA);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      yield* sleep(5);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream });
      yield* s.until(has('"live:closed"'));
    });
    const closed = JSON.parse(lines.find((line) => line.startsWith('{"type":"live:closed"'))!) as {
      retained: { track: string; participant: string; sampleRate: number; samples: number }[];
    };
    expect(closed.retained.map((track) => track.track)).toEqual(['user']);
  });

  it('returns copies of active video and stream track records so callers cannot mutate stream state', async () => {
    const { store } = storeHolding();
    let streamRef: LiveStream | undefined;
    await session({
      speech: false, vision: SIGHT, attachments: store,
      options: { *join(stream) {
        streamRef = stream;
        for (const _fact of yield* each(stream.facts)) yield* each.next();
      } },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(CAMERA);
      for (let i = 0; i < 100 && !streamRef?.videoTracks().some((track) => track.track === 'camera'); i++) yield* sleep(1);
      const returned = streamRef!.videoTracks()[0]!;
      (returned as { source: string }).source = 'screen';
      (returned as { track: string }).track = 'mutated';
      expect(streamRef!.videoTracks().map((track) => [track.track, track.source])).toEqual([['camera', 'camera']]);
      const fromTracks = streamRef!.tracks.get('camera')!;
      (fromTracks as { source: string }).source = 'screen';
      expect(streamRef!.tracks.get('camera')?.source).toBe('camera');
    });
  });

  it('exposes active videoTracks derived from stream track state beside the harness record', async () => {
    const { store, image, detail } = storeHolding();
    const harnessFacts: LiveFact[] = [];
    let streamRef: LiveStream | undefined;
    await session({
      speech: false, vision: SIGHT, attachments: store,
      options: { *join(stream) {
        streamRef = stream;
        for (const fact of yield* each(stream.facts)) {
          harnessFacts.push(fact);
          yield* each.next();
        }
      } },
    }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(CAMERA);
      for (let i = 0; i < 100 && !streamRef?.videoTracks().some((track) => track.track === 'camera'); i++) yield* sleep(1);
      expect(streamRef?.videoTracks().map((track) => track.track)).toEqual(['camera']);
      view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
      for (let i = 0; i < 100 && !harnessFacts.some((fact) => fact.type === 'frames'); i++) yield* sleep(1);
      view.say({ type: 'end', track: 'camera' });
      for (let i = 0; i < 100 && !harnessFacts.some((fact) => fact.type === 'end'); i++) yield* sleep(1);
      expect(streamRef?.videoTracks()).toHaveLength(0);
    });
    expect(harnessFacts.map((fact) => fact.type)).toEqual(['track', 'frames', 'end']);
  });
});
