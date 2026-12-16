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
import type { LiveHandlers, LiveStreamHandle } from './live-stream.js';
import { livePlayback } from './live-playback.js';
import type { LivePlayback } from './live-playback.js';

export interface LiveSoundOptions {
  /** Whether these samples are to be heard. All are, unless this says otherwise. */
  wanted?(audio: LiveAudio): boolean;
  /** Told as samples are given to the audio device. */
  onSound?(): void;
  /** Told each time nothing given to the audio device is left to sound: the last of it has sounded, or a hush has
   *  dropped what was left. */
  onIdle?(): void;
  /** Told how far a track has sounded: as each piece of it ends, and when it is hushed. */
  played?(track: string, sample: number): void;
}

export interface LiveSound {
  /** What it does as a user of the stream: it plays the samples that are wanted, at the rate their track was
   *  announced at on the stream, and drops what it has not sounded of a track the engine hushes. */
  readonly heard: Pick<LiveHandlers, 'audio' | 'hushed'>;
  /** Take the audio device. A page calls this from the gesture that asked for sound, where a browser lets one
   *  start. Nothing sounds before it; with a device already held it changes nothing. */
  open(): void;
  /** Whether something given to the audio device has yet to sound. */
  sounding(): boolean;
  /** How loud a track is sounding at this moment, from 0 to 1; 0 while no audio device is held. */
  level(track: string): number;
  /** Stop sounding at once and drop what was still to sound. The audio device is kept. */
  stop(): void;
  /** Let the audio device go. Nothing sounds until it is opened again. */
  close(): void;
}

/** The sound of a stream: `live` is the stream it is heard on, which knows each track's rate. */
export function liveSound(live: Pick<LiveStreamHandle, 'track' | 'report'>, { wanted = () => true, onSound, onIdle, played }: LiveSoundOptions = {}): LiveSound {
  let playback: LivePlayback | undefined;
  const settle = (): void => { onIdle?.(); live.report({ kind: 'idle' }); };

  return {
    heard: {
      audio(audio) {
        const rate = live.track(audio.track)?.sampleRate;
        if (!playback || rate === undefined || !wanted(audio)) return;
        playback.play(audio.track, { startSample: audio.startSample, pcm: audio.pcm }, rate);
        onSound?.();
      },
      hushed({ track }) {
        if (!playback) return;
        const sounding = playback.sounding();
        playback.stop(track);
        played?.(track, playback.played(track));
        // A hush that leaves nothing to sound ends what was sounding, as its last piece ending would have.
        if (sounding && !playback.sounding()) settle();
      },
    },
    open() {
      if (playback) return;
      playback = livePlayback();
      live.report({ kind: 'output', state: 'opened', ...playback.device });
      playback.onIdle(settle);
      playback.onScheduled(({ audioTime, ...event }) => live.report(event, audioTime));
      playback.onDropped(({ audioTime, ...event }) => live.report(event, audioTime));
      if (played) playback.onPlayed(played);
    },
    sounding: () => playback?.sounding() ?? false,
    level: (track) => playback?.level(track) ?? 0,
    stop() {
      playback?.stop();
    },
    close() {
      if (playback) live.report({ kind: 'output', state: 'closed' });
      playback?.close();
      playback = undefined;
    },
  };
}
