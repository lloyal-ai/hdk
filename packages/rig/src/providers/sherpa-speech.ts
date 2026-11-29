/**
 * Speech on sherpa-onnx: a pocket model, read from one bundle, speaking in the voice the bundle carries.
 *
 * A pocket model has no voice of its own. It reads a recording and speaks as that recording sounds, on every
 * utterance, so the voice is an input and changing it loads nothing. The bundle carries one, a harness may name its
 * own recording in its place, and a caller may give `speak` another for a single utterance.
 *
 * **One utterance at a time.** The engine is one handle, so utterances are made in the order they were asked for,
 * by one worker. A listener that leaves tells the engine to stop at its next chunk, and its leaving ends only once
 * the engine has let go of that utterance: nothing is still being made for a listener that is gone.
 *
 * @category Rig
 */
import { call, createQueue, each, ensure, resource, spawn, withResolvers } from 'effection';
import type { Operation, Queue, Subscription } from 'effection';
import { audioAdmission, resolveAudio } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { Attachments, waitUntilSettled } from '@lloyal-labs/lloyal-agents';
import { at, readManifest } from '../model-files';
import { audioFile } from './audio-file';
import { sherpaModule } from './sherpa';
import type { AddonDeps } from './addon';
import type { SherpaReadWave, SherpaWave } from './sherpa';
import type { Speech } from '../speech';
import type { ModelBlock } from './index';

export type SherpaSpeechLoadOpts = Partial<ModelBlock<'speech'>>;

/** The part of `sherpa-onnx-node` this provider uses. Passed in, so a test needs no native addon. */
export interface SherpaSpeechModule {
  readonly OfflineTts: new (config: unknown) => SherpaTts;
  readonly readWave: SherpaReadWave;
}

export interface SherpaTts {
  readonly sampleRate: number;
  generateAsync(request: {
    text: string;
    sid: number;
    speed: number;
    /** `false`: the default hands back memory the addon owns, which an Electron host refuses. */
    enableExternalBuffer: boolean;
    /** `extra` holds the settings one model family reads; a pocket model reads `temperature`. */
    generationConfig: { referenceAudio: Float32Array; referenceSampleRate: number; numSteps: number; extra?: Record<string, number | string> };
    /** Called with each chunk as it is made. Answering `0` stops the engine there. */
    onProgress(info: { samples: Float32Array }): number;
  }): Promise<unknown>;
}

/** The refinement steps every measurement and listening test of this model was made at. */
const STEPS = 5;

/** The sampling temperature the model's makers evaluate it at. The engine's own default is 0.7, where a pocket
 *  model repeats and drops words more often. */
const TEMPERATURE = 0.3;

/** What a recording given as a voice must meet: the same admission any recording meets. */
const VOICE_ADMISSION = audioAdmission();

/** How an utterance ended: the samples it came to, or what the engine said instead. */
type Ended = { readonly samples: number } | { readonly failed: unknown };

/** One utterance, from being asked for to the engine letting go of it. */
interface Utterance {
  readonly text: string;
  readonly voice: SherpaWave;
  readonly chunks: Queue<Float32Array, Ended>;
  /** The listener has gone, so the engine is told to stop at its next chunk, or never starts. */
  left: boolean;
  /** The engine has been handed it, so a listener that leaves waits for the engine to let go. */
  begun: boolean;
  readonly settled: ReturnType<typeof withResolvers<void>>;
}

/**
 * One speech service on sherpa-onnx, as a `resource()`: it lives as long as the scope that bound it.
 *
 * `modelDir` is a materialised bundle, so the files, the voice and the licence come from the model rather than from
 * a guess about its layout.
 */
export function createSherpaSpeech(
  modelDir: string,
  opts: SherpaSpeechLoadOpts = {},
  deps: AddonDeps<SherpaSpeechModule> = {},
): Operation<Speech> {
  return resource<Speech>(function* (provide) {
    const manifest = readManifest(modelDir, 'speech');
    if (manifest === null) throw new Error('sherpa: this directory is not a materialised bundle, so there is nothing to load');
    const sherpa = sherpaModule(deps);
    const file = (role: string): string => at(modelDir, manifest.files, role);
    const tts = new sherpa.OfflineTts({
      model: {
        pocket: {
          lmFlow: file('lmFlow'), lmMain: file('lmMain'), encoder: file('encoder'), decoder: file('decoder'),
          textConditioner: file('textConditioner'), vocabJson: file('vocabJson'), tokenScoresJson: file('tokenScoresJson'),
        },
        numThreads: 2,
        debug: 0,
      },
    });
    const own = sherpa.readWave(opts.voice?.path ?? file('voice'), false);

    const asked = createQueue<Utterance, never>();
    yield* spawn(function* () {
      for (const utterance of yield* each(asked)) {
        if (!utterance.left) {
          utterance.begun = true;
          let samples = 0;
          try {
            yield* waitUntilSettled(tts.generateAsync({
              text: utterance.text,
              sid: 0,
              speed: 1,
              enableExternalBuffer: false,
              generationConfig: { referenceAudio: utterance.voice.samples, referenceSampleRate: utterance.voice.sampleRate, numSteps: STEPS, extra: { temperature: TEMPERATURE } },
              onProgress: (info) => {
                if (utterance.left) return 0;
                samples += info.samples.length;
                // A copy: the addon does not say whether it reuses the array it hands a callback.
                utterance.chunks.add(Float32Array.from(info.samples));
                return 1;
              },
            }));
            utterance.chunks.close({ samples });
          } catch (failed) {
            utterance.chunks.close({ failed });
          }
        }
        utterance.settled.resolve();
        yield* each.next();
      }
    });

    /** A recording in the store, as the samples the engine reads a voice from. */
    function* recorded(voice: Attachment): Operation<SherpaWave> {
      const audio = resolveAudio(yield* Attachments.expect(), voice, VOICE_ADMISSION);
      return yield* audioFile(audio.bytes, path => call(() => sherpa.readWave(path, false)));
    }

    yield* provide({
      sampleRate: tts.sampleRate,
      speak: (text, voice) => resource<Subscription<Float32Array, { samples: number }>>(function* (heard) {
        const utterance: Utterance = {
          text,
          voice: voice ? yield* recorded(voice) : own,
          chunks: createQueue<Float32Array, Ended>(),
          left: false,
          begun: false,
          settled: withResolvers<void>(),
        };
        asked.add(utterance);
        yield* ensure(function* () {
          utterance.left = true;
          if (utterance.begun) yield* utterance.settled.operation;
        });
        yield* heard({
          *next() {
            const next = yield* utterance.chunks.next();
            if (next.done && 'failed' in next.value) throw next.value.failed;
            return next as IteratorResult<Float32Array, { samples: number }>;
          },
        });
      }),
    });
  });
}
