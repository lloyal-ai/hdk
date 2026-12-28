/** The stream-owned track-end lifecycle: subscribers forget track state synchronously before the end fact is recorded. */
export interface TrackLifecycle extends TrackEnds {
  /** End a track generation, notifying every subscriber. */
  end(track: string): void;
}

/** The read-only subscription side of the track lifecycle. */
export interface TrackEnds {
  /** Subscribe to track ends; returns the unsubscribe function. */
  onEnd(listener: (track: string) => void): () => void;
}

export function createTrackLifecycle(): TrackLifecycle {
  const listeners = new Set<(track: string) => void>();
  return {
    onEnd(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    end(track) {
      for (const listener of [...listeners]) listener(track);
    },
  };
}
