/**
 * A stop, not a failure.
 *
 * A caller ends a wait when its scope halts or its view sends Stop, and the resolver's answer is the same either way:
 * nothing was acquired, and that is not an error to report as one. This covers acquiring *and* answering — a
 * materialise stopped part-way is the same answer as a download stopped part-way — though the name still marks where
 * it began. It lives in its own module because the resolver and the formats it opens both need to name it without
 * importing each other.
 *
 * @category Rig
 */
export class Stopped extends Error {
  constructor() {
    super('the step was stopped');
    this.name = 'Stopped';
  }
}

/**
 * End the current step if the caller has stopped.
 *
 * One place decides that a stop is a stop: an aborted signal, a stream torn down by one, and the transform that
 * watches for one all come here, so no caller invents its own answer.
 */
export function stopped(signal?: AbortSignal): Stopped {
  return new Stopped();
}

/** Whether this failure is a stop rather than a fault — the one test every layer applies. */
export function isStop(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof Error && err.name === 'Stopped') || (err as { name?: string } | null)?.name === 'AbortError';
}
