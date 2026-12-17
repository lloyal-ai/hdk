declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/** A sample as the engine is to be handed it: within range, and silence where the device gave no number. */
const bounded = (sample: number): number => (Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0);

/** One recording, to a ceiling. The audio thread owns the sample ceiling even if the renderer is busy. */
class PcmCapture extends AudioWorkletProcessor {
  private buffer = new Int16Array(2048);
  private used = 0;
  private frames = 0;
  private peak = 0;
  private finished = false;
  private readonly maxFrames: number;

  constructor(options: { processorOptions: { maxFrames: number } }) {
    super();
    this.maxFrames = options.processorOptions.maxFrames;
    this.port.onmessage = () => this.finish();
  }

  private flush(): void {
    if (!this.used) return;
    const samples = this.buffer.slice(0, this.used);
    this.port.postMessage({ samples, level: this.peak, elapsed: this.frames / sampleRate }, [samples.buffer]);
    this.used = 0; this.peak = 0;
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.flush();
    this.port.postMessage({ done: true });
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.finished) return false;
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const sample of mono) {
      if (this.frames >= this.maxFrames) { this.finish(); return false; }
      const value = bounded(sample);
      this.buffer[this.used++] = Math.round(value * (value < 0 ? 32768 : 32767));
      this.peak = Math.max(this.peak, Math.abs(value));
      this.frames++;
      if (this.used === this.buffer.length) this.flush();
    }
    if (this.frames === this.maxFrames) this.finish();
    return !this.finished;
  }
}

/** Sound as it comes, for as long as it is asked for: float samples, a piece at a time, with no ceiling. Told it is
 *  muted, it takes silence in place of what it hears from its next block on, so nothing heard while muted is ever
 *  handed on and the count of samples goes on; told it is not, it hears again. */
class PcmStream extends AudioWorkletProcessor {
  private readonly piece: Float32Array;
  private used = 0;
  private peak = 0;
  private muted = false;

  constructor(options: { processorOptions: { chunkFrames: number } }) {
    super();
    this.piece = new Float32Array(options.processorOptions.chunkFrames);
    this.port.onmessage = ({ data }: MessageEvent<{ muted: boolean }>) => { this.muted = data.muted; };
  }

  process(inputs: Float32Array[][]): boolean {
    for (const sample of inputs[0]?.[0] ?? []) {
      const value = this.muted ? 0 : bounded(sample);
      this.piece[this.used++] = value;
      this.peak = Math.max(this.peak, Math.abs(value));
      if (this.used < this.piece.length) continue;
      const samples = this.piece.slice();
      this.port.postMessage({ samples, level: this.peak }, [samples.buffer]);
      this.used = 0; this.peak = 0;
    }
    return true;
  }
}

registerProcessor('lloyal-pcm-capture', PcmCapture);
registerProcessor('lloyal-pcm-stream', PcmStream);
export {};
