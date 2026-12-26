/**
 * The live commands, for a harness to serve beside its own.
 *
 * The command wire only describes, opens and closes a stream. Opening one answers an address; the view asks its
 * shell for that address's channel, the shell hands the engine the other end, and from then on everything
 * addressed to the stream travels on that channel.
 *
 * Each stream runs in its own task under the group, so speaking never stops a run and a Stop of the run does not
 * reach a stream. A stream ends when it is closed, when its view goes away, or with the session; however it ends,
 * what it was speaking is let go and its channel is closed before it is said to be closed.
 *
 * @category Live
 */
import { randomUUID } from 'node:crypto';
import { ensure, race, resource, scoped, useScope, withResolvers } from 'effection';
import type { Operation } from 'effection';
import { isRequestId, liveAddress } from '@lloyal-labs/binding';
import type { LiveCapabilities, LiveCommand, LiveEvent, LiveRetainedTrack, LiveStreamEvent } from '@lloyal-labs/binding';
import { LiveChannelsCtx, Services } from '@lloyal-labs/rig';
import type { CommandGroup } from '@lloyal-labs/rig';
import type { TranscriptionPolicy } from '@lloyal-labs/rig';
import { reason } from './reason';
import { transcriptionListener } from './listening';
import type { Listener } from './listening';
import { heardFrom, serveStream } from './stream';
import { currentTrace, openStreamTrace, sendStreamEvent } from './trace';
import { StreamRecording } from './recording';
import type { RetentionResult } from './recording';
import type { LiveStream, LiveJoinContext, StreamChannel, StreamServing, StreamSpeech } from './stream';
import type { LivePerceptionOptions } from './perception';

/** What is heard on a stream is transcribed under the harness's transcription policy. */
export interface LiveCommandsOptions extends TranscriptionPolicy {
  wire: { send(event: LiveEvent): Operation<void> };
  /** Whether streams are kept: `asked` keeps one whose view asked, `always` keeps every stream, absent keeps none. */
  retain?: 'asked' | 'always';
  /** What each bound model is called where a view names it. */
  models?: { speech?: string; transcription?: string };
  /** Listeners of the harness's own, beside the transcriber: each hears every track a view sends at its rate. */
  listeners?: readonly Listener[];
  /** The stream's live perception window, when the harness wants one. */
  perception?: LivePerceptionOptions;
  /** What the harness does on a stream. It is run once for each stream that opens, handed the stream, and ended
   *  with it: whatever it started on the stream goes when the stream does. */
  join?: (stream: LiveStream, context: LiveJoinContext) => Operation<void>;
  /** Whether the live consumer reads the 1280px detail frame and supplies its OCR text. Only when the harness
   *  also has vision and sets this is the `ocr` capability advertised and screen capture allowed to use 640px
   *  prefill frames. */
  ocrDetail?: boolean;
}

/** What a view is told of the services a stream carries. */
type Offered = Omit<Extract<LiveCapabilities, { enabled: true }>, 'enabled' | 'retain'>;

/** What one bound thing brings to a stream: how the stream is served with it, and what a view is told of it. */
interface Carried {
  speaking?: StreamSpeech;
  listeners?: readonly Listener[];
  offered?: Offered;
}

/** What a view may ask for beyond what the harness does by itself: an utterance spoken in a voice the view brings. */
const ADMITS = { voice: false } as const;

/** One rule for a retain mode and a view's request: what it advertises, whether it refuses the request, whether it keeps. */
function retentionOf(mode: 'asked' | 'always' | undefined, asked: boolean): { advertise: boolean; refuse: boolean; keep: boolean } {
  if (mode === undefined) return { advertise: false, refuse: asked, keep: false };
  if (mode === 'always') return { advertise: true, refuse: false, keep: true };
  return { advertise: true, refuse: false, keep: asked };
}

/** A stream that has been opened: the channel handed over for it, and how it is told to close. */
interface Opened {
  /** Its channel, from the moment it arrives: whatever becomes of the stream, this is what gets closed. */
  held?: StreamChannel;
  arrive(channel: StreamChannel): void;
  close(): void;
}

/** The commands that describe, open and close a live stream. */
export function useLiveCommands({ wire, retain, models = {}, listeners = [], perception, join, bias, transcript, ocrDetail = false }: LiveCommandsOptions): Operation<CommandGroup<LiveCommand>> {
  return resource(function* (provide) {
    const owner = yield* useScope();
    const { speech, transcription, 'transcription-turn-detection': turns, vision, ocr } = (yield* Services.get()) ?? {};
    const arriving = yield* LiveChannelsCtx.get();
    // Everything a stream would carry, each said once: a bound service brings how it is served and what is told
    // of it, and the harness's own listeners bring themselves.
    const carried: Carried[] = [
      speech ? {
        speaking: { speech, voice: ADMITS.voice },
        offered: { speech: { model: models.speech ?? 'Speech', sampleRate: speech.sampleRate, voice: ADMITS.voice } },
      } : {},
      transcription?.live ? {
        listeners: [transcriptionListener(transcription.live, { bias, transcript }, turns)],
        offered: { transcription: { model: models.transcription ?? 'Transcription', sampleRate: transcription.live.sampleRate, bias: transcription.bias } },
      } : {},
      { listeners },
      ...(vision ? [{ offered: { vision: true as const } }] : []),
      ...(vision && ocr && ocrDetail ? [{ offered: { ocr: true as const } }] : []),
    ];
    const speaking = carried.find((part) => part.speaking)?.speaking;
    const hearing = carried.flatMap((part) => part.listeners ?? []);
    const offered = carried.flatMap((part) => part.offered ? [part.offered] : []);
    const carriedSomething = speaking !== undefined || hearing.length > 0 || offered.some((offer) => 'vision' in offer);
    // A stream is offered where this session's placement can hand over its channel and something would be
    // carried on it; the derived carried pieces are the one statement of what can be carried.
    const serving: StreamServing | undefined = arriving && carriedSomething
      ? { speaking, listeners: hearing, ...(perception ? { perception } : {}), join }
      : undefined;
    const capabilities: LiveCapabilities = serving
      ? Object.assign({ enabled: true as const, retain: retentionOf(retain, false).advertise }, ...offered)
      : { enabled: false };
    const streams = new Map<string, Opened>();

    // A channel belongs to the stream it is addressed to, once. One for an address nobody opened, or a second
    // for a stream that has its channel, has nobody to serve it and is closed.
    const stopArriving = arriving?.onChannel((stream, channel) => {
      const opened = streams.get(stream);
      if (!opened || opened.held) return channel.close();
      opened.arrive(heardFrom(channel));
    });
    yield* ensure(() => { stopArriving?.(); });

    /** What a stream opened by this command is served with and whether it is kept, or the sentence that refuses it. */
    function admitted(command: Extract<LiveCommand, { type: 'live:open' }>): { serving: StreamServing; retained: boolean } | { refused: string } {
      if (!serving) return { refused: 'Nothing live is available here.' };
      const policy = retentionOf(retain, command.retain === true);
      if (policy.refuse) return { refused: 'This app does not keep live streams.' };
      return { serving, retained: policy.keep };
    }

    yield* provide({
      handlers: {
        *'live:describe'() {
          yield* wire.send({ type: 'live:capabilities', capabilities });
        },
        *'live:open'(command) {
          if (!isRequestId(command.requestId)) return;
          const { requestId } = command;
          const admission = admitted(command);
          if ('refused' in admission) {
            (yield* currentTrace()).write({ type: 'stream:refused', requestId, reason: admission.refused });
            yield* wire.send({ type: 'live:error', requestId, message: admission.refused });
            return;
          }
          const { serving, retained: kept } = admission;
          const stream = liveAddress(randomUUID());
          const arrived = withResolvers<StreamChannel>();
          /** Settled when the stream is told to close, with the reason if whoever closed it gave one. */
          const closing = withResolvers<string | undefined>();
          const opened: Opened = {
            arrive(channel) {
              opened.held = channel;
              arrived.resolve(channel);
            },
            close: () => closing.resolve(undefined),
          };
          streams.set(stream, opened);
          yield* owner.spawn(function* () {
            const trace = yield* openStreamTrace(stream);
            const recording = new StreamRecording(kept);
            let closed = false;
            let channelClosed = false;
            const closeChannel = (): void => {
              if (channelClosed) return;
              channelClosed = true;
              opened.held?.channel.close();
            };
            const closeStream = function* (message?: string, announce = false): Operation<void> {
              if (closed) return;
              closed = true;
              streams.delete(stream);
              const retention = yield* recording.finish();
              if (message !== undefined && opened.held) sendStreamEvent(opened.held.channel, trace, { type: 'closed', message });
              closeChannel();
              trace.write({
                type: 'stream:closed',
                ...(message !== undefined ? { reason: message } : {}),
                retained: retention.retained,
                ...(retention.failed.length > 0 ? { retentionFailed: retention.failed } : {}),
              });
              if (announce) yield* wire.send({ type: 'live:closed', stream, retained: retention.retained });
            };
            yield* ensure(function* () { yield* closeStream(); });
            trace.write({ type: 'stream:opened', requestId, retained: kept });
            function* served(): Operation<void> {
              const channel = yield* arrived.operation;
              trace.write({ type: 'stream:connected' });
              yield* scoped(function* () {
                yield* serveStream(channel, serving, { address: stream, retained: kept, close: closing.resolve }, trace, recording);
              });
            }
            let message: string | undefined;
            try {
              yield* wire.send({ type: 'live:opened', requestId, stream });
              message = (yield* race([closing.operation, served()])) ?? undefined;
            } catch (error) {
              message = reason(error);
            }
            yield* closeStream(message, true);
          });
        },
        *'live:close'({ stream }) {
          // Forgotten at once, so a channel that arrives while the stream is still ending finds nobody and is closed.
          const opened = streams.get(stream);
          streams.delete(stream);
          opened?.close();
        },
      },
    });
  });
}
