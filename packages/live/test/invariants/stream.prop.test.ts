/**
 * Property tests for live stream lifecycle invariants (L1-L8).
 *
 * Drives arbitrary interleavings of view commands (speak, cancel, track, audio, write with held/missing/
 * duplicate roots, duplicate end) and harness actions (stream.speak, stream.hush, stream.close) across
 * every closing path (`live:close`, `view.leave`, `stream.close`), asserting L1 through L8 on every run.
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { sleep, spawn, suspend } from 'effection';
import { asAttachment } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import type { LiveStream } from '../../src/stream';
import { expectAllLiveInvariants, has, listeningTranscriber, quiet, runStream, spoken } from './harness';
import type { Plan } from './harness';

const USER_TRACK = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;
const LOST = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'e'.repeat(64)}`, size: 128 })!;
const SIGHT = { artifact: '/models/vision/projector.gguf' };

type Participant = 'agent' | 'narrator';
type RootChoice = 'held' | 'missing';

type Step =
  | { kind: 'viewSpeak'; participant: Participant; mode: 'short' | 'endless' | 'fail'; pauseAfterMs: 0 | 5 }
  | { kind: 'viewCancel'; target: 'last' | 'first' | 'unknown' }
  | { kind: 'harnessSpeak'; participant: Participant; mode: 'short' | 'endless' }
  | { kind: 'harnessHush'; participant: Participant }
  | { kind: 'viewTrack' }
  | { kind: 'viewAudio'; speech: boolean }
  | { kind: 'viewWrite'; roots: RootChoice[] }
  | { kind: 'viewEnd' }
  | { kind: 'sleep' };

const arbParticipant = fc.constantFrom<Participant>('agent', 'narrator');
const arbStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant('viewSpeak' as const),
    participant: arbParticipant,
    mode: fc.constantFrom<'short' | 'endless' | 'fail'>('short', 'endless', 'fail'),
    pauseAfterMs: fc.constantFrom<0 | 5>(0, 5),
  }),
  fc.record({
    kind: fc.constant('viewCancel' as const),
    target: fc.constantFrom<'last' | 'first' | 'unknown'>('last', 'first', 'unknown'),
  }),
  fc.record({
    kind: fc.constant('harnessSpeak' as const),
    participant: arbParticipant,
    mode: fc.constantFrom<'short' | 'endless'>('short', 'endless'),
  }),
  fc.record({
    kind: fc.constant('harnessHush' as const),
    participant: arbParticipant,
  }),
  fc.constant<Step>({ kind: 'viewTrack' }),
  fc.record({ kind: fc.constant('viewAudio' as const), speech: fc.boolean() }),
  fc.record({
    kind: fc.constant('viewWrite' as const),
    roots: fc.array(fc.constantFrom<RootChoice>('held', 'missing'), { minLength: 0, maxLength: 4 }),
  }),
  fc.constant<Step>({ kind: 'viewEnd' }),
  fc.constant<Step>({ kind: 'sleep' }),
);

const arbPlan = fc.record({
  steps: fc.array(arbStep, { minLength: 2, maxLength: 10 }),
  closeBy: fc.constantFrom<'live:close' | 'view:leave' | 'harness:close'>('live:close', 'view:leave', 'harness:close'),
});

describe('property: live stream invariants L1-L8', () => {
  let folder = '';
  let store: FileAttachmentStore;
  let heldRoot: Attachment;

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'live-prop-store-'));
    store = new FileAttachmentStore(folder);
    const blob = store.putBlob(new Uint8Array([1, 2, 3]), 'image/png');
    heldRoot = store.putAttachment({ representations: [blob] });
  });

  afterAll(() => {
    if (folder) rmSync(folder, { recursive: true, force: true });
  });

  it('holds L1-L8 across arbitrary interleaved view and harness actions', async () => {
    await fc.assert(
      fc.asyncProperty(arbPlan, async (plan) => {
        const speechScript: Record<string, Plan> = {};
        let textSeq = 0;
        const nextText = (mode: 'short' | 'endless' | 'fail'): string => {
          const text = `u${textSeq++}`;
          speechScript[text] = mode === 'short' ? [2, 3] : mode === 'endless' ? 'endless' : new Error(`fail ${text}`);
          return text;
        };

        const texts = plan.steps.map((step) =>
          step.kind === 'viewSpeak' || step.kind === 'harnessSpeak' ? nextText(step.mode) : undefined,
        );

        let joined: LiveStream | undefined;
        const run = await runStream({
          speech: speechScript,
          transcription: listeningTranscriber([]),
          attachments: store,
          vision: SIGHT,
          admissibleDigests: [heldRoot.digest],
          *join(stream) {
            joined = stream;
            yield* suspend();
          },
          *drive({ view, until, closeWire }) {
            yield* until(() => joined !== undefined);

            const requestIds: string[] = [];
            let trackAnnounced = false;
            let trackEnded = false;
            let userSamples = 0;

            for (let i = 0; i < plan.steps.length; i++) {
              const step = plan.steps[i]!;
              switch (step.kind) {
                case 'viewSpeak': {
                  const requestId = `req-${i}`;
                  requestIds.push(requestId);
                  view.say({
                    type: 'speak',
                    requestId,
                    participant: step.participant,
                    text: texts[i]!,
                    ...(step.pauseAfterMs > 0 ? { pauseAfterMs: step.pauseAfterMs } : {}),
                  });
                  break;
                }
                case 'viewCancel': {
                  const id = step.target === 'unknown' ? 'req-missing'
                    : step.target === 'first' ? requestIds[0]
                    : requestIds[requestIds.length - 1];
                  if (id) view.say({ type: 'cancel', requestId: id });
                  break;
                }
                case 'harnessSpeak': {
                  const text = texts[i]!;
                  const target = joined!;
                  yield* spawn(function* () {
                    try { yield* target.speak(text, { participant: step.participant }); } catch { /* hushed or closed */ }
                  });
                  break;
                }
                case 'harnessHush': {
                  yield* joined!.hush(step.participant);
                  break;
                }
                case 'viewTrack': {
                  view.say(USER_TRACK);
                  trackAnnounced = true;
                  break;
                }
                case 'viewAudio': {
                  if (trackAnnounced && !trackEnded) {
                    const pcm = step.speech ? spoken() : quiet();
                    view.say({ type: 'audio', track: 'user', startSample: userSamples, pcm });
                    userSamples += pcm.length;
                  }
                  break;
                }
                case 'viewWrite': {
                  const attachments = step.roots.map((r) => (r === 'held' ? heldRoot : LOST));
                  view.say({ type: 'write', track: 'user', text: `note-${i}`, ...(attachments.length > 0 ? { attachments } : {}) });
                  break;
                }
                case 'viewEnd': {
                  if (trackAnnounced) {
                    view.say({ type: 'end', track: 'user' });
                    trackEnded = true;
                  }
                  break;
                }
                case 'sleep': {
                  yield* sleep(2);
                  break;
                }
              }
              yield* sleep(0);
            }

            yield* sleep(2);
            if (plan.closeBy === 'live:close') {
              yield* closeWire();
            } else if (plan.closeBy === 'view:leave') {
              view.leave();
            } else {
              joined!.close('done');
            }
            yield* until(has('"live:closed"'));
          },
        });

        expectAllLiveInvariants(run);
      }),
      { numRuns: 30, seed: 42 },
    );
  });
});
