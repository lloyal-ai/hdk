/**
 * A microphone feeding one worklet processor.
 *
 * Opening one is an Effection resource: the device, audio graph, worklet module,
 * processor and context are all owned by the caller's scope and released in
 * reverse order when that scope exits, whether opening finished, failed or was
 * halted. A device grant that arrives after the scope halted is stopped at once.
 *
 * @category UI
 */
import { createQueue, ensure, resource, spawn, until } from 'effection';
import type { Operation } from 'effection';
import { sentenceOf } from './sentence.js';

/** A microphone that is open: sound is reaching its processor. */
export interface Microphone {
  /** The rate sound is captured at. */
  readonly sampleRate: number;
  /** The processor's port: what it posts, and how it is told things. */
  readonly port: MessagePort;
  /** Take no more sound from the device. The processor stays, to post what it still holds. */
  mute(): void;
}

/** The browser's refusal, as one sentence a person can act on; its own wording names only the mechanism. */
export function explainDenial(error: unknown): string {
  const name = error instanceof DOMException || (typeof error === 'object' && error !== null && 'name' in error) ? String((error as { name: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone access was refused. Allow it for this app, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return sentenceOf(error, 'Recording failed.');
}

export interface OpenMicrophoneOpts {
  /** The worklet module the processor is registered in. */
  workletUrl: string;
  /** The rate to capture at. A browser may choose another; `sampleRate` on what is opened says which. */
  sampleRate: number;
  /** The processor's registered name. */
  processor: string;
  /** The processor's options, made from the rate the browser chose. Throwing refuses that rate. */
  processorOptions?(sampleRate: number): unknown;
  /** The device or the processor went away under an open microphone, which is being released. */
  onLost(error: Error): void;
}

/** Open the microphone into a processor as a resource of the caller's scope. */
export function openMicrophone(opts: OpenMicrophoneOpts): Operation<Microphone> {
  return resource(function* (provide) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access requires a secure page and a supported browser.');

    /** A grant that arrives after the scope halted is stopped at once. */
    let live = true;
    let opened = false;
    let lost: Error | undefined;
    yield* ensure(() => { live = false; });
    // Registered first so LIFO cleanup runs it last: onLost observes released resources.
    yield* ensure(() => {
      if (opened && lost) {
        try { opts.onLost(lost); } catch { /* loss already ended the scope */ }
      }
    });

    const pending = navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      video: false,
    }).then(
      (granted) => granted,
      (error: unknown) => { throw new Error(explainDenial(error)); },
    );
    pending.catch(() => {});
    const granted = pending.then((stream) => {
      if (!live) stream.getTracks().forEach((track) => track.stop());
      return stream;
    });
    granted.catch(() => {});
    const stream = yield* until(granted);
    let tracksStopped = false;
    const stopTracks = (): void => {
      if (tracksStopped) return;
      tracksStopped = true;
      stream.getTracks().forEach((track) => track.stop());
    };
    yield* ensure(stopTracks);

    const failures = createQueue<Error, never>();
    const tracks = stream.getTracks();
    const onEnded = () => failures.add(new Error('The microphone disconnected.'));
    tracks.forEach((track) => track.addEventListener('ended', onEnded, { once: true }));
    yield* ensure(() => { tracks.forEach((track) => track.removeEventListener('ended', onEnded)); });
    yield* spawn(function* () {
      const next = yield* failures.next();
      if (next.done) return;
      lost = next.value;
      throw next.value;
    });

    const context = new AudioContext({ sampleRate: opts.sampleRate });
    yield* ensure(function* () {
      if (context.state !== 'closed') yield* until(context.close().catch(() => undefined));
    });
    // Registered after the context so LIFO stops the hardware before awaiting close.
    yield* ensure(stopTracks);
    const processorOptions = opts.processorOptions?.(context.sampleRate);
    yield* until(context.audioWorklet.addModule(opts.workletUrl));

    const node = new AudioWorkletNode(context, opts.processor, { channelCount: 1, channelCountMode: 'explicit', processorOptions });
    yield* ensure(() => {
      node.disconnect();
      node.port.onmessage = null;
      node.port.close();
    });
    const source = context.createMediaStreamSource(stream);
    const muted = context.createGain();
    muted.gain.value = 0;
    yield* ensure(() => {
      source.disconnect();
      muted.disconnect();
    });
    source.connect(node);
    node.connect(muted);
    muted.connect(context.destination);
    yield* until(context.resume());

    node.onprocessorerror = () => failures.add(new Error('The microphone processor stopped unexpectedly.'));
    yield* ensure(() => { node.onprocessorerror = null; });

    opened = true;
    yield* provide({
      sampleRate: context.sampleRate,
      port: node.port,
      mute: () => stream.getTracks().forEach((track) => track.stop()),
    });
  });
}
