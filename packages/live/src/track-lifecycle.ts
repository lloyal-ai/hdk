/** The stream-owned track-end lifecycle: subscribers forget track state synchronously before the end fact is recorded. */
export interface TrackLifecycle extends TrackEnds {
  /** End a track generation, notifying every subscriber once. */
  end(track: string): void;
}

/** The read-only subscription side of the track lifecycle. */
export interface TrackEnds {
  /** Subscribe to track ends; returns the unsubscribe function. */
  onEnd(listener: (track: string) => void): () => void;
  /** Whether this track generation has ended. */
  ended(track: string): boolean;
}

export function createTrackLifecycle(): TrackLifecycle {
  const listeners = new Set<(track: string) => void>();
  const ended = new Set<string>();
  return {
    onEnd(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ended(track) {
      return ended.has(track);
    },
    end(track) {
      if (ended.has(track)) return;
      ended.add(track);
      for (const listener of [...listeners]) listener(track);
    },
  };
}
