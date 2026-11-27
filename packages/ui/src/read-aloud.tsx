/**
 * Reading an answer aloud.
 *
 * A harness that speaks offers a live stream; this asks it to speak a text on one and plays what arrives. Every
 * control on a page shares one stream and one voice, so one thing is read at a time: asking for another stops
 * the first. A stop is heard at once, because the sound is stopped here while the engine is told.
 *
 * The hook gives a control its state and its actions and says nothing about layout: a view draws its own button.
 *
 * @category UI
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { LiveStreamEvent } from '@lloyal-labs/binding';
import { useHarness } from './provider.js';
import { liveFor, useLive } from './live-stream.js';
import type { LiveBridge, LiveStore } from './live-stream.js';
import { livePlayback } from './live-playback.js';
import type { LivePlayback } from './live-playback.js';
import { cell, perBridge } from './per-bridge.js';
import type { SpokenPassage } from './prose.js';

export type ReadAloudPhase = 'idle' | 'starting' | 'reading' | 'error';

/** Reading aloud as a control sees it: one state shared by the page, and the actions on it. */
export interface ReadAloud {
  /** Whether the harness reads aloud here; undefined until it has answered, so a control can keep its place
   *  from first paint and only switch on. */
  enabled?: boolean;
  /** The harness reads aloud and can be asked right now. */
  available: boolean;
  phase: ReadAloudPhase;
  /** What is being read, by the id its caller gave, or null. A control compares it with its own. */
  reading: string | null;
  /** One sentence for the person; the next read or stop clears it. */
  error?: string;
  /** Read these passages aloud, in order, each with the silence it asks for after it, as `id`. Whatever was
   *  being read stops. */
  read(id: string, passages: readonly SpokenPassage[]): void;
  stop(): void;
}

interface State {
  phase: ReadAloudPhase;
  reading: string | null;
  error?: string;
}

const IDLE: State = { phase: 'idle', reading: null };

/** What a page is reading aloud over a bridge: the one voice every control shares. */
interface Reader {
  subscribe(listener: () => void): () => void;
  state(): State;
  /** A control is on the page. Returns what to call when it leaves; the last to leave lets the audio device go. */
  attach(): () => void;
  read(id: string, passages: readonly SpokenPassage[]): void;
  stop(): void;
}

/** What a reader acts on, of everything a stream may say: the agent's track and the endings of what it asked for. */
type Heard = { [K in LiveStreamEvent['type']]?: (event: Extract<LiveStreamEvent, { type: K }>) => void };

function readerOver(live: LiveStore): Reader {
  const state = cell<State>(IDLE);
  const set = state.set;

  let attached = 0;
  let leave: (() => void) | undefined;
  let playback: LivePlayback | undefined;
  /** The sample rate each track announced. */
  const rates = new Map<string, number>();
  /** What has been asked for and has not ended, in the order the engine speaks it, each with the turn it was
   *  asked in. */
  let asked: { requestId: string; turn: number }[] = [];
  /** The reading in hand. Moving on disowns everything asked before it. */
  let turn = 0;
  let sounding = false;

  /** The reading in hand is over, whatever ended it: its sound stops here at once, and what the engine still
   *  sends of it is not played. */
  const endTurn = (): void => {
    turn += 1;
    playback?.stop();
    sounding = false;
  };

  /** Stop what is being read, and tell the engine. */
  const hush = (): void => {
    for (const { requestId } of asked.filter((utterance) => utterance.turn === turn)) live.send({ type: 'cancel', requestId });
    endTurn();
  };

  /** A reading is finished once everything asked in its turn has ended and the last of it has sounded. */
  const settle = (): void => {
    const { phase } = state.get();
    if (phase !== 'starting' && phase !== 'reading') return;
    if (sounding || asked.some((utterance) => utterance.turn === turn)) return;
    set(IDLE);
  };

  /** An utterance has ended on the engine. Its ending counts for the reading it was asked in, if that is still
   *  the one in hand. */
  const ended = (requestId: string, why?: string): void => {
    const at = asked.findIndex((utterance) => utterance.requestId === requestId);
    if (at < 0) return;
    const [utterance] = asked.splice(at, 1);
    if (utterance!.turn !== turn) return;
    if (why === undefined) return settle();
    hush();
    set({ ...state.get(), phase: 'error', error: why });
  };

  const heard: Heard = {
    track: ({ track, sampleRate }) => { rates.set(track, sampleRate); },
    audio({ track, startSample, pcm }) {
      // Utterances are spoken one at a time in the order asked, so these samples are the oldest's that has not ended.
      const rate = rates.get(track);
      if (asked[0]?.turn !== turn || rate === undefined || !playback) return;
      playback.play({ startSample, pcm }, rate);
      sounding = true;
      if (state.get().phase === 'starting') set({ ...state.get(), phase: 'reading' });
    },
    spoken: ({ requestId }) => ended(requestId),
    cancelled: ({ requestId }) => ended(requestId),
    error: ({ requestId, message }) => ended(requestId, message),
  };

  /** The stream has gone from under the reading, or never opened: nothing asked on it will be answered. */
  const streamEnded = (why?: string): void => {
    asked = [];
    rates.clear();
    endTurn();
    if (state.get().reading === null || state.get().phase === 'error') return;
    set(why === undefined ? IDLE : { ...state.get(), phase: 'error', error: why });
  };

  return {
    subscribe: state.subscribe,
    state: state.get,
    attach() {
      attached += 1;
      if (attached === 1) {
        const leaveStream = live.attach();
        const deaf = live.onMessage((event) => (heard[event.type] as ((event: LiveStreamEvent) => void) | undefined)?.(event));
        const unended = live.onEnded(streamEnded);
        leave = () => {
          // The engine is told before the stream is let go, which is what closes it when this was its last user.
          hush();
          deaf();
          unended();
          leaveStream();
          playback?.close();
          playback = undefined;
          asked = [];
          rates.clear();
          set(IDLE);
        };
      }
      return () => {
        attached -= 1;
        if (attached === 0) leave?.();
      };
    },
    read(id, passages) {
      hush();
      // Made in the gesture that asked for sound, which is where a browser lets an audio device start.
      if (!playback) {
        playback = livePlayback();
        playback.onIdle(() => {
          sounding = false;
          settle();
        });
      }
      set({ phase: 'starting', reading: id });
      for (const { text, pauseAfterMs } of passages.filter((passage) => passage.text.trim() !== '')) {
        const requestId = crypto.randomUUID();
        asked.push({ requestId, turn });
        live.send({ type: 'speak', requestId, text, pauseAfterMs });
      }
      settle();
    },
    stop() {
      hush();
      set(IDLE);
    },
  };
}

/** One reader for each bridge, so every control on a page shares one voice. */
const readerFor = perBridge((bridge: LiveBridge): Reader => readerOver(liveFor(bridge)));

/** Reading aloud, for a control. Every control on the page shares what is being read. */
export function useReadAloud(): ReadAloud {
  const { bridge } = useHarness();
  const live = useLive();
  const reader = readerFor(bridge as LiveBridge);
  const state = useSyncExternalStore(reader.subscribe, reader.state, reader.state);
  useEffect(() => (live.available ? reader.attach() : undefined), [reader, live.available]);

  // A stream can be had, and something is bound that speaks on it.
  const speech = live.capabilities !== null && 'speech' in live.capabilities ? live.capabilities.speech : undefined;
  const enabled = live.enabled === undefined ? undefined : live.enabled && speech !== undefined;
  const available = enabled === true && live.available;
  return {
    enabled,
    available,
    phase: state.phase,
    reading: state.reading,
    error: state.error,
    read: (id, passages) => { if (available) reader.read(id, passages); },
    stop: reader.stop,
  };
}
