/**
 * Scenario: multi-participant speaking, pause silence, view cancel, and harness hush.
 *
 * Proves L1-L8 across concurrent participants and mid-utterance interruptions.
 */
import { describe, expect, it } from 'vitest';
import { sleep, spawn } from 'effection';
import { expectAllLiveInvariants, has, runStream } from '../harness';

describe('scenario: speaking, cancel, and hush', () => {
  it('holds L1-L8 across two participants, pause silence, view cancel, and harness hush', async () => {
    const run = await runStream({
      speech: {
        first: [2, 3],
        second: [4],
        long: 'endless',
        afterHush: [2],
        narratorLine: [5],
      },
      *join(stream) {
        yield* spawn(function* () {
          try { yield* stream.speak('long'); } catch { /* hushed */ }
        });
        yield* sleep(8);
        yield* stream.hush('agent');
        yield* stream.speak('afterHush');
      },
      *drive({ view, until, closeWire }) {
        view.say({ type: 'speak', requestId: 'n-1', participant: 'narrator', text: 'narratorLine', pauseAfterMs: 10 });
        view.say({ type: 'speak', requestId: 'a-1', text: 'first' });
        view.say({ type: 'speak', requestId: 'a-2', text: 'second' });
        view.say({ type: 'cancel', requestId: 'a-2' });

        yield* until((lines) =>
          lines.some((l) => l.includes('"requestId":"n-1"') && l.includes('"spoken"')) &&
          lines.some((l) => l.includes('"text":"afterHush"') && l.includes('"spoken"')),
        );

        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });

    expect(run.streamEvents.some((e) => e.type === 'track' && e.track === 'agent')).toBe(true);
    expect(run.streamEvents.some((e) => e.type === 'track' && e.track === 'narrator')).toBe(true);
    expect(run.streamEvents.some((e) => e.type === 'hushed' && e.track === 'agent')).toBe(true);
    expect(run.streamEvents.some((e) => e.type === 'spoken' && e.text === 'afterHush')).toBe(true);
    expect(run.streamEvents.some((e) => e.type === 'spoken' && e.requestId === 'n-1')).toBe(true);
    expectAllLiveInvariants(run);
  });
});
