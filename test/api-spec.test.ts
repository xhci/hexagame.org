// The API's descriptions (web/api) against the code: both are valid, they
// name the same messages, codes and version as shared/protocol.ts, and every
// message of whole games played through the service, both ways, is one the
// AsyncAPI description allows.
//
// The descriptions leave objects open, so that a program written against
// them takes new fields in its stride. Here every object is closed instead,
// so a field the server sends that the description doesn't name fails.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import Ajv from 'ajv';
import { parse } from 'yaml';
import { botMove } from '../backend/bot.ts';
import { seededDice } from '../backend/dice.ts';
import { GameService } from '../backend/service.ts';
import { SqliteStore } from '../backend/sqlite-store.ts';
import { FINISHED_TTL_SECONDS, type GameView } from '../shared/game.ts';
import { applyPatch } from '../shared/patch.ts';
import { type ClientMessage, ERROR_CODES, PROTOCOL_VERSION, type ServerMessage } from '../shared/protocol.ts';

// The parser's own ES modules don't load in Node: its CommonJS build does.
const { Parser } = createRequire(import.meta.url)('@asyncapi/parser');

const read = (name: string) => readFileSync(new URL(`../web/api/${name}`, import.meta.url), 'utf8');
const asyncapi = parse(read('asyncapi.yaml'));

/** Every message a client can send, by its action. A missing or extra one is a type error. */
const CLIENT_ACTIONS: Record<ClientMessage['action'], true> = {
  create: true,
  join: true,
  playAgain: true,
  sync: true,
  color: true,
  numbers: true,
  addBot: true,
  removeBot: true,
  start: true,
  place: true,
  roll: true,
  discard: true,
  raider: true,
  link: true,
  build: true,
  upgrade: true,
  pickup: true,
  buyProgress: true,
  playCard: true,
  reveal: true,
  end: true,
  supply: true,
  offer: true,
  cancelOffer: true,
  accept: true,
  reject: true,
  trade: true,
};
const SERVER_TYPES: Record<ServerMessage['type'], true> = { joined: true, state: true, update: true, error: true };

/** The names of the messages the operations of one direction carry. */
function messagesOf(action: 'send' | 'receive'): string[] {
  return Object.values(asyncapi.operations as Record<string, { action: string; messages: { $ref: string }[] }>)
    .filter(operation => operation.action === action)
    .flatMap(operation => operation.messages.map(m => m.$ref.split('/').at(-1)!))
    .sort();
}

test('the AsyncAPI description is valid, with nothing to warn of', async () => {
  const { document, diagnostics } = await new Parser().parse(read('asyncapi.yaml'));
  assert.ok(document);
  // 0 is an error, 1 a warning; 2 and 3 are information and hints.
  assert.deepEqual(
    diagnostics.filter((d: { severity: number }) => d.severity < 2).map((d: { message: string }) => d.message),
    [],
  );
});

test('the OpenAPI description is valid', async () => {
  const result = await new Validator().validate(read('openapi.yaml'));
  assert.deepEqual(result, { valid: true });
});

test('the AsyncAPI description names the messages, codes and version the code does', () => {
  assert.equal(asyncapi.info.version, String(PROTOCOL_VERSION));
  assert.equal(asyncapi.components.messages.joined.payload.properties.protocol.const, PROTOCOL_VERSION);
  assert.deepEqual(asyncapi.components.schemas.ErrorCode.enum, ERROR_CODES);
  for (const code of ERROR_CODES) {
    assert.match(asyncapi.components.schemas.ErrorCode.description, new RegExp(`- \`${code}\`: `), code);
  }
  assert.deepEqual(messagesOf('receive'), Object.keys(CLIENT_ACTIONS).sort());
  assert.deepEqual(messagesOf('send'), Object.keys(SERVER_TYPES).sort());
  assert.deepEqual(
    Object.keys(asyncapi.channels.game.messages).sort(),
    Object.keys(asyncapi.components.messages).sort(),
  );
  for (const [name, message] of Object.entries(asyncapi.components.messages as Record<string, { name: string }>)) {
    assert.equal(message.name, name);
  }
});

test('the OpenAPI and AsyncAPI descriptions agree on tickets and game IDs', () => {
  const openapi = parse(read('openapi.yaml'));
  for (const schema of ['Ticket', 'GameId']) {
    assert.equal(openapi.components.schemas[schema].pattern, asyncapi.components.schemas[schema].pattern, schema);
  }
});

/** A copy of a schema in which every object with properties allows no others. */
function closed(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closed);
  if (!schema || typeof schema !== 'object') return schema;
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, closed(v)]));
  if ('properties' in copy && !('additionalProperties' in copy)) copy.additionalProperties = false;
  return copy;
}

function validators() {
  const ajv = new Ajv({ strict: false, allErrors: true, validateSchema: false });
  ajv.addSchema(closed(asyncapi) as object, 'asyncapi');
  const payload = (name: string) => ajv.compile({ $ref: `asyncapi#/components/messages/${name}/payload` });
  const sent = new Map(Object.keys(CLIENT_ACTIONS).map(name => [name, payload(name)]));
  const received = new Map(Object.keys(SERVER_TYPES).map(name => [name, payload(name)]));
  const check = (byName: typeof sent, name: string, message: object) => {
    const validate = byName.get(name) ?? assert.fail(`no message ${name} in the description`);
    assert.ok(validate(message), `${name}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(message)}`);
  };
  return {
    client: (message: { action: string; [key: string]: unknown }) => check(sent, message.action, message),
    server: (message: { type: string; [key: string]: unknown }) => check(received, message.type, message),
  };
}

test('the checks refuse a field the description does not name, a missing one, and a wrong value', () => {
  const check = validators();
  check.server({ type: 'error', code: 'refused', message: 'No.' });
  assert.throws(() => check.server({ type: 'error', code: 'refused', message: 'No.', why: 'extra' }));
  assert.throws(() => check.server({ type: 'error', code: 'refused' }));
  assert.throws(() => check.server({ type: 'error', code: 'sorry', message: 'No.' }));
  assert.throws(() => check.client({ action: 'roll', dice: 12 }));
  assert.throws(() => check.client({ action: 'discard', resources: { gold: 1 } }));
  assert.throws(() => check.client({ action: 'shout' }));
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

test('every message of whole games, both ways, is one the AsyncAPI description allows', () => {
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
