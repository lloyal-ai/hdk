/**
 * The half of a transcriber every runtime shares.
 *
 * A transcriber's shape is fixed by the contract — admit the recording, hand it to the decoder, report what
 * came back — and that shape does not vary by engine. What varies is one step: how the admitted audio becomes
 * words. So the frame owns the admission limits, the resolved audio, the result skeleton, the silence short
 * circuit and the bias accounting; a runtime supplies {@link TranscriberFrame.decode} and nothing else.
 *
 * @category Rig
 */
import { call } from 'effection';
import type { Operation } from 'effection';
import { audioAdmission, resolveAudio } from '@lloyal-labs/media';
import type { AdmittedAudio, AudioAdmission } from '@lloyal-labs/media';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { normalizeBiasTerms } from '@lloyal-labs/binding';
import type { BiasMechanism, AppliedBias, TranscriptBias, Transcription } from '@lloyal-labs/binding';
import type { Transcriber } from '../transcription';

/** What a decode step answers. The frame adds the admitted audio, its provenance and the bias it honoured. */
export interface Decoded {
  readonly text: string;
  readonly language?: string;
}

/** What one engine contributes. */
export interface TranscriberFrame {
  /** The block's own admission tuning; absent fields take the media defaults. */
  readonly tuning: Partial<AudioAdmission>;
  readonly bias: BiasMechanism;
  readonly provenance: Transcription['provenance'];
  /** Turn the admitted recording into words. Runs inside the caller's operation, so a halt reaches it. The
   *  frame's own limits arrive here because a decoder counts what it may read against them. */
  decode(audio: AdmittedAudio, bias: TranscriptBias | undefined, limits: Readonly<AudioAdmission>): Operation<Decoded>;
}

/** A transcriber built from a frame: every runtime differs only in `decode`. */
export function transcriberOf(frame: TranscriberFrame): Transcriber {
  // The four admission keys, taken here so a provider can hand over its block without the block's own tuning
  // reaching `audioAdmission`, which validates every field it is given.
  const { maxBytes, maxDurationSeconds, maxChannels, maxSampleRate } = frame.tuning;
  const limits = Object.freeze(audioAdmission({ maxBytes, maxDurationSeconds, maxChannels, maxSampleRate }));
  return {
    limits,
    bias: frame.bias,
    transcribe: (attachment, hint) => call(function* () {
      const store = yield* Attachments.expect();
      const audio = resolveAudio(store, attachment, limits);
      const result = {
        audio: audio.attachment,
        representation: audio.representation,
        durationSeconds: audio.metadata.durationSeconds,
        silent: audio.metadata.silent,
        provenance: frame.provenance,
      };
      // A recording admitted as silent has nothing to decode; the engine would report the same.
      if (audio.metadata.silent) return { ...result, text: '' };
      const heard = yield* frame.decode(audio, hint, limits);
      const terms = normalizeBiasTerms(hint).length;
      const applied: AppliedBias | undefined = terms > 0 ? { applied: frame.bias, terms } : undefined;
      return { ...result, ...heard, ...(applied ? { bias: applied } : {}) };
    }),
  };
}
