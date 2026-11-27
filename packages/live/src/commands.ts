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
import type { LiveCapabilities, LiveCommand, LiveEvent } from '@lloyal-labs/binding';
import { LiveChannelsCtx, Services } from '@lloyal-labs/rig';
import type { CommandGroup } from '@lloyal-labs/rig';
import { heardFrom, serveStream } from './stream';
import type { StreamChannel, StreamSpeech } from './stream';

export interface LiveCommandsOptions {
  wire: { send(event: LiveEvent): Operation<void> };
  /** What the speech model is called where a view names it. */
  model?: string;
}

/** What a view may ask for beyond what the harness does by itself: a stream kept when it closes, an utterance
 *  spoken in a voice the view brings. */
const ADMITS = { retain: false, voice: false } as const;

/** A stream that has been opened: how its channel reaches it, and how it is told to close. */
interface Opened {
  arrived: boolean;
  arrive(channel: StreamChannel): void;
  close(): void;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The commands that describe, open and close a live stream. */
export function useLiveCommands({ wire, model = 'Speech' }: LiveCommandsOptions): Operation<CommandGroup<LiveCommand>> {
  return resource(function* (provide) {
    const owner = yield* useScope();
    const speech = (yield* Services.get())?.speech;
    // A stream is offered where this session's placement can hand over its channel and something is bound that it
    // would carry.
    const arriving = yield* LiveChannelsCtx.get();
    const speaking: StreamSpeech | undefined = arriving && speech ? { speech, voice: ADMITS.voice } : undefined;
    const capabilities: LiveCapabilities = speaking
      ? { enabled: true, retain: ADMITS.retain, speech: { model, sampleRate: speaking.speech.sampleRate, voice: speaking.voice } }
      : { enabled: false };
    const streams = new Map<string, Opened>();

    // A channel belongs to the stream it is addressed to, once. One for an address nobody opened, or a second
    // for a stream that has its channel, has nobody to serve it and is closed.
    const stopArriving = arriving?.onChannel((stream, channel) => {
      const opened = streams.get(stream);
      if (!opened || opened.arrived) return channel.close();
      opened.arrived = true;
      opened.arrive(heardFrom(channel));
    });
    yield* ensure(() => { stopArriving?.(); });

    /** What a stream opened by this command is served with, or the sentence that refuses it. */
    function admitted(command: Extract<LiveCommand, { type: 'live:open' }>): { speaking: StreamSpeech } | { refused: string } {
      if (!speaking) return { refused: 'Nothing live is available here.' };
      if (command.retain === true && !ADMITS.retain) return { refused: 'This app does not keep live streams.' };
      return { speaking };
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
          const serving = admission.speaking;
          const stream = liveAddress(randomUUID());
          const arrived = withResolvers<StreamChannel>();
          const closing = withResolvers<void>();
          streams.set(stream, { arrived: false, arrive: arrived.resolve, close: () => closing.resolve() });
          yield* wire.send({ type: 'live:opened', requestId, stream });
          yield* owner.spawn(function* () {
            function* served(): Operation<void> {
              const held = yield* arrived.operation;
              try {
                yield* serveStream(held, serving);
              } finally {
                held.channel.close();
              }
            }
            let message: string | undefined;
            try {
              // The race returns once the loser has been torn down: what was being spoken is let go and the
              // channel is closed before the stream is said to be closed.
              yield* race([closing.operation, served()]);
            } catch (error) {
              message = reason(error);
            } finally {
              streams.delete(stream);
            }
            yield* wire.send({ type: 'live:closed', stream, ...(message !== undefined ? { message } : {}) });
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
