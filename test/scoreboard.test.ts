// What the list of players counts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlayer, applyAction, cornerOpen, newGame, setupPlayer, viewFor, type GameState } from '../shared/game.ts';
import { hiddenPoints, pointSources } from '../web/src/scoreboard.ts';

function inPlay(): GameState {
  const s = newGame('scoreboard');
  for (const name of ['A', 'B', 'C']) addPlayer(s, name, name);
  applyAction(s, 0, { action: 'start' }, () => 0.5);
  while (s.phase === 'setup') {
    const p = setupPlayer(s);
    const corner = s.corners.findIndex((_, i) => cornerOpen(s, i));
    applyAction(s, p, { action: 'place', corner }, () => 0.5);
    applyAction(
      s,
      p,
      { action: 'link', link: s.links.findIndex(l => l.owner === null && (l.a === corner || l.b === corner)) },
      () => 0.5,
    );
    applyAction(s, p, { action: 'end' }, () => 0.5);
  }
  return s;
}

test('unplayed Achievement Cards count as hidden Points for their owner only', () => {
  const s = inPlay();
  s.players[0].progressCards.push(
    { kind: 'achievement', bought: 0, revealed: false },
    { kind: 'achievement', bought: 0, revealed: false },
    { kind: 'achievement', bought: 0, revealed: true },
    { kind: 'cavalry', bought: 0, revealed: false },
  );
  assert.equal(hiddenPoints(viewFor(s, 0)), 2);
  for (const other of [1, 2]) {
    const v = viewFor(s, other);
    assert.equal(hiddenPoints(v), 0);
    // What everyone is shown for the owner leaves the hidden cards out.
    assert.equal(v.players[0].points, 3);
  }
  assert.equal(viewFor(s, 0).players[0].points, 3);
});

test("the sources of a player's Points add up to their Points", () => {
  const s = inPlay();
  s.corners.find(c => c.owner === 1)!.town = true;
  s.pathwayHolder = 1;
  s.forceHolder = 2;
  s.players[2].progressCards.push(
    { kind: 'achievement', bought: 0, revealed: true },
    { kind: 'achievement', bought: 0, revealed: false },
  );
  const v = viewFor(s, 0);
  assert.deepEqual(pointSources(v, 0), { outposts: 2, towns: 0, pathway: 0, force: 0, achievements: 0 });
  assert.deepEqual(pointSources(v, 1), { outposts: 1, towns: 2, pathway: 2, force: 0, achievements: 0 });
  assert.deepEqual(pointSources(v, 2), { outposts: 2, towns: 0, pathway: 0, force: 2, achievements: 1 });
  v.players.forEach((p, i) =>
    assert.equal(
      Object.values(pointSources(v, i)).reduce((a, b) => a + b, 0),
      p.points,
    ),
  );
});
