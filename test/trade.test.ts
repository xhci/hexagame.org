import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlayer, emptyHand, newGame, viewFor } from '../shared/game.ts';
import {
  offerNeedsYou,
  offerNews,
  offerShortfalls,
  offersMoved,
  tradeAmountLimit,
  tradeProblem,
  tradeShortfall,
} from '../web/src/trade.ts';

function fixture() {
  const s = newGame('trade');
  for (const name of ['A', 'B', 'C']) addPlayer(s, name, name);
  s.phase = 'play';
  s.rolled = [2, 3];
  s.discards = [0, 0, 0];
  s.players[0].hand.clay = 3;
  s.supply.clay -= 3;
  s.players[1].hand.timber = 2;
  s.supply.timber -= 2;
  s.players[2].hand.rock = 4;
  s.supply.rock -= 4;
  return s;
}

test('requests allow up to 19 per resource regardless of supply, opponents, or other requests', () => {
  const s = fixture();
  for (const turn of [0, 1, 2]) {
    s.turn = turn;
    const v = viewFor(s, 0);
    const give = { ...emptyHand(), clay: 1 };
    const want = emptyHand();
    assert.equal(tradeAmountLimit(v, 'give', 'clay', give, want), 3);
    for (const resource of ['timber', 'fiber', 'grain', 'rock'] as const) {
      assert.equal(tradeAmountLimit(v, 'want', resource, give, want), 19);
      want[resource] = 19;
    }
    assert.equal(tradeProblem(v, give, want), '');
    want.timber = 20;
    assert.match(tradeProblem(v, give, want), /0 and 19/);
  }
});

test('offers still require owned resources and different resource types', () => {
  const v = viewFor(fixture(), 0);
  const give = { ...emptyHand(), clay: 1 };
  const want = { ...emptyHand(), timber: 19 };
  assert.equal(tradeAmountLimit(v, 'want', 'clay', give, want), 0);
  assert.equal(tradeAmountLimit(v, 'give', 'timber', give, want), 0);
  // The form shows this one in red, and no other.
  assert.equal(tradeShortfall(v, give), false);
  give.clay = 4;
  assert.match(tradeProblem(v, give, want), /no longer/);
  assert.equal(tradeShortfall(v, give), true);
  give.clay = 1;
  want.clay = 1;
  assert.match(tradeProblem(v, give, want), /different/);
  assert.equal(tradeShortfall(v, give), false);
});

test('UI blocks trading outside the Action Phase and during unresolved effects', async () => {
  const { tradingOpen } = await import('../web/src/trade.ts');
  const s = fixture();
  const blocked = [
    { phase: 'lobby' as const },
    { phase: 'setup' as const },
    { phase: 'over' as const },
    { rolled: null },
    { mustRaid: true },
    { discards: [0, 1, 0] },
    { freePaths: 1 },
  ];
  for (const change of blocked) {
    const v = { ...viewFor(s, 0), ...change };
    assert.equal(tradingOpen(v), false);
    assert.match(tradeProblem(v, { ...emptyHand(), clay: 1 }, { ...emptyHand(), timber: 1 }), /Action Phase/);
    assert.equal(tradeShortfall(v, { ...emptyHand(), clay: 9 }), false, 'the closed form’s note stays grey');
  }
  assert.equal(tradingOpen(viewFor(s, 0)), true);
  assert.equal(tradingOpen(viewFor(s, 1)), true, 'non-active players may offer trades to the active player');
});

test('supply selections normalize at state transitions without mutating the saved draft', async () => {
  const { normalizeSupplyTrade } = await import('../web/src/trade.ts');
  const state = fixture();
  state.corners = [
    { x: 0, y: 0, tiles: [], owner: 0, town: false },
    { x: 1, y: 0, tiles: [], owner: null, town: false },
  ];
  state.posts = [{ corners: [0, 1], resource: 'timber' }];
  const draft = Object.freeze({ give: 'clay' as const, get: 'timber' as const });
  const view = viewFor(state, 0);
  const selected = normalizeSupplyTrade(view, 2, draft);
  assert.equal(selected.give, 'timber');
  assert.notEqual(selected.get, selected.give);
  assert.ok(view.supply[selected.get] > 0);
  assert.deepEqual(draft, { give: 'clay', get: 'timber' });
  assert.deepEqual(normalizeSupplyTrade(view, 2, selected), selected);
  assert.deepEqual(normalizeSupplyTrade(view, 3, draft), draft, 'unused rates preserve their draft');
});

test('the page is told which offers wait for its player, what is new, and when buttons move', () => {
  const s = fixture();
  s.turn = 0;
  const views = () => [0, 1, 2].map(i => structuredClone(viewFor(s, i)));
  const none = views();
  s.offers = [{ id: 1, from: 0, give: { clay: 1 }, want: { rock: 1 }, expiresAt: 1 }];
  const posted = views();
  assert.deepEqual(
    posted.map(v => offerNeedsYou(v, v.offers[0])),
    [false, true, true],
  );
  assert.deepEqual(
    posted.map((v, i) => offerNews(none[i], v)),
    [true, true, true],
  );
  assert.deepEqual(
    posted.map((v, i) => offersMoved(none[i], v)),
    [true, true, true],
  );
  s.offers[0].accepted = [2];
  const accepted = views();
  assert.deepEqual(
    accepted.map(v => offerNeedsYou(v, v.offers[0])),
    [true, true, false],
  );
  assert.deepEqual(
    accepted.map((v, i) => offerNews(posted[i], v)),
    [true, false, false],
    'only its maker is shown an acceptance',
  );
  assert.deepEqual(
    accepted.map((v, i) => offersMoved(posted[i], v)),
    [false, false, true],
    'only the answering player’s buttons change',
  );
  assert.equal(offersMoved(accepted[0], accepted[0]), false);
  // An offer to the active player waits for them alone.
  s.offers = [{ id: 2, from: 1, give: { timber: 1 }, want: { clay: 1 }, expiresAt: 1 }];
  assert.deepEqual(
    views().map(v => offerNeedsYou(v, v.offers[0])),
    [true, false, false],
  );
  assert.deepEqual(
    views().map(v => offerNews(none[v.you], v)),
    [true, true, false],
  );
});

test('an offer’s red notes say who lacks the cards it needs, and move its buttons', () => {
  const s = fixture();
  s.turn = 0;
  const view = (i: number) => structuredClone(viewFor(s, i));
  const notes = () =>
    [0, 1, 2].map(i => {
      const v = view(i);
      return offerShortfalls(v, v.offers[0]);
    });
  const lack = 'You don’t have the cards this asks for.';
  const gone = 'You no longer have all you offered.';
  // A's offer: B holds no rock, and says nothing more once it has rejected.
  s.offers = [{ id: 1, from: 0, give: { clay: 1 }, want: { rock: 1 }, expiresAt: 1 }];
  assert.deepEqual(notes(), [[], [lack], []]);
  s.offers[0].rejected = [1];
  assert.deepEqual(notes(), [[], [], []]);
  // C accepts, then loses its rock; A spends its clay, before anyone accepts too.
  s.offers[0].accepted = [2];
  s.players[2].hand.rock = 0;
  assert.deepEqual(notes(), [['C no longer has the cards you asked for.'], [], [lack]]);
  delete s.offers[0].accepted;
  s.players[0].hand.clay = 0;
  assert.deepEqual(notes(), [[gone], [], [lack]]);
  // B's offer to A, the active player, once B no longer holds the timber. C can't accept
  // it either way.
  s.players[0].hand.clay = 3;
  s.offers = [{ id: 2, from: 1, give: { timber: 1 }, want: { clay: 1 }, expiresAt: 1 }];
  assert.deepEqual(notes(), [[], [], []]);
  const before = view(0);
  s.players[1].hand.timber = 0;
  assert.deepEqual(notes(), [['B no longer has the cards offered.'], [gone], []]);
  // The note pushes the buttons below it down, so they wait as when an offer comes or goes.
  assert.equal(offersMoved(before, view(0)), true);
  const short = view(0);
  s.players[1].hand.grain = 0;
  assert.equal(offersMoved(short, view(0)), false, 'a hand that changes no note moves nothing');
});
