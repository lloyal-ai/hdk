/**
 * What a frame on the engine channel may be made of.
 *
 * The channel is JSON, and that is not a preference: structured clone's format is version-tagged, so a frame made by
 * one V8 cannot be read by another — and nothing makes a shell and its engine share one, since a host may fork the
 * engine on a runtime of its choosing. JSON is also what lets one wire serve every carrier: a Node fork's IPC and an
 * Electron utility process's port post the same frame.
 *
 * JSON has no bytes. This module carries them: a `Uint8Array` in a frame becomes `{ "$b64": … }` on the way out and a
 * `Uint8Array` again on the way in, so a protocol names bytes and no consumer spells out a translation. `$`-prefixed
 * because no protocol field uses that shape; a frame may not invent a string under it.
 *
 * The walk covers what protocols actually send — objects, arrays and byte arrays, at any depth. Dates, maps and class
 * instances are not frames and arrive as plain records, which is the correct surprise: the wire carries data, never
 * objects with behaviour.
 */
/** The key bytes ride under. */
const BYTES = "$b64";

// A record is rebuilt with `Object.fromEntries`, which makes every key a field of its own: assigning one called
// `__proto__` would set the record's prototype instead, and its value would arrive as what the record inherits.

export function pack(value: unknown): unknown {
  if (value instanceof Uint8Array) return { [BYTES]: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(pack);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (k === BYTES) throw new Error(`a frame may not carry a "${BYTES}" field: the wire reserves it for bytes`);
      return [k, pack(v)];
    }));
  }
  return value;
}

export function unpack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpack);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record[BYTES] === "string") return new Uint8Array(Buffer.from(record[BYTES], "base64"));
    return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, unpack(v)]));
  }
  return value;
}
