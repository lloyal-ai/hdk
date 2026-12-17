/**
 * The runtimes a block may choose, one list.
 *
 * The config schema's choices, the provider row's table keys and the default all read this, so naming a runtime
 * is one edit rather than three that must agree.
 *
 * @category Rig
 */
export const TRANSCRIPTION_RUNNERS = ['llamacpp', 'sherpa', 'cactus'] as const;

export type TranscriptionRunner = (typeof TRANSCRIPTION_RUNNERS)[number];
