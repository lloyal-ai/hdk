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
 * every listener that hears at its rate is subscribed to. What a listener finds is said to the view.
 *
 * The harness holds the stream as well. It is handed each stream that opens, for as long as it is open: its
 * address, its tracks, its record of what was heard and what was spoken, a way to speak on it and a way to end it.
 *
 * @category Live
 */
import { randomUUID } from 'node:crypto';
import { createChannel, createQueue, each, race, spawn, withResolvers } from 'effection';
import type { Channel, Operation, Queue, Subscription } from 'effection';
import { isLiveStreamCommand } from '@lloyal-labs/binding';
import type { EngineChannel, LiveStreamCommand, LiveStreamEvent, LiveTrack } from '@lloyal-labs/binding';
import type { Speech } from '@lloyal-labs/rig';
import type { Finding, Listener } from './listening';
import { reason } from './reason';

/** The participant a harness speaks as, and the track it speaks on. */
const AGENT = 'agent';

const NO_VOICE = 'This app does not speak.';

/** What a stream speaks with, and what its view may ask of that. */
export interface StreamSpeech {
  speech: Speech;
  /** Whether a view may give an utterance a voice of its own. */
  voice: boolean;
}

/** Something the agent said on its track: the words, and where on the track they sat. */
export interface LiveSpoken {
  type: 'spoken';
  requestId: string;
  track: string;
  startSample: number;
  endSample: number;
  text: string;
}

/** Something on a stream's record. One kind for each thing that happens on it: what a listener found on a track,
 *  what the agent said on its own. */
export type LiveFact = Finding | LiveSpoken;

/** A track on a stream: whose it is, its rate, and when it started, by the engine's clock in milliseconds. A
 *  position on a track is a count from that moment at that rate, which is what places two tracks beside each other. */
export type StreamTrack = Omit<LiveTrack, 'type'> & { readonly startedAt: number };

/** A live stream, as the harness holds it for as long as it is open. */
export interface LiveStream {
  /** Its address. */
  readonly address: string;
  /** Whether it was opened to be kept when it closes. */
  readonly retained: boolean;
  /** The tracks on it so far, by name, in the order they were announced. */
  readonly tracks: ReadonlyMap<string, StreamTrack>;
  /** Its record as it happens. Held for the harness until it takes it, so reading it late loses nothing and holds
   *  up nothing. */
  readonly facts: Subscription<LiveFact, void>;
  /** Speak on the agent's track, after whatever is already to be spoken. Answers what was said and where; ending
   *  the operation before then stops the utterance. */
  speak(text: string, options?: { pauseAfterMs?: number }): Operation<LiveSpoken>;
  /** End the stream. With a reason, the view is told it. */
  close(reason?: string): void;
}

/** What a stream is served with: a voice, if the harness has one, whatever listens to a view's tracks, and what
 *  the harness does on a stream it holds. */
export interface StreamServing {
  speaking: StreamSpeech | undefined;
  listeners: readonly Listener[];
  join: ((stream: LiveStream) => Operation<void>) | undefined;
}

/** One of the view's tracks: how many of its samples have arrived, and its sound, which its listeners hear. */
interface ViewTrack {
  samples: number;
  readonly sound: Channel<Float32Array, void>;
}

type Speak = Extract<LiveStreamCommand, { type: 'speak' }>;

/** How an utterance ended. */
type Ending = { spoken: LiveSpoken } | { cancelled: true } | { failed: unknown };

/** Something asked to be spoken, from the asking to its ending. */
interface Utterance {
  readonly requestId: string;
  readonly text: string;
  readonly pauseAfterMs: number;
  readonly cancelled: boolean;
  readonly whenCancelled: Operation<void>;
  /** Its ending, for whoever asked and waits for it. */
  readonly whenEnded: Operation<Ending>;
  cancel(): void;
  end(ending: Ending): void;
}

function utteranceOf({ requestId, text, pauseAfterMs = 0 }: Pick<Speak, 'requestId' | 'text' | 'pauseAfterMs'>): Utterance {
  const cancelling = withResolvers<void>();
  const ending = withResolvers<Ending>();
  let cancelled = false;
  return {
    requestId,
    text,
    pauseAfterMs,
    get cancelled() { return cancelled; },
    whenCancelled: cancelling.operation,
    whenEnded: ending.operation,
    cancel() {
      cancelled = true;
      cancelling.resolve();
    },
    end: ending.resolve,
  };
}

/** Speak each utterance in the order it was asked for, on one count of the track's samples. What is spoken goes on
 *  the stream's record. */
function* speakInTurn(speech: Speech, asked: Queue<Utterance, never>, say: (event: LiveStreamEvent) => void, record: (fact: LiveSpoken) => Operation<void>, ended: (utterance: Utterance) => void): Operation<void> {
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
    const { requestId, text } = utterance;
    const startSample = position;
    try {
      // The race ends a cancelled utterance only once the speech service has let go of it.
      if (!utterance.cancelled) yield* race([utterance.whenCancelled, voiced(text)]);
      rest(utterance);
      if (utterance.cancelled) {
        say({ type: 'cancelled', requestId });
        utterance.end({ cancelled: true });
      } else {
        const spoken = { type: 'spoken' as const, requestId, track: AGENT, startSample, endSample: position };
        say(spoken);
        yield* record({ ...spoken, text });
        utterance.end({ spoken: { ...spoken, text } });
      }
    } catch (error) {
      say({ type: 'error', requestId, message: reason(error) });
      utterance.end({ failed: error });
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

/** Serve a stream on its channel. Returns when the view's end of the channel has gone or the harness closes it,
 *  and fails with the reason when it ends for one. */
export function* serveStream(
  { channel, inbox }: StreamChannel,
  { speaking, listeners, join }: StreamServing,
  { address, retained }: Pick<LiveStream, 'address' | 'retained'>,
): Operation<void> {
  const say = (event: LiveStreamEvent): void => channel.send(event);
  const asked = createQueue<Utterance, never>();
  /** Every utterance asked for whose ending has not been said. */
  const unended = new Map<string, Utterance>();
  /** Every track on the stream, and the sound of those the view has announced. */
  const tracks = new Map<string, StreamTrack>();
  const sounds = new Map<string, ViewTrack>();
  /** Every rate something here hears at. */
  const rates = [...new Set(listeners.map((listener) => listener.sampleRate))];
  /** The stream's record, for the harness that holds it. With nobody reading, nothing is kept. */
  const record = createChannel<LiveFact, void>();
  /** Settled when the harness ends the stream, with its reason if it gave one. */
  const closing = withResolvers<string | undefined>();

  /** A track is on the stream from when it is announced. */
  const announced = (track: Omit<LiveTrack, 'type'>): void => { tracks.set(track.track, { ...track, startedAt: Date.now() }); };

  /** What a listener finds is said to the view, and goes on the record. */
  function* report(finding: Finding): Operation<void> {
    say(finding);
    yield* record.send(finding);
  }

  /** Ask for something to be spoken, in its turn. */
  const ask = (speak: Pick<Speak, 'requestId' | 'text' | 'pauseAfterMs'>): Utterance => {
    const utterance = utteranceOf(speak);
    unended.set(speak.requestId, utterance);
    asked.add(utterance);
    return utterance;
  };

  const refusals: readonly [applies: (command: Speak) => boolean, message: string][] = [
    [() => !speaking, NO_VOICE],
    [(command) => command.voice !== undefined && !speaking?.voice, 'This app speaks in its own voice.'],
    [(command) => unended.has(command.requestId), 'That request is already being spoken.'],
  ];
  /** What the stream does with each thing a view may send. One that throws ends the stream with its sentence. */
  const commands: { [K in LiveStreamCommand['type']]: (command: Extract<LiveStreamCommand, { type: K }>) => Operation<void> } = {
    *speak(command) {
      const refused = refusals.find(([applies]) => applies(command))?.[1];
      if (refused !== undefined) return say({ type: 'error', requestId: command.requestId, message: refused });
      ask(command);
    },
    *cancel({ requestId }) {
      unended.get(requestId)?.cancel();
    },
    *track({ track, participant, sampleRate }) {
      if (tracks.has(track)) return;
      const hearing = listeners.filter((listener) => listener.sampleRate === sampleRate);
      if (listeners.length > 0 && hearing.length === 0) throw new Error(`This app hears at ${rates.join(' or ')} samples a second.`);
      const sound = createChannel<Float32Array, void>();
      // Each listener is subscribed before it starts, so it hears the track from its first sample.
      for (const listener of hearing) {
        const heard = yield* sound;
        yield* spawn(() => listener.listen(track, heard, report));
      }
      announced({ track, participant, sampleRate });
      sounds.set(track, { samples: 0, sound });
    },
    *audio({ track, startSample, pcm }) {
      const heard = sounds.get(track);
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
  /** The harness closing the stream ends it, as a failure when it says why. */
  function* untilClosed(): Operation<void> {
    const why = yield* closing.operation;
    if (why !== undefined) throw new Error(why);
  }

  const stream: Omit<LiveStream, 'facts'> = {
    address,
    retained,
    tracks,
    *speak(text, { pauseAfterMs } = {}) {
      if (!speaking) throw new Error(NO_VOICE);
      const utterance = ask({ requestId: randomUUID(), text, pauseAfterMs });
      let ending: Ending | undefined;
      try {
        ending = yield* utterance.whenEnded;
      } finally {
        // Whoever asked has gone before it ended: nobody is left to say it to.
        if (!ending) utterance.cancel();
      }
      if ('spoken' in ending) return ending.spoken;
      throw 'failed' in ending ? ending.failed : new Error('What was being said was stopped.');
    },
    close: closing.resolve,
  };

  if (speaking) {
    announced({ track: AGENT, participant: AGENT, sampleRate: speaking.speech.sampleRate });
    say({ type: 'track', track: AGENT, participant: AGENT, sampleRate: speaking.speech.sampleRate });
  }
  if (join) {
    // The harness's reading of the record starts before the harness does, so it misses nothing.
    const facts = yield* record;
    yield* spawn(() => join({ ...stream, facts }));
  }
  yield* race([
    fromView(),
    untilClosed(),
    ...(speaking ? [speakInTurn(speaking.speech, asked, say, (fact) => record.send(fact), (utterance) => unended.delete(utterance.requestId))] : []),
  ]);
}
