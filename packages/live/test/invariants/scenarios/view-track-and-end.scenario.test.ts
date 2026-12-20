/**
 * Scenario: view audio track, listener flush on end, duplicate end, and post-end write.
 *
 * Proves L1-L8: listeners finish flushing what they heard before `end` is announced,
 * duplicate `end` is ignored, and writes after `end` are dropped.
 */
import { describe, expect, it } from 'vitest';
import { sleep } from 'effection';
import { expectAllLiveInvariants, fakeTurns, has, listeningTranscriber, quiet, runStream, spoken } from '../harness';

const USER = { type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 } as const;

describe('scenario: view track and end', () => {
  it('flushes listeners before emitting end once and ignores duplicate end or post-end writes', async () => {
    const reads: unknown[] = [];
    const run = await runStream({
      transcription: listeningTranscriber(reads),
      turns: fakeTurns(reads, [0.9]),
      *drive({ view, until, closeWire }) {
        view.say(USER);

        let at = 0;
        for (const pcm of [quiet(), spoken(), spoken(), spoken(), spoken()]) {
          view.say({ type: 'audio', track: 'user', startSample: at, pcm });
          at += pcm.length;
          yield* sleep(1);
        }

        view.say({ type: 'end', track: 'user' });
        view.say({ type: 'end', track: 'user' });
        view.say({ type: 'write', track: 'user', text: 'must be ignored after end' });

        yield* until(has('"type":"end"'));
        yield* sleep(5);
        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });

    const ends = run.streamEvents.filter((e) => e.type === 'end' && e.track === 'user');
    expect(ends).toHaveLength(1);
    const heards = run.streamEvents.filter((e) => e.type === 'heard').filter((e) => e.track === 'user');
    expect(heards).toHaveLength(1);
    expect(heards[0]!.text).toContain('words ');
    expect(run.streamEvents.some((e) => e.type === 'heard' && e.text.includes('must be ignored'))).toBe(false);
    expectAllLiveInvariants(run);
  });
});
