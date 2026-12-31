import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdmissionQueue, type QueueOptions } from '../backend/queue.ts';
import type { LineStatus } from '../shared/admission.ts';

/**
 * A queue with a hand-set clock, connection count and limits
 * (create 2, join 3, return 4 to start).
 */
function line(overrides: Partial<QueueOptions> = {}) {
  const world = { now: 0, connections: 0, from: new Map<string, number>(), limits: { create: 2, join: 3, return: 4 } };
  const queue = new AdmissionQueue({
    limit: kind => world.limits[kind],
    connections: () => world.connections,
    connectionsFrom: address => world.from.get(address) ?? 0,
    maxPerAddress: 10,
    reservationMs: 20_000,
    staleMs: 90_000,
    now: () => world.now,
    ...overrides,
  });
  /** Moves the clock past the settle interval so the next call sees the latest state. */
  const tick = (ms = 600) => (world.now += ms);
  return { queue, world, tick };
}

function ticket(status: LineStatus | string): string {
  assert.equal(typeof status, 'object', `expected a ticket, got ${String(status)}`);
  return (status as LineStatus).ticket;
}

const position = (status: LineStatus | null) => (status && 'position' in status ? status.position : null);

const go = (status: LineStatus | null) => !!status && 'go' in status;

test('with room, a ticket is let in at once', () => {
  const { queue } = line();
  const status = queue.enter('create', 'a');
  assert.ok(go(status as LineStatus));
});

test('tickets wait in order and are let in one by one as room frees', () => {
  const { queue, world, tick } = line();
  world.connections = 2; // at the create limit
  const first = ticket(queue.enter('create', 'a'));
  const second = ticket(queue.enter('create', 'b'));
  const third = ticket(queue.enter('create', 'c'));
  assert.equal(position(queue.check(first)), 1);
  assert.equal(position(queue.check(second)), 2);
  assert.equal(position(queue.check(third)), 3);

  world.connections = 1; // one slot frees
  tick();
  assert.ok(go(queue.check(first)), 'the front of the line goes first');
  assert.equal(position(queue.check(second)), 1, 'everyone else moves up');
  assert.equal(position(queue.check(third)), 2);

  // The reservation holds the slot: nobody else is let in until it's spent.
  tick();
  assert.equal(position(queue.check(second)), 1);
  assert.equal(queue.redeem(first), 'create');
  assert.equal(queue.redeem(first), null, 'a ticket is spent only once');
  world.connections = 2; // the first connected
  tick();
  assert.equal(position(queue.check(second)), 1);
});

test('players returning to a seat go ahead of invitees, who go ahead of new games', () => {
  const { queue, world, tick } = line();
  world.connections = 4; // completely full
  const create = ticket(queue.enter('create', 'a'));
  const join = ticket(queue.enter('join', 'b'));
  const back = ticket(queue.enter('return', 'c'));
  tick();
  assert.equal(position(queue.check(back)), 1);
  assert.equal(position(queue.check(join)), 2);
  assert.equal(position(queue.check(create)), 3);

  world.connections = 3; // room only for a return
  tick();
  assert.ok(go(queue.check(back)));
  assert.equal(position(queue.check(join)), 1);
  queue.redeem(back);
  world.connections = 2; // room for a join, not a create
  tick();
  assert.ok(go(queue.check(join)));
  assert.equal(position(queue.check(create)), 1);
});

test('someone not in line waits behind those who are', () => {
  const { queue, world } = line();
  assert.equal(queue.hasPriority('create'), true);
  world.connections = 2;
  queue.enter('create', 'a');
  assert.equal(queue.hasPriority('create'), false);
  assert.equal(queue.hasPriority('join'), true, 'a create in line does not hold up joins');
  assert.equal(queue.hasPriority('return'), true);
  world.connections = 4;
  queue.enter('return', 'b');
  assert.equal(queue.hasPriority('join'), false, 'a return in line holds up everything');
});

test('a ticket nobody asks about is dropped, and so is a reservation nobody uses', () => {
  const { queue, world, tick } = line();
  world.connections = 2;
  const quiet = ticket(queue.enter('create', 'a'));
  const asking = ticket(queue.enter('create', 'b'));
  for (let i = 0; i < 4; i++) {
    tick(30_000);
    assert.notEqual(queue.check(asking), null);
  }
  assert.equal(queue.check(quiet), null, 'dropped after 90 s without a check');
  assert.equal(position(queue.check(asking)), 1, 'and those behind move up');

  world.connections = 1;
  tick();
  assert.ok(go(queue.check(asking)));
  tick(21_000);
  assert.equal(queue.check(asking), null, 'the reservation lapsed');
  assert.ok(go(queue.enter('create', 'z') as LineStatus), 'and no longer holds a slot');
});

test('room is held for a ticket let in until its holder hears, if it asks when it was told to', () => {
  const { queue, world, tick } = line();
  world.connections = 2;
  const slow = ticket(queue.enter('create', 'a')); // told to check again in 15 s
  const other = ticket(queue.enter('create', 'b'));
  world.connections = 1;
  tick();
  // Someone else's check lets the slow ticket in.
  assert.equal(position(queue.check(other)), 1);
  tick(10_000);
  assert.equal(position(queue.check(other)), 1, 'the slot stays held meanwhile');
  tick(4_400); // 15 s after it last asked
  const told = queue.check(slow);
  assert.ok(told && 'go' in told);
  assert.equal(told.reservedForMs, 20_000, 'the 20 seconds to connect start now');
  tick(21_000);
  assert.equal(queue.check(slow), null, 'and run out if it never connects');
  assert.ok(go(queue.check(other)), 'so the next in line gets the slot');
});

test('a ticket let in that misses its check loses the room but keeps its place', () => {
  const { queue, world, tick } = line();
  world.connections = 2;
  const late = ticket(queue.enter('create', 'a')); // told to check again in 15 s
  const next = ticket(queue.enter('create', 'b'));
  world.connections = 1;
  tick();
  assert.equal(position(queue.check(next)), 1, 'the first is let in, holding the slot');
  tick(34_000); // 34.6 s: its check was due at 15 s, and 20 s of grace are not quite up
  assert.equal(position(queue.check(next)), 1, 'still held');
  tick(1_000);
  assert.ok(go(queue.check(next)), 'the room goes to the next in line 35 s after it last asked, not 90');
  assert.equal(queue.redeem(next), 'create');
  world.connections = 2; // it connected

  // A background tab: it asks at last, a minute after it was told 15 seconds.
  tick(25_000);
  assert.equal(position(queue.check(late)), 1, 'it is still at the front, not dropped');
  world.connections = 0;
  tick();
  assert.ok(go(queue.check(late)), 'and is let in as soon as there is room');
});

for (const resumeEarly of [false, true]) {
  test(`staggered missed checks keep ticket order when the older ticket ${resumeEarly ? 'has resumed checking' : 'is still standing aside'}`, () => {
    const { queue, world, tick } = line();
    world.connections = 2;
    // Taken at the same clock time: ordering must not depend on timestamps.
    const older = ticket(queue.enter('create', 'a'));
    const newer = ticket(queue.enter('create', 'b'));
    const waiting = ticket(queue.enter('create', 'c'));
    tick(10_000);
    queue.check(newer); // Its next check is due later than the older ticket's.
    world.connections = 0;
    tick(1_000);
    assert.equal(position(queue.check(waiting)), 1, 'both tickets ahead are let in');

    world.connections = 2; // Returning players fill the room for new games.
    tick(25_000); // 36 s: only the older ticket has missed its check.
    if (resumeEarly) assert.equal(position(queue.check(older)), 1);
    tick(10_000); // 46 s: the newer ticket now misses its check too.
    assert.equal(position(queue.check(newer)), 2, 'a later expiry must not jump the older ticket');
    assert.equal(position(queue.check(older)), 1);
    assert.equal(position(queue.check(waiting)), 3, 'both keep their place ahead of the waiting ticket');

    world.connections = 1;
    tick();
    assert.ok(go(queue.check(older)), 'the older ticket gets the next free slot');
    assert.equal(position(queue.check(newer)), 1);
    assert.equal(queue.redeem(older), 'create');
    world.connections = 2;
    tick();
    assert.equal(position(queue.check(newer)), 1, 'the newer ticket still waits while full');
    world.connections = 1;
    tick();
    assert.ok(go(queue.check(newer)), 'the newer ticket gets the following slot');
    assert.equal(position(queue.check(waiting)), 1);
  });
}

test('a ticket standing aside holds nobody up, and is let in at once if it asks while there is room', () => {
  const { queue, world, tick } = line();
  world.connections = 2;
  const late = ticket(queue.enter('create', 'a'));
  world.connections = 1;
  tick();
  tick(36_000);
  assert.ok(queue.hasPriority('create'), 'someone not in line may use the room');
  assert.equal(queue.length(), 1, 'though the ticket is still in line');
  assert.ok(go(queue.check(late)), 'asking again lets it straight in, so the room was free');
});

test('a player waiting to return who misses a check stops holding anyone up', () => {
  const { queue, world, tick } = line();
  world.connections = 4; // full
  const back = ticket(queue.enter('return', 'a', 'game:seat'));
  assert.equal(queue.hasPriority('join'), false, 'a waiting return holds up others');
  world.connections = 3;
  tick();
  tick(36_000);
  assert.equal(queue.hasPriority('join'), true, 'missed its check: it holds nobody up');
  assert.ok(go(queue.check(back)), 'but it gets in when it asks');
});

test('a ticket let in but never checked again is dropped once stale', () => {
  const { queue, world, tick } = line();
  world.connections = 2;
  const gone = ticket(queue.enter('create', 'a'));
  world.connections = 1;
  tick();
  tick(91_000);
  assert.ok(go(queue.enter('create', 'z') as LineStatus), 'stale: the slot is free again');
  assert.equal(queue.check(gone), null);
});

test('asking whether a ticket has been let in spends nothing and keeps nothing alive', () => {
  const { queue, world, tick } = line();
  const first = ticket(queue.enter('create', 'a'));
  assert.equal(queue.admitted(first), true);
  assert.equal(queue.admitted(first), true, 'asking twice is still yes');
  assert.equal(queue.admitted('nope'), false);
  assert.equal(queue.admitted(''), false);

  world.connections = 2; // at the create limit
  const waiting = ticket(queue.enter('create', 'b'));
  assert.equal(queue.admitted(waiting), false, 'still in line');
  world.connections = 0;
  tick();
  assert.equal(queue.admitted(waiting), true, 'let in, though its holder has not heard');

  assert.equal(queue.redeem(first), 'create');
  assert.equal(queue.admitted(first), false, 'spent');

  // Only the holder's own checks keep a ticket: without one it goes stale.
  for (let waited = 0; waited < 90_000; waited += 600) {
    tick();
    queue.admitted(waiting);
  }
  tick();
  assert.equal(queue.admitted(waiting), false);
  assert.equal(queue.check(waiting), null);
});

test('leaving gives up the place', () => {
  const { queue, world, tick } = line();
  world.connections = 2;
  const first = ticket(queue.enter('create', 'a'));
  const second = ticket(queue.enter('create', 'b'));
  queue.leave(first);
  tick();
  assert.equal(queue.check(first), null);
  assert.equal(position(queue.check(second)), 1);
});

test('one address can hold only so many tickets and connections, and the line has a length limit', () => {
  const { queue, world } = line({ maxPerAddress: 3, maxLength: 4 });
  world.connections = 4;
  world.from.set('a', 1);
  ticket(queue.enter('create', 'a'));
  ticket(queue.enter('create', 'a'));
  assert.equal(queue.enter('create', 'a'), 'too-many-from-address');
  ticket(queue.enter('join', 'b'));
  ticket(queue.enter('join', 'c'));
  assert.equal(queue.enter('join', 'd'), 'line-full');
});

test('while a kind is paused, the line lets it in only below the resume level', () => {
  const { queue, world, tick } = line();
  world.limits.create = 1; // paused: the server passes the resume level
  world.connections = 1; // between the resume level and the create limit
  const waiting = ticket(queue.enter('create', 'a'));
  assert.equal(position(queue.check(waiting)), 1, 'not let straight past the pause');
  world.connections = 0;
  tick();
  assert.ok(go(queue.check(waiting)), 'let in once below the resume level');
});

test('a less urgent kind never goes ahead of a more urgent one still waiting', () => {
  const { queue, world, tick } = line();
  world.connections = 3;
  world.limits.join = 2; // joins paused, resume level below the create limit
  world.limits.create = 4;
  const join = ticket(queue.enter('join', 'a'));
  const create = queue.enter('create', 'b');
  assert.equal(position(create as LineStatus), 2, 'the create waits behind the join');
  tick();
  assert.equal(position(queue.check(ticket(create))), 2);
  assert.equal(position(queue.check(join)), 1);
});

test('one seat holds one ticket to return, however often it asks', () => {
  const { queue, world } = line();
  world.connections = 4;
  const first = ticket(queue.enter('return', 'a', 'game:token'));
  assert.equal(ticket(queue.enter('return', 'a', 'game:token')), first);
  assert.equal(queue.ticketsFrom('a'), 1);
  queue.leave(first);
  assert.notEqual(ticket(queue.enter('return', 'a', 'game:token')), first, 'a new ticket once the old one is gone');
});

test('tickets count toward their address', () => {
  const { queue, world } = line();
  world.connections = 4;
  const t = ticket(queue.enter('create', 'a'));
  queue.enter('join', 'a');
  assert.equal(queue.ticketsFrom('a'), 2);
  queue.leave(t);
  assert.equal(queue.ticketsFrom('a'), 1);
  assert.equal(queue.ticketsFrom('b'), 0);
});

test('by default a ticket outlasts a background tab’s two-minute check, but not three minutes of silence', () => {
  // No staleMs given: this checks the default the browser's checks rely on.
  const clock = { now: 0 };
  const queue = new AdmissionQueue({
    limit: () => 0,
    connections: () => 0,
    connectionsFrom: () => 0,
    maxPerAddress: 10,
    now: () => clock.now,
  });
  const asked = ticket(queue.enter('create', 'a'));
  const silent = ticket(queue.enter('create', 'b'));
  clock.now = 120_000;
  assert.equal(position(queue.check(asked)), 1, 'two minutes without a check is not too long');
  clock.now = 180_001;
  assert.equal(queue.check(silent), null, 'three minutes without a check is');
  assert.equal(position(queue.check(asked)), 1, 'a check resets the clock');
});

const checkAgain = (status: LineStatus | null) => (status && 'checkAgainMs' in status ? status.checkAgainMs : null);

test('a slow line tells the first ten places to check often and the rest once a minute', () => {
  const { queue, world } = line();
  world.connections = 2; // full: nobody is let in
  const tickets = Array.from({ length: 12 }, () => ticket(queue.enter('create', `a${Math.random()}`)));
  assert.equal(checkAgain(queue.check(tickets[9])), 15_000, 'tenth place');
  assert.equal(checkAgain(queue.check(tickets[10])), 60_000, 'eleventh place');
});

test('a fast line tells everyone it could reach within a minute and a half to check often', () => {
  // Long enough that tickets nobody asks about in this test aren't dropped.
  const { queue, world, tick } = line({ maxPerAddress: 1_000, staleMs: 600_000 });
  world.limits.create = 1_000;
  world.connections = 1_000;
  const tickets = Array.from({ length: 200 }, () => ticket(queue.enter('create', 'a')));
  // Forty let in over the last minute: anyone within sixty places could be reached
  // before a once-a-minute check.
  for (let i = 0; i < 40; i++) {
    world.connections--; // a game ends
    tick(1_000);
    queue.check(tickets[199]); // someone asks, and the line moves
    assert.ok(queue.redeem(tickets[i]), `ticket ${i} let in`);
    world.connections++; // and connects
  }
  tick();
  // Forty let in; the first of those still waiting is now position 1.
  assert.equal(position(queue.check(tickets[40])), 1);
  assert.equal(checkAgain(queue.check(tickets[40 + 59])), 15_000, 'sixtieth place');
  assert.equal(checkAgain(queue.check(tickets[40 + 60])), 60_000, 'sixty-first place');
  // A minute with nobody let in: back to the first ten only.
  tick(61_000);
  assert.equal(checkAgain(queue.check(tickets[40 + 10])), 60_000, 'eleventh place once the line stops');
});

test('tickets let in without waiting don’t count toward how fast the line moves', () => {
  const { queue, world, tick } = line({ maxPerAddress: 1_000 });
  world.limits.create = 100;
  for (let i = 0; i < 100; i++) assert.ok(go(queue.enter('create', 'a') as LineStatus), `ticket ${i} let in at once`);
  // Full now: a line forms, but nobody in it has moved.
  const tickets = Array.from({ length: 12 }, () => ticket(queue.enter('create', 'a')));
  tick();
  assert.equal(checkAgain(queue.check(tickets[10])), 60_000, 'eleventh place');
});

test('a paused kind checks once a minute beyond the first ten, however fast those ahead move', () => {
  const { queue, world, tick } = line({ maxPerAddress: 1_000, staleMs: 600_000 });
  world.limits = { return: 1_000, join: 1_000, create: 900 }; // creating paused below the connections in use
  world.connections = 1_000;
  const returns = Array.from({ length: 40 }, () => ticket(queue.enter('return', 'a')));
  const creates = Array.from({ length: 20 }, () => ticket(queue.enter('create', 'a')));
  for (let i = 0; i < 30; i++) {
    world.connections--;
    tick(1_000);
    queue.check(creates[19]);
    assert.ok(queue.redeem(returns[i]), `return ${i} let in`);
    world.connections++;
  }
  tick();
  // Thirty let in over the last minute: forty-five places within reach.
  assert.equal(checkAgain(queue.check(returns[39])), 15_000, 'a waiting return');
  assert.equal(position(queue.check(creates[0])), 11);
  assert.equal(checkAgain(queue.check(creates[0])), 60_000, 'a create, while creating is paused');
  world.limits.create = 1_000; // creating resumes
  tick();
  assert.equal(checkAgain(queue.check(creates[0])), 15_000, 'a create, once creating resumes');
});

test('one address gets only so many tickets, however few connections it has', () => {
  const { queue, world, tick } = line({ maxPerAddress: 10, maxTicketsPerAddress: 3 });
  world.limits = { create: 100, join: 100, return: 100 };
  const held = [queue.enter('create', 'a'), queue.enter('join', 'a'), queue.enter('create', 'a')].map(ticket);
  assert.equal(queue.enter('create', 'a'), 'too-many-from-address', 'let in or waiting, a fourth is refused');
  assert.ok(go(queue.enter('create', 'b') as LineStatus), 'another address is not affected');

  // Spending or giving up a ticket makes room for another.
  assert.equal(queue.redeem(held[0]), 'create');
  queue.leave(held[1]);
  ticket(queue.enter('create', 'a'));
  ticket(queue.enter('create', 'a'));
  assert.equal(queue.enter('create', 'a'), 'too-many-from-address');

  // So does a reservation that runs out.
  tick(20_001);
  ticket(queue.enter('create', 'a'));
});

test('the ticket limit never lets an address past its limit on connections and tickets together', () => {
  const { queue, world } = line({ maxPerAddress: 10, maxTicketsPerAddress: 3 });
  world.from.set('a', 9);
  ticket(queue.enter('create', 'a'));
  assert.equal(queue.enter('create', 'a'), 'too-many-from-address');
});
