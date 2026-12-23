// What only the running server shows: that backend/server.ts puts its limits
// to use. No browser is opened. It is here because it needs the build, which
// `npm run test:browser` makes first, and `npm test` does without.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type TestContext, test } from 'node:test';
import { WebSocket } from 'ws';
import { testServer, until } from '../../scripts/test-server.mjs';
import { CREATING_TOO_FAST, JOIN_TIMEOUT } from '../../shared/admission.ts';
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
  return { get, connect };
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
