/**
 * Listening on a page.
 *
 * A harness that hears offers it on a live stream. This captures the microphone at the rate the harness hears at,
 * sends it on a stream of its own as the view's track, and keeps what the harness says is being said. Every control
 * in a view shares one listening: one microphone, one stream, one track, one set of captions. What the harness
 * says on that stream is heard for as long as the microphone is open.
 *
 * Its captions are everyone's on the call: the person's as the harness hears them, and each participant's the harness
 * speaks as once it is said, each with whose it is, by its track on the stream. What the person types on the call is
 * sent on their track and heard there as if they had said it, with whatever they hand over with it.
 *
 * A call is a stream: it opens when the call starts, with its phase and microphone reports, and is held until the call
 * is over, so a harness holding it knows when a call begins and ends. Ending a call ends the view's track, and the
 * stream is let go once the harness has said the last of what was being said on it, so that is still shown.
 *
 * The hook gives a control its state and its actions and says nothing about layout: a view draws its own call.
 *
 * @category UI
 */
import { suspend } from 'effection';
import type { LiveHeard, LiveViewPhase, LiveWrite } from '@lloyal-labs/binding';
import { liveStream, useLive, useLiveFeature } from './live-stream.js';
import type { LiveBridge, LiveFeature, LiveStreamHandle } from './live-stream.js';
import { liveCapture } from './live-capture.js';
import type { LiveCapture } from './live-capture.js';
import { liveSound } from './live-sound.js';
import { useContentOrigin } from './provider.js';
import { cell, perBridge, whileUsed } from './per-bridge.js';
import { sentenceOf } from './sentence.js';
import { beginScope } from './scope.js';
import { liveVideo } from './live-video.js';
import type { VideoGateProfile } from '@lloyal-labs/media';
import type { VideoSource, VideoSourceKind } from './video-capture.js';

export type ListeningPhase = LiveViewPhase;

/** A stretch of what was said on the call: the person's as the harness heard it, and a participant's of the
 *  harness's as it was spoken. While the person is still saying it its text is replaced as more is heard; once
 *  `final`, it stands. */
export interface Caption {
  id: string;
  /** Who said it: the person, or a participant the harness speaks as. */
  participant: string;
  text: string;
  final: boolean;
  /** What was handed over with it, where the person typed it: roots in the content store. */
  attachments?: LiveHeard['attachments'];
}

export interface ListeningOptions {
  /** Bundler-resolved asset URL of the worklet, the one dictation is given. */
  workletUrl: string;
  /** How the call's video is captured and grouped. */
  video?: {
    /** Consecutive frames in one group: 1 for a single-frame model, 2 for a fused pair. Default 2. */
    groupSize?: 1 | 2;
    /** Override the gate profile for a source. */
    gates?: Partial<Record<VideoSourceKind, VideoGateProfile>>;
  };
}

/** Listening as a control sees it: one state shared by the page, and the actions on it. */
export interface Listening {
  /** Whether the harness hears here; undefined until it has answered, so a control can keep its place from first
   *  paint and only switch on. */
  enabled?: boolean;
  /** The harness hears and can be asked right now. */
  available: boolean;
  phase: ListeningPhase;
  /** What has been said on the call since it started, by everyone on it, in the order it began. */
  captions: readonly Caption[];
  /** How loud the microphone is now, from 0 to 1. */
  level: number;
  /** How loud a voice the harness speaks as is sounding here at this moment, from 0 to 1, by its track on the
   *  stream; 0 when nothing of it is. A reading rather than state, since it changes faster than a view draws: a
   *  control that follows it reads it each time it draws. */
  voiceLevel(track: string): number;
  /** Whether the person is muted. The microphone stays open and the track goes on, as silence, so the harness hears
   *  nothing and still knows how long nothing was said. */
  muted: boolean;
  /** One sentence for the person; the next start clears it. */
  error?: string;
  /** Open the microphone and listen. What the last listening heard is cleared. */
  start(): void;
  /** Let the microphone go. What was said stays, and what was being said is still finished. */
  stop(): void;
  /** Mute the person, or let them be heard again. A new call starts unmuted. `by` names who muted. */
  mute(muted: boolean, by?: string): void;
  /** Say something in writing on the call: it is heard on the person's track as if they had said it, with whatever
   *  they hand over with it, roots already in the content store. Nothing is sent once the call is over. */
  write(text: string, attachments?: LiveWrite['attachments']): void;
  /** Which video source is streaming on the call, or null when video is off. Camera starts off. */
  video: VideoSourceKind | null;
  /** Whether the harness offers vision here; undefined until it has answered. */
  videoEnabled?: boolean;
  /** Video can be started right now: vision is offered, the call can be made, and a content origin is known. */
  videoAvailable: boolean;
  /** Start a video source on the call. Takes ownership of `source.track`: callers keeping a local preview tile pass
   *  `previewTrack.clone()`. Stops it on stop, switch, hang-up, unmount, or immediately if no call is live or video
   *  is unavailable. Switching source ends the old track before opening the new one. */
  startVideo(source: VideoSource): void;
  /** Stop the active video source without ending the call's audio. */
  stopVideo(): void;
}

type State = Pick<Listening, 'phase' | 'captions' | 'level' | 'muted' | 'error' | 'video'>;

/** Where a call leaves the listening when it hangs up. */
type HungUp = Extract<ListeningPhase, 'idle' | 'error'>;

const IDLE: State = { phase: 'idle', captions: [], level: 0, muted: false, video: null };

/** The view's own track on its stream: the user's voice, named for whose it is as the agent's is. */
const USER = { track: 'user', participant: 'user' } as const;

/** What a view hears: the one microphone every control shares. The last control to leave lets it go. */
interface Listener extends LiveFeature<State> {
  start(workletUrl: string, sampleRate: number, video?: ListeningOptions['video'], ocr?: boolean): void;
  stop(): void;
  mute(muted: boolean, by: string): void;
  write(text: string, attachments?: LiveWrite['attachments']): void;
  voiceLevel(track: string): number;
  startVideo(source: VideoSource, origin: string): void;
  stopVideo(): void;
}

/** One call, as the listening holds it. */
interface Call {
  /** Its microphone is still open. */
  live(): boolean;
  /** Hang up: the microphone and the audio device go and the call's track ends, so the call is over once the
   *  harness has said the last of what was being said on it, or at once where it sent nothing. What was said
   *  stays. */
  hangUp(to: HungUp, error?: string): void;
  /** The call is over now: hung up if it was not, and its stream let go. */
  over(): void;
  /** Mute the person, or let them be heard again: the microphone is told, as soon as it is open. */
  mute(muted: boolean, by?: string): void;
  /** What the person typed, sent on their track while the microphone is open. */
  write(text: string, attachments?: LiveWrite['attachments']): void;
  /** How loud a track of the harness's is sounding on the call's audio device; 0 once the device is let go. */
  voiceLevel(track: string): number;
  /** Start a video source, taking ownership of its track. */
  startVideo(source: VideoSource, origin: string): void;
  /** Stop the active video source. */
  stopVideo(): void;
}

function listenerOver(live: LiveStreamHandle): Listener {
  const state = cell<State>(IDLE);
  /** The call in hand, from its start until the next one starts or the last control leaves. */
  let call: Call | undefined;

  /** A telling of what is being said takes the place of the last under its id. */
  const captioned = (caption: Caption): void => {
    const { captions } = state.get();
    const { id } = caption;
    const known = captions.some((existing) => existing.id === id);
    state.set({ ...state.get(), captions: known ? captions.map((existing) => (existing.id === id ? caption : existing)) : [...captions, caption] });
  };

  /** A call, from the gesture that started it: the microphone captured at the harness's rate and sent as the view's
   *  track, the harness's voice heard on an audio device of its own, and what is said captioned. Whatever it is
   *  told is about itself, so nothing it does needs to ask which call is in hand. */
  function calling(workletUrl: string, sampleRate: number, videoOptions?: ListeningOptions['video'], ocr = false): Call {
    const scope = beginScope();
    // How far the harness's voice has sounded here is what tells the harness what was heard.
    const sound = liveSound(live, { played: (track, sample) => live.send({ type: 'played', track, sample }) });
    /** Live while its microphone is open, finishing while the harness says the last of it, then gone. */
    let phase: 'live' | 'finishing' | 'gone' = 'live';
    const video = liveVideo({
      live,
      ...(videoOptions !== undefined ? { video: videoOptions } : {}),
      ...(ocr ? { ocr: true } : {}),
      onState: (source) => state.set({ ...state.get(), video: source }),
      onError: (error) => {
        if (phase === 'live') state.set({ ...state.get(), error: sentenceOf(error, 'The video could not be started.') });
      },
    });
    /** What someone on the call said, as a caption: whose it is is whose its track is on the stream. */
    const said = (track: string, id: string, text: string, final: boolean, attachments?: Caption['attachments']): void =>
      captioned({ id, participant: live.track(track)?.participant ?? track, text, final, ...(attachments ? { attachments } : {}) });

    const leaveSound = live.use(sound.heard);
    const leaveStream = live.use({
      hearing: ({ id, track, text }) => said(track, id, text, false),
      heard: ({ id, track, text, attachments }) => said(track, id, text, true, attachments),
      // What a participant the harness speaks as said is captioned once it is said.
      spoken: ({ requestId, track, text }) => said(track, requestId, text, true),
      // The harness has said the last of the call's track.
      end: ({ track }) => {
        if (track === USER.track) over();
        else video.ended(track);
      },
      // The stream going from under an open microphone is something the person is told.
      ended: (why) => {
        hangUp('error', why ?? 'The live stream ended.', 'lost', false);
        release();
      },
    });

    /** The call lets its stream go. */
    function release(): void {
      if (phase === 'gone') return;
      phase = 'gone';
      video.close();
      leaveStream();
      leaveSound();
    }
    function hangUp(to: HungUp, error?: string, microphone: 'released' | 'refused' | 'lost' = 'released', observe = true): void {
      if (phase !== 'live') return;
      video.stop(true);
      phase = 'finishing';
      void scope.halt().catch(() => undefined);
      sound.close();
      state.set({ captions: state.get().captions, level: 0, muted: false, phase: to, video: null, ...(error !== undefined ? { error } : {}) });
      if (observe) {
        live.report({ kind: 'microphone', state: microphone, ...(error !== undefined ? { detail: error } : {}) });
        live.report({ kind: 'phase', phase: to, ...(error !== undefined ? { detail: error } : {}) });
      }
      if (!live.end(USER.track)) release();
    }
    function over(): void {
      hangUp('idle');
      release();
    }

    // Taken in the gesture that started the call, which is where a browser lets an audio device start.
    state.set({ phase: 'starting', captions: [], level: 0, muted: false, video: null });
    live.open();
    if (phase === 'live') {
      live.report({ kind: 'phase', phase: 'starting' });
      live.report({ kind: 'microphone', state: 'opening' });
      sound.open();
    }
    /** Only a call whose microphone is open has anything to say of it. */
    const whileLive = <A extends unknown[]>(act: (...args: A) => void) => (...args: A): void => { if (phase === 'live') act(...args); };
    /** The microphone, once it is open: muting is done where the sound is recorded, so nothing heard while muted is
     *  ever handed on, and each piece it hands on is sent as it is. */
    let recording: LiveCapture | undefined;
    if (phase === 'live') {
      scope.run(function* () {
        const opened = yield* liveCapture({
          workletUrl,
          sampleRate,
          onSound: whileLive((samples, level) => {
            live.sound({ ...USER, sampleRate }, samples);
            state.set({ ...state.get(), level });
          }),
          onLost: whileLive((error) => hangUp('error', error.message, 'lost')),
        });
        recording = opened;
        if (!scope.active) return;
        // Muted while it was opening: it is told now.
        if (state.get().muted) opened.mute(true);
        state.set({ ...state.get(), phase: 'listening' });
        live.report({ kind: 'microphone', state: 'open' });
        live.report({ kind: 'phase', phase: 'listening' });
        yield* suspend();
      }).then(
        undefined,
        whileLive((error: unknown) => hangUp('error', sentenceOf(error, 'The microphone could not be opened.'), 'refused')),
      );
    }
    const mute = whileLive((muted: boolean, by: string) => {
      state.set({ ...state.get(), muted });
      recording?.mute(muted);
      live.report({ kind: 'mute', muted, by });
    });
    const write = whileLive((text: string, attachments?: LiveWrite['attachments']) => live.write({ ...USER, sampleRate }, text, attachments));
    return {
      live: () => phase === 'live',
      hangUp,
      over,
      mute,
      write,
      voiceLevel: sound.level,
      startVideo: (source, origin) => video.start(source, origin, phase === 'live'),
      stopVideo: () => video.stop(true),
    };
  }

  return {
    subscribe: state.subscribe,
    state: state.get,
    // The last control leaving takes the call with it, and nobody is left to see its last words.
    attach: whileUsed(() => () => {
      call?.over();
      call = undefined;
      state.set(IDLE);
    }),
    start(workletUrl, sampleRate, video, ocr = false) {
      if (call?.live()) return;
      // A call still finishing is over: this one is a stream of its own.
      call?.over();
      call = calling(workletUrl, sampleRate, video, ocr);
    },
    stop() {
      call?.hangUp('idle');
    },
    mute(muted, by = 'caller') {
      call?.mute(muted, by);
    },
    write(text, attachments) {
      call?.write(text, attachments);
    },
    voiceLevel: (track) => call?.voiceLevel(track) ?? 0,
    startVideo(source, origin) {
      if (!call) { source.track.stop(); return; }
      call.startVideo(source, origin);
    },
    stopVideo() {
      call?.stopVideo();
    },
  };
}

/** One listener for each bridge, on a stream of its own, so every control in a view shares one microphone. */
const listenerFor = perBridge((bridge: LiveBridge): Listener => listenerOver(liveStream(bridge)));

/** Listening, for a control. Every control in the view shares what is heard. */
export function useListening({ workletUrl, video }: ListeningOptions): Listening {
  const { feature: listener, state, capability, enabled, available } = useLiveFeature(listenerFor, 'transcription');
  const live = useLive();
  const origin = useContentOrigin();
  const vision = live.capabilities?.enabled ? live.capabilities.vision : undefined;
  const ocr = live.capabilities?.enabled ? live.capabilities.ocr === true : false;
  const videoEnabled = live.enabled === undefined ? undefined : live.enabled && vision === true;
  const videoAvailable = videoEnabled === true && available && origin !== null;
  return {
    enabled,
    available,
    ...state,
    videoEnabled,
    videoAvailable,
    start: () => {
      if (!available || !capability) return;
      listener.start(workletUrl, capability.sampleRate, video, ocr);
    },
    stop: listener.stop,
    mute: listener.mute,
    write: listener.write,
    voiceLevel: listener.voiceLevel,
    startVideo: (source) => {
      if (!videoAvailable || origin === null) { source.track.stop(); return; }
      listener.startVideo(source, origin);
    },
    stopVideo: listener.stopVideo,
  };
}
