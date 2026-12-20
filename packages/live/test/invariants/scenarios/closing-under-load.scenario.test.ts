/**
 * Scenario: closing a stream under load via live:close, view disconnect, and protocol error.
 *
 * Proves L1-L8: speech always releases before channel close, any `closed` reason precedes
 * channel close, and channel close precedes `live:closed`.
 */
import { describe, expect, it } from 'vitest';
import { createQueue, each, sleep, spawn } from 'effection';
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

  it('holds L1-L8 when view.leave() runs immediately after buffered writes', async () => {
    const run = await runStream({
      *drive({ view, until }) {
        view.say({ type: 'track', track: 'user', participant: 'user', sampleRate: 16_000 });
        view.say({ type: 'write', track: 'user', text: 'goodbye' });
        view.leave();
        yield* until(has('"live:closed"'));
      },
    });

    expect(run.wireEvents.some((e) => e.type === 'live:closed')).toBe(true);
    expectAllLiveInvariants(run);
  });

  it('holds L1-L8 when view.leave() runs immediately after a refused speak', async () => {
    const run = await runStream({
      speech: false,
      transcription: undefined,
      options: { listeners: [{ sampleRate: 16_000, *listen() {} }] },
      *drive({ view, until }) {
        view.say({ type: 'speak', requestId: 'r1', text: 'hi' });
        view.leave();
        yield* until(has('"live:closed"'));
      },
    });

    expect(run.wireEvents.some((e) => e.type === 'live:closed')).toBe(true);
    expectAllLiveInvariants(run);
  });

  it('holds L1-L8 when join hushes as live:close halts an in-flight utterance', async () => {
    const actions = createQueue<'speak' | 'hush', void>();
    let joined = false;
    const run = await runStream({
      speech: { speaking: [2, 3] },
      *join(stream) {
        joined = true;
        for (const action of yield* each(actions)) {
          if (action === 'speak') {
            yield* spawn(function* () { try { yield* stream.speak('speaking'); } catch { /* hushed or closed */ } });
          } else {
            yield* spawn(function* () { try { yield* stream.hush('agent'); } catch { /* closed */ } });
          }
          yield* each.next();
        }
      },
      *drive({ until, closeWire }) {
        yield* until(() => joined);
        actions.add('speak');
        yield* sleep(0);
        actions.add('hush');
        yield* closeWire();
        yield* until(has('"live:closed"'));
      },
    });

    expect(run.wireEvents.some((e) => e.type === 'live:closed')).toBe(true);
    expectAllLiveInvariants(run);
  });
});
