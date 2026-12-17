/**
 * A microphone feeding one worklet processor.
 *
 * Opening one asks for the device, builds the audio graph around a processor from a worklet module, and starts it.
 * Everything opened for it has one lifetime: it is let go, once, when the microphone is closed, when the caller's
 * signal aborts, when the device or the processor goes away under it, or when opening does not finish. What the
 * processor posts, and what is made of that, is the caller's.
 *
 * @category UI
 */
import { sentenceOf } from './sentence.js';

/** A microphone that is open: sound is reaching its processor. */
export interface Microphone {
  /** The rate sound is captured at. */
  readonly sampleRate: number;
  /** The processor's port: what it posts, and how it is told things. */
  readonly port: MessagePort;
  /** Take no more sound from the device. The processor stays, to post what it still holds. */
  mute(): void;
  /** Let go of the device, the graph, the processor and the audio context. */
  close(): void;
}

/** The browser's refusal, as one sentence a person can act on; its own wording names only the mechanism. */
export function explainDenial(error: unknown): string {
  const name = error instanceof DOMException || (typeof error === 'object' && error !== null && 'name' in error) ? String((error as { name: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone access was refused. Allow it for this app, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return sentenceOf(error, 'Recording failed.');
}

/** Open the microphone into a processor. Rejects, with nothing left open, when it is refused, when the caller's
 *  signal aborts before it is open, or when the device goes away first. */
export async function openMicrophone(opts: {
  /** The worklet module the processor is registered in. */
  workletUrl: string;
  /** The microphone's whole life: aborting it gives up an opening that has not finished, and lets go of a
   *  microphone that has opened, the moment it was handed over included. */
  signal: AbortSignal;
  /** The rate to capture at. A browser may choose another; `sampleRate` on what is opened says which. */
  sampleRate: number;
  /** The processor's registered name. */
  processor: string;
  /** The processor's options, made from the rate the browser chose. Throwing refuses that rate. */
  processorOptions?(sampleRate: number): unknown;
  /** The device or the processor went away under an open microphone, which has been closed. */
  onLost(error: Error): void;
}): Promise<Microphone> {
  opts.signal.throwIfAborted();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access requires a secure page and a supported browser.');
  /** How each thing opened for it is let go, in the order it was opened. */
  const opened: (() => void)[] = [];
  let open = false;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    for (const release of opened.splice(0).reverse()) release();
  };
  /** Keep what was just opened until the microphone is closed; what is opened once it is closed is let go at once. */
  const hold = <T>(thing: T, release: (thing: T) => void): T => {
    if (closed) release(thing);
    else opened.push(() => release(thing));
    return thing;
  };

  /** Why opening was given up, once it was: the caller cancelled, or the device or the processor went away first. */
  let givenUp: { why: unknown } | undefined;
  let refuse!: (why: unknown) => void;
  /** Refused when opening is given up. Every wait on the browser races it, so a cancel or a loss is heard at once,
   *  and what was opened is let go then, not when the wait ends, which it may never do. */
  const unwanted = new Promise<never>((_resolve, reject) => { refuse = reject; });
  unwanted.catch(() => {});
  const giveUp = (why: unknown): void => {
    if (closed) return;
    givenUp = { why };
    close();
    refuse(why);
  };
  /** Wait on the browser while opening is wanted, and go on only if it still is. */
  const step = async <T>(work: Promise<T>): Promise<T> => {
    const done = await Promise.race([unwanted, work]);
    if (givenUp) throw givenUp.why;
    return done;
  };
  const gone = (error: Error): void => {
    if (!open) return giveUp(error);
    if (closed) return;
    close();
    opts.onLost(error);
  };
  const ended = (): void => gone(new Error('The microphone disconnected.'));
  const cancelled = (): void => (open ? close() : giveUp(opts.signal.reason));
  // Heard for as long as anything is held, so a cancel is never lost between the opening and its caller.
  opts.signal.addEventListener('abort', cancelled, { once: true });
  hold(cancelled, (listener) => opts.signal.removeEventListener('abort', listener));
  try {
    // Held as it is granted, so a device granted after opening was given up is let go as it arrives.
    const stream = await step(navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false }).then(
      (granted) => hold(granted, (device) => device.getTracks().forEach((track) => track.stop())),
      (error: unknown) => { throw new Error(explainDenial(error)); },
    ));
    // The device going away under it is heard for as long as it is held.
    stream.getTracks().forEach((track) => track.addEventListener('ended', ended, { once: true }));
    hold(stream, (device) => device.getTracks().forEach((track) => track.removeEventListener('ended', ended)));
    const context = hold(new AudioContext({ sampleRate: opts.sampleRate }), (audio) => { if (audio.state !== 'closed') void audio.close().catch(() => {}); });
    const processorOptions = opts.processorOptions?.(context.sampleRate);
    await step(context.audioWorklet.addModule(opts.workletUrl));
    const node = hold(new AudioWorkletNode(context, opts.processor, { channelCount: 1, channelCountMode: 'explicit', processorOptions }), (processor) => {
      processor.disconnect();
      processor.port.onmessage = null;
      processor.port.close();
    });
    node.onprocessorerror = () => gone(new Error('The microphone processor stopped unexpectedly.'));
    const source = hold(context.createMediaStreamSource(stream), (wire) => wire.disconnect());
    const muted = hold(context.createGain(), (wire) => wire.disconnect());
    muted.gain.value = 0;
    source.connect(node); node.connect(muted); muted.connect(context.destination);
    await step(context.resume());
    open = true;
    return { sampleRate: context.sampleRate, port: node.port, mute: () => stream.getTracks().forEach((track) => track.stop()), close };
  } catch (error) {
    close();
    throw error;
  }
}
