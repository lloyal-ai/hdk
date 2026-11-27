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
 * The view is a participant too. A track it announces is a stream of its sound, in order with none missing, which
 * every listener that hears at its rate is subscribed to. What a listener finds is said to the view and handed to
 * the harness.
 *
 * @category Live
 */
import { createChannel, createQueue, each, race, spawn, withResolvers } from 'effection';
import type { Channel, Operation, Queue } from 'effection';
import { isLiveStreamCommand } from '@lloyal-labs/binding';
import type { EngineChannel, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import type { Speech } from '@lloyal-labs/rig';
import type { Listener, LiveFact } from './listening';
import { reason } from './reason';

/** The participant a harness speaks as, and the track it speaks on. */
const AGENT = 'agent';

/** What a stream speaks with, and what its view may ask of that. */
export interface StreamSpeech {
  speech: Speech;
  /** Whether a view may give an utterance a voice of its own. */
  voice: boolean;
}

/** What a stream is served with: a voice, if the harness has one, and whatever listens to a view's tracks. */
export interface StreamServing {
  speaking: StreamSpeech | undefined;
  listeners: readonly Listener[];
  /** What the harness does with each thing a listener finds. */
  found: ((fact: LiveFact) => Operation<void>) | undefined;
}

/** One of the view's tracks: how many of its samples have arrived, and its sound, which its listeners hear. */
interface ViewTrack {
  samples: number;
  readonly sound: Channel<Float32Array, void>;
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
export function* serveStream({ channel, inbox }: StreamChannel, { speaking, listeners, found }: StreamServing): Operation<void> {
  const say = (event: LiveStreamEvent): void => channel.send(event);
  const asked = createQueue<Utterance, never>();
  /** Every utterance asked for whose ending has not been said. */
  const unended = new Map<string, Utterance>();
  /** The tracks the view has announced. */
  const tracks = new Map<string, ViewTrack>();
  /** Every rate something here hears at. */
  const rates = [...new Set(listeners.map((listener) => listener.sampleRate))];

  /** What a listener finds is said to the view, then handed to the harness. */
  function* report(fact: LiveFact): Operation<void> {
    say(fact);
    if (found) yield* found(fact);
  }

  const refusals: readonly [applies: (command: Speak) => boolean, message: string][] = [
    [() => !speaking, 'This app does not speak.'],
    [(command) => command.voice !== undefined && !speaking?.voice, 'This app speaks in its own voice.'],
    [(command) => unended.has(command.requestId), 'That request is already being spoken.'],
  ];
  /** What the stream does with each thing a view may send. One that throws ends the stream with its sentence. */
  const commands: { [K in LiveStreamCommand['type']]: (command: Extract<LiveStreamCommand, { type: K }>) => Operation<void> } = {
    *speak(command) {
      const refused = refusals.find(([applies]) => applies(command))?.[1];
      if (refused !== undefined) return say({ type: 'error', requestId: command.requestId, message: refused });
      const utterance = utteranceOf(command);
      unended.set(command.requestId, utterance);
      asked.add(utterance);
    },
    *cancel({ requestId }) {
      unended.get(requestId)?.cancel();
    },
    *track({ track, sampleRate }) {
      if (tracks.has(track)) return;
      const hearing = listeners.filter((listener) => listener.sampleRate === sampleRate);
      if (listeners.length > 0 && hearing.length === 0) throw new Error(`This app hears at ${rates.join(' or ')} samples a second.`);
      const sound = createChannel<Float32Array, void>();
      // Each listener is subscribed before it starts, so it hears the track from its first sample.
      for (const listener of hearing) {
        const heard = yield* sound;
        yield* spawn(() => listener.listen(track, heard, report));
      }
      tracks.set(track, { samples: 0, sound });
    },
    *audio({ track, startSample, pcm }) {
      const heard = tracks.get(track);
      if (!heard) return;
      // A listener counts a track's samples as it takes them, so its positions are the view's only while the
      // track's sound is sent on in order with none missing.
      if (startSample !== heard.samples) throw new Error(`Sound on the track "${track}" arrived out of place: sample ${startSample}, where ${heard.samples} was next.`);
      heard.samples += pcm.length;
      yield* heard.sound.send(pcm);
    },
  };
  /** Act on what the view sends, until its end of the channel goes. */
  function* fromView(): Operation<void> {
    for (const message of yield* each(inbox)) {
      if (isLiveStreamCommand(message)) yield* (commands[message.type] as (command: LiveStreamCommand) => Operation<void>)(message);
      yield* each.next();
    }
  }

  if (!speaking) return yield* fromView();
  say({ type: 'track', track: AGENT, participant: AGENT, sampleRate: speaking.speech.sampleRate });
  yield* race([fromView(), speakInTurn(speaking.speech, asked, say, (utterance) => unended.delete(utterance.requestId))]);
}
