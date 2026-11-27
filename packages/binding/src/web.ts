/**
 * @lloyal-labs/binding/web — the browser side of the `wss` transport.
 *
 * A pure `event → handler` sink plus a command up-channel over one WebSocket —
 * the browser sibling of the server-side `wss` binding, speaking the same
 * `BindingFrame`. Zero-
 * dependency and DOM-lib-free: it declares only the minimal structural WebSocket
 * surface it uses, so the app's bundler supplies the real browser global.
 *
 * Stateless — no seq/reconnect replay; durability is a deferred, separate
 * concern. On a dropped socket the client reports `onClose`; the app decides
 * whether to reconnect.
 */

import { channelOver, framedChannel, holding } from "./carrier";
import type { Carrier } from "./carrier";
import type { EngineChannel } from "./channel";
import { liveSocketPath } from "./live";
import { liveFraming } from "./live-socket";
import type { RoutedBindingFrame, SessionState } from "./index";
import type { Bridge, Frame, Snapshot, WireStatus } from "./projection";

/** The minimal browser WebSocket surface the client uses (structural). */
interface BrowserWebSocket {
  /** How bytes are handed over. A stream's socket asks for `arraybuffer`, so samples are read where they arrive. */
  binaryType?: string;
  send(data: string | ArrayBuffer): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (ev: { data: unknown }) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
  removeEventListener?(
    type: "message",
    listener: (ev: { data: unknown }) => void,
  ): void;
  removeEventListener?(type: "close", listener: () => void): void;
}

/** The global WebSocket, read off `globalThis` with a narrow cast: no global `declare`, so nothing clashes with a
 *  consumer's lib.dom. Browsers, Deno, Bun and Node >=21 all have one; where none exists this says so. */
function webSocket(): new (url: string) => BrowserWebSocket {
  const found = (globalThis as unknown as { WebSocket?: new (url: string) => BrowserWebSocket }).WebSocket;
  if (!found) {
    throw new Error(
      "connectWss needs a global WebSocket (browsers, Deno, Bun, Node >=21). " +
        "None found in this runtime; on the server use the node entry's wss() instead.",
    );
  }
  return found;
}

/**
 * A channel over a browser socket: the sibling of the server's `socketChannel`. What arrives is handed over as the
 * socket delivered it, and closing the channel leaves the socket to whoever opened it.
 */
function browserSocketChannel(ws: BrowserWebSocket): EngineChannel {
  return channelOver(browserSocketCarrier(ws));
}

/**
 * The view's end of a live stream on a served host: a socket of the stream's own, at the path that names its
 * session and the stream, with the stream's messages framed as the engine's end frames them.
 *
 * The socket is the stream's alone, so closing the channel closes it. What the engine sends is kept from the first
 * frame until the view listens, as a port keeps its own. Answers once the host has accepted the socket; a host
 * that closes it first has no such stream.
 */
function liveSocketChannel(hostUrl: string, session: string, stream: string): Promise<EngineChannel> {
  const at = new (globalThis as unknown as { URL: new (url: string) => { pathname: string; toString(): string } }).URL(hostUrl);
  at.pathname = at.pathname.replace(/\/$/, "") + liveSocketPath(session, stream);
  const ws = new (webSocket())(at.toString());
  ws.binaryType = "arraybuffer";
  const channel = framedChannel(channelOver({ ...holding(browserSocketCarrier(ws)), close: () => ws.close() }), liveFraming());
  return new Promise<EngineChannel>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(channel));
    channel.onClose(() => reject(new Error("the host has no channel for this stream")));
  });
}

/** How a browser socket carries. It does not close the socket, which its opener does. */
function browserSocketCarrier(ws: BrowserWebSocket): Carrier {
  return {
    post: (frame) => ws.send(frame as string | ArrayBuffer),
    listen(listener) {
      const heard = (ev: { data: unknown }): void => listener(ev.data);
      ws.addEventListener("message", heard);
      return () => ws.removeEventListener?.("message", heard);
    },
    onGone(gone) {
      ws.addEventListener("close", gone);
      return () => ws.removeEventListener?.("close", gone);
    },
  };
}

export interface WssClientHandlers<E> {
  /** a run-plane event (opaque to the binding) */
  onEvent: (event: E) => void;
  /** the client-visible Session lifecycle (queued / warming / ready / died / …) */
  onSession?: (state: SessionState) => void;
  /** the harness finished bootstrap and is ready */
  onReady?: () => void;
  /** the socket closed */
  onClose?: () => void;
}

export interface WssClient<C> {
  /** the session the host says this connection is, or "" before its first frame */
  sessionId(): string;
  /** send a command up to the harness */
  send(command: C): void;
  /** close the connection */
  close(): void;
}

/**
 * Open a `wss` connection to a lloyal-anchor / framework-relay and route inbound
 * `BindingFrame`s to handlers. The command up-channel mirrors the harness's local
 * cuts: `send(command)` posts a `{ t:"command" }` frame.
 */
export function connectWss<E, C>(
  url: string,
  handlers: WssClientHandlers<E>,
): WssClient<C> {
  const ws = new (webSocket())(url);
  // Once the socket has gone, a command is dropped: that is the stateless contract.
  const over = browserSocketChannel(ws);
  // The server addresses every frame with a `sessionId`; capture the last-seen
  // one so the command up-channel echoes it (the MVP has one fixed id).
  let sessionId = "";

  over.onMessage((data) => {
    let m: RoutedBindingFrame<E, C>;
    try {
      m = JSON.parse(String(data));
    } catch {
      return; // ignore non-JSON frames
    }
    if (typeof m.sessionId === "string") sessionId = m.sessionId;
    const frame = m.frame;
    // Malformed-but-valid-JSON message: guard before branching on `t` so a bad
    // frame can't throw and kill the handler loop.
    if (!frame || typeof frame.t !== "string") return;
    if (frame.t === "event") handlers.onEvent(frame.payload);
    else if (frame.t === "session") handlers.onSession?.(frame.payload);
    else if (frame.t === "ready") handlers.onReady?.();
  });
  over.onClose(() => handlers.onClose?.());

  return {
    sessionId: () => sessionId,
    send(command: C): void {
      // In the MVP `sessionId` may still be "" if send() precedes the first
      // inbound frame — harmless, the server ignores inbound sessionId (one
      // Session per connection). TODO(multi-session): fail-fast on "" once the
      // server routes commands by sessionId.
      const routed: RoutedBindingFrame<E, C> = {
        sessionId,
        frame: { t: "command", payload: command },
      };
      over.send(JSON.stringify(routed));
    },
    close(): void {
      ws.close();
    },
  };
}

export interface CreateBridgeOpts<E, S> {
  /** The view's fold, seeded with `initialState`: the bridge folds every event
   *  it delivers, so a late subscriber's snapshot is what the stream folded to. */
  initialState: S;
  reduce: (state: S, ev: E) => S;
  /** The content plane's origin, when this host serves one. `""` is a
   *  same-origin plane (a dev proxy); absent means no plane. */
  contentOrigin?: string;
  /** Called with the client-visible Session lifecycle the host relays. */
  onSession?: (state: SessionState) => void;
  /** How this page gets a working session. A served host has no way to re-admit an existing
   *  connection, so it is a new one — which this module cannot start for itself, being
   *  DOM-lib-free; the app supplies it (typically reloading the page). */
  recover?: () => void;
}

/**
 * The browser's bridge over one `wss` connection — what a view holds. It owns a
 * fold: every event is numbered (`seq`, within this connection's `epoch`) and
 * folded before it reaches a subscriber, so `requestSnapshot` answers from the
 * fold and a view that mounts after the stream began — a remount, a late
 * component — seeds correctly, with no history kept and no cap to fall off.
 * Commands queue until the host says ready. The socket's fate is the wire's
 * status: 'connecting' until ready, 'connected' after, 'lost' when it closes.
 */
export function createBridge<E, C, S>(url: string, opts: CreateBridgeOpts<E, S>): Bridge<E, C, S> & { close(): void } {
  const epoch = Date.now();
  let seq = 0;
  let state = opts.initialState;
  let status: WireStatus = "connecting";
  let ready = false;
  let queued: C[] = [];
  const frameListeners = new Set<(frame: Frame<E>) => void>();
  const statusListeners = new Set<(status: WireStatus) => void>();
  // The host's word on this session. Held here rather than handed straight past, because the
  // socket cannot express half of what a reader needs — a queued session's transport is perfectly
  // healthy, and a session that ended is followed by a close that looks like a network failure.
  let session: SessionState | null = null;
  const sessionListeners = new Set<(state: SessionState) => void>();
  const setStatus = (next: WireStatus): void => {
    if (next === status) return;
    status = next;
    for (const cb of statusListeners) cb(status);
  };
  const client = connectWss<E, C>(url, {
    onEvent: (ev) => {
      seq += 1;
      state = opts.reduce(state, ev);
      const frame = { epoch, seq, ev };
      for (const cb of frameListeners) cb(frame);
    },
    onReady: () => {
      ready = true;
      setStatus("connected");
      const drained = queued;
      queued = [];
      for (const c of drained) client.send(c);
    },
    onClose: () => {
      ready = false;
      setStatus("lost");
    },
    onSession: (s) => {
      session = s;
      for (const cb of sessionListeners) cb(s);
      opts.onSession?.(s);
    },
  });
  return {
    onEvent(cb) {
      frameListeners.add(cb);
      return () => {
        frameListeners.delete(cb);
      };
    },
    send(command) {
      if (ready) client.send(command);
      else queued.push(command);
    },
    requestSnapshot(): Promise<Snapshot<S>> {
      return Promise.resolve({ state, epoch, seq });
    },
    onStatus(cb) {
      statusListeners.add(cb);
      cb(status);
      return () => {
        statusListeners.delete(cb);
      };
    },
    onSession(cb) {
      sessionListeners.add(cb);
      // A view that mounts mid-session is told where things stand, rather than waiting for the
      // next change that may never come: `ready` is emitted once and a session can sit there for hours.
      if (session) cb(session);
      return () => {
        sessionListeners.delete(cb);
      };
    },
    ...(opts.recover ? { recover: opts.recover } : {}),
    ...(opts.contentOrigin !== undefined ? { contentOrigin: () => opts.contentOrigin! } : {}),
    live(stream: string): Promise<EngineChannel> {
      const session = client.sessionId();
      if (session === "") return Promise.reject(new Error("this page has no session yet"));
      return liveSocketChannel(url, session, stream);
    },
    close() {
      client.close();
    },
  };
}
