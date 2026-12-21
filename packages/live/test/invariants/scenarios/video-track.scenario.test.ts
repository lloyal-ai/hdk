/**
 * Scenario: a video track and its frames beside an audio listener, with the stream's lifecycle invariants L1-L8.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { has, listeningTranscriber, runStream, expectAllLiveInvariants } from '../harness';

const SIGHT = { artifact: '/models/vision/projector.gguf' };
const png = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;
const CAMERA = { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' } as const;

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

describe('scenario: a video track on a live stream', () => {
  it('records frames and ends the track once while L1-L8 hold', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-inv-video-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const run = await runStream({
      attachments: store,
      vision: SIGHT,
      transcription: listeningTranscriber([]),
      admissibleDigests: [image.digest, detail.digest],
      *drive({ view, until, closeWire }) {
        view.say(USER);
        view.say(CAMERA);
        view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail, changedPixels: 73 });
        view.say({ type: 'end', track: 'camera' });
        view.say({ type: 'frames', track: 'camera', roots: [image], times: [1000], detail });
        yield* until(has('{"type":"end","track":"camera"}'));
        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });
    expect(run.facts.filter((fact) => fact.type === 'frames')).toHaveLength(1);
    expect(run.facts.filter((fact) => fact.type === 'end')).toEqual([{ type: 'end', track: 'camera' }]);
    expectAllLiveInvariants(run);
  });
});
