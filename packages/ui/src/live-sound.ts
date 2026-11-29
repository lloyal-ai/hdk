/**
 * What the engine sounds on a live stream, heard in the view.
 *
 * The engine announces each of its tracks before its first samples and then sends them in order. This plays them
 * as they arrive, each track in its own place, on one audio device taken in the gesture that asked for sound. It is
 * a user of the stream in its own right: whatever is done on a stream that has a voice on it hears that voice by
 * using this beside itself.
 *
 * Framework-free.
 *
 * @category UI
 */
import type { LiveAudio } from '@lloyal-labs/binding';
import type { LiveHandlers } from './live-stream.js';
import { livePlayback } from './live-playback.js';
import type { LivePlayback } from './live-playback.js';

export interface LiveSoundOptions {
  /** Whether these samples are to be heard. All are, unless this says otherwise. */
  wanted?(audio: LiveAudio): boolean;
  /** Told as samples are given to the audio device. */
  onSound?(): void;
  /** Told each time everything given to the audio device has sounded. */
  onIdle?(): void;
}

export interface LiveSound {
  /** What it does as a user of the stream: it learns each track's rate, plays the samples that are wanted, and
   *  forgets the tracks of a stream that has ended. */
  readonly heard: Pick<LiveHandlers, 'track' | 'audio' | 'ended'>;
  /** Take the audio device. A page calls this from the gesture that asked for sound, where a browser lets one
   *  start. Nothing sounds before it; with a device already held it changes nothing. */
  open(): void;
  /** Whether something given to the audio device has yet to sound. */
  sounding(): boolean;
  /** Stop sounding at once and drop what was still to sound. The audio device is kept. */
  stop(): void;
  /** Let the audio device go. Nothing sounds until it is opened again. */
  close(): void;
}

export function liveSound({ wanted = () => true, onSound, onIdle }: LiveSoundOptions = {}): LiveSound {
  let playback: LivePlayback | undefined;
  /** The sample rate each track of the stream announced. */
  const rates = new Map<string, number>();
  let sounding = false;

  return {
    heard: {
      track: ({ track, sampleRate }) => { rates.set(track, sampleRate); },
      audio(audio) {
        const rate = rates.get(audio.track);
        if (!playback || rate === undefined || !wanted(audio)) return;
        playback.play(audio.track, { startSample: audio.startSample, pcm: audio.pcm }, rate);
        sounding = true;
        onSound?.();
      },
      ended: () => { rates.clear(); },
    },
    open() {
      if (playback) return;
      playback = livePlayback();
      playback.onIdle(() => {
        sounding = false;
        onIdle?.();
      });
    },
    sounding: () => sounding,
    stop() {
      playback?.stop();
      sounding = false;
    },
    close() {
      playback?.close();
      playback = undefined;
      sounding = false;
    },
  };
}
