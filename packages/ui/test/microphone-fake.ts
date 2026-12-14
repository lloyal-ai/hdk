/**
 * A browser's microphone and audio graph, as far as a capture touches them, for tests: what was opened, what was
 * connected, and what has been let go.
 */
import { vi } from 'vitest';

export interface FakeMicrophone {
  /** The device's one track: whether it was stopped, and a way to have it end under the capture. */
  track: { stopped: number; ends(): void };
  /** Every audio context made, with what it was asked for and whether it was closed. */
  contexts: { asked: number | undefined; sampleRate: number; closed: number; modules: string[] }[];
  /** Every processor node made: its name, its options, what was posted to it, and what it can post back. */
  nodes: {
    name: string;
    options: unknown;
    posted: unknown[];
    disconnected: number;
    portClosed: number;
    posts(data: unknown): void;
    fails(): void;
  }[];
}

/** Put a microphone in the page. `given` is the rate the browser hands back whatever is asked for; `stalls` is a
 *  step of opening that never finishes. */
export function fakeMicrophone(given?: number, { stalls }: { stalls?: 'addModule' | 'resume' } = {}): FakeMicrophone {
  const ended = new Set<() => void>();
  const fake: FakeMicrophone = { track: { stopped: 0, ends: () => [...ended].forEach((cb) => cb()) }, contexts: [], nodes: [] };
  const track = {
    stop: () => { fake.track.stopped += 1; },
    addEventListener: (_type: string, cb: () => void) => { ended.add(cb); },
    removeEventListener: (_type: string, cb: () => void) => { ended.delete(cb); },
  };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
  const wire = () => ({ connect: () => {}, disconnect: () => {} });
  vi.stubGlobal('AudioContext', class {
    readonly sampleRate: number;
    state = 'running';
    readonly destination = {};
    private readonly record: FakeMicrophone['contexts'][number];
    readonly audioWorklet = {
      addModule: (url: string) => { this.record.modules.push(url); return stalls === 'addModule' ? new Promise<void>(() => {}) : Promise.resolve(); },
    };
    constructor(options?: { sampleRate?: number }) {
      this.sampleRate = given ?? options?.sampleRate ?? 48_000;
      this.record = { asked: options?.sampleRate, sampleRate: this.sampleRate, closed: 0, modules: [] };
      fake.contexts.push(this.record);
    }
    createMediaStreamSource() { return wire(); }
    createGain() { return { ...wire(), gain: { value: 1 } }; }
    resume() { return stalls === 'resume' ? new Promise<void>(() => {}) : Promise.resolve(); }
    async close() { this.state = 'closed'; this.record.closed += 1; }
  });
  vi.stubGlobal('AudioWorkletNode', class {
    onprocessorerror: (() => void) | null = null;
    readonly port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(data: unknown): void; close(): void };
    private readonly record: FakeMicrophone['nodes'][number];
    constructor(_context: unknown, name: string, options?: { processorOptions?: unknown }) {
      this.record = {
        name, options: options?.processorOptions, posted: [], disconnected: 0, portClosed: 0,
        posts: (data) => this.port.onmessage?.({ data }),
        fails: () => this.onprocessorerror?.(),
      };
      this.port = {
        onmessage: null,
        postMessage: (data) => { this.record.posted.push(data); },
        close: () => { this.record.portClosed += 1; },
      };
      fake.nodes.push(this.record);
    }
    connect() {}
    disconnect() { this.record.disconnected += 1; }
  });
  return fake;
}
