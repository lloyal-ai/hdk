/**
 * The ingest half of the engine protocol: a request names a root to download into, the reply names what landed, and a
 * cancel stops the decode it named rather than only the reply.
 *
 * Ingest runs in the engine because the engine is the content store's single writer: byte uploads are the one place
 * two processes could disagree about what is on disk, so one of them owns it.
 *
 * It answers on `channel()`, the same owner `ipc()` composes, so it works wherever the engine was forked — Electron's
 * port, a plain Node child, or another carrier implementing the same interface. Without a channel (a terminal run) it
 * installs nothing and returns a no-op.
 *
 * @category Runtime
 */
import { tryChannel } from '@lloyal-labs/binding/node';
import type { ContentIngress } from '@lloyal-labs/media';

/** What the shell sends: bytes to admit, or a cancel of one still in flight. */
export type IngestRequest =
  | { t: 'ingest'; id: number; bytes: Uint8Array }
  | { t: 'ingestCancel'; id: number };

/** What the engine answers: the root the store committed, or why it did not. */
export type IngestReply =
  | { t: 'ingested'; id: number; root: unknown }
  | { t: 'ingestFailed'; id: number; error: string };

/**
 * Answer the shell's ingest requests until the returned disposer is called.
 * A no-op without a parent: a terminal has no renderer to serve.
 *
 * A cancel is not advisory. The shell's deadline can only mean something if it
 * reaches the work, so each request holds an `AbortController` and the ingress
 * is given its signal — otherwise a timed-out upload would go on decoding for
 * a window that stopped waiting.
 */
export function serveIngest(ingress: ContentIngress): () => void {
  // A terminal has no shell to serve; that is a normal answer, not a failure.
  const wire = tryChannel();
  if (!wire) return () => {};
  const inflight = new Map<number, AbortController>();

  const onMessage = (msg: unknown): void => {
    const m = msg as Partial<IngestRequest>;
    if (typeof m?.id !== 'number') return;
    if (m.t === 'ingestCancel') {
      inflight.get(m.id)?.abort();
      return;
    }
    if (m.t !== 'ingest' || !(m.bytes instanceof Uint8Array)) return;
    const { id, bytes } = m as Extract<IngestRequest, { t: 'ingest' }>;
    const ctrl = new AbortController();
    inflight.set(id, ctrl);
    void ingress
      .ingest(bytes, ctrl.signal)
      .then((root) => wire.send({ t: 'ingested', id, root } satisfies IngestReply))
      .catch((err: unknown) =>
        wire.send({
          t: 'ingestFailed',
          id,
          error: err instanceof Error ? err.message : 'ingest failed',
        } satisfies IngestReply),
      )
      .finally(() => inflight.delete(id));
  };

  wire.onMessage(onMessage);
  // A cancel is not advisory, and neither is a dead channel: work in flight is aborted rather than left decoding for a
  // window that is no longer there.
  const stop = (): void => {
    for (const ctrl of inflight.values()) ctrl.abort();
    inflight.clear();
  };
  wire.onClose(stop);
  return () => {
    stop();
    wire.close();
  };
}
