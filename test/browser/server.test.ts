// What only the running server shows: that backend/server.ts puts its limits
// to use. No browser is opened. It is here because it needs the build, which
// `npm run test:browser` makes first, and `npm test` does without.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect as open } from 'node:net';
import { type TestContext, test } from 'node:test';
import { WebSocket } from 'ws';
import { testServer, until } from '../../scripts/test-server.mjs';
import { CREATING_TOO_FAST, JOIN_TIMEOUT, TRY_AGAIN_LATER } from '../../shared/admission.ts';
import { GAME_GONE } from '../../shared/game.ts';

interface Client {
  socket: WebSocket;
  /** The messages received so far. */
  got: any[];
  say: (message: object) => void;
  /** Resolves with the first message of `type`, received already or not. */
  hears: (type: string) => Promise<any>;
}

/** A server with these variables set, stopped when the test ends. */
async function serve(t: TestContext, env: Record<string, string> = {}) {
  const server = await testServer(env);
  t.after(() => server.dispose());
  await server.start();
  const get = async (path: string, method = 'GET') => (await fetch(server.origin + path, { method })).json();
  const connect = async (kind: 'create' | 'join'): Promise<Client> => {
    const { ticket, go } = await get(`/queue?kind=${kind}`, 'POST');
    assert.equal(go, true, `there is room to ${kind}`);
    const socket = new WebSocket(`${server.wsUrl}?ticket=${ticket}`);
    const got: any[] = [];
    socket.on('message', data => got.push(JSON.parse(data.toString())));
    await once(socket, 'open');
    const find = (type: string) => got.find(message => message.type === type);
    return {
      socket,
      got,
      say: message => socket.send(JSON.stringify(message)),
      hears: async type => {
        await until(() => find(type), 5000, `a message of type ${type}`);
        return find(type);
      },
    };
  };
  return { get, connect, server };
}

test('a socket closed for asking for a game that does not exist is not listened to any more', async t => {
  const { connect } = await serve(t);
  const ada = await connect('create');
  ada.say({ action: 'create', name: 'Ada' });
  const { gameId } = await ada.hears('joined');

  const eve = await connect('join');
  const closed = once(eve.socket, 'close');
  // Both are on their way before the server has read either.
  eve.say({ action: 'join', gameId: 'nope', name: 'Eve' });
  eve.say({ action: 'join', gameId, name: 'Eve' });
  assert.equal((await closed)[0], JOIN_TIMEOUT);
  assert.deepEqual(eve.got, [{ type: 'error', message: GAME_GONE }]);

  // Bo is the second player at the table, so Eve never sat down.
  const bo = await connect('join');
  bo.say({ action: 'join', gameId, name: 'Bo' });
  const { state } = await bo.hears('state');
  assert.deepEqual(
    state.players.map((player: { name: string }) => player.name),
    ['Ada', 'Bo'],
  );
});

test('an address gets only so many new games a day, however slowly it asks', async t => {
  const { connect } = await serve(t, { CREATES_PER_DAY: '2' });
  for (const name of ['Ada', 'Bo']) {
    const client = await connect('create');
    client.say({ action: 'create', name });
    await client.hears('joined');
  }
  const cy = await connect('create');
  cy.say({ action: 'create', name: 'Cy' });
  assert.equal((await cy.hears('error')).message, CREATING_TOO_FAST);
});

test('with too little disk left new games wait in line, and players can still join', async t => {
  // More than any disk has.
  const { get } = await serve(t, { MIN_FREE_DISK_MB: '1000000000' });
  assert.deepEqual(await get('/status'), { creating: false, joining: true });
  const waiting = await get('/queue?kind=create', 'POST');
  assert.equal(waiting.go, undefined);
  assert.equal(waiting.position, 1);
  assert.equal((await get('/queue?kind=join', 'POST')).go, true);
});

test('sockets without a ticket are held only so many at once, and players come in all the while', async t => {
  const { connect, server } = await serve(t, { MAX_UNADMITTED_PER_ADDRESS: '2', MAX_UNADMITTED: '3' });
  const { port } = new URL(server.origin);
  const held: Socket[] = [];
  t.after(() => held.forEach(raw => raw.destroy()));
  /**
   * A handshake with no ticket from a client that then reads nothing more, so
   * it never answers the server's close: the status the server answers with.
   * The server believes X-Forwarded-For because the test connects from its
   * own machine, as a proxy does.
   */
  const stalled = async (address: string): Promise<number> => {
    const raw = open(Number(port), '127.0.0.1');
    held.push(raw);
    await once(raw, 'connect');
    raw.write(
      'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `X-Forwarded-For: ${address}\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    const [reply] = await once(raw, 'data');
    raw.pause();
    return Number(String(reply).slice('HTTP/1.1 '.length).slice(0, 3));
  };

  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) statuses.push(await stalled('203.0.113.1'));
  assert.deepEqual(statuses.slice(0, 2), [101, 101]);
  assert.deepEqual([...new Set(statuses.slice(2))], [429], 'past its limit the address is refused the handshake');
  assert.equal(await stalled('203.0.113.2'), 101, 'another address has room of its own');
  assert.equal(await stalled('203.0.113.3'), 503, 'until the server holds as many as it may');

  // A player, here at the test's own address, is let in and seated meanwhile.
  const ada = await connect('create');
  ada.say({ action: 'create', name: 'Ada' });
  await ada.hears('joined');

  // Once they have gone there is room again, and a socket is told why it is closed.
  held.forEach(raw => raw.destroy());
  await until(async () => (await stalled('203.0.113.1')) === 101, 5000, 'room for a socket without a ticket');
  held.forEach(raw => raw.destroy());
  const told = new WebSocket(server.wsUrl);
  assert.equal((await once(told, 'close'))[0], TRY_AGAIN_LATER);
  assert.equal(ada.socket.readyState, WebSocket.OPEN);
});
