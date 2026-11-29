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
import { ensure, race, resource, useScope, withResolvers } from 'effection';
import type { Operation } from 'effection';
import { isRequestId, liveAddress } from '@lloyal-labs/binding';
import type { LiveCapabilities, LiveCommand, LiveEvent, LiveStreamEvent } from '@lloyal-labs/binding';
import { LiveChannelsCtx, Services } from '@lloyal-labs/rig';
import type { CommandGroup } from '@lloyal-labs/rig';
import type { TranscriptionPolicy } from '@lloyal-labs/rig';
import { reason } from './reason';
import { transcriptionListener } from './listening';
import type { Listener } from './listening';
import { heardFrom, serveStream } from './stream';
import type { LiveStream, StreamChannel, StreamServing, StreamSpeech } from './stream';

/** What is heard on a stream is transcribed under the harness's transcription policy. */
export interface LiveCommandsOptions extends TranscriptionPolicy {
  wire: { send(event: LiveEvent): Operation<void> };
  /** What each bound model is called where a view names it. */
  models?: { speech?: string; transcription?: string };
  /** Listeners of the harness's own, beside the transcriber: each hears every track a view sends at its rate. */
  listeners?: readonly Listener[];
  /** What the harness does on a stream. It is run once for each stream that opens, handed the stream, and ended
   *  with it: whatever it started on the stream goes when the stream does. */
  join?: (stream: LiveStream) => Operation<void>;
}

/** What a view is told of the services a stream carries. */
type Offered = Omit<Extract<LiveCapabilities, { enabled: true }>, 'enabled' | 'retain'>;

/** What one bound thing brings to a stream: how the stream is served with it, and what a view is told of it. */
interface Carried {
  speaking?: StreamSpeech;
  listeners?: readonly Listener[];
  offered?: Offered;
}

/** What a view may ask for beyond what the harness does by itself: a stream kept when it closes, an utterance
 *  spoken in a voice the view brings. */
const ADMITS = { retain: false, voice: false } as const;

/** A stream that has been opened: the channel handed over for it, and how it is told to close. */
interface Opened {
  /** Its channel, from the moment it arrives: whatever becomes of the stream, this is what gets closed. */
  held?: StreamChannel;
  arrive(channel: StreamChannel): void;
  close(): void;
}

/** The commands that describe, open and close a live stream. */
export function useLiveCommands({ wire, models = {}, listeners = [], join, bias, transcript }: LiveCommandsOptions): Operation<CommandGroup<LiveCommand>> {
  return resource(function* (provide) {
    const owner = yield* useScope();
    const { speech, transcription, 'transcription-turn-detection': turns } = (yield* Services.get()) ?? {};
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
    ];
    const speaking = carried.find((part) => part.speaking)?.speaking;
    const hearing = carried.flatMap((part) => part.listeners ?? []);
    // A stream is offered where this session's placement can hand over its channel and something would be
    // carried on it.
    const serving: StreamServing | undefined = arriving && (speaking || hearing.length > 0) ? { speaking, listeners: hearing, join } : undefined;
    const capabilities: LiveCapabilities = serving
      ? Object.assign({ enabled: true as const, retain: ADMITS.retain }, ...carried.map((part) => part.offered))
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

    /** What a stream opened by this command is served with, or the sentence that refuses it. */
    function admitted(command: Extract<LiveCommand, { type: 'live:open' }>): { serving: StreamServing } | { refused: string } {
      if (!serving) return { refused: 'Nothing live is available here.' };
      if (command.retain === true && !ADMITS.retain) return { refused: 'This app does not keep live streams.' };
      return { serving };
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
            yield* wire.send({ type: 'live:error', requestId, message: admission.refused });
            return;
          }
          const serving = admission.serving;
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
            function* served(): Operation<void> {
              yield* serveStream(yield* arrived.operation, serving, { address: stream, retained: command.retain === true, close: closing.resolve });
            }
            let message: string | undefined;
            try {
              // The address is said from here, by the task that will close whatever arrives for it: no channel
              // can be handed over for a stream that has not begun.
              yield* wire.send({ type: 'live:opened', requestId, stream });
              // The race returns once the loser has been torn down, so what was being spoken is let go before
              // the channel is closed, and the channel is closed before the stream is said to be closed.
              message = (yield* race([closing.operation, served()])) ?? undefined;
            } catch (error) {
              message = reason(error);
            } finally {
              streams.delete(stream);
              // Why it closed is the last thing said on the stream, so it reaches whoever holds it in order with
              // everything else said there.
              if (message !== undefined) opened.held?.channel.send({ type: 'closed', message } satisfies LiveStreamEvent);
              // Closed here and not by whoever was serving it: a channel that arrived as the stream was ending
              // was never taken up, and is closed all the same.
              opened.held?.channel.close();
            }
            yield* wire.send({ type: 'live:closed', stream });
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
