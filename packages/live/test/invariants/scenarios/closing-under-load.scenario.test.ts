/**
 * Scenario: closing a stream under load via live:close, view disconnect, and protocol error.
 *
 * Proves L1-L8: speech always releases before channel close, any `closed` reason precedes
 * channel close, and channel close precedes `live:closed`.
 */
import { describe, expect, it } from 'vitest';
import { expectAllLiveInvariants, has, runStream } from '../harness';

describe('scenario: closing under load', () => {
  for (const mode of ['live:close', 'view:leave', 'protocol-error'] as const) {
    it(`holds L1-L8 when closing mid-utterance via ${mode}`, async () => {
      const run = await runStream({
        speech: { endless: 'endless' },
        *drive({ view, until, closeWire }) {
          view.say({ type: 'speak', requestId: 'say-1', text: 'endless' });
          yield* until(has('audio agent 0+'));

          if (mode === 'live:close') {
            yield* closeWire();
          } else if (mode === 'view:leave') {
            view.leave();
          } else {
            view.say({ type: 'track', track: 'agent', participant: 'user', sampleRate: 16_000 });
          }

          yield* until(has('"live:closed"'));
        },
      });

      expect(run.wireEvents.some((e) => e.type === 'live:closed')).toBe(true);
      if (mode === 'protocol-error') {
        expect(run.streamEvents.some((e) => e.type === 'closed')).toBe(true);
      }
      expectAllLiveInvariants(run);
    });
  }
});
