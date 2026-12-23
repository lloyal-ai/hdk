/**
 * Scenario: live perception observes facts from the stream record and closes with the stream under L1-L8.
 *
 * Frames on an unannounced track are dropped before recording; every recorded frame reaches the observer
 * and the stream closes cleanly while L1-L8 hold.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call } from 'effection';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import type { FrameObservation } from '../../../src/hot-window';
import { has, runStream, expectAllLiveInvariants } from '../harness';

const SIGHT = { artifact: '/models/vision/projector.gguf' };
const png = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;
const CAMERA = { type: 'track', track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video', source: 'camera' } as const;

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

describe('scenario: perception observes a live stream', () => {
  it('drops frames before track announcement and serves recorded frames while L1-L8 hold', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'live-inv-perception-'));
    folders.push(folder);
    const store = new FileAttachmentStore(folder);
    const image = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const detail = store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
    const observations: FrameObservation[] = [];
    let allObserved!: () => void;
    const observed = new Promise<void>((resolve) => { allObserved = resolve; });
    const run = await runStream({
      attachments: store,
      vision: SIGHT,
      admissibleDigests: [image.digest, detail.digest],
      options: {
        perception: {
          onObservation: (observation) => {
            observations.push(observation);
            if (observations.length === 3) allObserved();
          },
        },
      },
      *drive({ view, until, closeWire }) {
        // The view cannot publish frames on a track before announcing it; recorded frames arrive once each.
        view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
        view.say(USER);
        view.say(CAMERA);
        view.say({ type: 'frames', track: 'camera', roots: [image], times: [0], detail });
        view.say({ type: 'frames', track: 'camera', roots: [image], times: [1], detail });
        view.say({ type: 'frames', track: 'camera', roots: [image], times: [2], detail });
        yield* call(() => observed);
        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });
    expect(run.facts.filter((fact) => fact.type === 'frames')).toHaveLength(3);
    const firstTrack = run.facts.findIndex((fact) => fact.type === 'track' && fact.track === 'camera');
    const firstFrame = run.facts.findIndex((fact) => fact.type === 'frames');
    expect(firstTrack).toBeGreaterThanOrEqual(0);
    expect(firstTrack).toBeLessThan(firstFrame);
    expect(observations).toHaveLength(3);
    expectAllLiveInvariants(run);
  });
});
