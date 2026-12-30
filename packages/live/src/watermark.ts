/** Keyed high-water marks: each key remembers the largest value advanced, and forget drops its lifecycle state. */
export interface Watermark {
  /** Latest value, globally or for one key. */
  get(key?: string): number;
  /** Advance a key's watermark when the value is newer. */
  advance(key: string, value: number): void;
  /** Forget a key's watermark when its lifecycle ends. */
  forget(key: string): void;
}

export function createWatermark(): Watermark {
  const values = new Map<string, number>();
  let max = -Infinity;
  return {
    get(key) {
      if (key !== undefined) return values.get(key) ?? -Infinity;
      return max;
    },
    advance(key, value) {
      if (value > (values.get(key) ?? -Infinity)) values.set(key, value);
      if (value > max) max = value;
    },
    forget(key) {
      const old = values.get(key);
      if (old === undefined) return;
      values.delete(key);
      if (old === max) max = Math.max(-Infinity, ...values.values());
    },
  };
}
