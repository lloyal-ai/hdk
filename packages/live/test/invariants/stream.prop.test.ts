/**
 * Property tests for live stream lifecycle invariants (L1-L8).
 *
 * Drives arbitrary interleavings of view commands (speak — including duplicate requestId, view-owned
 * participant, unsupported voice, no-voice streams, empty/sampleless utterances, and repeated text —
 * cancel, track, audio, write with held/missing/duplicate roots and identical text, duplicate end) and harness actions dispatched inside `join`'s scope (stream.speak, overlapping
 * stream.hush, stream.close) across every closing path (`live:close`, `view.leave`, `stream.close`,
 * immediate or drained), asserting L1 through L8 on every run.
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { createQueue, each, sleep, spawn } from 'effection';
import { asAttachment } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { expectAllLiveInvariants, has, listeningTranscriber, quiet, runStream, spoken } from './harness';
import type { Plan } from './harness';

const USER_TRACK = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;
const LOST = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'e'.repeat(64)}`, size: 128 })!;
const VOICE = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'f'.repeat(64)}`, size: 64 })!;
const SIGHT = { artifact: '/models/vision/projector.gguf' };

type Participant = 'agent' | 'narrator';
type SpeechMode = 'short' | 'empty' | 'endless' | 'fail';
type RootChoice = 'held' | 'missing';

type HarnessAction =
  | { kind: 'speak'; participant: Participant | 'user'; text: string }
  | { kind: 'hush'; participant: Participant }
  | { kind: 'close'; reason: string };

type Step =
  | {
      kind: 'viewSpeak';
      participant: Participant | 'user';
      mode: SpeechMode;
      pauseAfterMs: 0 | 5;
      reuseRequestId: boolean;
      withVoice: boolean;
      repeatText: boolean;
    }
  | { kind: 'viewCancel'; target: 'last' | 'first' | 'unknown' }
  | { kind: 'harnessSpeak'; participant: Participant | 'user'; mode: 'short' | 'empty' | 'endless'; repeatText: boolean }
  | { kind: 'harnessHush'; participant: Participant }
  | { kind: 'viewTrack' }
  | { kind: 'viewAudio'; speech: boolean }
  | { kind: 'viewWrite'; roots: RootChoice[]; sameText: boolean }
  | { kind: 'viewEnd' }
  | { kind: 'sleep' };

const arbParticipant = fc.constantFrom<Participant>('agent', 'narrator');
const arbStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant('viewSpeak' as const),
    participant: fc.constantFrom<Participant | 'user'>('agent', 'narrator', 'user'),
    mode: fc.constantFrom<SpeechMode>('short', 'empty', 'endless', 'fail'),
    pauseAfterMs: fc.constantFrom<0 | 5>(0, 5),
    reuseRequestId: fc.boolean(),
    withVoice: fc.boolean(),
    repeatText: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('viewCancel' as const),
    target: fc.constantFrom<'last' | 'first' | 'unknown'>('last', 'first', 'unknown'),
  }),
  fc.record({
    kind: fc.constant('harnessSpeak' as const),
    participant: fc.constantFrom<Participant | 'user'>('agent', 'narrator', 'user'),
    mode: fc.constantFrom<'short' | 'empty' | 'endless'>('short', 'empty', 'endless'),
    repeatText: fc.boolean(),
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
    sameText: fc.boolean(),
  }),
  fc.constant<Step>({ kind: 'viewEnd' }),
  fc.constant<Step>({ kind: 'sleep' }),
);

const arbPlan = fc.record({
  speechEnabled: fc.constantFrom(true, true, true, false),
  drainBeforeClose: fc.boolean(),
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
        let lastText: string | undefined;
        let textSeq = 0;
        const chooseText = (mode: SpeechMode, repeatText: boolean): string => {
          if (repeatText && lastText !== undefined) return lastText;
          const text = `u${textSeq++}`;
          speechScript[text] =
            mode === 'short' ? [2, 3]
              : mode === 'empty' ? []
                : mode === 'endless' ? 'endless'
                  : new Error(`fail ${text}`);
          lastText = text;
          return text;
        };

        const texts = plan.steps.map((step) =>
          step.kind === 'viewSpeak' || step.kind === 'harnessSpeak'
            ? chooseText(step.mode, step.repeatText)
            : undefined,
        );

        // Dispatch harness actions inside `join`'s scope so stream close halts them cleanly.
        const harnessActions = createQueue<HarnessAction, void>();
        let joined = false;

        const run = await runStream({
          speech: plan.speechEnabled ? speechScript : false,
          transcription: listeningTranscriber([]),
          attachments: store,
          vision: SIGHT,
          admissibleDigests: [heldRoot.digest],
          *join(stream) {
            joined = true;
            for (const action of yield* each(harnessActions)) {
              if (action.kind === 'speak') {
                yield* spawn(function* () {
                  try { yield* stream.speak(action.text, { participant: action.participant }); } catch { /* refused, hushed, or closed */ }
                });
              } else if (action.kind === 'hush') {
                yield* spawn(function* () {
                  try { yield* stream.hush(action.participant); } catch { /* closed */ }
                });
              } else {
                stream.close(action.reason);
              }
              yield* each.next();
            }
          },
          *drive({ view, until, closeWire }) {
            yield* until(() => joined);

            const requestIds: string[] = [];
            let trackAnnounced = false;
            let trackEnded = false;
            let userSamples = 0;

            for (let i = 0; i < plan.steps.length; i++) {
              if (view.closed) break;
              const step = plan.steps[i]!;
              switch (step.kind) {
                case 'viewSpeak': {
                  const requestId = step.reuseRequestId && requestIds.length > 0
                    ? requestIds[requestIds.length - 1]!
                    : `req-${i}`;
                  if (!requestIds.includes(requestId)) requestIds.push(requestId);
                  view.say({
                    type: 'speak',
                    requestId,
                    participant: step.participant,
                    text: texts[i]!,
                    ...(step.pauseAfterMs > 0 ? { pauseAfterMs: step.pauseAfterMs } : {}),
                    ...(step.withVoice ? { voice: VOICE } : {}),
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
                  harnessActions.add({ kind: 'speak', participant: step.participant, text: texts[i]! });
                  break;
                }
                case 'harnessHush': {
                  harnessActions.add({ kind: 'hush', participant: step.participant });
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
                  const text = step.sameText ? 'repeated-note' : `note-${i}`;
                  view.say({ type: 'write', track: 'user', text, ...(attachments.length > 0 ? { attachments } : {}) });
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
              if (plan.drainBeforeClose || i < plan.steps.length - 1) yield* sleep(0);
            }

            if (!view.closed) {
              if (plan.drainBeforeClose) yield* sleep(2);
              if (plan.closeBy === 'live:close') {
                yield* closeWire();
              } else if (plan.closeBy === 'view:leave') {
                view.leave();
              } else {
                harnessActions.add({ kind: 'close', reason: 'done' });
              }
            }
            yield* until(has('"live:closed"'));
          },
        });

        expectAllLiveInvariants(run);
      }),
      { numRuns: 100, seed: 42 },
    );
  });
});
