/** A length or a time as the briefing and the tools give it to the model: seconds, to the tenth, the unit `watch`
 *  takes its span in. */
export const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
