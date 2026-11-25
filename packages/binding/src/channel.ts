/**
 * The shape of the engine's channel to its shell, and the one rule the wire imposes on whoever opens it.
 *
 * This module imports nothing, because it is the contract rather than an implementation: `@lloyal-labs/binding/node`
 * implements the channel next to the transports, and re-exports these names for its consumers.
 */

/**
 * The wire's encoding: V8 structured clone, so a `Uint8Array` arrives as bytes rather than as an object of indices —
 * `child_process.fork` defaults to JSON, which would quietly change that. Set by whoever forks the engine.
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
