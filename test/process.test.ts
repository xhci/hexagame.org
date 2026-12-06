// Which process a game or a ticket belongs to, and what follows from a
// process's number.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  databasePathFor,
  elsewhere,
  isTicket,
  markOf,
  MAX_PROCESSES,
  ONE_PROCESS,
  portFor,
  PROCESS_MARKS,
  processOfGame,
  readProcesses,
  takesNewGames,
} from '../backend/process.ts';
import { AdmissionQueue } from '../backend/queue.ts';

test('with nothing set there is one process, number 0', () => {
  assert.deepEqual(readProcesses({}), ONE_PROCESS);
  assert.deepEqual(readProcesses({ PROCESS: '', PROCESSES: '' }), { own: 0, count: 1 });
  assert.equal(markOf(ONE_PROCESS), 'a');
});

test('a process knows its number, and how many there are', () => {
  assert.deepEqual(readProcesses({ PROCESS: '2', PROCESSES: '7' }), { own: 2, count: 7 });
  assert.deepEqual(
    readProcesses({ PROCESS: '3' }),
    { own: 3, count: 4 },
    'at least itself and those numbered below it',
  );
  assert.deepEqual(readProcesses({ PROCESSES: '4' }), { own: 0, count: 4 });
  assert.equal(markOf({ own: 2, count: 7 }), 'c');
  assert.equal(MAX_PROCESSES, 31);
  assert.equal(markOf(readProcesses({ PROCESS: '30', PROCESSES: '31' })), '9');
});

test('a process knows whether it is emptying, and an emptying one takes no new games', () => {
  // As the game's unit gets them from what was worked out for the machine: three take new games,
  // and process 4 is emptying.
  const emptying = readProcesses({ PROCESS: '4', PROCESSES: '5', ACTIVE_PROCESSES: '3' });
  assert.deepEqual(emptying, { own: 4, count: 5, active: 3 });
  assert.equal(takesNewGames(emptying), false);
  assert.equal(takesNewGames(readProcesses({ PROCESS: '2', PROCESSES: '5', ACTIVE_PROCESSES: '3' })), true);
  // Nothing said, as on a machine whose limits weren't worked out, or in development:
  // every process takes them.
  assert.equal(takesNewGames(readProcesses({ PROCESS: '4', PROCESSES: '5' })), true);
  assert.equal(takesNewGames(ONE_PROCESS), true);
  // More than there are is all of them, as when PROCESSES was set lower by hand.
  assert.deepEqual(readProcesses({ PROCESSES: '2', ACTIVE_PROCESSES: '3' }), { own: 0, count: 2, active: 2 });
  for (const ACTIVE_PROCESSES of ['0', 'two', '1.5', '32']) {
    assert.throws(() => readProcesses({ ACTIVE_PROCESSES }), /ACTIVE_PROCESSES/, ACTIVE_PROCESSES);
  }
});

test('a number that makes no sense stops the server from starting', () => {
  for (const env of [
    { PROCESS: '-1' },
    { PROCESS: '1.5' },
    { PROCESS: 'two' },
    { PROCESS: '31' },
    { PROCESSES: '0' },
    { PROCESSES: '32' },
    { PROCESS: '4', PROCESSES: '4' },
    { PROCESS: '5', PROCESSES: '2' },
  ]) {
    assert.throws(() => readProcesses(env), /PROCESS/, JSON.stringify(env));
  }
});

test('a game ID says which process made it', () => {
  assert.equal(processOfGame('ak7m2p9xwtz'), 0);
  assert.equal(processOfGame('bk7m2p9xwtz'), 1);
  assert.equal(processOfGame('9k7m2p9xwtz'), 30);
  // Ten characters and no mark: from before IDs had one, when there was one process.
  assert.equal(processOfGame('k7m2p9xwtz'), 0);
  assert.equal(processOfGame('bbbbbbbbbb'), 0, 'its first character is not a mark');
  // Not an ID this server writes: no process made it.
  for (const junk of [
    '',
    'game',
    'Ak7m2p9xwtz',
    'ak7m2p9xwt1',
    'ak7m2p9xwtl',
    'ak7m2p9xwtzz',
    'ak7m2p9xwt ',
    'a/7m2p9xwtz',
  ]) {
    assert.equal(processOfGame(junk), null, JSON.stringify(junk));
  }
  for (const mark of PROCESS_MARKS) assert.equal(processOfGame(mark + 'k7m2p9xwtz'), PROCESS_MARKS.indexOf(mark));
});

test('a game is elsewhere only if another process of this machine could hold it', () => {
  const second = { own: 1, count: 3 };
  assert.equal(elsewhere(second, 'bk7m2p9xwtz'), false, 'its own');
  assert.equal(elsewhere(second, 'ak7m2p9xwtz'), true);
  assert.equal(elsewhere(second, 'ck7m2p9xwtz'), true);
  assert.equal(elsewhere(second, 'k7m2p9xwtz'), true, "an unmarked game is the first process's");
  assert.equal(elsewhere(second, 'dk7m2p9xwtz'), false, 'there is no fourth process: nobody has it');
  assert.equal(elsewhere(second, 'game'), false, 'nobody made it');
  // One process has every game there is.
  for (const id of ['ak7m2p9xwtz', 'bk7m2p9xwtz', 'k7m2p9xwtz', 'game', '']) {
    assert.equal(elsewhere(ONE_PROCESS, id), false, id);
  }
});

test('a ticket is a mark and 32 hex digits, and the line gives them out with its own', () => {
  assert.equal(isTicket('a' + '0123456789abcdef'.repeat(2)), true);
  assert.equal(isTicket('9' + 'f'.repeat(32)), true);
  for (const not of [
    'f'.repeat(32),
    'a' + 'f'.repeat(31),
    'a' + 'f'.repeat(33),
    'A' + 'f'.repeat(32),
    'a' + 'F'.repeat(32),
    'l' + 'f'.repeat(32),
    '',
  ]) {
    assert.equal(isTicket(not), false, not);
  }

  const line = (mark?: string) =>
    new AdmissionQueue({
      limit: () => 10,
      connections: () => 0,
      connectionsFrom: () => 0,
      maxPerAddress: 50,
      mark,
    });
  const taken = (queue: AdmissionQueue) => (queue.enter('create', '192.0.2.1') as { ticket: string }).ticket;
  assert.match(taken(line()), /^a[0-9a-f]{32}$/);
  const third = line('c');
  const ticket = taken(third);
  assert.match(ticket, /^c[0-9a-f]{32}$/);
  assert.equal(isTicket(ticket), true);
  assert.equal(third.redeem(ticket), 'create', 'and takes them back');
  assert.equal(line('a').redeem(ticket), null, "another process's line does not know it");
});

test('a process listens on its own port and keeps its own database file', () => {
  const at = (own: number) => ({ own, count: 8 });
  assert.equal(portFor(8787, at(0)), 8787);
  assert.equal(portFor(8787, at(3)), 8790);
  // The first process keeps the file a machine had when it ran one, so nothing is moved.
  assert.equal(databasePathFor('/var/lib/tilemonger/tilemonger.db', at(0)), '/var/lib/tilemonger/tilemonger.db');
  assert.equal(databasePathFor('/var/lib/tilemonger/tilemonger.db', at(3)), '/var/lib/tilemonger/tilemonger-3.db');
  assert.equal(databasePathFor('data/games', at(2)), 'data/games-2');
  assert.equal(
    databasePathFor('/srv/v1.2/games', at(2)),
    '/srv/v1.2/games-2',
    "a dot in a folder's name is not an extension",
  );
  assert.equal(databasePathFor('.games', at(2)), '.games-2');
  assert.equal(databasePathFor(':memory:', at(2)), ':memory:');
});
