import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newGame, addPlayer, viewFor } from '../shared/game.ts';
import { resourceWarning } from '../web/src/resource-events.ts';

function fixture() {
  const s = newGame('events');
  for (const name of ['A', 'B', 'C']) addPlayer(s, name, name);
  s.phase = 'play';
  s.turn = 0;
  s.players[1].hand.timber = 3;
  return s;
}

test('seizure warns the affected player with exact losses, but not observers or on reconnect', () => {
  const s = fixture();
  const before = viewFor(structuredClone(s), 1);
  const observer = viewFor(structuredClone(s), 2);
  s.players[1].hand.timber = 0;
  s.players[0].progressCards.push({ kind: 'seizure', bought: 0, revealed: true });
  const next = viewFor(s, 1);
  assert.equal(resourceWarning(before, next), 'A played Resource Seizure. You lost 3 timber.');
  assert.equal(resourceWarning(observer, viewFor(s, 2)), null);
  assert.equal(resourceWarning(null, next), null);
  assert.equal(resourceWarning(next, next), null);
});

test('Raider theft tells the victim and the thief, not observers; unrelated losses say nothing', () => {
  const s = fixture();
  s.mustRaid = true;
  s.raider = 0;
  const before = viewFor(structuredClone(s), 1);
  const thief = viewFor(structuredClone(s), 0);
  const observer = viewFor(structuredClone(s), 2);
  s.players[1].hand.timber = 2;
  s.players[0].hand.timber = 1;
  s.mustRaid = false;
  s.raider = 1;
  assert.equal(resourceWarning(before, viewFor(s, 1)), 'A moved the Raider and stole 1 timber from you.');
  assert.equal(resourceWarning(thief, viewFor(s, 0)), 'You stole 1 timber from B.');
  assert.equal(resourceWarning(observer, viewFor(s, 2)), null);
  s.mustRaid = true;
  s.raider = 0;
  assert.equal(resourceWarning(before, viewFor(s, 1)), null);
});

test('a game that a restart took back to its lobby, or started again with other players, warns of nothing', () => {
  const s = fixture();
  s.mustRaid = true;
  s.raider = 0;
  s.turn = 2;
  const victim = viewFor(structuredClone(s), 1);
  // The server comes back with the lobby as it was saved, before C joined.
  const lobby = newGame('events');
  for (const name of ['A', 'B']) addPlayer(lobby, name, name);
  assert.equal(resourceWarning(victim, viewFor(lobby, 1)), null);
  // With everyone in it again, the cards B held in the lost game were not stolen.
  addPlayer(lobby, 'C', 'C');
  assert.equal(resourceWarning(victim, viewFor(lobby, 1)), null);

  // The page was away while that lobby filled with four players and started.
  s.turn = 0;
  const thief = viewFor(structuredClone(s), 0);
  const again = newGame('events');
  for (const name of ['A', 'B', 'D', 'E']) addPlayer(again, name, name);
  again.phase = 'play';
  again.turn = 0;
  again.raider = 1;
  again.players[1].hand.timber = 3;
  assert.equal(resourceWarning(thief, viewFor(again, 0)), null);
});
