/**
 * A live stream on the served host, over real sockets: the `ws` library on the host's side and the runtime's own
 * WebSocket on the view's, with the browser bridge between. The fakes elsewhere pin each end's rule; this pins that
 * the two ends agree on a real wire, where text and bytes arrive in whatever form each socket hands them over.
 */
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { action, call, run, sleep, suspend } from 'effection';
import type { Operation } from 'effection';
import { readLiveSocketPath } from '@lloyal-labs/binding';
import type { EngineChannel } from '@lloyal-labs/binding';
import { createBridge } from '@lloyal-labs/binding/web';
import type { SessionContext } from '@lloyal-labs/sdk';
import { createServedHostDriver } from '../src/served-host';
import type { OwnedConnection } from '../src/served-host';

const fakeContext = (): SessionContext => ({ dispose() {} } as unknown as SessionContext);
const AGENT = { type: 'track', track: 'agent', participant: 'agent', sampleRate: 24_000 };

/** The server, once it is listening on a port of the system's choosing. */
function listening(http: Server): Operation<void> {
  return action<void>((resolve) => {
    http.listen(0, '127.0.0.1', () => resolve());
    return () => {};
  });
}

/** Wait, a turn of the event loop at a time, until something a socket will deliver has arrived. */
function* arrives(arrived: () => boolean): Operation<void> {
  for (let turns = 0; turns < 400 && !arrived(); turns += 1) yield* sleep(5);
  if (!arrived()) throw new Error('nothing arrived');
}

describe('a live stream on the served host, over real sockets', () => {
  it('carries control and samples both ways between a session and its view, and ends when the view closes it', async () => {
    await run(function* () {
      const atEngine: unknown[] = [];
      const engineEnds: EngineChannel[] = [];
      let engineClosed = false;
      const driver = yield* createServedHostDriver<{ type: string }, { type: string }>({
        maxNativeSessions: 1,
        buildContext: async () => fakeContext(),
        *run(m): Operation<void> {
          m.live.onChannel((_stream, channel) => {
            engineEnds.push(channel);
            channel.onMessage((message) => atEngine.push(message));
            channel.onClose(() => { engineClosed = true; });
            // Sent at once, before the view can be listening: its end keeps what arrives until it is.
            channel.send(AGENT);
            channel.send({ type: 'audio', track: 'agent', startSample: 4800, pcm: new Float32Array([0.5, -0.25, 1]) });
          });
          yield* suspend();
        },
        log: () => {},
      });
      const http = createServer();
      const server = new WebSocketServer({ server: http });
      server.on('connection', (socket, request) => {
        const live = readLiveSocketPath(request.url);
        if (live) driver.serveStream(socket as unknown as OwnedConnection, live.session, live.stream);
        else driver.serveConnection(socket as unknown as OwnedConnection);
      });
      yield* listening(http);
      const { port } = http.address() as AddressInfo;

      try {
        let phase = '';
        const bridge = createBridge<{ type: string }, { type: string }, null>(`ws://127.0.0.1:${port}`, {
          initialState: null,
          reduce: (state) => state,
          onSession: (state) => { phase = state.phase; },
        });
        yield* arrives(() => phase === 'ready');

        const channel = yield* call(() => bridge.live!('live://a1b2'));
        yield* sleep(30);
        const atView: unknown[] = [];
        channel.onMessage((message) => atView.push(message));
        yield* arrives(() => atView.length === 2);
        expect(atView).toEqual([AGENT, { type: 'audio', track: 'agent', startSample: 4800, pcm: new Float32Array([0.5, -0.25, 1]) }]);

        channel.send({ type: 'speak', requestId: 'r1', text: 'hello' });
        yield* arrives(() => atEngine.length === 1);
        expect(atEngine).toEqual([{ type: 'speak', requestId: 'r1', text: 'hello' }]);

        channel.close();
        yield* arrives(() => engineClosed);
        expect(engineEnds).toHaveLength(1);
        bridge.close();
      } finally {
        server.close();
        http.close();
      }
    });
  }, 20_000);

  it('refuses a stream\'s socket that names a session the host does not have', async () => {
    await run(function* () {
      const driver = yield* createServedHostDriver<{ type: string }, { type: string }>({
        maxNativeSessions: 1,
        buildContext: async () => fakeContext(),
        *run(): Operation<void> { yield* suspend(); },
        log: () => {},
      });
      const http = createServer();
      const server = new WebSocketServer({ server: http });
      server.on('connection', (socket, request) => {
        const live = readLiveSocketPath(request.url);
        if (live) driver.serveStream(socket as unknown as OwnedConnection, live.session, live.stream);
        else driver.serveConnection(socket as unknown as OwnedConnection);
      });
      yield* listening(http);
      const { port } = http.address() as AddressInfo;

      try {
        const stray = new WebSocket(`ws://127.0.0.1:${port}/live/no-such-session/a1b2`);
        let closed = false;
        stray.addEventListener('close', () => { closed = true; });
        yield* arrives(() => closed);
        expect(driver.occupancy).toBe(0);
      } finally {
        server.close();
        http.close();
      }
    });
  }, 20_000);
});
