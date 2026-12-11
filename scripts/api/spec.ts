// The API's spec, made from the code: AsyncAPI for the WebSocket, OpenAPI for
// the HTTP requests around it. Every build makes it afresh (scripts/build.mjs
// writes it to web/dist/api, where the pages at /api/ show it), so it can't
// fall behind the code. test/api-spec.test.ts checks that it is valid, and
// every message of whole games played through the server against it.
//
// What the code can say, it says:
//   - the schemas of the messages and bodies are their TypeScript types
//     (shared/protocol.ts, shared/admission.ts, and the types those use),
//     with the types' comments as their descriptions;
//   - the forms of IDs, tokens and tickets are the server's own patterns;
//   - the error codes, and what each means, are shared/protocol.ts's;
//   - the limits and the rules' numbers are the constants the server keeps,
//     put in wherever the words below say {{name}} (FACTS).
// What it can't say is in the files beside this one: what each message is
// for, with examples (websocket.ts); the HTTP requests (http.ts); and the
// guide at the top of the WebSocket's spec (guide.md).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGenerator } from 'ts-json-schema-generator';
import { stringify } from 'yaml';
import {
  CREATE_BURST_PER_ADDRESS,
  CREATES_PER_MINUTE,
  JOIN_TIMEOUT_MS,
  LINE_MAX_LENGTH,
  MAX_CONNECTIONS_PER_ADDRESS,
  MAX_MESSAGE_BYTES,
  MAX_REQUEST_BODY_BYTES,
  MAX_TICKETS_PER_ADDRESS,
  MESSAGE_BURST,
  MESSAGES_PER_SECOND,
  QUEUE_REQUEST_BURST,
  QUEUE_REQUESTS_PER_SECOND,
  STALE_TICKET_MS,
  TICKET_BURST,
  TICKETS_PER_MINUTE,
} from '../../backend/limits.ts';
import { GAME_ID, TICKET } from '../../backend/process.ts';
import { SECRET } from '../../backend/service.ts';
import { GAME_IDLE, IDLE_GAME_MS, JOIN_TIMEOUT, TOO_MANY_MESSAGES, TRY_AGAIN_LATER } from '../../shared/admission.ts';
import {
  BOT_PEOPLE_LIMIT,
  COLOR_COUNT,
  FINISHED_TTL_SECONDS,
  FORCE_MIN,
  HAND_LIMIT,
  IDLE_TTL_SECONDS,
  MAX_PLAYERS,
  MIN_PLAYERS,
  OFFER_TTL_MS,
  OUTPOST_COST,
  PATH_COST,
  PATHWAY_MIN,
  PIECE_LIMITS,
  PROGRESS_COST,
  TOWN_COST,
  WIN_POINTS,
} from '../../shared/game.ts';
import { ERROR_MEANINGS, PROTOCOL_VERSION } from '../../shared/protocol.ts';
import { HTTP_INFO, HTTP_PATHS, HTTP_RESPONSES, HTTP_TAGS } from './http.ts';
import { CHANNEL, CLIENT_GROUPS, CLIENT_MESSAGES, SERVER_GROUP, SERVER_MESSAGES } from './websocket.ts';

/** A JSON Schema, or any other part of a spec. */
type Node = { [key: string]: unknown };

const ROOT = join(import.meta.dirname, '..', '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const PACKAGE = JSON.parse(read('package.json'));
/** The source, from package.json's `repository`. */
const SOURCE = `https://github.com/${PACKAGE.repository.replace(/^github:/, '')}`;
/** The site's address for itself (web/index.html), which robots.txt and the sitemap give too. */
const SITE = /<link rel="canonical" href="https:\/\/([^"/]+)\/"/.exec(read('web/index.html'))?.[1];
if (!SITE) throw new Error('web/index.html has no canonical address.');
/** Where `npm run dev` serves: backend/server.ts's port when PORT isn't set. */
const DEV_HOST = 'localhost:8787';
const LICENSE = { name: PACKAGE.license, url: `${SOURCE}/blob/main/LICENSE` };

/** `ms` in words: "30 seconds", "6 hours". */
function duration(ms: number): string {
  const [n, unit] =
    ms % 3_600_000 === 0
      ? [ms / 3_600_000, 'hour']
      : ms % 60_000 === 0
        ? [ms / 60_000, 'minute']
        : [ms / 1000, 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
const bytes = (n: number) => (n % 1024 === 0 ? `${n / 1024} KB` : `${n} bytes`);
const list = (words: string[]) =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
/** A cost in words: "clay and timber", "3 rock and 2 grain". */
const cost = (resources: Record<string, number>) =>
  list(Object.entries(resources).map(([resource, n]) => (n === 1 ? resource : `${n} ${resource}`)));

/** Each {{name}} in the spec's words, and what the server says it is. */
const FACTS: Record<string, string | number> = {
  source: SOURCE,
  site: SITE,
  devHost: DEV_HOST,
  seatTime: duration(JOIN_TIMEOUT_MS),
  messagesPerSecond: MESSAGES_PER_SECOND,
  messageBurst: MESSAGE_BURST,
  messageSize: bytes(MAX_MESSAGE_BYTES),
  socketsPerAddress: MAX_CONNECTIONS_PER_ADDRESS,
  createsPerMinute: CREATES_PER_MINUTE,
  createBurst: CREATE_BURST_PER_ADDRESS,
  ticketsPerMinute: TICKETS_PER_MINUTE,
  ticketBurst: TICKET_BURST,
  ticketsHeld: MAX_TICKETS_PER_ADDRESS,
  queueRequestsPerSecond: QUEUE_REQUESTS_PER_SECOND,
  queueRequestBurst: QUEUE_REQUEST_BURST,
  requestBody: bytes(MAX_REQUEST_BODY_BYTES),
  lineLength: LINE_MAX_LENGTH,
  staleTicket: duration(STALE_TICKET_MS),
  idleGame: duration(IDLE_GAME_MS),
  gameKept: duration(IDLE_TTL_SECONDS * 1000),
  finishedKept: duration(FINISHED_TTL_SECONDS * 1000),
  closeTooMany: TOO_MANY_MESSAGES,
  closeTryAgain: TRY_AGAIN_LATER,
  closeNoSeat: JOIN_TIMEOUT,
  closeIdle: GAME_IDLE,
  minPlayers: MIN_PLAYERS,
  maxPlayers: MAX_PLAYERS,
  botPeople: BOT_PEOPLE_LIMIT,
  colors: COLOR_COUNT,
  handLimit: HAND_LIMIT,
  paths: PIECE_LIMITS.path,
  outposts: PIECE_LIMITS.outpost,
  towns: PIECE_LIMITS.town,
  pathCost: cost(PATH_COST),
  outpostCost: cost(OUTPOST_COST),
  townCost: cost(TOWN_COST),
  progressCost: cost(PROGRESS_COST),
  offerTime: duration(OFFER_TTL_MS),
  winPoints: WIN_POINTS,
  pathwayMin: PATHWAY_MIN,
  forceMin: FORCE_MIN,
};

export interface ApiSpecs {
  asyncapi: Node;
  openapi: Node;
}

/**
 * Both specs, made from the code. The published spec leaves objects open, so
 * that a program written against it takes new fields in its stride; `strict`
 * closes them, so that a test can tell a field the types don't have.
 */
export function apiSpecs({ strict = false } = {}): ApiSpecs {
  const types = typeSchemas(strict);
  const used = new Set<string>();
  const specs = { asyncapi: fill(asyncApi(types), used), openapi: fill(openApi(types), used) };
  const unused = Object.keys(FACTS).filter(name => !used.has(name));
  if (unused.length) throw new Error(`No words use ${unused.join(', ')}: take them out of FACTS.`);
  return specs;
}

/** A spec as the file it is published as. */
export function specYaml(spec: Node): string {
  const header = '# Made from the code by `npm run build` (scripts/api/spec.ts). Edit that, not this.\n';
  return header + stringify(spec, { lineWidth: 0 });
}

// --------------------------------------------------------------- schemas ---

/** The schema of every type the API uses, by its name, from the types themselves. */
function typeSchemas(strict: boolean): Record<string, Node> {
  const generator = createGenerator({
    path: join(ROOT, 'shared', '{protocol,admission}.ts'),
    tsconfig: join(ROOT, 'tsconfig.json'),
    type: '*',
    expose: 'export',
    jsDoc: 'extended',
    skipTypeCheck: true,
    additionalProperties: !strict,
  });
  const types = generator.createSchema('*').definitions as Record<string, Node>;
  // Every number in the API is a whole one: counts, seats, indices, milliseconds. The tests'
  // games would find one that isn't.
  walk(types, node => {
    if (node.type === 'number') node.type = 'integer';
    if (Array.isArray(node.type)) node.type = node.type.map(t => (t === 'number' ? 'integer' : t));
  });
  // What the types can't say about themselves.
  Object.assign(types.GameId, { pattern: GAME_ID.source });
  Object.assign(types.Ticket, { pattern: TICKET.source });
  Object.assign(types.Secret, { pattern: SECRET.source });
  const meanings = Object.entries(ERROR_MEANINGS).map(([code, meaning]) => `- \`${code}\`: ${meaning}`);
  types.ErrorCode.description = `${types.ErrorCode.description}\n\n${meanings.join('\n')}`;
  return types;
}

/** Calls `visit` with every object in `value`, outermost first. */
function walk(value: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(value)) return value.forEach(item => walk(item, visit));
  if (!value || typeof value !== 'object') return;
  visit(value as Node);
  for (const child of Object.values(value)) walk(child, visit);
}

const typeName = (ref: string) => ref.replace(/^#\/definitions\//, '');

/**
 * The messages of a union type (ClientMessage, ServerMessage), each by the
 * value of its `key`. A message with more than one form (`pickup`) is one of
 * them.
 */
function messagesOf(types: Record<string, Node>, union: string, key: string): Record<string, Node> {
  const forms: Node[] = [];
  const add = (schema: Node): void => {
    const target = typeof schema.$ref === 'string' ? types[typeName(schema.$ref)] : schema;
    if (Array.isArray(target.anyOf)) return target.anyOf.forEach(add);
    forms.push(structuredClone(target));
  };
  add(types[union]);
  const byName: Record<string, Node[]> = {};
  for (const form of forms) {
    const name = (form.properties as Record<string, Node> | undefined)?.[key]?.const;
    if (typeof name !== 'string') throw new Error(`A form of ${union} has no ${key}: ${JSON.stringify(form)}`);
    (byName[name] ??= []).push(form);
  }
  return Object.fromEntries(
    Object.entries(byName).map(([name, list]) => [name, list.length === 1 ? list[0] : { oneOf: list }]),
  );
}

/**
 * The schemas of the types `document` refers to, and of those they refer to,
 * in the order they are first met.
 */
function typesUsed(document: Node, types: Record<string, Node>): Record<string, Node> {
  const used: Record<string, Node> = {};
  const queue = [document];
  while (queue.length) {
    walk(queue.shift(), node => {
      if (typeof node.$ref !== 'string' || !node.$ref.startsWith('#/definitions/')) return;
      const name = typeName(node.$ref);
      if (name in used) return;
      if (!types[name]) throw new Error(`No type ${name} in shared/protocol.ts or shared/admission.ts.`);
      used[name] = structuredClone(types[name]);
      queue.push(used[name]);
    });
  }
  return used;
}

/**
 * Points every reference at the spec's own schemas. AsyncAPI's schemas are
 * JSON Schema draft 7, where a reference stands alone, so there anything
 * beside one (its description) moves out, around it.
 */
function relink(document: Node, { alone }: { alone: boolean }): Node {
  walk(document, node => {
    if (typeof node.$ref !== 'string') return;
    node.$ref = node.$ref.replace(/^#\/definitions\//, '#/components/schemas/');
    if (!alone || Object.keys(node).length === 1) return;
    node.allOf = [{ $ref: node.$ref }];
    delete node.$ref;
  });
  return document;
}

/** Puts each fact in for its {{name}} in every string of `value`, noting the names in `used`. */
function fill<T>(value: T, used: Set<string>): T {
  if (typeof value === 'string') {
    return value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
      if (!(name in FACTS)) throw new Error(`No fact named {{${name}}}: add it to FACTS.`);
      used.add(name);
      return String(FACTS[name]);
    }) as T;
  }
  if (Array.isArray(value)) return value.map(item => fill(item, used)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, used)])) as T;
  }
  return value;
}

/** `node` without the keys that have no value. */
const defined = (node: Node): Node => Object.fromEntries(Object.entries(node).filter(([, v]) => v !== undefined));

function sameNames(made: string[], described: string[], what: string): void {
  const missing = made.filter(name => !described.includes(name));
  const extra = described.filter(name => !made.includes(name));
  if (missing.length || extra.length) {
    throw new Error(`The ${what} and their words differ: no words for ${missing}; words for no ${extra}.`);
  }
}

// ------------------------------------------------------------- WebSocket ---

function asyncApi(types: Record<string, Node>): Node {
  const sent = messagesOf(types, 'ClientMessage', 'action');
  const received = messagesOf(types, 'ServerMessage', 'type');
  sameNames(Object.keys(sent), Object.keys(CLIENT_MESSAGES), 'messages a client sends');
  sameNames(Object.keys(received), Object.keys(SERVER_MESSAGES), 'messages the server sends');

  const messages: Record<string, Node> = {};
  for (const [name, words] of Object.entries(CLIENT_MESSAGES)) {
    const { group, title, summary, description, examples } = words;
    messages[name] = defined({
      name,
      title,
      summary,
      description,
      tags: [{ name: group }],
      payload: sent[name],
      examples,
    });
  }
  for (const [name, words] of Object.entries(SERVER_MESSAGES)) {
    const { title, summary, description, examples } = words;
    const tags = [{ name: SERVER_GROUP.name }];
    messages[name] = defined({ name, title, summary, description, tags, payload: received[name], examples });
  }

  const channel = { $ref: '#/channels/game' };
  const inChannel = (name: string) => ({ $ref: `#/channels/game/messages/${name}` });
  const operations: Record<string, Node> = {};
  for (const [group, { operation, replies }] of Object.entries(CLIENT_GROUPS)) {
    const names = Object.keys(CLIENT_MESSAGES).filter(
      name => CLIENT_MESSAGES[name as keyof typeof CLIENT_MESSAGES].group === group,
    );
    operations[operation.id] = {
      action: 'receive',
      channel,
      title: operation.title,
      summary: operation.summary,
      tags: [{ name: group }],
      messages: names.map(inChannel),
      reply: { channel, messages: replies.map(inChannel) },
    };
  }
  for (const [name, { operation }] of Object.entries(SERVER_MESSAGES)) {
    operations[operation.id] = {
      action: 'send',
      channel,
      title: operation.title,
      summary: operation.summary,
      tags: [{ name: SERVER_GROUP.name }],
      messages: [inChannel(name)],
    };
  }

  const document: Node = {
    asyncapi: '3.1.0',
    info: {
      title: 'Hexagame API',
      version: String(PROTOCOL_VERSION),
      description: read('scripts/api/guide.md').replace(/^<!--[\s\S]*?-->\s*/, ''),
      license: LICENSE,
      externalDocs: { description: 'The source, with the rules in shared/game.ts', url: SOURCE },
      tags: [...Object.entries(CLIENT_GROUPS).map(([name, { description }]) => ({ name, description })), SERVER_GROUP],
    },
    defaultContentType: 'application/json',
    servers: {
      production: { host: SITE, protocol: 'wss', description: 'The game everyone plays.' },
      local: { host: DEV_HOST, protocol: 'ws', description: 'A server of your own, from `npm run dev`.' },
    },
    channels: {
      game: {
        address: '/ws',
        ...CHANNEL,
        bindings: {
          ws: {
            method: 'GET',
            query: { type: 'object', required: ['ticket'], properties: { ticket: { $ref: '#/definitions/Ticket' } } },
          },
        },
        messages: Object.fromEntries(
          Object.keys(messages).map(name => [name, { $ref: `#/components/messages/${name}` }]),
        ),
      },
    },
    operations,
    components: { messages },
  };
  (document.components as Node).schemas = typesUsed(document, types);
  return relink(document, { alone: true });
}

// ------------------------------------------------------------------ HTTP ---

function openApi(types: Record<string, Node>): Node {
  const document: Node = {
    openapi: '3.1.0',
    info: { ...HTTP_INFO, version: String(PROTOCOL_VERSION), license: LICENSE },
    servers: [
      { url: '/', description: 'This server' },
      { url: `https://${SITE}`, description: 'The game everyone plays' },
      { url: `http://${DEV_HOST}`, description: 'A server of your own, from `npm run dev`' },
    ],
    tags: HTTP_TAGS,
    externalDocs: { description: 'The source', url: SOURCE },
    paths: structuredClone(HTTP_PATHS),
    components: { responses: structuredClone(HTTP_RESPONSES) },
  };
  (document.components as Node).schemas = typesUsed(document, types);
  return relink(document, { alone: false });
}
