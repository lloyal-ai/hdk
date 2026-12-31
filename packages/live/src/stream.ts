/**
 * One live stream, served on its own channel for as long as the view holds the other end.
 *
 * Every participant the harness speaks as has a track of its own, named for it and announced before its first
 * samples. Every frame says where on its track it sits as a count of samples, and an utterance ends by saying the
 * range it took. One participant's utterances are spoken one at a time in the order they were asked for, so its
 * track has one count; two participants sound at once. The silence an utterance asks for after its words is
 * samples like any other, inside the range it took.
 *
 * An utterance has exactly one ending, said once it is over: `spoken`, `cancelled` or `error`. One that is
 * cancelled while being spoken ends only when the speech service has let go of it, so nothing of it follows.
 *
 * The view is a participant too. A track it announces is a stream of its sound, in order with none missing, which
 * every listener that hears at its rate is subscribed to. What a listener finds is said to the view. When the view
 * ends a track of its own, its listeners finish with what they heard, and then the stream says the track has
 * ended. What the view types on a track of its own is heard there as if it had been said, where the track has got
 * to, with whatever it handed over that the host admits; a root it does not admit is named as refused, so nothing
 * that reads what was heard is handed a root it cannot read.
 *
 * The harness holds the stream as well. It is handed each stream that opens, for as long as it is open: its
 * address, its tracks, its record of what was heard and what was spoken, a way to speak on it and a way to end it.
 *
 * @category Live
 */
import { randomUUID } from 'node:crypto';
import { createChannel, createQueue, each, race, scoped, spawn, suspend, withResolvers } from 'effection';
import type { Channel, Operation, Queue, Subscription, Task } from 'effection';
import { isLiveStreamCommand, isLiveViewReport } from '@lloyal-labs/binding';
import type { EngineChannel, LiveFrames, LiveHeard, LivePlayed, LiveStreamCommand, LiveStreamEvent, LiveTrack, LiveTrackEnd, LiveViewReport } from '@lloyal-labs/binding';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { asAttachment, checkVideoFrames, frameRootRefusal, isMs, uniqueAttachments } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { admitted } from '@lloyal-labs/rig';
import type { Speech } from '@lloyal-labs/rig';
import type { Listener } from './listening';
import { LivePerception, perceptionView } from './perception';
import type { LivePerceptionOptions, LivePerceptionView } from './perception';
import type { FrameObservation } from './hot-window';
import { copyChangeTrigger, copyTriggerRequest, copyTriggerSuppressed } from './change-trigger';
import { createLatestTable } from './latest';
import { createTrackLifecycle } from './track-lifecycle';
import type { TrackEnds, TrackLifecycle } from './track-lifecycle';
import type { LatestTable } from './latest';
import type { ChangeTriggerRequest } from './change-trigger';
import { reason } from './reason';
import { liveMessageForTrace, sendStreamEvent } from './trace';
import type { StreamTrace } from './trace';
import type { StreamRecording } from './recording';

/** The participant a harness speaks as when it names none: its own voice, on a track of the same name. */
const AGENT = 'agent';

/** Why nothing is spoken on a track the view sends. */
const viewsOwn = (participant: string): string => `"${participant}" is a track of the view's, and nothing is spoken on it.`;
/** Why a view's track cannot take a name the harness speaks as. */
const appsOwn = (track: string): string => `"${track}" is a track this app speaks on, and a view's track cannot take its name.`;

const NO_VOICE = 'This app does not speak.';

/** What a stream speaks with, and what its view may ask of that. */
export interface StreamSpeech {
  speech: Speech;
  /** Whether a view may give an utterance a voice of its own. */
  voice: boolean;
}

/** Something on a stream's record: each track as it joins, by either end, and as it ends; what was heard on a
 *  track as it was said and once it was; what a participant the harness speaks as said, and when it was hushed; how
 *  far the view has sounded each of the app's tracks; and what the view reported about its own side. Each is what one
 *  end sent the other, so the record and the stream say one thing. */
export type LiveFact = Extract<LiveStreamEvent, { type: 'track' | 'end' | 'hearing' | 'heard' | 'spoken' | 'hushed' }> | LivePlayed | LiveViewReport | LiveFrames;

/** What a participant the harness speaks as said. */
type Spoken = Extract<LiveFact, { type: 'spoken' }>;

/** The record's facts that the engine says to the view: the engine-sent stream events, not the view's played
 *  position or reports. */
type Said = Extract<LiveFact, LiveStreamEvent>;

/** A live stream, as the harness holds it for as long as it is open. */
export interface LiveStream {
  /** Its address. */
  readonly address: string;
  /** Whether it was opened to be kept when it closes. */
  readonly retained: boolean;
  /** The tracks on it so far, by name, in the order they were announced. Each has whose it is, its rate, and when
   *  it started by the engine's clock in milliseconds: a position on a track is a count from that moment at that
   *  rate, which is what places two tracks beside each other. */
  readonly tracks: ReadonlyMap<string, LiveTrack & { readonly startedAt: number }>;
  /** Video tracks currently live on the stream, derived from the stream's tracks and end state. */
  videoTracks(): readonly (LiveTrack & { readonly startedAt: number })[];
  /** The stream's record as it happens. Held for the harness until it takes it, so reading it late loses nothing
   *  and holds up nothing. */
  readonly facts: Subscription<LiveFact, void>;

  /** Speak as a participant, on its track, after whatever it is already to say: the harness's own voice, `agent`,
   *  unless `participant` names another. `voice` is a recording to speak in, for this utterance alone. Answers what
   *  was said and where; ending the operation before then stops the utterance. */
  speak(text: string, options?: { participant?: string; voice?: Attachment; pauseAfterMs?: number; correlationId?: string }): Operation<Spoken>;
  /** Hush a participant the harness speaks as, its own voice unless `participant` names another: everything it was
   *  saying or was to say is stopped, and once nothing more of it will be sent, the view is told to drop what of
   *  its track it has not sounded. Returns then. A participant that has never spoken has nothing to hush. */
  hush(participant?: string): Operation<void>;
  /** End the stream. With a reason, the view is told it. */
  close(reason?: string): void;
  /** Stream-owned track-end lifecycle; read-only subscription for consumers with per-track state. */
  readonly trackEnds: TrackEnds;
}

/** The latest-value channels the join reads, each coalesced per track. */
type JoinChannelValues = {
  /** Stream change triggers, coalesced per track. */
  triggers: ChangeTriggerRequest;
  /** Latest unread observation per track, coalesced for the join's visual consumer. */
  observations: FrameObservation;
};

/** What the join handler gets: the stream's observation window when the harness requested one, and the
 *  coalesced latest-value channels for change triggers and gated observations. */
export type LiveJoinContext = {
  readonly perception?: LivePerceptionView;
} & { readonly [K in keyof JoinChannelValues]?: Subscription<JoinChannelValues[K], void> };

/** What a stream is served with: a voice, if the harness has one, whatever listens to a view's tracks, and what
 *  the harness does on a stream it holds. */
export interface StreamServing {
  speaking: StreamSpeech | undefined;
  listeners: readonly Listener[];
  perception?: LivePerceptionOptions;
  join: ((stream: LiveStream, context: LiveJoinContext) => Operation<void>) | undefined;
}

/** One of the view's tracks: sound tracks carry their sound and listeners, video tracks only their end. */
type ViewTrack =
  | {
      kind: 'audio';
      samples: number;
      readonly sound: Channel<Float32Array, void>;
      /** Each listener hearing it, for as long as it does. */
      readonly listening: readonly Task<void>[];
      /** The view has ended it: nothing more of it is taken, and its end is said once. */
      ended: boolean;
    }
  | {
      kind: 'video';
      /** The view has ended it: nothing more of it is taken, and its end is said once. */
      ended: boolean;
    };

type Speak = Extract<LiveStreamCommand, { type: 'speak' }>;

/** How an utterance ended. */
type Ending = { spoken: Spoken } | { cancelled: true } | { failed: unknown };

/** Something asked to be spoken, from the asking to its ending: who says it, and in which voice when it is not
 *  the speech service's own. */
interface Utterance {
  readonly requestId: string;
  readonly correlationId?: string;
  readonly text: string;
  readonly participant: string;
  readonly voice?: Attachment;
  readonly pauseAfterMs: number;
  readonly cancelled: boolean;
  readonly whenCancelled: Operation<void>;
  /** Its ending, for whoever asked and waits for it. */
  readonly whenEnded: Operation<Ending>;
  cancel(by: 'view' | 'hush' | 'asker'): void;
  end(ending: Ending): void;
}

/** What is asked to be spoken, by the view or the harness. */
type Asked = Pick<Utterance, 'requestId' | 'correlationId' | 'text' | 'participant' | 'voice'> & { readonly pauseAfterMs?: number };

function utteranceOf({ requestId, correlationId, text, participant, voice, pauseAfterMs = 0 }: Asked, trace: StreamTrace): Utterance {
  const cancelling = withResolvers<void>();
  const ending = withResolvers<Ending>();
  let cancelled = false;
  return {
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
    text,
    participant,
    ...(voice ? { voice } : {}),
    pauseAfterMs,
    get cancelled() { return cancelled; },
    whenCancelled: cancelling.operation,
    whenEnded: ending.operation,
    cancel(by) {
      if (cancelled) return;
      cancelled = true;
      trace.write({ type: 'stream:utterance', requestId, participant, ...(correlationId !== undefined ? { correlationId } : {}), step: 'cancelAsked', by });
      cancelling.resolve();
    },
    end: ending.resolve,
  };
}

/** Speak each utterance of one participant in the order it was asked for, on one count of its track's samples.
 *  What is spoken goes on the stream's record. */
function* speakInTurn(speech: Speech, track: string, asked: Queue<Utterance, never>, say: (event: LiveStreamEvent) => void, report: (fact: Spoken) => Operation<void>, ended: (utterance: Utterance) => void, trace: StreamTrace): Operation<void> {
  let position = 0;
  let current: Utterance | undefined;
  let firstAudioSent = false;
  const sound = (pcm: Float32Array): void => {
    const startSample = position;
    say({ type: 'audio', track, startSample, pcm });
    if (!firstAudioSent && current) {
      trace.write({ type: 'stream:utterance', requestId: current.requestId, participant: current.participant, ...(current.correlationId !== undefined ? { correlationId: current.correlationId } : {}), step: 'firstAudioSent', startSample });
      firstAudioSent = true;
    }
    position += pcm.length;
  };
  function* voiced({ text, voice }: Utterance): Operation<void> {
    for (const pcm of yield* each(speech.speak(text, voice))) {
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
    current = utterance;
    firstAudioSent = false;
    try {
      // The race ends a cancelled utterance only once the speech service has let go of it.
      if (!utterance.cancelled) yield* race([utterance.whenCancelled, voiced(utterance)]);
      rest(utterance);
      if (utterance.cancelled) {
        say({ type: 'cancelled', requestId });
        trace.write({ type: 'stream:utterance', requestId, participant: utterance.participant, ...(utterance.correlationId !== undefined ? { correlationId: utterance.correlationId } : {}), step: 'ended', ending: 'cancelled' });
        utterance.end({ cancelled: true });
      } else {
        const spoken: Spoken = { type: 'spoken', requestId, track, startSample, endSample: position, text };
        yield* report(spoken);
        trace.write({ type: 'stream:utterance', requestId, participant: utterance.participant, ...(utterance.correlationId !== undefined ? { correlationId: utterance.correlationId } : {}), step: 'ended', ending: 'spoken' });
        utterance.end({ spoken });
      }
    } catch (error) {
      say({ type: 'error', requestId, message: reason(error) });
      trace.write({ type: 'stream:utterance', requestId, participant: utterance.participant, ...(utterance.correlationId !== undefined ? { correlationId: utterance.correlationId } : {}), step: 'ended', ending: 'failed' });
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

const STREAM_TRACK_REFS = new WeakMap<StreamTrackRefs, Map<string, LiveTrack & { readonly startedAt: number }>>();
const backingOf = (refs: StreamTrackRefs): Map<string, LiveTrack & { readonly startedAt: number }> => STREAM_TRACK_REFS.get(refs)!;

/**
 * Stable read-only view of a stream's live tracks; every record read is copied.
 * Same shape as channel-verify's ImmutableTrustRoots, but there is no logical
 * relation between the two, so this stays a local live utility.
 */
class StreamTrackRefs implements ReadonlyMap<string, LiveTrack & { readonly startedAt: number }> {
  constructor(backing: Map<string, LiveTrack & { readonly startedAt: number }>) {
    STREAM_TRACK_REFS.set(this, backing);
    Object.freeze(this);
  }
  get size(): number { return backingOf(this).size; }
  get(track: string): (LiveTrack & { readonly startedAt: number }) | undefined {
    const live = backingOf(this).get(track);
    return live ? { ...live } : undefined;
  }
  has(track: string): boolean { return backingOf(this).has(track); }
  keys(): MapIterator<string> { return backingOf(this).keys(); }
  *values(): MapIterator<LiveTrack & { readonly startedAt: number }> {
    for (const live of backingOf(this).values()) yield { ...live };
  }
  *entries(): MapIterator<[string, LiveTrack & { readonly startedAt: number }]> {
    for (const [name, live] of backingOf(this)) yield [name, { ...live }];
  }
  [Symbol.iterator](): MapIterator<[string, LiveTrack & { readonly startedAt: number }]> { return this.entries(); }
  forEach(
    callback: (value: LiveTrack & { readonly startedAt: number }, key: string, map: ReadonlyMap<string, LiveTrack & { readonly startedAt: number }>) => void,
    thisArg?: unknown,
  ): void {
    for (const [name, live] of backingOf(this)) callback.call(thisArg, { ...live }, name, this);
  }
}
Object.freeze(StreamTrackRefs.prototype);

/** Serve a stream on its channel. Returns when the view's end of the channel has gone. `about` is what whoever
 *  opened the stream knows of it and the harness is to hold: its address, whether it is kept, how it is ended. */
export function* serveStream(
  { channel, inbox }: StreamChannel,
  { speaking, listeners, join, perception: perceptionOptions }: StreamServing,
  about: Pick<LiveStream, 'address' | 'retained' | 'close'>,
  trace: StreamTrace,
  recording: StreamRecording,
): Operation<void> {
  const say = (event: LiveStreamEvent): void => {
    sendStreamEvent(channel, trace, event);
    if (event.type === 'audio') recording.append(event.track, event.pcm);
  };
  const asked = createQueue<Utterance, never>();
  /** Every utterance asked for whose ending has not been said. */
  const unended = new Map<string, Utterance>();
  /** Every track on the stream, and the sound of those the view has announced. */
  const tracks = new Map<string, LiveTrack & { readonly startedAt: number }>();
  /** Every view track on the stream, sound or video, by name. */
  const viewTracks = new Map<string, ViewTrack>();
  /** Every rate something here hears at. */
  const rates = [...new Set(listeners.map((listener) => listener.sampleRate))];
  /** The stream's record, for the harness that holds it. With nobody reading, nothing is kept. */
  const record = createChannel<LiveFact, void>();

  let perception: LivePerception | undefined;
  let joinChannels: LatestTable<JoinChannelValues> | undefined;
  const trackLifecycle: TrackLifecycle = createTrackLifecycle();
  const publish = function* (fact: LiveFact): Operation<void> {
    try {
      if (fact.type === 'end') trackLifecycle.end(fact.track);
      perception?.observeFact(fact);
    } finally { yield* record.send(fact); }
  };

  /** A track is on the stream from when it is announced. */
  const announced = (track: LiveTrack): void => {
    tracks.set(track.track, { ...track, startedAt: Date.now() });
    recording.announce(track);
  };

  /** What the engine has to say of the stream is said to the view and goes on the record, so the two say one thing:
   *  what a listener finds, what is spoken, and each of the app's tracks as it joins and a view's as it ends. */
  function* report(fact: Said): Operation<void> {
    say(fact);
    yield* publish(fact);
  }

  /** The names the harness speaks as: its own voice's, from the start where it has one, and each name it has asked
   *  to speak as, from that request on. */
  const claimed = new Set<string>(speaking ? [AGENT] : []);

  /** Whose a track's name is: the view's, for a track it sends; the app's, for a name it speaks as; or nobody's. */
  const ownerOf = (name: string): 'view' | 'app' | undefined =>
    viewTracks.has(name) ? 'view' : claimed.has(name) ? 'app' : undefined;

  /** Whether a track is one the app speaks on, and is on the stream: the app has said something on it. */
  const appSpokeOn = (name: string): boolean => ownerOf(name) === 'app' && tracks.has(name);

  /** Why a participant may not be spoken as, or nothing: there is no voice, or the name is a track the view sends.
   *  Asked of the view's requests and the harness's alike. */
  const unspeakable = (participant: string): string | undefined =>
    !speaking ? NO_VOICE : ownerOf(participant) === 'view' ? viewsOwn(participant) : undefined;

  /** Ask for something to be spoken, in its participant's turn. The name is the app's from this request on. */
  const ask = (speak: Asked): Utterance => {
    claimed.add(speak.participant);
    const utterance = utteranceOf(speak, trace);
    unended.set(speak.requestId, utterance);
    asked.add(utterance);
    trace.write({ type: 'stream:utterance', requestId: speak.requestId, participant: speak.participant, ...(speak.correlationId !== undefined ? { correlationId: speak.correlationId } : {}), step: 'asked', text: speak.text });
    return utterance;
  };

  /** Each participant the harness speaks as, in its own turn beside every other, from its first utterance. */
  function* voices(speech: Speech): Operation<void> {
    const turns = new Map<string, Queue<Utterance, never>>();
    /** A participant's first utterance: its track is announced, and its turn begins. */
    function* opened(participant: string): Operation<Queue<Utterance, never>> {
      const turn = createQueue<Utterance, never>();
      turns.set(participant, turn);
      const track: LiveTrack = { type: 'track', track: participant, participant, sampleRate: speech.sampleRate };
      announced(track);
      yield* report(track);
      yield* spawn(() => speakInTurn(speech, participant, turn, say, report, (ended) => unended.delete(ended.requestId), trace));
      return turn;
    }
    for (;;) {
      const { value: utterance } = yield* asked.next();
      (turns.get(utterance.participant) ?? (yield* opened(utterance.participant))).add(utterance);
    }
  }

  /** Why a view's request to speak as `participant` is refused, the first that applies, or nothing. */
  const refusals: readonly ((command: Speak, participant: string) => string | undefined)[] = [
    (_command, participant) => unspeakable(participant),
    ({ voice }) => (voice !== undefined && !speaking?.voice ? 'This app speaks in its own voice.' : undefined),
    ({ requestId }) => (unended.has(requestId) ? 'That request is already being spoken.' : undefined),
  ];
  /** What the stream does with each thing a view may send. One that throws ends the stream with its sentence. */
  const commands: { [K in LiveStreamCommand['type']]: (command: Extract<LiveStreamCommand, { type: K }>) => Operation<void> } = {
    *speak(command) {
      const { requestId, text, participant = AGENT, pauseAfterMs } = command;
      const refused = refusals.map((refusal) => refusal(command, participant)).find((why) => why !== undefined);
      if (refused !== undefined) {
        trace.write({ type: 'stream:utterance', requestId, participant, step: 'refused', reason: refused });
        return say({ type: 'error', requestId, message: refused });
      }
      ask({ requestId, text, participant, pauseAfterMs });
    },
    *cancel({ requestId }) {
      unended.get(requestId)?.cancel('view');
    },
    *track({ track, participant, sampleRate, kind, source }) {
      const owner = ownerOf(track);
      if (owner === 'view') return;
      if (owner === 'app') throw new Error(appsOwn(track));
      const joined: LiveTrack = {
        type: 'track', track, participant, sampleRate,
        ...(kind !== undefined ? { kind } : {}),
        ...(source !== undefined ? { source } : {}),
      };
      if (kind === 'video') {
        viewTracks.set(track, { kind: 'video', ended: false });
        announced(joined);
        // On the record and not said back: the view sent it.
        yield* publish(joined);
        return;
      }
      const hearing = listeners.filter((listener) => listener.sampleRate === sampleRate);
      if (listeners.length > 0 && hearing.length === 0) throw new Error(`This app hears at ${rates.join(' or ')} samples a second.`);
      const sound = createChannel<Float32Array, void>();
      // Each listener is subscribed before it starts, so it hears the track from its first sample.
      const listening: Task<void>[] = [];
      for (const listener of hearing) {
        const heard = yield* sound;
        listening.push(yield* spawn(() => listener.listen(track, heard, report)));
      }
      announced(joined);
      viewTracks.set(track, { kind: 'audio', samples: 0, sound, listening, ended: false });
      // On the record and not said back: the view sent it.
      yield* publish(joined);
    },
    *played(played) {
      // Of the app's own tracks only: how far a view has played its own sound is nobody's business here.
      if (appSpokeOn(played.track)) yield* publish(played);
    },
    *end({ track }) {
      const own = viewTracks.get(track);
      if (!own || own.ended) return;
      own.ended = true;
      if (own.kind === 'video') {
        yield* report({ type: 'end', track });
        return;
      }
      yield* own.sound.close();
      // Its end is said once every listener has finished with what it heard, without holding up what the view
      // sends meanwhile.
      yield* spawn(function* () {
        for (const listener of own.listening) yield* listener;
        const end: LiveTrackEnd = { type: 'end', track };
        yield* report(end);
      });
    },
    *frames({ track, roots, times, detail, changedPixels, changedAt }) {
      const own = viewTracks.get(track);
      if (!own || own.kind !== 'video' || own.ended) return;
      const refused = (reason: string): void => {
        trace.write({ type: 'stream:frames', track, frames: roots.length, outcome: 'refused', reason });
      };
      const lastRoot = roots.at(-1);
      const sharedDetail = lastRoot !== undefined && detail.digest === lastRoot.digest;
      const res = yield* admitted(sharedDetail ? [...roots] : [...roots, detail]);
      if ('refused' in res) { refused(res.refused); return; }
      const store = yield* Attachments.expect();
      const group = sharedDetail ? res.roots : res.roots.slice(0, -1);
      const detailRoot = sharedDetail ? group.at(-1)! : res.roots.at(-1)!;
      const detailRefusal = frameRootRefusal(store, detailRoot);
      if (detailRefusal) { refused(detailRefusal); return; }
      const checked = checkVideoFrames(store, group.map((root, i) => ({ root, tMs: times[i]! })));
      if ('refused' in checked) { refused(checked.refused); return; }
      const startedAt = tracks.get(track)?.startedAt ?? 0;
      if (!times.every((t) => isMs(startedAt + t))) { refused('frame times overflow the stream clock'); return; }
      if (changedAt !== undefined && !isMs(startedAt + changedAt)) { refused('changedAt overflows the stream clock'); return; }
      const frames: LiveFrames = {
        type: 'frames', track,
        roots: group,
        times,
        detail: detailRoot,
        ...(changedPixels !== undefined ? { changedPixels } : {}),
        ...(changedAt !== undefined ? { changedAt } : {}),
      };
      trace.write({ type: 'stream:frames', track, frames: roots.length, outcome: 'recorded', ...(changedAt !== undefined ? { changedAt } : {}) });
      yield* publish(frames);
    },
    *write({ track, text, attachments = [] }) {
      const own = viewTracks.get(track);
      // Typed on a track the view sends and has not ended, or it is nobody's word here.
      if (!own || own.kind !== 'audio' || own.ended) return;
      const held: Attachment[] = [];
      const refused: Attachment[] = [];
      // Each root is admitted alone, so one the host cannot read is refused without the others; duplicates join once.
      for (const root of uniqueAttachments(attachments)) {
        const admission = yield* admitted([root]);
        if ('refused' in admission) refused.push(asAttachment(root) ?? root);
        else held.push(...admission.roots);
      }
      const heard: LiveHeard = {
        type: 'heard', id: randomUUID(), track, startSample: own.samples, endSample: own.samples, text,
        ...(held.length > 0 ? { attachments: held } : {}),
        ...(refused.length > 0 ? { refused } : {}),
      };
      yield* report(heard);
    },
    *audio({ track, startSample, pcm }) {
      const heard = viewTracks.get(track);
      if (!heard || heard.kind !== 'audio' || heard.ended) return;
      // A listener counts a track's samples as it takes them, so its positions are the view's only while the
      // track's sound is sent on in order with none missing.
      if (startSample !== heard.samples) throw new Error(`Sound on the track "${track}" arrived out of place: sample ${startSample}, where ${heard.samples} was next.`);
      heard.samples += pcm.length;
      recording.append(track, pcm);
      yield* heard.sound.send(pcm);
    },
  };
  /** Act on what the view sends, until its end of the channel goes. */
  function* fromView(): Operation<void> {
    for (const message of yield* each(inbox)) {
      const command = isLiveStreamCommand(message);
      const view = !command && isLiveViewReport(message);
      trace.write({ type: 'stream:received', message: liveMessageForTrace(message), valid: command || view });
      if (view) yield* publish(message);
      else if (command) yield* (commands[message.type] as (command: LiveStreamCommand) => Operation<void>)(message);
      yield* each.next();
    }
  }
  /** The harness's held subscription from the record. */
  const facts = join ? (yield* record) : undefined;
  const streamTrackRefs = new StreamTrackRefs(tracks);
  const stream: LiveStream = {
    ...about,
    facts: facts!,
    trackEnds: {
      onEnd: (listener) => trackLifecycle.onEnd(listener),
      ended: (track) => trackLifecycle.ended(track),
    },
    tracks: streamTrackRefs,
    videoTracks() {
      const active: Array<LiveTrack & { readonly startedAt: number }> = [];
      for (const [track, view] of viewTracks) {
        if (view.kind === 'video' && !view.ended) {
          const live = tracks.get(track);
          if (live) active.push({ ...live });
        }
      }
      return active;
    },
    *speak(text, { participant = AGENT, voice, pauseAfterMs, correlationId } = {}) {
      const refused = unspeakable(participant);
      if (refused !== undefined) throw new Error(refused);
      const utterance = ask({ requestId: randomUUID(), ...(correlationId !== undefined ? { correlationId } : {}), text, participant, voice, pauseAfterMs });
      let ending: Ending | undefined;
      try {
        ending = yield* utterance.whenEnded;
      } finally {
        // Whoever asked has gone before it ended: nobody is left to say it to.
        if (!ending) utterance.cancel('asker');
      }
      if ('spoken' in ending) return ending.spoken;
      throw 'failed' in ending ? ending.failed : new Error('What was being said was stopped.');
    },
    *hush(participant = AGENT) {
      if (!appSpokeOn(participant)) return;
      const saying = [...unended.values()].filter((utterance) => utterance.participant === participant);
      trace.write({ type: 'stream:hush', participant, step: 'asked', utterances: saying.length });
      for (const utterance of saying) utterance.cancel('hush');
      for (const utterance of saying) yield* utterance.whenEnded;
      yield* report({ type: 'hushed', track: participant });
      trace.write({ type: 'stream:hush', participant, step: 'done' });
    },
  };

  if (perceptionOptions && join) {
    joinChannels = createLatestTable<JoinChannelValues>({
      triggers: (request) => request.trigger.track,
      observations: (observation) => observation.track,
    });
    trackLifecycle.onEnd((track) => joinChannels?.remove(track));
  }
  if (perceptionOptions) {
    const observeTrigger = perceptionOptions.onTrigger;
    perception = LivePerception.create(stream, {
      ...perceptionOptions,
      onCurrentObservation: (observation) => {
        joinChannels?.channels.observations.add(observation);
        return perceptionOptions.onCurrentObservation?.(observation);
      },
      onTrigger: (event) => {
        if (event.type === 'request') {
          trace.write({
            type: 'perception:trigger',
            requestId: event.request.id,
            trigger: copyChangeTrigger(event.request.trigger),
          });
          joinChannels?.channels.triggers.add(copyTriggerRequest(event.request));
        } else {
          trace.write({ type: 'perception:triggerSuppressed', decision: copyTriggerSuppressed(event.decision) });
        }
        return observeTrigger?.(event);
      },
    });
    yield* perception.start();
  }
  // Place join last in the race so LIFO teardown halts join (its speaks and hushes) before voices releases
  // speech. Run join inside its own scoped block so a finite join cleans up while the stream stays open.
  try {
    yield* race([
      fromView(),
      ...(speaking ? [voices(speaking.speech)] : []),
      ...(join && facts ? [(function* () {
        try {
          yield* scoped(() => join(stream, perception ? {
            perception: perceptionView(perception),
            ...(joinChannels?.requests ?? {}),
          } : {}));
        } finally {
          joinChannels?.close();
        }
        yield* suspend();
      })()] : []),
    ]);
  } finally {
    joinChannels?.close();
  }
}
