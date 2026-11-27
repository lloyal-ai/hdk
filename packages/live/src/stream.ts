/**
 * One live stream, served on its own channel for as long as the view holds the other end.
 *
 * The agent is a participant with a track of its own. The track is announced before its first samples, every
 * frame says where on the track it sits as a count of samples, and an utterance ends by saying the range it took.
 * Utterances are spoken one at a time in the order they were asked for, so the track has one count. The silence
 * an utterance asks for after its words is samples like any other, inside the range it took.
 *
 * An utterance has exactly one ending, said once it is over: `spoken`, `cancelled` or `error`. One that is
 * cancelled while being spoken ends only when the speech service has let go of it, so nothing of it follows.
 *
 * @category Live
 */
import { createQueue, each, race, withResolvers } from 'effection';
import type { Operation, Queue } from 'effection';
import { isLiveStreamCommand } from '@lloyal-labs/binding';
import type { EngineChannel, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import type { Speech } from '@lloyal-labs/rig';
import { reason } from './reason';

/** The participant a harness speaks as, and the track it speaks on. */
const AGENT = 'agent';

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
  readonly pauseAfterMs: number;
  readonly cancelled: boolean;
  readonly whenCancelled: Operation<void>;
  cancel(): void;
}

function utteranceOf({ requestId, text, pauseAfterMs = 0 }: Speak): Utterance {
  const cancelling = withResolvers<void>();
  let cancelled = false;
  return {
    requestId,
    text,
    pauseAfterMs,
    get cancelled() { return cancelled; },
    whenCancelled: cancelling.operation,
    cancel() {
      cancelled = true;
      cancelling.resolve();
    },
  };
}

/** Speak each utterance in the order it was asked for, on one count of the track's samples. */
function* speakInTurn(speech: Speech, asked: Queue<Utterance, never>, say: (event: LiveStreamEvent) => void, ended: (utterance: Utterance) => void): Operation<void> {
  let position = 0;
  const sound = (pcm: Float32Array): void => {
    say({ type: 'audio', track: AGENT, startSample: position, pcm });
    position += pcm.length;
  };
  function* voiced(text: string): Operation<void> {
    for (const pcm of yield* each(speech.speak(text))) {
      sound(pcm);
      yield* each.next();
    }
  }
  /** The silence an utterance asked for after its words. One that was cancelled is over where it stopped. */
  const rest = ({ cancelled, pauseAfterMs }: Utterance): void => {
    const samples = cancelled ? 0 : Math.round((pauseAfterMs * speech.sampleRate) / 1000);
    if (samples > 0) sound(new Float32Array(samples));
  };
  for (;;) {
    const { value: utterance } = yield* asked.next();
    const { requestId } = utterance;
    const startSample = position;
    try {
      // The race ends a cancelled utterance only once the speech service has let go of it.
      if (!utterance.cancelled) yield* race([utterance.whenCancelled, voiced(utterance.text)]);
      rest(utterance);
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
      if (isLiveStreamCommand(message)) (heard[message.type] as (command: LiveStreamCommand) => void)(message);
      yield* each.next();
    }
  }

  say({ type: 'track', track: AGENT, participant: AGENT, sampleRate: speech.sampleRate });
  yield* race([hearing(), speakInTurn(speech, asked, say, (utterance) => unended.delete(utterance.requestId))]);
}
