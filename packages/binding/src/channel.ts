/**
 * The shape of a channel: the engine's to its shell, and every other that a carrier bears.
 *
 * This module imports nothing, because it is the contract rather than an implementation: `carrier.ts` gives every
 * channel its lifetime, and `@lloyal-labs/binding/node` holds the engine's own next to the transports. What a frame
 * is made of belongs to `wire.ts`; a consumer only ever sees the message it sent, bytes and all.
 */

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
