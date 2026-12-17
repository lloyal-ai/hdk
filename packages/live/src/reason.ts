/**
 * Why something failed, as the sentence a view is shown: on a stream that closed for a reason, and on an utterance
 * that could not be spoken.
 *
 * @category Live
 */
export const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
