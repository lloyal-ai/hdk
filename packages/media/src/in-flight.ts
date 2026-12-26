/** One set of promises a boundary tracks and drains before releasing what they use. */
export interface InFlight {
  track<T>(promise: Promise<T>): Promise<T>;
  drain(): Promise<unknown>;
}

export function createInFlight(): InFlight {
  const pending = new Set<Promise<unknown>>();
  return {
    track(promise) {
      pending.add(promise);
      void promise.then(() => pending.delete(promise), () => pending.delete(promise));
      return promise;
    },
    drain() {
      return Promise.allSettled([...pending]);
    },
  };
}
