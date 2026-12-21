/**
 * A retained stream's tracks, kept as they pass and stored as WAVs when the stream ends.
 */
import { until } from 'effection';
import type { Operation } from 'effection';
import type { LiveRetainedTrack, LiveTrack } from '@lloyal-labs/binding';
import { audioAdmission, pcm16Wav, WAV_HEADER_BYTES } from '@lloyal-labs/media';
import { createAudioIngress } from '@lloyal-labs/media/node';
import { Attachments } from '@lloyal-labs/lloyal-agents';

/** How long one stream's recording may last; four hours is the long-call bound. */
const RECORDING_SECONDS = 4 * 60 * 60;

/** The admission a kept stream's tracks are stored under, composed from media's WAV framing and admission. */
function recordingAdmission(sampleRate: number) {
  return audioAdmission({ maxBytes: WAV_HEADER_BYTES + sampleRate * RECORDING_SECONDS * 2, maxDurationSeconds: RECORDING_SECONDS, maxChannels: 1, maxSampleRate: sampleRate });
}

export interface RetentionResult {
  retained: LiveRetainedTrack[];
  failed: { track: string; error: string }[];
}

interface RecordedTrack {
  track: string;
  participant: string;
  sampleRate: number;
  chunks: Float32Array[];
  samples: number;
  maxSamples: number;
}

export class StreamRecording {
  private readonly tracks = new Map<string, RecordedTrack>();
  private result: RetentionResult | null = null;

  constructor(private readonly retained: boolean) {}

  /** Start keeping a track from its first sample. */
  announce(track: LiveTrack): void {
    if (!this.retained || this.tracks.has(track.track) || track.kind === 'video') return;
    const admission = recordingAdmission(track.sampleRate);
    this.tracks.set(track.track, { track: track.track, participant: track.participant, sampleRate: track.sampleRate, chunks: [], samples: 0, maxSamples: Math.floor(admission.maxDurationSeconds * track.sampleRate) });
  }

  /** Keep one chunk of a track as it passed. */
  append(track: string, pcm: Float32Array): void {
    const recording = this.tracks.get(track);
    if (!recording) return;
    const remaining = recording.maxSamples - recording.samples;
    if (remaining <= 0) return;
    const chunk = pcm.length > remaining ? pcm.slice(0, remaining) : pcm.slice();
    recording.chunks.push(chunk);
    recording.samples += chunk.length;
  }

  /** Write and store every kept track once; a track that fails to store is reported without failing the stream. */
  *finish(): Operation<RetentionResult> {
    if (this.result !== null) return this.result;
    const retained: LiveRetainedTrack[] = [];
    const failed: { track: string; error: string }[] = [];
    if (this.retained) {
      const store = yield* Attachments.expect();
      for (const recording of this.tracks.values()) {
        if (recording.samples === 0) continue;
        try {
          const joined = new Float32Array(recording.samples);
          let at = 0;
          for (const chunk of recording.chunks) { joined.set(chunk, at); at += chunk.length; }
          const bytes = pcm16Wav(joined, recording.sampleRate);
          const ingress = createAudioIngress(store, recordingAdmission(recording.sampleRate));
          const root = yield* until(ingress.ingest(bytes));
          retained.push({ track: recording.track, participant: recording.participant, sampleRate: recording.sampleRate, samples: recording.samples, root });
        } catch (error) {
          failed.push({ track: recording.track, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    this.result = { retained, failed };
    return this.result;
  }
}
