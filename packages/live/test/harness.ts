/**
 * A harness with the live group in it, on fakes: a speech service, a transcriber that listens, and a shell that
 * hands the engine a channel for an address. The tests of the live package speak as the view.
 *
 * Everything the view could observe, on the command wire or on a stream's channel, and everything the engine
 * does, lands on one timeline, so a test can say what happened before what.
 */
import { resource, run, sleep } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { EngineChannel, LiveCommand } from '@lloyal-labs/binding';
import type { LiveChannels } from '@lloyal-labs/binding/node';
import { Attachments, Trace } from '@lloyal-labs/lloyal-agents';
import type { TraceEvent, TraceId, TraceWriter } from '@lloyal-labs/lloyal-agents';
import type { AttachmentStore } from '@lloyal-labs/media';
import { LiveChannelsCtx, Services } from '@lloyal-labs/rig';
import type { CommandGroup, Ocr, Speech, SpeechEdge, Transcriber, Trunk, TurnDetector } from '@lloyal-labs/rig';
import { useLiveCommands } from '../src/commands';
import type { LiveCommandsOptions } from '../src/commands';
import type { LiveFact } from '../src/stream';

export type Plan = readonly number[] | 'endless' | Error;

/** Structured lifecycle marks placed on a session's timeline beside wire and stream events. */
export type HarnessMark =
  | { readonly mark: 'speech:start'; readonly text: string; readonly voice?: string }
  | { readonly mark: 'speech:release'; readonly text: string }
  | { readonly mark: 'view:leave' }
  | { readonly mark: 'channel:close' };

export function isHarnessMark(entry: unknown): entry is HarnessMark {
  return typeof entry === 'object' && entry !== null && 'mark' in entry;
}

function formatMark(entry: HarnessMark): string {
  switch (entry.mark) {
    case 'speech:start': return `engine starts "${entry.text}"${entry.voice ? ` in ${entry.voice}` : ''}`;
    case 'speech:release': return `engine lets go of "${entry.text}"`;
    case 'view:leave': return 'the view leaves';
    case 'channel:close': return 'the engine closes the channel';
  }
}

/** A trace writer that keeps every event for a scenario's assertions. */
export class CapturingTrace implements TraceWriter {
  events: TraceEvent[] = [];
  private next = 1;
  nextId(): TraceId { return this.next++; }
  write(event: TraceEvent): void { this.events.push(event); }
  flush(): void {}
  ofType<T extends TraceEvent['type']>(type: T): Extract<TraceEvent, { type: T }>[] {
    return this.events.filter((event): event is Extract<TraceEvent, { type: T }> => event.type === type);
  }
}

/** A speech service that makes the chunks a text is scripted to, one per turn of the event loop, and records when
 *  it is handed an utterance, in which voice when it is given one, and when it has let go of it. Letting go takes a
 *  turn, as a native call does. */
export function fakeSpeech(timeline: { push(entry: unknown): void }, script: Record<string, Plan> = {}): Speech {
  return {
    sampleRate: 24_000,
    speak: (text, voice) => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
      const plan = script[text] ?? [2];
      let made = 0;
      let samples = 0;
      timeline.push({ mark: 'speech:start', text, ...(voice ? { voice: voice.digest } : {}) } satisfies HarnessMark);
      try {
        yield* provide({
          *next() {
            yield* sleep(0);
            if (plan instanceof Error) throw plan;
            if (plan !== 'endless' && made === plan.length) return { done: true, value: { samples } };
            const size = plan === 'endless' ? 1 : plan[made]!;
            made += 1;
            samples += size;
            return { done: false, value: new Float32Array(size).fill(made) };
          },
        });
      } finally {
        yield* sleep(0);
        timeline.push({ mark: 'speech:release', text } satisfies HarnessMark);
      }
    }),
  };
}

/** The engine's end of one stream's channel, as the shell hands it over; the test speaks as the view. */
export function channelToView(timeline: { push(entry: unknown): void }) {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const gone = (): void => {
    if (closed) return;
    closed = true;
    for (const closer of [...closers]) closer();
  };
  const channel: EngineChannel = {
    send(message) { if (!closed) timeline.push(message); },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) {
      if (closed) { listener(); return () => {}; }
      closers.add(listener);
      return () => closers.delete(listener);
    },
    close() { timeline.push({ mark: 'channel:close' } satisfies HarnessMark); gone(); },
  };
  return {
    channel,
    say: (message: unknown): void => { for (const listener of [...listeners]) listener(message); },
    leave(): void {
      if (!closed) timeline.push({ mark: 'view:leave' } satisfies HarnessMark);
      gone();
    },
    get closed() { return closed; },
  };
}

export interface Session {
  timeline: unknown[];
  group: CommandGroup<LiveCommand>;
  /** The shell handing the engine a channel for an address. */
  hand(stream: string): ReturnType<typeof channelToView>;
  /** Open a stream and answer its address. */
  open(requestId?: string, retain?: boolean): Operation<string>;
  /** Wait until the timeline shows something. */
  until(seen: (shown: string[]) => boolean): Operation<void>;
}

/** The timeline as lines a test can read: samples as their track, where they sit on it and how many there are. */
export function shown(timeline: unknown[]): string[] {
  return timeline.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (isHarnessMark(entry)) return formatMark(entry);
    const event = entry as { type: string; track?: string; startSample?: number; pcm?: Float32Array };
    return event.type === 'audio' ? `audio ${event.track} ${event.startSample}+${event.pcm!.length}` : JSON.stringify(entry);
  });
}

/** One session of a harness with the live group in it, answering what had happened when its body returned: the
 *  session ending is a further event, read off `timeline` by the test that is about it. `shell: false` is a
 *  process no shell can hand a port. */
export async function session(
  setup: {
    speech?: Plan | Record<string, Plan> | false;
    shell?: boolean;
    /** A transcriber bound beside the speech, or none. */
    transcription?: Transcriber;
    /** A turn detector bound beside the transcriber, or none. */
    turns?: TurnDetector;
    /** The trunk's sight, where the harness can see, or none. */
    vision?: Trunk;
    /** The OCR service, where the harness reads detail frames, or none. */
    ocr?: Ocr;
    /** The content store the harness has installed, or none. */
    attachments?: AttachmentStore;
    /** What the harness passes the live group beyond its wire. */
    options?: Omit<LiveCommandsOptions, 'wire'>;
    /** A trace writer to install for the session. */
    trace?: TraceWriter;
    /** Optional synchronous observer invoked for every entry pushed onto `timeline`. */
    observe?: (entry: unknown) => void;
  },
  body: (s: Session) => Operation<void>,
): Promise<string[]> {
  const timeline: unknown[] = [];
  const sink = setup.observe ? { push(entry: unknown) { timeline.push(entry); setup.observe!(entry); } } : timeline;
  let lines: string[] = [];
  let listener: ((stream: string, channel: EngineChannel) => void) | undefined;
  const channels: LiveChannels = { onChannel(l) { listener = l; return () => { listener = undefined; }; } };
  await run(function* () {
    yield* Services.set({
      ...(setup.speech !== false ? { speech: fakeSpeech(sink, (setup.speech ?? {}) as Record<string, Plan>) } : {}),
      ...(setup.transcription ? { transcription: setup.transcription } : {}),
      ...(setup.turns ? { 'transcription-turn-detection': setup.turns } : {}),
      ...(setup.vision ? { vision: setup.vision } : {}),
      ...(setup.ocr ? { ocr: setup.ocr } : {}),
    });
    // The boot says where this session's stream channels arrive; a placement that can carry none says nothing.
    if (setup.shell !== false) yield* LiveChannelsCtx.set(channels);
    if (setup.attachments) yield* Attachments.set(setup.attachments);
    if (setup.trace) yield* Trace.set(setup.trace);
    const group = yield* useLiveCommands({
      wire: { *send(event) { sink.push(event); } },
      ...setup.options,
    });
    /** Wait until the timeline shows something, or say what it showed when it never did. */
    function* until(seen: (shown: string[]) => boolean): Operation<void> {
      for (let turns = 0; turns < 500; turns += 1) {
        if (seen(shown(timeline))) return;
        yield* sleep(1);
      }
      throw new Error(`never seen; the timeline was:\n${shown(timeline).join('\n')}`);
    }
    yield* body({
      timeline,
      group,
      until,
      hand(stream) {
        const view = channelToView(sink);
        listener?.(stream, view.channel);
        return view;
      },
      *open(requestId = 'open-1', retain?: boolean) {
        yield* group.handlers['live:open']!({ type: 'live:open', requestId, ...(retain ? { retain } : {}) });
        const answer = (): { stream: string } | undefined => timeline.find((e): e is { type: 'live:opened'; requestId: string; stream: string } =>
          typeof e === 'object' && e !== null && (e as { type?: unknown }).type === 'live:opened' && (e as { requestId?: unknown }).requestId === requestId);
        // The stream says its own address once it has begun, which is after the command was handled.
        yield* until(() => answer() !== undefined);
        return answer()!.stream;
      },
    });
    lines = shown(timeline);
  });
  return lines;
}

export const has = (needle: string) => (lines: string[]): boolean => lines.some((line) => line.includes(needle));

/** A fact on a stream's record as one line: which track joined, ended or was hushed, how far a track was played, or
 *  what was found or said and where on its track it ended. */
export const factLine = (fact: LiveFact): string =>
  fact.type === 'track' || fact.type === 'end' || fact.type === 'hushed' ? `${fact.type} ${fact.track}`
  : fact.type === 'played' ? `played ${fact.track} ${fact.sample}`
  : fact.type === 'view' ? `view ${fact.kind}`
  : fact.type === 'frames' ? `frames ${fact.track} ${fact.roots.length}`
  : `${fact.type} ${fact.endSample}`;
export const TRACK = '{"type":"track","track":"agent","participant":"agent","sampleRate":24000}';


/** How a fake transcriber reads a stretch of a track: the words, at once or when it is ready to say them. */
export type Reads = (startSample: number, endSample: number) => string | Operation<string>;

/** How the fake transcriber hears, where a test needs it to hear otherwise than at once. */
export interface Hears {
  /** The words it reads a stretch as. */
  readonly reads?: Reads;
  /** How late it may say a start, as an engine that notices speech a little after it begins. */
  readonly lead?: number;
  /** How late it does, no later than `lead`, as an engine whose start is placed back from where it noticed it. */
  readonly noticeAfter?: number;
}

/**
 * A transcriber that listens. It calls a piece of sound speech when its first sample is not zero and places each
 * edge where that piece began, so a test says where speech is by what it hands over. A reading takes a turn of the
 * event loop, as a native call does, and is recorded on the timeline.
 */
export function listeningTranscriber(timeline: unknown[], { reads = (start, end) => `words ${start}..${end}`, lead = 0, noticeAfter = lead }: Hears = {}): Transcriber {
  return {
    limits: { maxBytes: 1, maxDurationSeconds: 1, maxChannels: 1, maxSampleRate: 16_000 },
    bias: 'decode',
    transcribe: () => { throw new Error('not a recording'); },
    live: {
      sampleRate: 16_000,
      lead,
      *listen(bias) {
        timeline.push(`listening${bias?.terms?.length ? ` for ${bias.terms.join(', ')}` : ''}`);
        let heard = 0;
        let speaking = false;
        /** Edges found and not yet said, each with how much must have been heard before it is. */
        let unsaid: { once: number; edge: SpeechEdge }[] = [];
        /** Every sample heard, by its position on the track. */
        const held: number[] = [];
        return {
          hear(samples) {
            held.push(...samples);
            const now = samples[0] !== 0;
            if (now !== speaking) {
              speaking = now;
              const edge: SpeechEdge = now ? { speaking: true, startSample: heard } : { speaking: false, endSample: heard };
              unsaid.push({ once: Math.max(heard + (now ? noticeAfter : 0), unsaid.at(-1)?.once ?? 0), edge });
            }
            heard += samples.length;
            const said = unsaid.filter(({ once }) => once <= heard);
            unsaid = unsaid.filter(({ once }) => once > heard);
            return said.map(({ edge }) => edge);
          },
          *read(startSample, endSample) {
            timeline.push(`reads ${startSample}..${endSample}`);
            yield* sleep(0);
            const text = reads(startSample, endSample);
            return { text: typeof text === 'string' ? text : yield* text, language: 'en' };
          },
          sound: (startSample, endSample) => Float32Array.from(held.slice(startSample, endSample)),
        };
      },
    },
  };
}

/** What a fake turn detector answers: how likely the turn has ended, at once or when it is ready to say. */
export type Answer = number | (() => Operation<number>);

/**
 * A turn detector that answers what a test says, in the order it is asked, and records how much sound each asking
 * handed it. Asked more often than it has answers, it goes on giving the last.
 */
export function fakeTurns(timeline: unknown[], answers: readonly Answer[], { sampleRate = 16_000, window = 128_000 } = {}): TurnDetector {
  let asked = 0;
  return {
    sampleRate,
    window,
    *ended(sound) {
      timeline.push(`asked of ${sound.length} samples, ${sound.filter((sample) => sample !== 0).length} of them speech`);
      yield* sleep(0);
      const answer = answers[Math.min(asked, answers.length - 1)]!;
      asked += 1;
      return typeof answer === 'number' ? answer : yield* answer();
    },
  };
}

/** A tenth of a second of sound at 16 kHz that the fake transcriber calls speech, and one it calls quiet. */
export const spoken = (): Float32Array => new Float32Array(1600).fill(1);
export const quiet = (): Float32Array => new Float32Array(1600);
