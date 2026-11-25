/**
 * The shape of the engine's channel to its shell, and the one rule the wire imposes on whoever opens it.
 *
 * This module imports nothing, because both sides need it: `@lloyal-labs/binding`'s isomorphic core re-exports it for
 * shells that never touch a process API, and `@lloyal-labs/binding/node` implements it next to the transports.
 */

/**
 * The encoding every engine channel uses: V8 structured clone, so attachment bytes arrive as `Uint8Array` rather than
 * as an object of indices. `child_process.fork` defaults to JSON and silently changes that.
 */
export const CHANNEL_SERIALIZATION = "advanced" as const;

/** One consumer's handle on the channel. */
export interface EngineChannel {
  /** Post one message. Silently dropped once the channel has closed, so a host quit cannot crash the engine. */
  send(message: unknown): void;
  /** Listen for inbound messages. Returns the detach. */
  onMessage(listener: (message: unknown) => void): () => void;
  /** Run once when the peer goes away or the channel closes. Returns the detach. */
  onClose(listener: () => void): () => void;
  /** Stop using this handle: drop its listeners and ignore further sends. Other handles keep the wire. */
  close(): void;
}
