/**
 * @lloyal-labs/binding/node — the Node bindings.
 *
 * A *binding* attaches a consumer to a harness's headless interface with **one
 * uniform shape** (`Binding`): given the harness's `EventBus` (events out), a
 * command sink (commands in), and the bootstrap events, it wires them to a
 * transport and returns a disposer. The local adapters live here — `ndjson`
 * (one-way JSON Lines) and `ipc` (the `parentPort`-else-`fork` bridge). `render`
 * (Ink) is app-side and conforms to the same shape; in-process is plain
 * `bus.subscribe` (pub/sub), not a transport. The remote `wss` binding is the
 * server-side superset — it also authors the session plane.
 *
 * The engine's own channel lives here too, because it is the one transport that is
 * not a frame format but a pair of processes: `channel()` is the engine end (post,
 * listen, close), `forkEngine()` the shell end that opens a Node child on that channel,
 * `engineChildOf()` the shell's handle over whichever child a host opened,
 * `EngineChannel` the handle each consumer of it composes, and `wire.ts` what a
 * frame may be made of.
 */

import type {
  EventBus,
  BindingFrame,
  SessionFrame,
  SessionState,
  RoutedBindingFrame,
} from "./index";

import { fork, type ChildProcess } from "node:child_process";
import { channelOver } from "./carrier";
import type { Carrier } from "./carrier";
import type { EngineChannel } from "./channel";
import { pack, unpack } from "./wire";
import { isLiveAddress } from "./live";
import { portChannel } from "./port";
import type { ChannelPort } from "./port";
export type { EngineChannel } from "./channel";
export { pack, unpack } from "./wire";

/** How a host opens the engine, and the only arguments every shell must agree on. */
export interface EngineForkOptions {
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** The Node runtime to fork on. Omitted, it is this process's own. */
  readonly execPath?: string;
  /** Extra Node flags for that runtime, e.g. a loader the engine's source needs. */
  readonly execArgv?: readonly string[];
  /** `inherit` (default) leaves the child on this process's stdout and stderr. `pipe` gives the host readable streams
   *  to log or drop — it must drain both, because a pipe nobody reads eventually blocks the writer. */
  readonly stdio?: "inherit" | "pipe";
}

/**
 * The shell's handle on the channel: the mirror of {@link EngineChannel}, for the process behind it.
 *
 * `send` and `onMessage` are the wire: a frame may hold a `Uint8Array` and it arrives as one, because the channel
 * carries it (`wire.ts`). The rest is the child's life — its output, its end, the end asked for — so a host reads
 * these and never reaches for the `ChildProcess` underneath.
 */
export interface EngineChild {
  /** Post through the channel. False when the child has gone. */
  send(message: unknown): boolean;
  /** Inbound frames, bytes restored. Returns the detach. */
  onMessage(listener: (message: unknown) => void): () => void;
  /** The child's own output as it arrives — a chunk per call, trimmed of trailing newlines. Returns the detach. */
  onOutput(listener: (stream: "stdout" | "stderr", line: string) => void): () => void;
  /** How it ended, said once. Returns the detach. A killed child still ends here. */
  onEnd(listener: (end: EngineEnd) => void): () => void;
  /** Ask it to stop. Its end still arrives through `onEnd`. */
  kill(): void;
  /** Hand the engine one end of a live stream's channel: the stream's address, with the port transferred. False
   *  when the child has gone. Absent on a carrier that cannot transfer a port, which is how a host knows it has
   *  nothing live to offer. */
  live?(stream: string, port: unknown): boolean;
}

/**
 * How the child ended: an `exit` with the code Node reports, or the failure that stopped it from running — a missing
 * binary, a refused spawn. Exactly one of these is said per child, so a host decides what an end means and does not
 * reason about Node's habit of emitting `error` and then `exit`.
 */
export interface EngineEnd {
  readonly code: number | null;
  readonly signal: string | null;
  /** Present when it never ran. `code` and `signal` are null then. */
  readonly error?: Error;
}

/** The shell end of the channel: how a host opens its engine. */
export type EngineOpener = (bin: string, opts?: EngineForkOptions) => EngineChild;

/** Fork the engine on Node's IPC with the wire's own frame encoding (`./wire.ts`), so no host states it. */
export const forkEngine: EngineOpener = (bin, opts = {}) =>
  engineChildOf(fork(bin, [...(opts.args ?? [])], {
    ...(opts.execPath !== undefined ? { execPath: opts.execPath } : {}),
    ...(opts.execArgv !== undefined ? { execArgv: [...opts.execArgv] } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.stdio === "pipe" ? { stdio: ["ignore", "pipe", "pipe", "ipc"] as const } : {}),
  }));

/** A child's output stream, as far as this handle reads it. */
interface ChildOutput {
  on(event: "data", listener: (chunk: { toString(): string }) => void): unknown;
  off(event: "data", listener: (chunk: { toString(): string }) => void): unknown;
}

/**
 * An Electron utility process, as a shell holds it: a forked Node child in everything this handle uses but the verb
 * that posts. Structural, so this package names the shape and never imports Electron — the mirror of what `channel()`
 * does for the port at the engine's end.
 */
export interface UtilityChild {
  postMessage(message: unknown, transfer?: readonly unknown[]): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  off(event: "message", listener: (message: unknown) => void): unknown;
  off(event: "exit", listener: (code: number) => void): unknown;
  kill(): boolean;
  readonly stdout: ChildOutput | null;
  readonly stderr: ChildOutput | null;
}

/**
 * The shell handle over a child process: what `forkEngine` returns, what an Electron shell builds over its utility
 * process, and what a test builds over a fake child so it speaks the same wire as the real one. It owns nothing about
 * *how* the child was opened — only what the shell may do with it.
 */
export function engineChildOf(proc: ChildProcess | UtilityChild): EngineChild {
  // The carrier, resolved once: a fork is told with `send`, a utility process with `postMessage`, and only a fork can
  // say its channel has closed. Everything below this reads as one child.
  const utility = "postMessage" in proc ? proc : undefined;
  const forked = utility ? undefined : (proc as ChildProcess);
  const post = utility
    ? (framed: unknown): void => utility.postMessage(framed)
    : (framed: unknown): void => void forked!.send(framed as Parameters<NonNullable<ChildProcess["send"]>>[0]);
  const output: { readonly stdout?: ChildOutput | null; readonly stderr?: ChildOutput | null } = proc;
  // `on` tuned to the events this handle cares about, so the casts stay in one place instead of at each caller.
  const on = (event: string, listener: (a: never, b: never) => void): (() => void) => {
    (proc.on as unknown as (e: string, cb: typeof listener) => void)(event, listener);
    return () => {
      (proc.off as unknown as (e: string, cb: typeof listener) => void)(event, listener);
    };
  };
  return {
    send(message: unknown): boolean {
      // `connected` is false once the IPC channel closes; absent on a test's fake, which `send` then reports itself.
      if (forked && (forked.killed || forked.connected === false)) return false;
      const framed = pack(message); // a bad frame throws here
      try {
        post(framed);
        return true;
      } catch {
        return false; // the child went away mid-flight
      }
    },
    onMessage: (listener) => on("message", ((m: unknown) => listener(unpack(m))) as never),
    onOutput(listener): () => void {
      const onData = (stream: "stdout" | "stderr", d: { toString(): string }): void =>
        listener(stream, d.toString().trimEnd());
      const out = (d: { toString(): string }): void => onData("stdout", d);
      const err = (d: { toString(): string }): void => onData("stderr", d);
      output.stdout?.on("data", out);
      output.stderr?.on("data", err);
      return () => {
        output.stdout?.off("data", out);
        output.stderr?.off("data", err);
      };
    },
    onEnd(listener): () => void {
      // Node says `error` and then, often, `exit` for the same death. The host hears one end, once.
      let said = false;
      const finish = (end: EngineEnd): void => {
        if (said) return;
        said = true;
        listener(end);
      };
      // A utility process exits with a code and names no signal.
      const offCode = on("exit", (code: number | null, signal?: string | null) => finish({ code, signal: signal ?? null }));
      // Only a fork can fail to run at all, and it says so with an `Error`; a utility process's end is its `exit`.
      const offError = forked ? on("error", (error: Error) => finish({ code: null, signal: null, error })) : (): void => {};
      return () => {
        offCode();
        offError();
      };
    },
    kill(): void {
      try {
        proc.kill();
      } catch {
        /* already gone; its end still arrives through onEnd */
      }
    },
    // Only a utility process can be handed a port; the frame names the stream the port is the channel of.
    ...(utility
      ? {
          live(stream: string, port: unknown): boolean {
            try {
              utility.postMessage({ t: "live", stream }, [port]);
              return true;
            } catch {
              return false; // the child went away mid-flight
            }
          },
        }
      : {}),
  };
}

/** Tear down a binding: unsubscribe, remove listeners, stop keep-alive. */
export type Dispose = () => void;

/**
 * The uniform binding contract. Every local adapter — `render` (Ink, app-side),
 * `ndjson`, `ipc` — has this shape, so an app threads the same triple into
 * whichever it picks, with no `mode` enum and no in-process special case.
 * Transport *capabilities* differ by boundary (`ndjson` is one-way — no inbound
 * commands, no `ready`), but the attachment/lifecycle *shape* is one.
 */
export type Binding<E, C> = (
  bus: EventBus<E>,
  dispatch: (command: C) => void,
  bootstrap: readonly E[],
) => Dispose;

/**
 * One-way JSON Lines: write each event as a line (default: stdout). No inbound
 * command channel, no `ready`, no envelope — raw events. `dispatch` is never
 * called.
 */
export function ndjson<E, C = never>(
  opts: { out?: (line: string) => void } = {},
): Binding<E, C> {
  const out = opts.out ?? ((line: string) => process.stdout.write(line + "\n"));
  return (bus, _dispatch, bootstrap) => {
    // One-way: a sink posts and never delivers, and only a write that fails says it has gone (stdout EPIPE, piped
    // to a closed reader). From then on nothing is written, so a write error cannot crash the process.
    const sink = channelOver({ post: (line) => out(line as string), listen: () => () => {}, onGone: () => () => {} });
    const unsub = bus.subscribe((ev) => sink.send(JSON.stringify(ev)));
    // A write that failed while the bus drained its buffer into this subscriber has closed the sink already, and a
    // closed channel runs the detach at once, so the bus never keeps a dead sink's handler.
    sink.onClose(unsub);
    for (const ev of bootstrap) bus.send(ev);
    return unsub;
  };
}

interface ParentPortLike {
  postMessage(m: unknown): void;
  on(e: "message", cb: (ev: { data: unknown; ports?: readonly unknown[] }) => void): void;
  off?(e: "message", cb: (ev: { data: unknown; ports?: readonly unknown[] }) => void): void;
  removeListener?(e: "message", cb: (ev: { data: unknown; ports?: readonly unknown[] }) => void): void;
  start?(): void;
}

/** Where the engine learns that the shell has handed it a live stream's channel. */
export interface LiveChannels {
  /** Called with a stream's address and its channel, each time the shell hands one over. Returns the detach. */
  onChannel(listener: (stream: string, channel: EngineChannel) => void): () => void;
}

/**
 * The live channels this process can be handed, or `undefined` where it cannot be handed any: a port travels only
 * over an Electron `parentPort`, so a forked child and a terminal run have none, and a harness there offers nothing
 * live. The mirror of {@link tryChannel}, for the channels that arrive after the first.
 */
export function tryLiveChannels(): LiveChannels | undefined {
  const pp = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (pp === undefined) return undefined;
  return {
    onChannel(listener): () => void {
      const arrived = (ev: { data: unknown; ports?: readonly unknown[] }): void => {
        const frame = ev.data as { t?: unknown; stream?: unknown } | null;
        const port = ev.ports?.[0] as ChannelPort | undefined;
        if (frame?.t !== "live" || !isLiveAddress(frame.stream) || port === undefined) return;
        listener(frame.stream, portChannel(port));
      };
      pp.on("message", arrived);
      pp.start?.();
      return () => (pp.off ?? pp.removeListener)?.call(pp, "message", arrived);
    },
  };
}

/**
 * The channel if this process has one, `undefined` if it does not — a terminal run is a normal state, not an error, so
 * a consumer that can live without a shell asks this rather than catching.
 */
export function tryChannel(): EngineChannel | undefined {
  return hasChannel() ? channel() : undefined;
}

/** Whether this process was given a shell channel at all. */
function hasChannel(): boolean {
  return (
    (process as unknown as { parentPort?: ParentPortLike }).parentPort !== undefined ||
    typeof process.send === "function"
  );
}

/**
 * The engine's end of the shell channel: post, listen, stop.
 *
 * Electron's `parentPort` and a `child_process.fork()` child's `process.send` differ in two things — the wrapper a
 * listener is handed (`{ data }` versus the message) and the call that posts — and in nothing else. This owns both,
 * and what a frame on that wire is made of. Its lifetime is every channel's (`./carrier.ts`): once it closes, `send`
 * drops and every `onClose` listener runs, so a consumer cannot outlive the wire it is answering on.
 *
 * Everything above this belongs to the contracts and the host: message shapes, the reducer, ingest, epochs.
 *
 * Absent both, this throws: a plain Node process has no shell to talk to, and a terminal run means it.
 */
export function channel(): EngineChannel {
  const pp = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (!hasChannel()) {
    throw new Error(
      "no engine channel — needs an Electron parentPort or a child_process.fork() child " +
        "(neither process.parentPort nor process.send)",
    );
  }
  // A *handle*, not the wire: each consumer gets its own listeners and its own lifetime, so disposing one (the ingest
  // responder) cannot deafen another (the command/event binding) on the same channel. The wire is the process's, so
  // no handle lets go of it.
  const over = channelOver(shellCarrier(pp));
  return {
    ...over,
    // Framed before the channel's own guard: a frame that uses the reserved key is the sender's bug, and it must not
    // be mistaken for the channel dying. The carrier posts what was framed here; framing there as well would walk
    // into the key the first walk made.
    send: (message: unknown): void => over.send(pack(message)),
    onMessage: (listener) => over.onMessage((framed) => listener(unpack(framed))),
  };
}

/**
 * The process's link to its shell, as a carrier: the fork's `send`/`on("message")`, or the port's
 * `postMessage`/`on("message")` with its `{ data }` envelope unwrapped. The host is resolved once, so everything
 * above this reads as one carrier.
 */
function shellCarrier(pp: ParentPortLike | undefined): Carrier {
  // The peer going away is heard on `disconnect` for a fork child and on the port's own `close` for Electron's; both
  // are registered, because a handle must stop when either says so and neither host is guaranteed to say both.
  const port = pp as unknown as { on?(e: string, cb: () => void): void; off?(e: string, cb: () => void): void } | undefined;
  const onGone = (gone: () => void): (() => void) => {
    process.on("disconnect", gone);
    port?.on?.("close", gone);
    return () => {
      process.off("disconnect", gone);
      port?.off?.("close", gone);
    };
  };
  if (!pp) {
    return {
      post: (framed) => void process.send!(framed),
      listen(listener) {
        // One argument only: a fork hands a listener the message and then a handle this wire never carries.
        const heard = (message: unknown): void => listener(message);
        process.on("message", heard);
        return () => {
          process.off("message", heard);
        };
      },
      onGone,
    };
  }
  return {
    post: (framed) => pp.postMessage(framed),
    listen(listener) {
      // Electron wraps a message in `{ data }`; the fork hands it over as-is.
      const heard = (ev: { data: unknown }): void => listener(ev.data);
      pp.on("message", heard);
      pp.start?.();
      return () => (pp.off ?? pp.removeListener)?.call(pp, "message", heard);
    },
    onGone,
  };
}

/**
 * The `parentPort`-else-`fork` bridge: full-duplex `BindingFrame` over the engine channel.
 * Events + a trailing `ready` go down; `command` frames come up.
 */
export function ipc<E, C>(): Binding<E, C> {
  return (bus, dispatch, bootstrap) => {
    const ch = channel();

    ch.onMessage((m) => {
      const frame = m as { t?: string; payload?: unknown };
      if (frame?.t === "command") dispatch(frame.payload as C);
    });
    const unsub = bus.subscribe((ev) => ch.send({ t: "event", payload: ev } as BindingFrame<E, C>));

    // No Ink/stdin handle holds the libuv loop open here; keep it alive while the suspended command loop waits.
    const keepAlive = setInterval(() => {}, 1 << 30);
    const stopKeepAlive = (): void => clearInterval(keepAlive);
    process.on("exit", stopKeepAlive);
    // The peer went away: stop the keep-alive so the child exits instead of hanging as an orphan on a dead channel.
    ch.onClose(stopKeepAlive);

    // Seed bootstrap through the (already-subscribed) bus, then signal ready.
    for (const ev of bootstrap) bus.send(ev);
    ch.send({ t: "ready" });

    return () => {
      ch.close();
      unsub();
      stopKeepAlive();
      process.off("exit", stopKeepAlive);
    };
  };
}

/**
 * The minimal server-side WebSocket surface the `wss` binding uses — structurally
 * satisfied by the `ws` library's socket (and Node's global `WebSocket`). The
 * relay/host supplies it, so the binding stays zero-dependency and
 * transport-library-agnostic.
 */
export interface WsServerSocket {
  send(data: string): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  off?(event: "message", listener: (data: unknown) => void): void;
  off?(event: "close", listener: () => void): void;
}

/**
 * A channel over a server-side socket: what arrives is handed over as the socket delivered it, and what is sent is
 * posted as it is, so what a frame is made of stays with whoever holds the channel.
 *
 * A handle, never the owner: several bindings may share one socket, so closing this leaves the socket open. Whoever
 * opened the socket closes it, and can do so when this channel says it has closed.
 */
export function socketChannel(socket: WsServerSocket): EngineChannel {
  return channelOver({
    post: (data) => socket.send(data as string),
    listen(listener) {
      // One argument only: a socket hands a listener the data and then whether it was binary.
      const heard = (data: unknown): void => listener(data);
      socket.on("message", heard);
      return () => void socket.off?.("message", heard);
    },
    onGone(gone) {
      socket.on("close", gone);
      return () => void socket.off?.("close", gone);
    },
  });
}

export interface WssOpts<E, C> {
  /** the harness's event bus (events flow out of it) */
  uiChannel: EventBus<E>;
  /** called with each inbound command (the app wraps `commands.send`) */
  dispatch: (command: C) => void;
  /** events seeded before `ready` (e.g. config loaded, download plan) */
  bootstrap: readonly E[];
  /**
   * the Session this connection is addressed to. The MVP carries one fixed
   * `sessionId` per connection; carrying it on every frame keeps
   * `connection ≡ Session` out of the protocol.
   */
  sessionId: string;
}

/**
 * The **server-side** `wss` binding — the remote sibling of `ipc`, speaking the
 * run-plane `BindingFrame` over a WebSocket, wrapped per-frame in a
 * `RoutedBindingFrame` (sessionId outside) so the inner envelope is transported
 * unchanged. Called in-process, once per connection (Option B: one call per
 * Session bus; a single-embed self-host: one call total).
 *
 * Unlike the local `Binding` adapters it is a **superset**: it returns
 * `postSession`, because the box gateway authors the session plane (`SessionFrame`,
 * never a `BindingFrame` variant) — the local cuts fix the active Session by
 * construction and have no session plane. The bus auto-detaches on socket close.
 */
export function wss<E, C>(
  socket: WsServerSocket,
  opts: WssOpts<E, C>,
): (state: SessionState) => void {
  const { uiChannel, dispatch, bootstrap, sessionId } = opts;
  // Once the socket closes or a send fails, nothing more is routed or dispatched: no half-open connection.
  const over = socketChannel(socket);
  const route = (frame: BindingFrame<E, C> | SessionFrame): void => {
    const routed: RoutedBindingFrame<E, C> = { sessionId, frame };
    over.send(JSON.stringify(routed));
  };

  over.onMessage((data) => {
    let m: RoutedBindingFrame<E, C>;
    try {
      m = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return; // ignore non-JSON / binary frames
    }
    // MVP: one Session per connection, so inbound commands need no sessionId
    // filter. TODO(multi-session): when N Sessions share a socket, drop frames
    // whose `m.sessionId !== sessionId`.
    if (m?.frame?.t === "command") dispatch(m.frame.payload as C);
  });

  // The bus is let go when the channel closes. A send that failed while the bus drained its buffer into this
  // subscriber has closed the channel already, and a closed channel runs the detach at once, so the bus never keeps
  // a dead connection's route.
  over.onClose(uiChannel.subscribe((ev) => route({ t: "event", payload: ev })));

  // Seed bootstrap through the (already-subscribed) bus, then signal ready.
  for (const ev of bootstrap) uiChannel.send(ev);
  route({ t: "ready" });

  // The gateway authors the session plane; posting wraps it as a SessionFrame.
  return (state: SessionState) => route({ t: "session", payload: state });
}
