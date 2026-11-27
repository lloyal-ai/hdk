/**
 * One live stream, served on its own channel for as long as the view holds the other end.
 *
 * The agent is a participant with a track of its own. The track is announced before its first samples, every
 * frame says where on the track it sits as a count of samples, and an utterance ends by saying the range it took.
 * Utterances are spoken one at a time in the order they were asked for, so the track has one count.
 *
 * An utterance has exactly one ending, said once it is over: `spoken`, `cancelled` or `error`. One that is
 * cancelled while being spoken ends only when the speech service has let go of it, so nothing of it follows.
 *
 * @category Live
 */
import { createQueue, each, race, withResolvers } from 'effection';
import type { Operation, Queue } from 'effection';
import { isRequestId } from '@lloyal-labs/binding';
import type { EngineChannel, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import type { Speech } from '@lloyal-labs/rig';

/** The participant a harness speaks as, and the track it speaks on. */
export const AGENT = 'agent';

/** What a stream speaks with, and what its view may ask of that. */
export interface StreamSpeech {
  speech: Speech;
  /** Whether a view may give an utterance a voice of its own. */
  voice: boolean;
}

type Speak = Extract<LiveStreamCommand, { type: 'speak' }>;

/** Something asked to be spoken, from the asking to its ending. */
interface Utterance {
  readonly requestId: string;
  readonly text: string;
  readonly cancelled: boolean;
  readonly whenCancelled: Operation<void>;
  cancel(): void;
}

function utteranceOf({ requestId, text }: Speak): Utterance {
  const cancelling = withResolvers<void>();
  let cancelled = false;
  return {
    requestId,
    text,
    get cancelled() { return cancelled; },
    whenCancelled: cancelling.operation,
    cancel() {
      cancelled = true;
      cancelling.resolve();
    },
  };
}

/** What a view may send, by verb: each says whether a message that names it is well formed. */
const VERBS: { [K in LiveStreamCommand['type']]: (message: Record<string, unknown>) => boolean } = {
  speak: (message) => typeof message.text === 'string' && message.text.trim() !== '',
  cancel: () => true,
};

/** The message as something a view may send, or nothing: a view's word is checked before it is acted on. */
function asCommand(message: unknown): LiveStreamCommand | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const fields = message as Record<string, unknown>;
  const wellFormed = typeof fields.type === 'string' && Object.hasOwn(VERBS, fields.type) ? VERBS[fields.type as LiveStreamCommand['type']] : undefined;
  return wellFormed && isRequestId(fields.requestId) && wellFormed(fields) ? (message as LiveStreamCommand) : undefined;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Speak each utterance in the order it was asked for, on one count of the track's samples. */
function* speakInTurn(speech: Speech, asked: Queue<Utterance, never>, say: (event: LiveStreamEvent) => void, ended: (utterance: Utterance) => void): Operation<void> {
  let position = 0;
  function* voiced(text: string): Operation<void> {
    for (const pcm of yield* each(speech.speak(text))) {
      say({ type: 'audio', track: AGENT, startSample: position, pcm });
      position += pcm.length;
      yield* each.next();
    }
  }
  for (;;) {
    const { value: utterance } = yield* asked.next();
    const { requestId } = utterance;
    const startSample = position;
    try {
      // The race ends a cancelled utterance only once the speech service has let go of it.
      if (!utterance.cancelled) yield* race([utterance.whenCancelled, voiced(utterance.text)]);
      say(utterance.cancelled ? { type: 'cancelled', requestId } : { type: 'spoken', requestId, track: AGENT, startSample, endSample: position });
    } catch (error) {
      say({ type: 'error', requestId, message: reason(error) });
    } finally {
      ended(utterance);
    }
  }
}

/**
 * A stream's channel, heard from the moment it arrived.
 *
 * A view may speak the instant it holds its end, which is before the stream's task has taken the channel up. So
 * what it sends is kept from arrival, in the order it was sent, and the keeping ends when the view's end goes.
 */
export interface StreamChannel {
  readonly channel: EngineChannel;
  readonly inbox: Queue<unknown, void>;
}

/** Start hearing a channel. Called as the channel arrives, in the same turn. */
export function heardFrom(channel: EngineChannel): StreamChannel {
  const inbox = createQueue<unknown, void>();
  channel.onMessage((message) => inbox.add(message));
  channel.onClose(() => inbox.close());
  return { channel, inbox };
}

/** Serve a stream on its channel. Returns when the view's end of the channel has gone. */
export function* serveStream({ channel, inbox }: StreamChannel, { speech, voice }: StreamSpeech): Operation<void> {
  const say = (event: LiveStreamEvent): void => channel.send(event);
  const asked = createQueue<Utterance, never>();
  /** Every utterance asked for whose ending has not been said. */
  const unended = new Map<string, Utterance>();

  const refusals: readonly [applies: (command: Speak) => boolean, message: string][] = [
    [(command) => command.voice !== undefined && !voice, 'This app speaks in its own voice.'],
    [(command) => unended.has(command.requestId), 'That request is already being spoken.'],
  ];
  const heard: { [K in LiveStreamCommand['type']]: (command: Extract<LiveStreamCommand, { type: K }>) => void } = {
    speak(command) {
      const refused = refusals.find(([applies]) => applies(command))?.[1];
      if (refused !== undefined) return say({ type: 'error', requestId: command.requestId, message: refused });
      const utterance = utteranceOf(command);
      unended.set(command.requestId, utterance);
      asked.add(utterance);
    },
    cancel({ requestId }) {
      unended.get(requestId)?.cancel();
    },
  };
  /** Act on what the view sends, until its end of the channel goes. */
  function* hearing(): Operation<void> {
    for (const message of yield* each(inbox)) {
      const command = asCommand(message);
      if (command) (heard[command.type] as (command: LiveStreamCommand) => void)(command);
      yield* each.next();
    }
  }

  say({ type: 'track', track: AGENT, participant: AGENT, sampleRate: speech.sampleRate });
  yield* race([hearing(), speakInTurn(speech, asked, say, (utterance) => unended.delete(utterance.requestId))]);
}
