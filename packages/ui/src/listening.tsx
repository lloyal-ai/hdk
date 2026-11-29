/**
 * Listening on a page.
 *
 * A harness that hears offers it on a live stream. This captures the microphone at the rate the harness hears at,
 * sends it on a stream of its own as the view's track, and keeps what the harness says is being said. Every control
 * in a view shares one listening: one microphone, one stream, one track, one set of captions. What the harness
 * says on that stream is heard for as long as the microphone is open.
 *
 * A call is a stream: it opens with the call's first sound and is held until the call is over, so a harness holding
 * it knows when a call begins and ends. Ending a call ends the view's track, and the stream is let go once the
 * harness has said the last of what was being said on it, so that is still shown.
 *
 * The hook gives a control its state and its actions and says nothing about layout: a view draws its own call.
 *
 * @category UI
 */
import type { LiveHeard, LiveHearing } from '@lloyal-labs/binding';
import { liveStream, useLiveFeature } from './live-stream.js';
import type { LiveBridge, LiveFeature, LiveStreamHandle } from './live-stream.js';
import { liveCapture } from './live-capture.js';
import { liveSound } from './live-sound.js';
import { cell, perBridge, whileUsed } from './per-bridge.js';
import { sentenceOf } from './sentence.js';

export type ListeningPhase = 'idle' | 'starting' | 'listening' | 'error';

/** A stretch of what was said, as the harness heard it. While it is still being said its text is replaced as more
 *  is heard; once `final`, it stands. */
export interface Caption {
  id: string;
  text: string;
  final: boolean;
}

export interface ListeningOptions {
  /** Bundler-resolved asset URL of the worklet, the one dictation is given. */
  workletUrl: string;
}

/** Listening as a control sees it: one state shared by the page, and the actions on it. */
export interface Listening {
  /** Whether the harness hears here; undefined until it has answered, so a control can keep its place from first
   *  paint and only switch on. */
  enabled?: boolean;
  /** The harness hears and can be asked right now. */
  available: boolean;
  phase: ListeningPhase;
  /** What has been said since listening last started, in the order it began. */
  captions: readonly Caption[];
  /** How loud the microphone is now, from 0 to 1. */
  level: number;
  /** Whether the person is muted. The microphone stays open and the track goes on, as silence, so the harness hears
   *  nothing and still knows how long nothing was said. */
  muted: boolean;
  /** One sentence for the person; the next start clears it. */
  error?: string;
  /** Open the microphone and listen. What the last listening heard is cleared. */
  start(): void;
  /** Let the microphone go. What was said stays, and what was being said is still finished. */
  stop(): void;
  /** Mute the person, or let them be heard again. A new call starts unmuted. */
  mute(muted: boolean): void;
}

type State = Pick<Listening, 'phase' | 'captions' | 'level' | 'muted' | 'error'>;

const IDLE: State = { phase: 'idle', captions: [], level: 0, muted: false };

/** The view's own track on its stream: the user's voice, named for whose it is as the agent's is. */
const USER = { track: 'user', participant: 'user' } as const;

/** What a view hears: the one microphone every control shares. The last control to leave lets it go. */
interface Listener extends LiveFeature<State> {
  start(workletUrl: string, sampleRate: number): void;
  stop(): void;
  mute(muted: boolean): void;
}

function listenerOver(live: LiveStreamHandle): Listener {
  const state = cell<State>(IDLE);
  /** The capture in hand, by what ends it. */
  let capturing: AbortController | undefined;
  /** The harness's voice on the stream. */
  const sound = liveSound();

  /** The call's use of its stream, from the call's start until the harness has said the last of it. */
  let leave: (() => void) | undefined;

  /** The call lets its stream go. */
  const letGo = (): void => {
    leave?.();
    leave = undefined;
  };

  /** The call is over: the microphone and the audio device go, and its track ends, so the stream is let go once the
   *  harness has said the last of what was being said on it, or at once where the call sent nothing. What was said
   *  stays. */
  const end = (phase: 'idle' | 'error', error?: string): void => {
    capturing?.abort();
    capturing = undefined;
    sound.close();
    if (!live.end(USER.track)) letGo();
    state.set({ captions: state.get().captions, level: 0, muted: false, phase, ...(error !== undefined ? { error } : {}) });
  };

  /** A telling of what is being said takes the place of the last under its id. */
  const captioned = ({ id, track, text }: LiveHearing | LiveHeard, final: boolean): void => {
    if (track !== USER.track) return;
    const { captions } = state.get();
    const caption: Caption = { id, text, final };
    const known = captions.some((existing) => existing.id === id);
    state.set({ ...state.get(), captions: known ? captions.map((existing) => (existing.id === id ? caption : existing)) : [...captions, caption] });
  };

  return {
    subscribe: state.subscribe,
    state: state.get,
    // The last control leaving takes the call with it, and nobody is left to see its last words.
    attach: whileUsed(() => () => {
      end('idle');
      letGo();
      state.set(IDLE);
    }),
    start(workletUrl, sampleRate) {
      if (capturing) return;
      // A call still finishing the last one lets it go: this one is a stream of its own.
      letGo();
      const mine = new AbortController();
      capturing = mine;
      const leaveSound = live.use(sound.heard);
      const leaveStream = live.use({
        hearing: (event) => captioned(event, false),
        heard: (event) => captioned(event, true),
        // The harness has said the last of the call's track: the call is over.
        end: ({ track }) => { if (track === USER.track && !capturing) letGo(); },
        // The stream going from under an open microphone is something the person is told.
        ended: (why) => {
          if (capturing) end('error', why ?? 'The live stream ended.');
          letGo();
        },
      });
      leave = () => { leaveStream(); leaveSound(); };
      // Taken in the gesture that started the call, which is where a browser lets an audio device start.
      sound.open();
      state.set({ phase: 'starting', captions: [], level: 0, muted: false });
      /** Only the capture in hand says anything: one that was ended has nothing more to tell. */
      const whileMine = <A extends unknown[]>(act: (...args: A) => void) => (...args: A): void => { if (capturing === mine) act(...args); };
      liveCapture({
        workletUrl,
        signal: mine.signal,
        sampleRate,
        onSound: whileMine((samples, level) => {
          const { muted } = state.get();
          live.sound({ ...USER, sampleRate }, muted ? new Float32Array(samples.length) : samples);
          state.set({ ...state.get(), level: muted ? 0 : level });
        }),
        onLost: whileMine((error) => end('error', error.message)),
      }).then(
        whileMine(() => state.set({ ...state.get(), phase: 'listening' })),
        whileMine((error: unknown) => end('error', sentenceOf(error, 'The microphone could not be opened.'))),
      );
    },
    stop() {
      if (capturing) end('idle');
    },
    mute(muted) {
      if (capturing) state.set({ ...state.get(), muted });
    },
  };
}

/** One listener for each bridge, on a stream of its own, so every control in a view shares one microphone. */
const listenerFor = perBridge((bridge: LiveBridge): Listener => listenerOver(liveStream(bridge)));

/** Listening, for a control. Every control in the view shares what is heard. */
export function useListening({ workletUrl }: ListeningOptions): Listening {
  const { feature: listener, state, capability, enabled, available } = useLiveFeature(listenerFor, 'transcription');
  return {
    enabled,
    available,
    ...state,
    start: () => { if (available && capability) listener.start(workletUrl, capability.sampleRate); },
    stop: listener.stop,
    mute: listener.mute,
  };
}
