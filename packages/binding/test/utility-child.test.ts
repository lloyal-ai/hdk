/**
 * The shell's handle over an Electron utility process: the same wire as a forked Node child, posted with the one verb
 * that differs. The engine's `channel()` already answers to both carriers; this pins the shell's end to the same rule.
 */
import { describe, it, expect } from 'vitest';
import { engineChildOf } from '../src/node';
import type { UtilityChild } from '../src/node';

/** A utility process the test drives: it records what the shell posts and lets the test speak as the engine. */
function fakeUtility() {
  const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  const posted: unknown[] = [];
  let killed = false;
  const proc = {
    postMessage(m: unknown) { posted.push(m); },
    on(event: string, listener: (...args: unknown[]) => void) { (listeners[event] ??= []).push(listener); return proc; },
    off(event: string, listener: (...args: unknown[]) => void) {
      listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener);
      return proc;
    },
    kill() { killed = true; return true; },
    stdout: null,
    stderr: null,
  };
  return {
    proc: proc as unknown as UtilityChild,
    posted,
    emit: (event: string, ...args: unknown[]) => { for (const l of listeners[event] ?? []) l(...args); },
    listening: (event: string) => (listeners[event] ?? []).length,
    get killed() { return killed; },
  };
}

describe('the shell handle over a utility process', () => {
  it('posts with the port\'s own verb, bytes framed as the wire frames them', () => {
    const utility = fakeUtility();
    const child = engineChildOf(utility.proc);

    expect(child.send({ t: 'ingest', id: 1, bytes: Uint8Array.from([1, 2, 3]) })).toBe(true);

    expect(utility.posted).toEqual([{ t: 'ingest', id: 1, bytes: { $b64: 'AQID' } }]);
  });

  it('hands an inbound frame over with its bytes restored', () => {
    const utility = fakeUtility();
    const heard: unknown[] = [];
    engineChildOf(utility.proc).onMessage((m) => heard.push(m));

    utility.emit('message', { t: 'echo', bytes: { $b64: 'BwgJ' } });

    expect(heard).toHaveLength(1);
    const frame = heard[0] as { t: string; bytes: Uint8Array };
    expect(frame.bytes).toBeInstanceOf(Uint8Array);
    expect([...frame.bytes]).toEqual([7, 8, 9]);
  });

  it('says the end once, with the code the process exited on and no signal', () => {
    const utility = fakeUtility();
    const ends: unknown[] = [];
    engineChildOf(utility.proc).onEnd((end) => ends.push(end));

    utility.emit('exit', 3);
    utility.emit('exit', 3);

    expect(ends).toEqual([{ code: 3, signal: null }]);
  });

  it('asks it to stop, and detaches what it attached', () => {
    const utility = fakeUtility();
    const child = engineChildOf(utility.proc);
    const off = child.onMessage(() => {});
    expect(utility.listening('message')).toBe(1);

    off();
    child.kill();

    expect(utility.listening('message')).toBe(0);
    expect(utility.killed).toBe(true);
  });
});
