/**
 * @lloyal-labs/relay — the glue for a self-hostable framework-relay.
 *
 * The reusable glue for serving a headless harness to remote frontends over `wss` —
 * the self-host serving front door. It is **harness-agnostic**: it bridges ANY
 * deployable harness bin to a wss socket, so a host (a deploy tool, or a developer's
 * own Hono/Express/Koa server) can mount it as a wrapper rather than a rewrite. This
 * module ships the bridge only; the host owns the HTTP/ws server and static serving.
 *
 * Option-A serving (one model residency per connection): each connection forks its
 * own harness child and bridges that
 * child's fork-IPC `BindingFrame`s ⇄ the wss socket. (Option B — N Sessions
 * sharing one in-process residency — uses `@lloyal-labs/binding`'s `wss`
 * against per-Session buses instead; that is the compute-strand's host.)
 */

import { forkEngine, type EngineChild, type EngineOpener } from "@lloyal-labs/binding/node";
import { randomUUID } from "node:crypto";
import type {
  BindingFrame,
  SessionFrame,
  SessionState,
  RoutedBindingFrame,
} from "@lloyal-labs/binding";

/** How to launch the harness child for a connection (the deployable-harness bin). */
export interface RelayHarnessSpec {
  /** path to the harness bin — a self-contained deployable-harness bundle */
  bin: string;
  /** args passed to the child (e.g. `--config`, `--output-dir`) */
  args?: string[];
  /** extra env for the child; `RR_BRIDGE=1` is always injected to select bridge mode */
  env?: NodeJS.ProcessEnv;
}

/**
 * The minimal wss socket the relay bridges to — structurally satisfied by the
 * `ws` library's socket. The host that mounts this glue (a deploy tool, a
 * developer's own server) supplies it, so this glue never imports `ws`.
 */
export interface RelaySocket {
  send(data: string): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  close(): void;
}

export interface BridgeConnectionOpts {
  harness: RelayHarnessSpec;
  /** observe the client-visible lifecycle the relay authors (in addition to the wire) */
  onState?: (state: SessionState) => void;
  /** How the child is opened. Defaults to the channel owner's opener, so the encoding is not this host's to remember;
   *  a test hands in a fake child. */
  fork?: EngineOpener;
}

/**
 * Bridge ONE wss connection to a freshly-forked harness child — Option A: one
 * process, one model residency per connection. Frames flow event/ready from the
 * child out to the socket, and command frames from the socket in to the child.
 *
 * The relay is the box gateway here: it **authors `SessionState`** — `warming`
 * on fork, `ready` on the child's `ready` frame, `died` on exit — and posts it on the
 * `session` plane (never produced by the harness). Stateless: no durable log, no
 * reconnect replay — durability is a deferred, separate concern.
 *
 * Returns a disposer that kills the child; also wired to socket close.
 */
export function bridgeConnection(
  socket: RelaySocket,
  opts: BridgeConnectionOpts,
): () => void {
  const { harness, onState } = opts;
  const open = opts.fork ?? forkEngine;

  // One fixed Session per connection (MVP); carried on every wss frame so the
  // protocol never bakes in connection ≡ Session.
  const sessionId = randomUUID();
  // Terminal teardown: kill the child (if forked) + close the socket. Idempotent;
  // reached from the socket "close" event, child exit, OR a send failure (the
  // socket died without a clean close, so nothing else would tear the child down).
  let closed = false;
  let child: EngineChild | undefined;
  const dispose = (): void => {
    if (closed) return;
    closed = true;
    child?.kill();
    socket.close();
  };
  const route = (
    frame: BindingFrame<unknown, unknown> | SessionFrame,
  ): void => {
    if (closed) return;
    const routed: RoutedBindingFrame<unknown, unknown> = { sessionId, frame };
    try {
      socket.send(JSON.stringify(routed));
    } catch {
      dispose(); // socket died mid-flight — tear the child + socket down
    }
  };

  const postState = (state: SessionState): void => {
    onState?.(state);
    route({ t: "session", payload: state }); // the session plane, a SessionFrame
  };

  postState({ phase: "warming" });
  // If the warming post already failed, the socket is dead — don't fork an orphan.
  if (closed) return dispose;

  try {
    child = open(harness.bin, {
      args: harness.args,
      env: { ...process.env, ...harness.env, RR_BRIDGE: "1" },
    });
  } catch {
    // fork failed (e.g. bad bin path) — report died + tear down, don't hang in warming.
    postState({ phase: "died" });
    dispose();
    return dispose;
  }

  // child → socket: a frame leaving the engine has had its bytes restored, and this hop is JSON on a socket, which
  // carries none of them — the relay forwards the run plane, and the content plane carries the bytes by reference.
  //
  // The forked harness posts **bare** run-plane BindingFrames over
  // fork IPC. Wrap each in the routed envelope; the child's `ready` frame makes the session `ready`.
  child.onMessage((m: unknown) => {
    const frame = m as BindingFrame<unknown, unknown>;
    if (frame?.t === "ready") postState({ phase: "ready" });
    route(frame);
  });

  // socket → child: unwrap the routed frame; only `command` crosses down to the
  // child, which speaks the bare run-plane BindingFrame over fork IPC.
  socket.on("message", (data: unknown) => {
    if (closed) return; // dispose stops inbound too — no late command to a dying child
    let m: RoutedBindingFrame<unknown, unknown>;
    try {
      m = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return; // ignore non-JSON / binary frames
    }
    // A late command after the child died is refused by `send` itself, so there is nothing to guard here.
    if (m?.frame?.t === "command") child?.send(m.frame);
  });

  // A spawn failure (bad bin / ENOENT) or IPC-level error surfaces as an `error`
  // event — and a ChildProcess with no `error` listener throws it as an uncaught
  // exception that crashes the relay. (fork()'s try/catch above only catches
  // SYNCHRONOUS throws; ENOENT surfaces asynchronously here.) Report died + tear
  // down instead.
  // terminal: how it ended → `died` (carrying signal/code when it ran and a plain `died` when it never did); then tear
  // down. Guarded so a prior teardown does not report a second death.
  child.onEnd(({ code, signal, error }) => {
    if (closed) return;
    // An end that never ran says only that it died; one that ran carries what Node reported.
    postState({
      phase: "died",
      ...(signal !== null ? { signal } : {}),
      ...(code !== null ? { code } : {}),
    });
    dispose();
  });

  socket.on("close", dispose);

  return dispose;
}
