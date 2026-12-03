/**
 * An error, as what a person is told.
 *
 * @category UI
 */

/** The sentence an error carries, or the one to say when it carries none. */
export const sentenceOf = (error: unknown, otherwise: string): string => (error instanceof Error && error.message ? error.message : otherwise);
