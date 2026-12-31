// The server's limits (backend/limits.ts): what follows from the number of
// WebSockets allowed, what a server starts with when nothing is set, and
// that every limit can be set from the environment. The checks start a
// process of their own with the limit variables they name and no others, so
// an override in the environment the tests run in changes nothing.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_MAX_CONNECTIONS, limitsFor } from '../backend/limits.ts';

const source = readFileSync(join(import.meta.dirname, '..', 'backend', 'limits.ts'), 'utf8');

/** Each limit the server reads from its environment, and the name it is exported under. */
const SETTINGS = [...source.matchAll(/^export const ([A-Z_]+) =\s+envLimit\(\s*'([A-Z_]+)'/gm)].map(match => ({
  exported: match[1],
  variable: match[2],
}));

/** The limits a server process starts with, given only these limit variables in its environment. */
function startedWith(variables: Record<string, string>): Record<string, number> {
  const names = SETTINGS.map(setting => setting.variable);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !names.includes(name)));
  const script = `import * as limits from ${JSON.stringify(new URL('../backend/limits.ts', import.meta.url).href)};
    const settings = ${JSON.stringify(SETTINGS)};
    console.log(JSON.stringify(Object.fromEntries(settings.map((s) => [s.variable, limits[s.exported]]))));`;
  const output = execFileSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', script], {
    env: { ...env, ...variables },
    encoding: 'utf8',
  });
  return JSON.parse(output);
}

/** Only these of a started server's limits. */
function levels(started: Record<string, number>): Record<string, number> {
  const names = ['MAX_CONNECTIONS', 'CREATE_LIMIT', 'CREATE_RESUME', 'JOIN_LIMIT', 'JOIN_RESUME', 'MAX_CACHED_LAYOUTS'];
  return Object.fromEntries(names.map(name => [name, started[name]]));
}

test('the default socket limit gives the levels a server has when nothing is set', () => {
  assert.equal(DEFAULT_MAX_CONNECTIONS, 3600);
  assert.deepEqual(limitsFor(3600), {
    joinLimit: 3300,
    joinResume: 3200,
    createLimit: 2800,
    createResume: 2700,
    cachedLayouts: 2000,
  });
});

test('with more sockets every level keeps its proportion', () => {
  assert.deepEqual(limitsFor(8000), {
    joinLimit: 7300,
    joinResume: 7100,
    createLimit: 6200,
    createResume: 6000,
    cachedLayouts: 4000,
  });
  assert.deepEqual(limitsFor(10_000), {
    joinLimit: 9100,
    joinResume: 8900,
    createLimit: 7700,
    createResume: 7500,
    cachedLayouts: 5000,
  });
  assert.deepEqual(limitsFor(20_000), {
    joinLimit: 18300,
    joinResume: 17800,
    createLimit: 15500,
    createResume: 15000,
    cachedLayouts: 10000,
  });
});

test('whatever the socket limit, the limits that follow it are ones the server accepts', () => {
  for (const sockets of [
    3, 4, 10, 240, 999, 1000, 1001, 2600, 3599, 3600, 4800, 6200, 8000, 10_000, 12_000, 20_000, 100_000,
  ]) {
    const { joinLimit, joinResume, createLimit, createResume, cachedLayouts } = limitsFor(sockets);
    const at = `at ${sockets} sockets`;
    // What backend/limits.ts and LoadGate (backend/connections.ts) require at startup.
    assert.ok(createLimit <= joinLimit && joinLimit <= sockets, `the levels are in order ${at}`);
    assert.ok(joinResume < joinLimit && createResume < createLimit, `each gate resumes below where it pauses ${at}`);
    for (const value of [joinResume, createResume, cachedLayouts]) {
      assert.ok(Number.isInteger(value) && value >= 1, `a positive whole number ${at}`);
    }
    assert.ok(cachedLayouts >= sockets / 2, `a layout for every two sockets ${at}`);
  }
});

test('a server started with nothing set has the default limits; one given only MAX_CONNECTIONS has the rest follow', () => {
  assert.deepEqual(levels(startedWith({})), {
    MAX_CONNECTIONS: 3600,
    CREATE_LIMIT: 2800,
    CREATE_RESUME: 2700,
    JOIN_LIMIT: 3300,
    JOIN_RESUME: 3200,
    MAX_CACHED_LAYOUTS: 2000,
  });
  assert.deepEqual(levels(startedWith({ MAX_CONNECTIONS: '8000' })), {
    MAX_CONNECTIONS: 8000,
    CREATE_LIMIT: 6200,
    CREATE_RESUME: 6000,
    JOIN_LIMIT: 7300,
    JOIN_RESUME: 7100,
    MAX_CACHED_LAYOUTS: 4000,
  });
  // A level set by hand stays, and its resume level follows it, not the socket limit.
  assert.deepEqual(levels(startedWith({ MAX_CONNECTIONS: '8000', JOIN_LIMIT: '7000', CREATE_RESUME: '5000' })), {
    MAX_CONNECTIONS: 8000,
    CREATE_LIMIT: 6200,
    CREATE_RESUME: 5000,
    JOIN_LIMIT: 7000,
    JOIN_RESUME: 6800,
    MAX_CACHED_LAYOUTS: 4000,
  });
  // A server small enough to fill by hand.
  assert.deepEqual(levels(startedWith({ MAX_CONNECTIONS: '4' })), {
    MAX_CONNECTIONS: 4,
    CREATE_LIMIT: 3,
    CREATE_RESUME: 2,
    JOIN_LIMIT: 3,
    JOIN_RESUME: 2,
    MAX_CACHED_LAYOUTS: 2000,
  });
});

test('a server started with nothing set has every other default the file says it has', () => {
  const started = startedWith({});
  assert.deepEqual(Object.fromEntries(Object.entries(started).filter(([name]) => !(name in levels(started)))), {
    JOIN_TIMEOUT_MS: 30_000,
    TURN_AWAY_TIMEOUT_MS: 5000,
    MAX_UNADMITTED_PER_ADDRESS: 10,
    MAX_UNADMITTED: 200,
    MAX_MESSAGE_BYTES: 16_384,
    MAX_BUFFERED_BYTES: 65_536,
    LISTEN_BACKLOG: 4096,
    MAX_CONNECTIONS_PER_ADDRESS: 50,
    MAX_TICKETS_PER_ADDRESS: 20,
    MAX_RATE_LIMITED_ADDRESSES: 10_000,
    QUEUE_REQUESTS_PER_SECOND: 10,
    QUEUE_REQUEST_BURST: 100,
    TICKETS_PER_MINUTE: 20,
    TICKET_BURST: 50,
    MESSAGES_PER_SECOND: 10,
    MESSAGE_BURST: 40,
    CREATES_PER_MINUTE: 10,
    CREATE_BURST_PER_ADDRESS: 30,
    CREATES_PER_DAY: 200,
    LINE_MAX_LENGTH: 10_000,
    RESERVATION_MS: 20_000,
    STALE_TICKET_MS: 180_000,
    MAX_REQUEST_BODY_BYTES: 1024,
    DATABASE_BUSY_TIMEOUT_MS: 5000,
    MIN_FREE_DISK_MB: 500,
  });
});

test("the line's rates follow the per-address limits unless they are set themselves", () => {
  const raised = startedWith({ MAX_TICKETS_PER_ADDRESS: '200', MAX_CONNECTIONS_PER_ADDRESS: '500' });
  assert.deepEqual(
    [raised.QUEUE_REQUESTS_PER_SECOND, raised.QUEUE_REQUEST_BURST, raised.TICKETS_PER_MINUTE, raised.TICKET_BURST],
    [100, 1000, 200, 500],
  );
  assert.equal(startedWith({ MAX_TICKETS_PER_ADDRESS: '200', TICKETS_PER_MINUTE: '7' }).TICKETS_PER_MINUTE, 7);
});

test("every limit is read from the environment, under a name the file's list gives", () => {
  // Every number the file exports is a setting: none is fixed in the code.
  const exported = [...source.matchAll(/^export const ([A-Z_]+) = /gm)].map(match => match[1]);
  assert.deepEqual(
    exported.filter(name => name !== 'DEFAULT_MAX_CONNECTIONS'),
    SETTINGS.map(setting => setting.exported),
  );
  // Each is given a value of its own, with the levels in the order the server requires.
  const given: Record<string, string> = Object.fromEntries(
    SETTINGS.map((setting, index) => [setting.variable, String(101 + index)]),
  );
  Object.assign(given, {
    MAX_CONNECTIONS: '9000',
    JOIN_LIMIT: '8000',
    JOIN_RESUME: '7000',
    CREATE_LIMIT: '6000',
    CREATE_RESUME: '5000',
  });
  assert.deepEqual(
    startedWith(given),
    Object.fromEntries(Object.entries(given).map(([name, value]) => [name, Number(value)])),
  );
  const listed = [...source.matchAll(/^\/\/ {3}([A-Z_]+) /gm)].map(match => match[1]);
  assert.deepEqual([...listed].sort(), SETTINGS.map(setting => setting.variable).sort());
});

test('a limit that is not a positive whole number stops the server', () => {
  for (const value of ['0', '-1', '1.5', 'many']) {
    assert.throws(() => startedWith({ MESSAGE_BURST: value }), /MESSAGE_BURST must be a positive whole number/, value);
  }
  assert.throws(() => startedWith({ MAX_CONNECTIONS: '100', JOIN_LIMIT: '200' }), /Limits must satisfy/);
});

test('the server lets more connections wait to be accepted than Node does by itself', () => {
  // Node's own queue is 511, which a restarted process's returning players overflowed.
  const { LISTEN_BACKLOG } = startedWith({});
  assert.ok(LISTEN_BACKLOG > 511);
  // The limit is only worth anything if the server listens with it.
  const server = readFileSync(join(import.meta.dirname, '..', 'backend', 'server.ts'), 'utf8');
  assert.match(server, /^http\.listen\(\{\s*port: PORT,\s*host: HOST,\s*backlog: LISTEN_BACKLOG,?\s*\},/m);
  assert.equal([...server.matchAll(/\.listen\(/g)].length, 1, 'the server listens in one place');
});
