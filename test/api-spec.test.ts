// The API's spec (scripts/api), made from the code as the build makes it,
// against the server: both halves are valid, and every message of whole
// games played through the service, both ways, and every answer the HTTP
// requests give, is one the spec allows, with the status it gives.
//
// The published spec leaves objects open, so that a program written against
// it takes new fields in its stride. These checks use the strict spec, where
// every object is closed, so that a field the types don't have fails.

import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import Ajv from 'ajv';
import { botMove } from '../backend/bot.ts';
import { seededDice } from '../backend/dice.ts';
import { createHttpHandler, type HttpDependencies } from '../backend/http.ts';
import { GameService } from '../backend/service.ts';
import { SqliteStore } from '../backend/sqlite-store.ts';
import { FINISHED_TTL_SECONDS, type GameView } from '../shared/game.ts';
import { applyPatch } from '../shared/patch.ts';
import { type ClientMessage, ERROR_CODES, PROTOCOL_VERSION } from '../shared/protocol.ts';
import { apiSpecs, specYaml } from '../scripts/api/spec.ts';
import { CLIENT_MESSAGES, SERVER_MESSAGES } from '../scripts/api/websocket.ts';

// The parser's own ES modules don't load in Node: its CommonJS build does.
const { Parser } = createRequire(import.meta.url)('@asyncapi/parser');

/** A spec, or a part of one: any JSON. */
type Spec = any;
const published: Spec = apiSpecs();
const strict: Spec = apiSpecs({ strict: true });

test('the WebSocket spec is valid AsyncAPI, with nothing to warn of', async () => {
  const { document, diagnostics } = await new Parser().parse(specYaml(published.asyncapi));
  assert.ok(document);
  // 0 is an error, 1 a warning; 2 and 3 are information and hints.
  assert.deepEqual(
    diagnostics.filter((d: { severity: number }) => d.severity < 2).map((d: { message: string }) => d.message),
    [],
  );
});

test('the HTTP spec is valid OpenAPI', async () => {
  assert.deepEqual(await new Validator().validate(specYaml(published.openapi)), { valid: true });
});

test('the WebSocket spec has the version, the codes and every message, sent and received', () => {
  const { asyncapi } = published;
  assert.equal(asyncapi.info.version, String(PROTOCOL_VERSION));
  assert.equal(asyncapi.components.messages.joined.payload.properties.protocol.const, PROTOCOL_VERSION);
  assert.deepEqual(asyncapi.components.schemas.ErrorCode.enum, ERROR_CODES);
  const messagesOf = (action: string) =>
    Object.values<{ action: string; messages: { $ref: string }[] }>(asyncapi.operations)
      .filter(operation => operation.action === action)
      .flatMap(operation => operation.messages.map(m => m.$ref.split('/').at(-1)))
      .sort();
  assert.deepEqual(messagesOf('receive'), Object.keys(CLIENT_MESSAGES).sort());
  assert.deepEqual(messagesOf('send'), Object.keys(SERVER_MESSAGES).sort());
  assert.deepEqual(Object.keys(asyncapi.channels.game.messages), Object.keys(asyncapi.components.messages));
  // Every number was put in for its {{name}}.
  assert.doesNotMatch(JSON.stringify(published), /\{\{/);
});

/** Checks of messages against the strict spec, by their action or type. */
function validators() {
  const ajv = new Ajv({ strict: false, allErrors: true, validateSchema: false });
  ajv.addSchema(strict.asyncapi, 'asyncapi');
  const payload = (name: string) => ajv.compile({ $ref: `asyncapi#/components/messages/${name}/payload` });
  const sent = new Map(Object.keys(CLIENT_MESSAGES).map(name => [name, payload(name)]));
  const received = new Map(Object.keys(SERVER_MESSAGES).map(name => [name, payload(name)]));
  const check = (byName: typeof sent, name: string, message: object) => {
    const validate = byName.get(name) ?? assert.fail(`no message ${name} in the spec`);
    assert.ok(validate(message), `${name}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(message)}`);
  };
  return {
    client: (message: { action: string; [key: string]: unknown }) => check(sent, message.action, message),
    server: (message: { type: string; [key: string]: unknown }) => check(received, message.type, message),
  };
}

test('the checks refuse a field the spec does not name, a missing one, and a wrong value', () => {
  const check = validators();
  check.server({ type: 'error', code: 'refused', message: 'No.' });
  assert.throws(() => check.server({ type: 'error', code: 'refused', message: 'No.', why: 'extra' }));
  assert.throws(() => check.server({ type: 'error', code: 'refused' }));
  assert.throws(() => check.server({ type: 'error', code: 'sorry', message: 'No.' }));
  assert.throws(() => check.server({ type: 'joined', gameId: 'a7k3m9pqrst', token: 'short', protocol: 1 }));
  assert.throws(() => check.client({ action: 'roll', dice: 12 }));
  assert.throws(() => check.client({ action: 'discard', resources: { gold: 1 } }));
  assert.throws(() => check.client({ action: 'place', corner: 1.5 }));
  assert.throws(() => check.client({ action: 'pickup', corner: 1, link: 2 }));
  assert.throws(() => check.client({ action: 'shout' }));
});

test('every example in the WebSocket spec is a message of its kind', () => {
  const check = validators();
  for (const [name, message] of Object.entries<{ examples?: { payload: Spec }[] }>(
    strict.asyncapi.components.messages,
  )) {
    for (const { payload } of message.examples ?? []) {
      if (name in CLIENT_MESSAGES) check.client(payload);
      else check.server(payload);
    }
  }
});

/**
 * Plays a game of three programs through the service, as the server would,
 * each choosing its moves with the server's own bot from the view it was
 * sent. Every message is checked as it crosses, and the kinds seen are
 * counted.
 */
function playGame(seed: number) {
  const check = validators();
  const seen = new Map<string, number>();
  const count = (kind: string) => seen.set(kind, (seen.get(kind) ?? 0) + 1);
  const views = new Map<string, GameView>();
  const tokens = new Map<string, string>();
  let ms = 1_700_000_000_000;
  const now = () => Math.floor(ms / 1000);
  const store = new SqliteStore(':memory:');
  const service = new GameService(
    store,
    (connection, payload) => {
      const message = JSON.parse(JSON.stringify(payload));
      check.server(message);
      count(message.type === 'update' ? `update:${message.event.action}` : message.type);
      if (message.type === 'joined') tokens.set(connection, message.token);
      if (message.type === 'state') views.set(connection, message.state);
      if (message.type === 'update' && message.changes) {
        views.set(connection, applyPatch(views.get(connection)!, message.changes));
      }
    },
    {},
    () => ms,
    seededDice(seed),
  );
  const say = (connection: string, message: ClientMessage) => {
    const wire = JSON.parse(JSON.stringify(message));
    check.client(wire);
    count(`send:${wire.action}`);
    service.handleMessage(connection, JSON.stringify(wire), now());
  };

  say('p0', { action: 'create', name: 'Ada', program: true });
  const gameId = views.get('p0')!.id;
  say('p0', { action: 'addBot' });
  say('p0', { action: 'removeBot', player: 1, name: views.get('p0')!.players[1].name });
  say('p1', { action: 'join', gameId, name: 'Bo', program: true });
  say('p2', { action: 'join', gameId, name: 'Cy', program: true });
  say('p0', { action: 'numbers', numbers: 'random' });
  say('p1', { action: 'color', color: 3 });
  say('p0', { action: 'addBot' });
  say('p0', { action: 'start' });
  assert.equal(seen.get('error'), 1, 'a bot is refused once 3 people are seated');
  say('p0', { action: 'start' });

  const seats = ['p0', 'p1', 'p2'];
  for (let round = 0; views.get('p0')!.phase !== 'over'; round++) {
    assert.ok(round < 5000, 'the game ends');
    // Midway, one program drops and comes back with its token, and another asks for its whole view.
    if (round === 100) {
      service.handleDisconnect('p1', now());
      say('p1', { action: 'join', gameId, token: tokens.get('p1')!, program: true });
      say('p2', { action: 'sync' });
    }
    let moved = false;
    for (const seat of seats) {
      const move = botMove(views.get(seat)!, ms);
      if (!move) continue;
      say(seat, move);
      moved = true;
      ms += 250;
    }
    // Everyone is waiting on an offer: let it run out.
    if (!moved) {
      ms += 5_000;
      service.expireOffers(now());
    }
  }
  say('p0', { action: 'roll' });
  say('p1', { action: 'playAgain' });
  assert.ok(store.getGame(gameId, now() + FINISHED_TTL_SECONDS - 1));
  return seen;
}

test('every message of whole games, both ways, is one the WebSocket spec allows', () => {
  const seen = new Map<string, number>();
  for (const seed of [1, 2, 3]) {
    for (const [kind, n] of playGame(seed)) seen.set(kind, (seen.get(kind) ?? 0) + n);
  }
  // The games went through the kinds of message there are.
  for (const kind of ['joined', 'state', 'error', 'update:join', 'update:leave', 'update:playAgain']) {
    assert.ok(seen.has(kind), kind);
  }
  for (const action of ['removeBot', 'place', 'roll', 'link', 'build', 'upgrade', 'buyProgress', 'end', 'offer']) {
    assert.ok(seen.has(`send:${action}`), action);
  }
});

/**
 * The HTTP handler, with a line and games that answer as each test says,
 * and a way to send it a request and check the answer against the strict
 * spec: its status must be one the spec gives that request, and its body the
 * one the spec gives that status.
 */
async function httpFixture(t: TestContext) {
  const ticket = `a${'0f'.repeat(16)}`;
  const answers = {
    enter: { ticket, position: 3, checkAgainMs: 15_000 } as ReturnType<HttpDependencies['queue']['enter']>,
    requests: true,
    elsewhere: false,
  };
  const dependencies: HttpDependencies = {
    assets: new Map(),
    queue: {
      enter: () => answers.enter,
      check: id => (id === ticket ? { ticket, go: true, reservedForMs: 20_000 } : null),
      leave: () => {},
    },
    queueRequests: { take: () => answers.requests },
    ticketRequests: { has: () => true, take: () => true },
    holdsSeat: (_, token) => token === '0f'.repeat(16),
    canRejoin: () => false,
    elsewhere: () => answers.elsewhere,
    status: () => ({ creating: true, joining: false }),
    release: '3f387efdf1f7',
    onError: error => assert.fail(String(error)),
  };
  const server = createServer(createHttpHandler(dependencies));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const ajv = new Ajv({ strict: false, allErrors: true, validateSchema: false });
  ajv.addSchema(strict.openapi, 'openapi');
  const { paths } = strict.openapi;
  const statuses = new Set<string>();
  /** Sends a request to `path`, which the spec describes as `template`, and checks the answer. */
  const send = (method: string, path: string, template: string, headers: Record<string, string> = {}, body?: object) =>
    new Promise<number>((resolve, reject) => {
      const options = { host: '127.0.0.1', port: address.port, method, path, headers };
      const req = request(options, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const status = String(response.statusCode);
          const operation = `${method} ${template} ${status}`;
          // The response the spec gives, where it is written: in the path, or shared.
          let pointer = `/paths/${template.replaceAll('/', '~1')}/${method.toLowerCase()}/responses/${status}`;
          const documented = paths[template][method.toLowerCase()].responses[status];
          assert.ok(documented, `the spec gives ${operation}`);
          if (documented.$ref) pointer = documented.$ref.slice(1);
          const answer = documented.$ref ? strict.openapi.components.responses[pointer.split('/').at(-1)!] : documented;
          if (answer.content?.['application/json']) {
            const validate = ajv.compile({ $ref: `openapi#${pointer}/content/application~1json/schema` });
            const value = JSON.parse(Buffer.concat(chunks).toString());
            assert.ok(validate(value), `${operation}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value)}`);
          }
          statuses.add(operation);
          resolve(Number(status));
        });
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  return { send, answers, ticket, statuses };
}

test('every answer to the HTTP requests is one the HTTP spec gives, with its status', async t => {
  const { send, answers, ticket, statuses } = await httpFixture(t);
  const game = 'a7k3m9pqrst';
  const json = { 'content-type': 'application/json' };
  assert.equal(await send('POST', '/queue?kind=create', '/queue'), 200);
  answers.enter = { ticket, go: true, reservedForMs: 20_000 };
  assert.equal(await send('POST', `/queue?kind=join&game=${game}`, '/queue'), 200);
  assert.equal(await send('POST', '/queue?kind=return', '/queue', json, { gameId: game, token: '0f'.repeat(16) }), 200);
  assert.equal(await send('POST', '/queue?kind=return', '/queue', json, { gameId: game, token: '1a'.repeat(16) }), 410);
  assert.equal(await send('POST', '/queue?kind=shout', '/queue'), 400);
  assert.equal(await send('POST', '/queue?kind=create', '/queue', { origin: 'https://elsewhere.example' }), 403);
  answers.enter = 'line-full';
  assert.equal(await send('POST', '/queue?kind=create', '/queue'), 503);
  answers.enter = 'too-many-from-address';
  assert.equal(await send('POST', '/queue?kind=create', '/queue'), 429);
  answers.elsewhere = true;
  assert.equal(await send('POST', `/queue?kind=join&game=${game}`, '/queue'), 502);
  assert.equal(await send('POST', '/queue?kind=return', '/queue', json, { gameId: game, token: '0f'.repeat(16) }), 409);
  answers.elsewhere = false;

  assert.equal(await send('GET', `/queue/${ticket}`, '/queue/{ticket}'), 200);
  assert.equal(await send('GET', `/queue/a${'1'.repeat(32)}`, '/queue/{ticket}'), 404);
  assert.equal(await send('DELETE', `/queue/${ticket}`, '/queue/{ticket}'), 204);
  const otherSite = { origin: 'https://elsewhere.example' };
  assert.equal(await send('GET', `/queue/${ticket}`, '/queue/{ticket}', otherSite), 403);
  assert.equal(await send('DELETE', `/queue/${ticket}`, '/queue/{ticket}', otherSite), 403);
  answers.requests = false;
  assert.equal(await send('GET', `/queue/${ticket}`, '/queue/{ticket}'), 429);
  assert.equal(await send('DELETE', `/queue/${ticket}`, '/queue/{ticket}'), 429);
  answers.requests = true;
  assert.equal(await send('GET', '/status', '/status'), 200);
  assert.equal(await send('GET', '/healthz', '/healthz'), 200);

  // Every status the spec gives these requests was seen. The WebSocket's are another server's to give.
  const documented = Object.entries<Spec>(strict.openapi.paths)
    .filter(([template]) => template !== '/ws')
    .flatMap(([template, item]) =>
      ['get', 'post', 'delete']
        .filter(method => item[method])
        .flatMap(method => Object.keys(item[method].responses).map(s => `${method.toUpperCase()} ${template} ${s}`)),
    );
  assert.deepEqual(
    documented.filter(status => !statuses.has(status)),
    [],
  );
});
