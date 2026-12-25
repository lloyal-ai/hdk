/**
 * A stream as the harness holds it: handed over when it opens, for as long as it is open, with its record to
 * read, its tracks, a way to speak on it and a way to end it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { all, each, ensure, sleep, spawn, suspend, withResolvers } from 'effection';
import { asAttachment, composeVideo } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore, createContentIngress } from '@lloyal-labs/media/node';
import type { Speech } from '@lloyal-labs/rig';
import type { LiveFact, LiveStream } from '../src/stream';
import { factLine, has, listeningTranscriber, quiet, session, shown, spoken } from './harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 };
const CAMERA = { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' } as const;
const times = (n: number, piece: () => Float32Array): Float32Array[] => Array.from({ length: n }, piece);

/** Each test's content store is a folder of its own, removed after it. */
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** A content store holding an image and a document: their roots, and the file the image's bytes are kept in. */
function storeHolding(): { store: FileAttachmentStore; root: Attachment; document: Attachment; pixels: string } {
  const folder = mkdtempSync(join(tmpdir(), 'live-store-'));
  folders.push(folder);
  const store = new FileAttachmentStore(folder);
  const image = store.putBlob(new Uint8Array([1, 2, 3]), 'image/png');
  return {
    store,
    root: store.putAttachment({ representations: [image] }),
    document: store.putAttachment({ representations: [store.putBlob(new TextEncoder().encode('page one'), 'text/plain')] }),
    pixels: join(folder, 'blobs', 'sha256', image.digest.slice('sha256:'.length)),
  };
}

/** A root no store committed, read as a view's root is. */
const LOST = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'c'.repeat(64)}`, size: 312 })!;

/** The trunk's sight, as a harness that can see has it bound. */
const SIGHT = { artifact: '/models/vision/projector.gguf' };

/** What is heard, without the id each hearing is given, when the view announces its track and types each of
 *  `writes` on it, on a harness holding `attachments` that sees where `vision` is bound. */
async function heardWhenTyped(
  setup: Pick<Parameters<typeof session>[0], 'attachments' | 'vision'>,
  writes: readonly { text: string; attachments?: readonly Attachment[] }[],
): Promise<Omit<Extract<LiveFact, { type: 'heard' }>, 'id'>[]> {
  const record: LiveFact[] = [];
  await session({ ...setup, transcription: listeningTranscriber([]), options: { *join(stream) {
    for (const fact of yield* each(stream.facts)) {
      record.push(fact);
      yield* each.next();
    }
  } } }, function* (s) {
    const view = s.hand(yield* s.open());
    view.say(USER);
    for (const write of writes) view.say({ type: 'write', track: 'user', ...write });
    yield* s.until(() => record.filter((fact) => fact.type === 'heard').length === writes.length);
  });
  return record.flatMap((fact) => (fact.type === 'heard' ? [(({ id: _id, ...heard }) => heard)(fact)] : []));
}

describe('a stream, as the harness holds it', () => {
  it('is handed over once for each stream that opens, by its address, and let go when the stream closes', async () => {
    const seen: string[] = [];
    await session({ options: { *join(stream) {
      seen.push(`joined ${stream.address} retained=${stream.retained}`);
      yield* ensure(() => { seen.push(`left ${stream.address}`); });
      yield* suspend();
    } } }, function* (s) {
      const first = yield* s.open('open-1');
      const second = yield* s.open('open-2');
      s.hand(first);
      s.hand(second);
      yield* s.until(() => seen.length === 2);
      expect(seen).toEqual([`joined ${first} retained=false`, `joined ${second} retained=false`]);
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream: first });
      yield* s.until(has('"live:closed"'));
      expect(seen).toEqual([`joined ${first} retained=false`, `joined ${second} retained=false`, `left ${first}`]);
    });
    expect(seen).toHaveLength(4);
  });

  it('keeps two streams apart while both are in use: each has its own track, its own count and its own record', async () => {
    const records = new Map<string, string[]>();
    const lines = await session({ speech: { one: [2], two: [4] }, options: { *join(stream) {
      const record: string[] = [];
      records.set(stream.address, record);
      for (const fact of yield* each(stream.facts)) {
        record.push(factLine(fact));
        yield* each.next();
      }
    } } }, function* (s) {
      const first = yield* s.open('open-1');
      const second = yield* s.open('open-2');
      const [a, b] = [s.hand(first), s.hand(second)];
      a.say({ type: 'speak', requestId: 'say-a', text: 'one' });
      b.say({ type: 'speak', requestId: 'say-b', text: 'two' });
      yield* s.until((shown) => shown.filter((line) => line.includes('"spoken"')).length === 2);
      expect(records.get(first)).toEqual(['track agent', 'spoken 2']);
      expect(records.get(second)).toEqual(['track agent', 'spoken 4']);
    });
    expect(lines.filter((line) => line.startsWith('audio')).sort()).toEqual(['audio agent 0+2', 'audio agent 0+4']);
  });

  it('gives the harness the stream\'s record as it happens: each track as it joins, what was spoken and what was heard', async () => {
    const record: LiveFact[] = [];
    await session({ speech: { hello: [3] }, transcription: listeningTranscriber([]), options: { *join(stream) {
      for (const fact of yield* each(stream.facts)) {
        record.push(fact);
        yield* each.next();
      }
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello' });
      yield* s.until(has('"spoken"'));
      view.say(USER);
      let at = 0;
      for (const pcm of [...times(2, quiet), ...times(5, spoken), ...times(7, quiet)]) {
        view.say({ type: 'audio', track: 'user', startSample: at, pcm });
        at += pcm.length;
        yield* sleep(1);
      }
      yield* s.until(() => record.some((fact) => fact.type === 'heard'));
    });
    expect(record).toEqual([
      { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 },
      { type: 'spoken', requestId: 'say-1', track: 'agent', startSample: 0, endSample: 3, text: 'hello' },
      { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 },
      { type: 'hearing', id: 'user-1', track: 'user', startSample: 3200, endSample: 9600, text: 'words 3200..9600', language: 'en' },
      { type: 'heard', id: 'user-1', track: 'user', startSample: 3200, endSample: 11200, text: 'words 3200..11200', language: 'en' },
    ]);
  });

  it('holds the record for a harness that takes its time, and holds up nothing while it does', async () => {
    const record: string[] = [];
    const ready = withResolvers<void>();
    const reads: unknown[] = [];
    await session({ transcription: listeningTranscriber(reads), options: { *join(stream) {
      yield* ready.operation;
      for (const fact of yield* each(stream.facts)) {
        record.push(factLine(fact));
        yield* each.next();
      }
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      let at = 0;
      for (const pcm of [...times(2, quiet), ...times(9, spoken), ...times(8, quiet)]) {
        view.say({ type: 'audio', track: 'user', startSample: at, pcm });
        at += pcm.length;
        yield* sleep(1);
      }
      // The view has been told everything and the harness has read nothing yet.
      yield* s.until(has('"heard"'));
      expect(reads).toEqual(['listening', 'reads 3200..9600', 'reads 3200..16000', 'reads 3200..17600']);
      expect(record).toEqual([]);
      ready.resolve();
      yield* s.until(() => record.length === 4);
    });
    expect(record).toEqual(['track user', 'hearing 9600', 'hearing 16000', 'heard 17600']);
  });

  it('lets the harness speak on the agent\'s track, and answers where on the track it was said', async () => {
    let said: unknown;
    const lines = await session({ speech: { 'One minute while I check.': [2, 2] }, options: { *join(stream) {
      said = yield* stream.speak('One minute while I check.', { pauseAfterMs: 1 });
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(() => said !== undefined);
    });
    expect(said).toMatchObject({ type: 'spoken', track: 'agent', startSample: 0, endSample: 28, text: 'One minute while I check.' });
    expect(lines.filter((line) => line.startsWith('audio'))).toEqual(['audio agent 0+2', 'audio agent 2+2', 'audio agent 4+24']);
    expect(lines.some((line) => line.includes('"spoken"'))).toBe(true);
  });

  it('speaks as each participant it names on a track of its own, two at once, each counting from its first sample', async () => {
    const said: unknown[] = [];
    const lines = await session({ speech: { one: [2, 2], two: [3] }, options: { *join(stream) {
      said.push(...yield* all([stream.speak('one'), stream.speak('two', { participant: 'guide' })]));
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(() => said.length === 2);
    });
    expect(said).toMatchObject([
      { type: 'spoken', track: 'agent', startSample: 0, endSample: 4, text: 'one' },
      { type: 'spoken', track: 'guide', startSample: 0, endSample: 3, text: 'two' },
    ]);
    // The second participant's track is announced before its first samples, and neither waits for the other.
    const announced = lines.indexOf('{"type":"track","track":"guide","participant":"guide","sampleRate":24000}');
    expect(announced).toBeGreaterThan(-1);
    expect(announced).toBeLessThan(lines.indexOf('audio guide 0+3'));
    expect(lines.indexOf('engine starts "two"')).toBeLessThan(lines.indexOf('engine lets go of "one"'));
  });

  it('stops one participant\'s utterance and lets the other\'s go on', async () => {
    let said: unknown;
    const stopped = withResolvers<void>();
    const lines = await session({ speech: { long: 'endless', other: [1, 1, 1] }, options: { *join(stream) {
      const speaking = yield* spawn(() => stream.speak('long'));
      const other = yield* spawn(() => stream.speak('other', { participant: 'guide' }));
      yield* stopped.operation;
      yield* speaking.halt();
      said = yield* other;
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(has('audio agent 0+1'));
      stopped.resolve();
      yield* s.until(() => said !== undefined);
    });
    expect(lines.some((line) => line.includes('"cancelled"'))).toBe(true);
    expect(said).toMatchObject({ type: 'spoken', track: 'guide', startSample: 0, endSample: 3, text: 'other' });
  });

  it('speaks in the voice the harness gives an utterance', async () => {
    const voice = { digest: 'sha256:guide', mediaType: 'audio/wav', size: 4 } as unknown as NonNullable<Parameters<Speech['speak']>[1]>;
    let done = false;
    const lines = await session({ speech: { hello: [1] }, options: { *join(stream) {
      yield* stream.speak('hello', { participant: 'guide', voice });
      done = true;
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(() => done);
    });
    expect(lines).toContain('engine starts "hello" in sha256:guide');
  });

  it('refuses to speak on a track of the view\'s', async () => {
    let refused = '';
    await session({ transcription: listeningTranscriber([]), options: { *join(stream) {
      while (!stream.tracks.has('user')) yield* sleep(1);
      try { yield* stream.speak('hello', { participant: 'user' }); } catch (error) { refused = (error as Error).message; }
    } } }, function* (s) {
      s.hand(yield* s.open()).say(USER);
      yield* s.until(() => refused !== '');
    });
    expect(refused).toBe('"user" is a track of the view\'s, and nothing is spoken on it.');
  });

  it('stops what the harness was saying when the harness stops saying it, once the engine has let go', async () => {
    let timeline: unknown[] = [];
    const stopped = withResolvers<void>();
    await session({ speech: { long: 'endless', next: [1] }, options: { *join(stream) {
      const speaking = yield* spawn(() => stream.speak('long'));
      yield* stopped.operation;
      yield* speaking.halt();
      yield* stream.speak('next');
    } } }, function* (s) {
      timeline = s.timeline;
      s.hand(yield* s.open());
      yield* s.until(has('audio agent 0+1'));
      stopped.resolve();
      yield* s.until(has('"spoken"'));
    });
    const lines = shown(timeline);
    const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));
    expect(at('engine lets go of "long"')).toBeGreaterThan(-1);
    expect(at('"cancelled"')).toBeGreaterThan(at('engine lets go of "long"'));
    expect(at('engine starts "next"')).toBeGreaterThan(at('"cancelled"'));
  });

  it('hushes a participant: what it was saying is stopped, and once nothing more of it will be sent the view drops what it has not sounded', async () => {
    let hushed = false;
    const started = withResolvers<void>();
    const lines = await session({ speech: { long: 'endless', queued: [5] }, options: { *join(stream) {
      yield* spawn(() => stream.speak('long'));
      yield* spawn(() => stream.speak('queued'));
      yield* started.operation;
      yield* stream.hush();
      hushed = true;
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(has('audio agent 0+1'));
      started.resolve();
      yield* s.until(() => hushed);
    });
    const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));
    expect(at('engine lets go of "long"')).toBeGreaterThan(-1);
    expect(lines.some((line) => line.includes('engine starts "queued"'))).toBe(false);
    expect(lines.filter((line) => line.includes('"cancelled"'))).toHaveLength(2);
    // Said once both have ended, so no sound of either follows it.
    expect(at('{"type":"hushed","track":"agent"}')).toBeGreaterThan(at('engine lets go of "long"'));
    expect(lines.slice(at('"hushed"') + 1).some((line) => line.startsWith('audio'))).toBe(false);
  });

  it('hushes a participant that has finished speaking too, since the view may still have its sound to play, and one that never spoke not at all', async () => {
    const record: string[] = [];
    let done = false;
    const lines = await session({ speech: { hello: [2] }, options: { *join(stream) {
      yield* spawn(function* () { for (const fact of yield* each(stream.facts)) { record.push(factLine(fact)); yield* each.next(); } });
      yield* stream.speak('hello');
      yield* stream.hush();
      yield* stream.hush('guide');
      done = true;
      // Still holding the stream, so its reading of the record goes on.
      yield* suspend();
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(() => done && record.includes('hushed agent'));
    });
    expect(lines.filter((line) => line.includes('"hushed"'))).toEqual(['{"type":"hushed","track":"agent"}']);
    expect(record).toContain('hushed agent');
  });

  it('puts how far the view has played a track of the app\'s on the record, and nothing of a track that is not the app\'s', async () => {
    const record: string[] = [];
    await session({ speech: { hello: [4] }, transcription: listeningTranscriber([]), options: { *join(stream) {
      for (const fact of yield* each(stream.facts)) {
        record.push(factLine(fact));
        yield* each.next();
      }
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say({ type: 'speak', requestId: 'say-1', text: 'hello' });
      yield* s.until(has('"spoken"'));
      view.say(USER);
      view.say({ type: 'played', track: 'agent', sample: 3 });
      view.say({ type: 'played', track: 'user', sample: 3 });
      view.say({ type: 'played', track: 'guide', sample: 3 });
      view.say({ type: 'played', track: 'agent', sample: 4 });
      yield* s.until(() => record.includes('played agent 4'));
    });
    expect(record).toEqual(['track agent', 'spoken 4', 'track user', 'played agent 3', 'played agent 4']);
  });

  it('hears what the view types on its own track as if it were said there, where the track has got to, with what was handed over', async () => {
    const record: LiveFact[] = [];
    const { store, root } = storeHolding();
    const lines = await session({ attachments: store, vision: SIGHT, transcription: listeningTranscriber([]), options: { *join(stream) {
      for (const fact of yield* each(stream.facts)) {
        record.push(fact);
        yield* each.next();
      }
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      view.say({ type: 'audio', track: 'user', startSample: 0, pcm: quiet() });
      view.say({ type: 'write', track: 'user', text: 'take a look at this', attachments: [root] });
      // Typed on a track the view does not send: nobody's word.
      view.say({ type: 'write', track: 'agent', text: 'not the view\'s' });
      view.say({ type: 'write', track: 'user', text: 'just words' });
      yield* s.until(() => record.filter((fact) => fact.type === 'heard').length === 2);
    });
    const heard = record.filter((fact): fact is Extract<LiveFact, { type: 'heard' }> => fact.type === 'heard');
    expect(heard.map(({ id: _id, ...fact }) => fact)).toEqual([
      { type: 'heard', track: 'user', startSample: 1600, endSample: 1600, text: 'take a look at this', attachments: [root] },
      { type: 'heard', track: 'user', startSample: 1600, endSample: 1600, text: 'just words' },
    ]);
    // Said to the view as it went on the record, as anything heard is.
    expect(lines.filter((line) => line.includes('"type":"heard"'))).toHaveLength(2);
  });

  it('hears with typed words only the roots the host admits, and names the ones it does not', async () => {
    const { store, root } = storeHolding();
    expect(await heardWhenTyped({ attachments: store, vision: SIGHT }, [
      { text: 'these two', attachments: [root, LOST] },
      // Nothing handed over is admitted: what was typed is still heard, and says so.
      { text: '', attachments: [LOST] },
    ])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'these two', attachments: [root], refused: [LOST] },
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: '', refused: [LOST] },
    ]);
  });

  it('refuses a root handed over with typed words whose bytes in the content store no longer hash to their digest', async () => {
    const { store, root, pixels } = storeHolding();
    writeFileSync(pixels, new Uint8Array([9, 9, 9]));
    expect(await heardWhenTyped({ attachments: store, vision: SIGHT }, [{ text: 'this one', attachments: [root] }])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'this one', refused: [root] },
    ]);
  });

  it('refuses an image handed over with typed words where the harness cannot see, and hears a document', async () => {
    const { store, root, document } = storeHolding();
    expect(await heardWhenTyped({ attachments: store }, [{ text: 'read these', attachments: [root, document] }])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'read these', attachments: [document], refused: [root] },
    ]);
  });

  it('refuses typed attachments where no content store is installed, without ending the stream', async () => {
    expect(await heardWhenTyped({ vision: SIGHT }, [{ text: 'look at this', attachments: [LOST] }])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'look at this', refused: [LOST] },
    ]);
  });

  it('admits each root once when the same root is handed over more than once', async () => {
    const { store, root } = storeHolding();
    expect(await heardWhenTyped({ attachments: store, vision: SIGHT }, [
      { text: 'twice', attachments: [root, root, LOST, LOST] },
    ])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'twice', attachments: [root], refused: [LOST] },
    ]);
  });

  it('refuses a video where the harness cannot see, and admits it where it can', async () => {
    const { store } = storeHolding();
    const ingress = createContentIngress(store);
    const frames = await Promise.all(['frame-00.png', 'frame-01.png'].map(async (name, i) => ({
      root: await ingress.ingest(new Uint8Array(readFileSync(join(__dirname, '../../media/test/fixtures/video', name)))),
      tMs: i * 250,
    })));
    const video = await composeVideo(store, { frames, sampling: { fps: 4, timestampIntervalMs: 5000, maxFrames: 64 }, durationMs: 500 });
    expect(await heardWhenTyped({ attachments: store }, [{ text: 'watch', attachments: [video] }])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'watch', refused: [video] },
    ]);
    expect(await heardWhenTyped({ attachments: store, vision: SIGHT }, [{ text: 'watch', attachments: [video] }])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'watch', attachments: [video] },
    ]);
  });

  it('keeps only descriptor fields on a refused root', async () => {
    const { store, root } = storeHolding();
    const extra = { ...root, extra: 'client data' } as Attachment;
    expect(await heardWhenTyped({ attachments: store }, [{ text: 'look', attachments: [extra] }])).toEqual([
      { type: 'heard', track: 'user', startSample: 0, endSample: 0, text: 'look', refused: [root] },
    ]);
  });

  it('ignores typed words after the track has ended', async () => {
    const record: LiveFact[] = [];
    await session({ transcription: listeningTranscriber([]), options: { *join(stream) {
      for (const fact of yield* each(stream.facts)) { record.push(fact); yield* each.next(); }
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      view.say(USER);
      view.say({ type: 'end', track: 'user' });
      yield* s.until(has('"type":"end"'));
      view.say({ type: 'write', track: 'user', text: 'too late' });
      yield* sleep(1);
    });
    expect(record.some((fact) => fact.type === 'heard')).toBe(false);
  });

  it('refuses to speak for the harness where no voice is bound', async () => {
    let refused = '';
    await session({ speech: false, transcription: listeningTranscriber([]), options: { *join(stream) {
      try { yield* stream.speak('hello'); } catch (error) { refused = (error as Error).message; }
    } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(() => refused !== '');
    });
    expect(refused).toBe('This app does not speak.');
  });

  it('knows each track on it: whose it is, its rate, and when it started', async () => {
    let held: LiveStream | undefined;
    const before = Date.now();
    await session({ speech: { hello: [1] }, transcription: listeningTranscriber([]), options: { *join(stream) {
      held = stream;
      yield* stream.speak('hello');
      yield* suspend();
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      yield* s.until(has('"spoken"'));
      view.say(USER);
      yield* s.until(() => held?.tracks.has('user') === true);
    });
    expect([...held!.tracks.values()].map(({ startedAt, ...track }) => track)).toEqual([
      { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 },
      { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 },
    ]);
    for (const { startedAt } of held!.tracks.values()) {
      expect(startedAt).toBeGreaterThanOrEqual(before);
      expect(startedAt).toBeLessThanOrEqual(Date.now());
    }
  });

  it('keeps a cached tracks view live across later track announcements', async () => {
    let cached: LiveStream['tracks'] | undefined;
    await session({ speech: false, vision: SIGHT, options: { *join(stream) {
      cached = stream.tracks;
      for (const _fact of yield* each(stream.facts)) yield* each.next();
    } } }, function* (s) {
      const view = s.hand(yield* s.open());
      yield* sleep(5);
      expect((cached as unknown as { backing?: unknown }).backing).toBeUndefined();
      expect(cached?.has('camera')).toBe(false);
      view.say(CAMERA);
      yield* s.until(() => cached?.has('camera') === true);
      expect(cached?.get('camera')?.source).toBe('camera');
    });
  });

  it('says why it closed on the stream itself, the last thing said there, and on the command wire only that it closed', async () => {
    let address = '';
    const lines = await session({ options: { *join(stream) { stream.close('The call was ended.'); } } }, function* (s) {
      address = yield* s.open();
      s.hand(address);
      yield* s.until(has('"live:closed"'));
    });
    const said = lines.indexOf('{"type":"closed","message":"The call was ended."}');
    expect(said).toBeGreaterThan(-1);
    expect(lines.indexOf('the engine closes the channel')).toBeGreaterThan(said);
    expect(lines.at(-1)).toBe(`{"type":"live:closed","stream":"${address}","retained":[]}`);
  });

  it('ends when the harness closes it, saying why, and when what the harness was doing on it fails', async () => {
    const closed = await session({ options: { *join(stream) { stream.close('The call was ended.'); } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(has('"live:closed"'));
    });
    expect(closed.find((line) => line.includes('"type":"closed"'))).toContain('"message":"The call was ended."');
    const failed = await session({ options: { *join() { throw new Error('the stage fell over'); } } }, function* (s) {
      s.hand(yield* s.open());
      yield* s.until(has('"live:closed"'));
    });
    expect(failed.find((line) => line.includes('"type":"closed"'))).toContain('"message":"the stage fell over"');
  });

  it('cleans up ensure handlers and spawned children when a finite join returns while keeping the stream open', async () => {
    let cleaned = false;
    let streamAddress = '';
    const lines = await session({ speech: { long: 'endless', after: [2] }, options: { *join(stream) {
      yield* ensure(() => { cleaned = true; });
      yield* spawn(function* () { try { yield* stream.speak('long'); } catch { /* halted on join return */ } });
      yield* sleep(5);
    } } }, function* (s) {
      streamAddress = yield* s.open();
      const view = s.hand(streamAddress);
      yield* s.until(() => cleaned);
      yield* s.until(has('"cancelled"'));
      // Stream stays open after finite join cleans up.
      view.say({ type: 'speak', requestId: 'after-1', text: 'after' });
      yield* s.until(has('"spoken"'));
      yield* s.group.handlers['live:close']!({ type: 'live:close', stream: streamAddress });
      yield* s.until(has('"live:closed"'));
    });
    expect(cleaned).toBe(true);
    expect(lines.some((line) => line.includes('"requestId":"after-1"') && line.includes('"spoken"'))).toBe(true);
  });
});
