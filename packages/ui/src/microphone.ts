/**
 * A microphone feeding one worklet processor.
 *
 * Opening one asks for the device, builds the audio graph around a processor from a worklet module, and starts it.
 * Everything opened for it has one lifetime: it is let go, once, when the microphone is closed, when the device or
 * the processor goes away under it, or when opening does not finish. What the processor posts, and what is made of
 * that, is the caller's.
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
  /** Aborting it stops an opening that has not finished. Once open, the microphone is the caller's to close. */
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
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false })
    .catch((error: unknown) => { throw new Error(explainDenial(error)); });
  if (opts.signal.aborted) { stream.getTracks().forEach(track => track.stop()); opts.signal.throwIfAborted(); }
  let context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let muted: GainNode | undefined;
  let open = false;
  let closed = false;
  /** What went away while it was still opening. */
  let lost: Error | undefined;
  const close = (): void => {
    if (closed) return;
    closed = true;
    stream.getTracks().forEach(track => { track.removeEventListener('ended', ended); track.stop(); });
    source?.disconnect(); node?.disconnect(); muted?.disconnect();
    if (node) { node.port.onmessage = null; node.port.close(); }
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  };
  const gone = (error: Error): void => {
    if (closed) return;
    close();
    if (open) opts.onLost(error); else lost = error;
  };
  const ended = (): void => gone(new Error('The microphone disconnected.'));
  /** Opening goes on only while nobody has cancelled it and nothing has gone away. */
  const stillWanted = (): void => { opts.signal.throwIfAborted(); if (lost) throw lost; };
  stream.getTracks().forEach(track => track.addEventListener('ended', ended, { once: true }));
  try {
    context = new AudioContext({ sampleRate: opts.sampleRate });
    const processorOptions = opts.processorOptions?.(context.sampleRate);
    await context.audioWorklet.addModule(opts.workletUrl);
    stillWanted();
    node = new AudioWorkletNode(context, opts.processor, { channelCount: 1, channelCountMode: 'explicit', processorOptions });
    node.onprocessorerror = () => gone(new Error('The microphone processor stopped unexpectedly.'));
    source = context.createMediaStreamSource(stream); muted = context.createGain(); muted.gain.value = 0;
    source.connect(node); node.connect(muted); muted.connect(context.destination);
    await context.resume();
    stillWanted();
    open = true;
    return { sampleRate: context.sampleRate, port: node.port, mute: () => stream.getTracks().forEach(track => track.stop()), close };
  } catch (error) { close(); throw error; }
}
