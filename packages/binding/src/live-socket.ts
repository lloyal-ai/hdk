/**
 * A live stream's messages on a socket.
 *
 * A port carries a typed array as itself. A socket carries text and bytes, so a stream's messages are framed for
 * it: control as text, samples as a binary frame. The stream is described once, by the track announcements that
 * precede any sound, so a frame of samples says only whose it is and where it starts:
 *
 *     0   uint32    the track's number
 *     4   uint32    zero
 *     8   float64   the start sample
 *     16  float32…  the samples
 *
 * all little-endian. Sixteen bytes keep the samples on a four-byte boundary, so the receiving end reads them where
 * they arrived. A track's number is its place among the tracks announced in that direction on this stream, from
 * zero: each end counts what it announces and what it hears announced, and a socket delivers in order.
 *
 * Both ends frame with this, so neither can drift from the other. It imports nothing a browser lacks.
 */
import type { Framing } from './carrier';

const HEADER = 16;

interface Samples {
  type: 'audio';
  track: string;
  startSample: number;
  pcm: Float32Array;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isSamples = (message: unknown): message is Samples =>
  isRecord(message) && message.type === 'audio' && message.pcm instanceof Float32Array;

/** The track a message announces, if it announces one. */
const announced = (message: unknown): string | undefined =>
  isRecord(message) && message.type === 'track' && typeof message.track === 'string' ? message.track : undefined;

/** A binary frame's bytes, however the socket handed them over. */
const bytesOf = (frame: unknown): Uint8Array | undefined => {
  if (frame instanceof ArrayBuffer) return new Uint8Array(frame);
  if (ArrayBuffer.isView(frame)) return new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
  return undefined;
};

/** The samples after the header: read in place where they sit on a four-byte boundary, copied out where a socket
 *  handed over a view into a buffer of its own that does not. */
const samplesIn = (bytes: Uint8Array): Float32Array => {
  const at = bytes.byteOffset + HEADER;
  const count = (bytes.byteLength - HEADER) / Float32Array.BYTES_PER_ELEMENT;
  return at % Float32Array.BYTES_PER_ELEMENT === 0
    ? new Float32Array(bytes.buffer, at, count)
    : new Float32Array(bytes.slice(HEADER).buffer);
};

/** The framing for one end of one stream. It keeps the two counts of announced tracks, so each stream's channel has
 *  its own. */
export function liveFraming(): Framing {
  const sent: string[] = [];
  const heard: string[] = [];

  const text = (frame: string): unknown => {
    let message: unknown;
    try {
      message = JSON.parse(frame);
    } catch {
      return undefined;
    }
    if (!isRecord(message)) return undefined;
    const track = announced(message);
    if (track !== undefined) heard.push(track);
    return message;
  };

  const binary = (bytes: Uint8Array): Samples | undefined => {
    if (bytes.byteLength < HEADER || (bytes.byteLength - HEADER) % Float32Array.BYTES_PER_ELEMENT !== 0) return undefined;
    const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER);
    const track = heard[header.getUint32(0, true)];
    if (track === undefined) return undefined;
    return { type: 'audio', track, startSample: header.getFloat64(8, true), pcm: samplesIn(bytes) };
  };

  return {
    encode(message: unknown): string | ArrayBuffer {
      if (!isSamples(message)) {
        const track = announced(message);
        if (track !== undefined) sent.push(track);
        return JSON.stringify(message);
      }
      const number = sent.indexOf(message.track);
      if (number < 0) throw new Error('a track is announced before its first frame');
      const frame = new ArrayBuffer(HEADER + message.pcm.byteLength);
      const header = new DataView(frame);
      header.setUint32(0, number, true);
      header.setFloat64(8, message.startSample, true);
      new Float32Array(frame, HEADER).set(message.pcm);
      return frame;
    },
    decode(frame: unknown): unknown {
      if (typeof frame === 'string') return text(frame);
      const bytes = bytesOf(frame);
      return bytes && binary(bytes);
    },
  };
}
