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
import { liveStream, useLiveFeature } from './live-stream.js';
import type { LiveBridge, LiveFeature, LiveHandlers, LiveStreamHandle } from './live-stream.js';
import { liveSound } from './live-sound.js';
import { cell, perBridge, whileUsed } from './per-bridge.js';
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

/** What a view is reading aloud: the one voice every control shares. The last control to leave lets the audio
 *  device go. */
interface Reader extends LiveFeature<State> {
  read(id: string, passages: readonly SpokenPassage[]): void;
  stop(): void;
}

function readerOver(live: LiveStreamHandle): Reader {
  const state = cell<State>(IDLE);
  const set = state.set;

  /** What has been asked for and has not ended, in the order the engine speaks it, each with the turn it was
   *  asked in. */
  let asked: { requestId: string; turn: number }[] = [];
  /** The reading in hand. Moving on disowns everything asked before it. */
  let turn = 0;

  /** The stream's sound. Utterances are spoken one at a time in the order asked, so the samples arriving are the
   *  oldest's that has not ended, and they are heard only while that one belongs to the reading in hand. */
  const sound = liveSound(live, {
    wanted: () => asked[0]?.turn === turn,
    onSound: () => { if (state.get().phase === 'starting') set({ ...state.get(), phase: 'reading' }); },
    onIdle: () => settle(),
  });

  /** The reading in hand is over, whatever ended it: its sound stops here at once, and what the engine still
   *  sends of it is not played. */
  const endTurn = (): void => {
    turn += 1;
    sound.stop();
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
    if (sound.sounding() || asked.some((utterance) => utterance.turn === turn)) return;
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

  /** Of everything a stream may say, a reader acts on the endings of what it asked for. */
  const heard: LiveHandlers = {
    spoken: ({ requestId }) => ended(requestId),
    cancelled: ({ requestId }) => ended(requestId),
    error: ({ requestId, message }) => ended(requestId, message),
  };

  /** The stream has gone from under the reading, or never opened: nothing asked on it will be answered. */
  const streamEnded = (why?: string): void => {
    asked = [];
    endTurn();
    if (state.get().reading === null || state.get().phase === 'error') return;
    set(why === undefined ? IDLE : { ...state.get(), phase: 'error', error: why });
  };

  return {
    subscribe: state.subscribe,
    state: state.get,
    attach: whileUsed(() => {
      const leaveSound = live.use(sound.heard);
      const leaveStream = live.use({ ...heard, ended: streamEnded });
      return () => {
        // The engine is told before the stream is let go, which is what closes it once its last user has left.
        hush();
        leaveStream();
        leaveSound();
        sound.close();
        asked = [];
        set(IDLE);
      };
    }),
    read(id, passages) {
      hush();
      // Taken in the gesture that asked for sound, which is where a browser lets an audio device start.
      live.open();
      sound.open();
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

/** One reader for each bridge, on a stream of its own, so every control in a view shares one voice. */
const readerFor = perBridge((bridge: LiveBridge): Reader => readerOver(liveStream(bridge)));

/** Reading aloud, for a control. Every control in the view shares what is being read. */
export function useReadAloud(): ReadAloud {
  const { feature: reader, state, enabled, available } = useLiveFeature(readerFor, 'speech');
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
