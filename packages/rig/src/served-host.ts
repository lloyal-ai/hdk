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
 * **A live stream has a socket of its own.** A view opens one per stream, naming its session and the stream; the
 * driver hands the session that stream's channel over it. Nobody to take it, because the session is unknown, has
 * ended or offers nothing live, and the socket is closed. The stream's lifetime is the session's to run: the
 * session closing the channel closes the socket.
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
import { createBus } from '@lloyal-labs/binding';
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

/** A session's live streams, as the host hands them over: `hand` gives a stream's channel to whoever in the session
 *  is listening for them, and says whether anybody was. */
function streamHandOver(): { live: LiveChannels; hand(stream: string, channel: EngineChannel): boolean } {
  const listeners = new Set<(stream: string, channel: EngineChannel) => void>();
  return {
    live: {
      onChannel(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    hand(stream, channel) {
      for (const listener of [...listeners]) listener(stream, channel);
      return listeners.size > 0;
    },
  };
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
  /** Bind one `ws` connection to a fresh Session. Call from `server.on("connection")`. */
  serveConnection(socket: OwnedConnection): void;
  /** Hand the Session a view named the channel of a live stream it opened, over the socket the view opened for
   *  it. The socket is closed when nobody takes it. */
  serveStream(socket: OwnedConnection, sessionId: string, stream: string): void;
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
    // Channels a connection stashes BEFORE admission; `materialise` CLAIMS them (returns them AND removes the
    // entry) so the socket, bound at connect time, and the harness share one bus/command pair.
    const pending = new Map<string, ServedSession<E, C>>();
    const reasons = new Map<string, string>();
    // How each Session is handed its streams' channels, from its connection until it ends.
    const handing = new Map<string, (stream: string, channel: EngineChannel) => boolean>();

    const served: ServedHarness<SessionContext> = {
      async materialise(sessionId: string): Promise<Materialised<SessionContext>> {
        const ch = pending.get(sessionId);
        if (!ch) throw new Error(`serve: no channels for session ${sessionId}`);
        pending.delete(sessionId);
        const context = await opts.buildContext();
        const session: Materialised<SessionContext> & Pick<ServedSession<E, C>, 'live'> = {
          context,
          uiChannel: ch.uiChannel as EventBus<unknown>,
          commands: ch.commands as Signal<unknown, void>,
          live: ch.live,
          dispose: () => context.dispose(),
        };
        return session;
      },
      *run(m, sessionId) {
        // The host swallows a harness that throws (`died`); the reason is kept here so the session's log says why.
        try {
          yield* opts.run(m as Materialised<SessionContext> & ServedSession<E, C>, sessionId);
        } catch (err) {
          reasons.set(sessionId, err instanceof Error ? (err.stack ?? err.message) : String(err));
          throw err;
        }
      },
    };

    const host = yield* createModelRuntimeHost<SessionContext>({ served, maxNativeSessions: opts.maxNativeSessions });

    function serveConnection(socket: OwnedConnection): void {
      const sessionId = randomUUID();
      // An unhandled 'error' on a Node socket throws and would take the whole process down.
      (socket as unknown as { on?: (event: 'error', cb: () => void) => void }).on?.('error', () => {});
      try {
        const streams = streamHandOver();
        const channels: ServedSession<E, C> = { ...createServedChannels<E, C>(), live: streams.live };
        pending.set(sessionId, channels);
        handing.set(sessionId, streams.hand);
        const postSession = wss<E, C>(socket, {
          uiChannel: channels.uiChannel,
          dispatch: (c) => channels.commands.send(c),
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
              log(`[serve] session ${sessionId} died: ${reasons.get(sessionId) ?? 'the context could not be built'}`);
            }
            if (s.phase === 'reaped' || s.phase === 'died') {
              pending.delete(sessionId);
              reasons.delete(sessionId);
              handing.delete(sessionId);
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
        pending.delete(sessionId);
        handing.delete(sessionId);
        host.release(sessionId).catch(() => {});
        socket.close();
        log(`[serve] connection setup failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    function serveStream(socket: OwnedConnection, sessionId: string, stream: string): void {
      // An unhandled 'error' on a Node socket throws and would take the whole process down.
      (socket as unknown as { on?: (event: 'error', cb: () => void) => void }).on?.('error', () => {});
      const hand = handing.get(sessionId);
      if (!hand) {
        try { socket.close(); } catch { /* the socket died first; nothing left to close */ }
        return;
      }
      // The channel owns the socket from here, so a stream nobody in the session takes is closed through it.
      const channel = liveSocketChannel(socket);
      if (!hand(stream, channel)) channel.close();
    }

    yield* provide({
      serveConnection,
      serveStream,
      get occupancy() {
        return host.occupancy;
      },
    });
  });
}
