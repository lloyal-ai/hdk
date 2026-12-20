/**
 * Scenario: typed writes with held, missing, corrupted, duplicate, and capability-gated roots.
 *
 * Proves L1-L8 against a real `FileAttachmentStore`, both with `vision` bound (images admitted)
 * and without `vision` bound (documents admitted while held images are refused).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asAttachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { expectAllLiveInvariants, has, listeningTranscriber, runStream } from '../harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;
const LOST = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'d'.repeat(64)}`, size: 256 })!;
const SIGHT = { artifact: '/models/vision/projector.gguf' };

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((f) => rmSync(f, { recursive: true, force: true })));

describe('scenario: typed attachments on a live track', () => {
  it('separates admissible from missing/corrupted roots, deduplicates both, and agrees between wire and record', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-inv-store-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putBlob(new Uint8Array([1, 2, 3, 4]), 'image/png');
    const heldImage = store.putAttachment({ representations: [image] });
    const brokenBlob = store.putBlob(new Uint8Array([9, 8, 7]), 'image/png');
    const corruptedImage = store.putAttachment({ representations: [brokenBlob] });
    rmSync(join(folder, 'blobs', 'sha256', brokenBlob.digest.slice('sha256:'.length)));

    const run = await runStream({
      attachments: store,
      vision: SIGHT,
      admissibleDigests: [heldImage.digest],
      transcription: listeningTranscriber([]),
      *drive({ view, until, closeWire }) {
        view.say(USER);
        view.say({
          type: 'write',
          track: 'user',
          text: 'check these',
          attachments: [heldImage, LOST, heldImage, corruptedImage, LOST],
        });
        view.say({
          type: 'write',
          track: 'user',
          text: 'only missing',
          attachments: [LOST],
        });
        yield* until((lines) => lines.filter((l) => l.includes('"type":"heard"')).length === 2);
        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });

    const heards = run.streamEvents.filter((e) => e.type === 'heard');
    expect(heards).toHaveLength(2);
    expect(heards[0]!.attachments?.map((r) => r.digest)).toEqual([heldImage.digest]);
    expect(heards[0]!.refused?.map((r) => r.digest)).toEqual([LOST.digest, corruptedImage.digest]);
    expect(heards[1]!.attachments).toBeUndefined();
    expect(heards[1]!.refused?.map((r) => r.digest)).toEqual([LOST.digest]);
    expectAllLiveInvariants(run);
  });

  it('refuses a valid store-held image when vision is unbound while admitting a held document', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-inv-novision-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const heldImage = store.putAttachment({ representations: [store.putBlob(new Uint8Array([1, 2, 3]), 'image/png')] });
    const heldDoc = store.putAttachment({ representations: [store.putBlob(new TextEncoder().encode('hello'), 'text/plain')] });

    const run = await runStream({
      attachments: store,
      admissibleDigests: [heldDoc.digest],
      transcription: listeningTranscriber([]),
      *drive({ view, until, closeWire }) {
        view.say(USER);
        view.say({ type: 'write', track: 'user', text: 'read these', attachments: [heldImage, heldDoc] });
        yield* until(has('"type":"heard"'));
        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });

    const heards = run.streamEvents.filter((e) => e.type === 'heard');
    expect(heards).toHaveLength(1);
    expect(heards[0]!.attachments?.map((r) => r.digest)).toEqual([heldDoc.digest]);
    expect(heards[0]!.refused?.map((r) => r.digest)).toEqual([heldImage.digest]);
    expectAllLiveInvariants(run);
  });
});
