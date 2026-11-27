/**
 * The served host's per-connection seam: one `ws` connection is one Session
 * over the resident model. The driver assembles `@lloyal-labs/host`'s
 * `ServedHarness { materialise, run }`, drives a `ModelRuntimeHost` (ONE
 * resident model → N Sessions), and binds each connection to a Session over
 * binding's `wss()`.
 *
 * **Eager channels**: `wss()` needs the bus and the commands at bind time, but
 * the host materialises asynchronously; the driver creates the channels per
 * connection and `materialise` claims those SAME channels, so the socket binds
 * once, at connect time, and the harness's events flow through the
 * already-subscribed bus. **A dead session says why**: a harness that throws
 * is isolated to its session by the host, and the reason is written to the
 * host's log here, since the host itself swallows it.
 *
 * **A terminal session takes its connection with it.** The driver owns the
 * socket, so when the session reaches `reaped` or `died` it announces the
 * phase and then closes — the order matters, because `wss()` stops routing on
 * close and a client that only sees the socket go cannot tell a session that
 * ended from a network that dropped. Leaving it open is what leaves a browser
 * reporting a harness that is gone and writing every later command into a
 * socket nobody reads. `@lloyal-labs/relay`, the other implementation of this
 * seam, has always closed on its child's exit.
 *
 * **A live stream has a socket of its own.** A view opens one per stream, at a path naming its session and the
 * stream; the driver hands the session that stream's channel over it. Nobody to take it, because the session is
 * unknown, has ended or offers nothing live, and the socket is closed. The session closing the channel closes the
 * socket, and a session that ends takes the sockets of its open streams with it.
 *
 * @category Runtime
 */
import { randomUUID } from 'node:crypto';
import { resource } from 'effection';
import type { Operation, Signal } from 'effection';
import { createModelRuntimeHost } from '@lloyal-labs/host';
import type { Materialised, ServedHarness, SessionState } from '@lloyal-labs/host';
import { liveSocketChannel, wss } from '@lloyal-labs/binding/node';
import type { LiveChannels, WsServerSocket } from '@lloyal-labs/binding/node';
import { createBus, readLiveSocketPath } from '@lloyal-labs/binding';
import type { EngineChannel, EventBus } from '@lloyal-labs/binding';
import type { SessionContext } from '@lloyal-labs/sdk';
import { bufferedCommandSignal } from './buffered-command-signal';

export interface ServedChannels<E, C> {
  uiChannel: EventBus<E>;
  commands: Signal<C, void>;
}

/** A fresh per-session event bus and command signal. */
export function createServedChannels<E, C>(): ServedChannels<E, C> {
  return { uiChannel: createBus<E>(), commands: bufferedCommandSignal<C>() };
}

/** What one Session's harness runs over, beyond its context: its channels, and where its live streams are handed
 *  theirs. */
export interface ServedSession<E, C> extends ServedChannels<E, C> {
  live: LiveChannels;
}

/** A session's live streams, as the host hands them over. */
interface StreamHandOver {
  /** What the session is given: where its streams' channels arrive. */
  live: LiveChannels;
  /** Give a stream's channel to whoever in the session is listening for them. A channel nobody takes is closed. */
  hand(stream: string, channel: EngineChannel): void;
  /** Close every channel handed over that is still open: the session has ended. */
  end(): void;
}

function streamHandOver(): StreamHandOver {
  const listeners = new Set<(stream: string, channel: EngineChannel) => void>();
  const open = new Set<EngineChannel>();
  return {
    live: {
      onChannel(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    hand(stream, channel) {
      if (listeners.size === 0) return channel.close();
      open.add(channel);
      channel.onClose(() => open.delete(channel));
      for (const listener of [...listeners]) listener(stream, channel);
    },
    end() {
      for (const channel of [...open]) channel.close();
    },
  };
}

/** One Session as the driver keeps it, from its connection until it ends. */
interface Served<E, C> {
  /** What its harness runs over. The host's materialise claims it, once. */
  session: ServedSession<E, C>;
  claimed: boolean;
  streams: StreamHandOver;
  /** Why its harness threw, kept for the host's log. */
  reason?: string;
}

/** The path a connection asked for, or none where its address cannot be read. */
function pathOf(url: string | undefined): string | undefined {
  try {
    return url === undefined ? undefined : new URL(url, 'ws://served').pathname;
  } catch {
    return undefined;
  }
}

export interface ServedHostDriverOpts<E, C> {
  maxNativeSessions: number;
  /** Build the per-session context over the resident model. */
  buildContext: () => Promise<SessionContext>;
  /** Run one Session's harness over its substrate — the app's `harness`, under the runner the boot builds. */
  run: (m: Materialised<SessionContext> & ServedSession<E, C>, sessionId: string) => Operation<void>;
  /** Where a session's fate is written. Default: the console. */
  log?: (line: string) => void;
}

/**
 * The connection the driver OWNS, and the whole of what owning one requires.
 *
 * binding's {@link WsServerSocket} deliberately cannot close: `wss()` may be one of several bindings
 * on one socket, so it abstains. The owner is the one that can close, which makes it the one that
 * must — see `serveConnection`.
 */
export type OwnedConnection = WsServerSocket & { close(): void };

export interface ServedHostDriver {
  /** Serve one `ws` connection. Call from `server.on("connection")` with the request's URL. A connection is a
   *  fresh Session, unless its path names a live stream a Session opened: then it is that stream's socket, handed
   *  to that Session as the stream's channel, and closed when nobody takes it. */
  serveConnection(socket: OwnedConnection, url?: string): void;
  /** Live-session occupancy (the host ledger). */
  readonly occupancy: number;
}

/**
 * Create the driver as an Effection resource: the host lives for the
 * resource's scope; unwinding it halts every Session and frees every context.
 */
export function createServedHostDriver<E, C>(opts: ServedHostDriverOpts<E, C>): Operation<ServedHostDriver> {
  const log = opts.log ?? ((line: string) => console.error(line));
  return resource(function* (provide) {
    // A connection's Session is kept here BEFORE admission; `materialise` CLAIMS its channels, once, so the socket,
    // bound at connect time, and the harness share one bus/command pair.
    const sessions = new Map<string, Served<E, C>>();
    /** The Session is over: nothing more is kept for it, and the streams it was handed are closed. */
    const forget = (sessionId: string): void => {
      const ended = sessions.get(sessionId);
      sessions.delete(sessionId);
      ended?.streams.end();
    };

    const served: ServedHarness<SessionContext> = {
      async materialise(sessionId: string): Promise<Materialised<SessionContext>> {
        const kept = sessions.get(sessionId);
        if (!kept || kept.claimed) throw new Error(`serve: no channels for session ${sessionId}`);
        kept.claimed = true;
        const context = await opts.buildContext();
        const session: Materialised<SessionContext> & Pick<ServedSession<E, C>, 'live'> = {
          context,
          uiChannel: kept.session.uiChannel as EventBus<unknown>,
          commands: kept.session.commands as Signal<unknown, void>,
          live: kept.session.live,
          dispose: () => context.dispose(),
        };
        return session;
      },
      *run(m, sessionId) {
        // The host swallows a harness that throws (`died`); the reason is kept here so the session's log says why.
        try {
          yield* opts.run(m as Materialised<SessionContext> & ServedSession<E, C>, sessionId);
        } catch (err) {
          const kept = sessions.get(sessionId);
          if (kept) kept.reason = err instanceof Error ? (err.stack ?? err.message) : String(err);
          throw err;
        }
      },
    };

    const host = yield* createModelRuntimeHost<SessionContext>({ served, maxNativeSessions: opts.maxNativeSessions });

    function serveSession(socket: OwnedConnection): void {
      const sessionId = randomUUID();
      try {
        const streams = streamHandOver();
        const session: ServedSession<E, C> = { ...createServedChannels<E, C>(), live: streams.live };
        sessions.set(sessionId, { session, claimed: false, streams });
        const postSession = wss<E, C>(socket, {
          uiChannel: session.uiChannel,
          dispatch: (c) => session.commands.send(c),
          bootstrap: [],
          sessionId,
        });
        socket.on('close', () => {
          host.release(sessionId).catch(() => {});
        });
        host.admit({
          sessionId,
          onState: (s: SessionState) => {
            postSession(s);
            if (s.phase === 'died') {
              log(`[serve] session ${sessionId} died: ${sessions.get(sessionId)?.reason ?? 'the context could not be built'}`);
            }
            if (s.phase === 'reaped' || s.phase === 'died') {
              forget(sessionId);
              // The session is over, so the connection it was for is over: the owner closes it.
              // AFTER the phase went out, never before — `wss()` stops routing on close, and a client
              // left to infer this from a silent disconnect cannot tell a session that ended from a
              // network that dropped. The two need different words and a different remedy.
              try { socket.close(); } catch { /* the socket died first; nothing left to close */ }
            }
          },
        });
      } catch (err) {
        // Contain a synchronous setup failure to THIS connection.
        forget(sessionId);
        host.release(sessionId).catch(() => {});
        socket.close();
        log(`[serve] connection setup failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    function serveStream(socket: OwnedConnection, sessionId: string, stream: string): void {
      const kept = sessions.get(sessionId);
      if (!kept) {
        try { socket.close(); } catch { /* the socket died first; nothing left to close */ }
        return;
      }
      // The channel owns the socket from here, so it is through the channel that the stream's socket is closed.
      kept.streams.hand(stream, liveSocketChannel(socket));
    }

    function serveConnection(socket: OwnedConnection, url?: string): void {
      // An unhandled 'error' on a Node socket throws and would take the whole process down.
      (socket as unknown as { on?: (event: 'error', cb: () => void) => void }).on?.('error', () => {});
      const live = readLiveSocketPath(pathOf(url));
      if (live) serveStream(socket, live.session, live.stream);
      else serveSession(socket);
    }

    yield* provide({
      serveConnection,
      get occupancy() {
        return host.occupancy;
      },
    });
  });
}
