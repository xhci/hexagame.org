import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlayer, emptyHand, newGame, viewFor } from '../shared/game.ts';
import {
  mostWanted,
  offerNeedsYou,
  offerNews,
  offerShortfalls,
  offersMoved,
  tradeAmountLimit,
  tradeListLock,
  tradeNumberProblem,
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

test('requests stop at the fullest hand an offer could be paid from', () => {
  const s = fixture();
  const give = { ...emptyHand(), clay: 1 };
  const most = (turn: number, player: number) => {
    s.turn = turn;
    return mostWanted(viewFor(s, player));
  };
  // A's offer goes to B and C on A's own turn, and on another's turn to that player alone.
  assert.deepEqual([most(0, 0), most(1, 0), most(2, 0)], [4, 2, 4]);
  assert.deepEqual([most(0, 1), most(1, 1), most(2, 1)], [3, 4, 4]);
  // The limit is the same for every resource, since which cards a hand holds is hidden.
  const v = viewFor(s, 0);
  assert.equal(tradeAmountLimit(v, 'give', 'clay', give, emptyHand()), 3);
  for (const resource of ['timber', 'fiber', 'grain', 'rock'] as const) {
    assert.equal(tradeAmountLimit(v, 'want', resource, give, emptyHand()), 4);
  }
  // A player's own hand is no part of it, however full.
  s.players[0].hand.clay = 12;
  assert.deepEqual([most(0, 0), most(1, 0), most(2, 0)], [4, 2, 4]);
  // No hand has more of one resource than the game has.
  s.players[2].hand = { ...emptyHand(), rock: 19, grain: 3 };
  assert.equal(most(0, 0), 19);
});

test('an offer that asks for more than any hand holds can’t be posted, and says so in red', () => {
  const s = fixture();
  s.turn = 0;
  const give = { ...emptyHand(), clay: 1 };
  const want = { ...emptyHand(), timber: 2, rock: 4 };
  const problem = () => tradeProblem(viewFor(s, 0), give, want);
  const red = () => tradeShortfall(viewFor(s, 0), give, want);
  assert.deepEqual([problem(), red()], ['', false]);
  // C spends a card after A picked 4: the number stays in the form, and the offer waits.
  s.players[2].hand.rock = 3;
  assert.equal(tradeAmountLimit(viewFor(s, 0), 'want', 'rock', give, want), 3);
  assert.match(problem(), /that many cards/);
  assert.equal(red(), true);
  want.rock = 3;
  assert.deepEqual([problem(), red()], ['', false]);
  s.players[2].hand.rock = 4;
  assert.equal(problem(), '', 'a hand that grows takes nothing away');
  // With no cards in any other hand there is nothing to ask for. Only a number picked earlier is in red.
  s.players[1].hand.timber = 0;
  s.players[2].hand.rock = 0;
  assert.equal(tradeAmountLimit(viewFor(s, 0), 'want', 'rock', give, want), 0);
  assert.match(problem(), /has any cards/);
  assert.equal(red(), true);
  assert.match(tradeProblem(viewFor(s, 0), give, emptyHand()), /has any cards/);
  assert.equal(tradeShortfall(viewFor(s, 0), give, emptyHand()), false);
  // On B's turn its hand alone counts, for A and for C.
  s.turn = 1;
  s.players[2].hand.rock = 4;
  assert.match(problem(), /has any cards/);
  s.players[1].hand.timber = 2;
  assert.match(problem(), /that many cards/);
  want.rock = 0;
  assert.deepEqual([problem(), red()], ['', false]);
});

test('a list with nothing to choose is locked and says why, but never one that shows a number', () => {
  const s = fixture();
  s.players[0].hand.grain = 1;
  const v = viewFor(s, 0);
  const give = { ...emptyHand(), clay: 2 };
  const want = { ...emptyHand(), timber: 1, grain: 1 };
  const kinds = ['clay', 'timber', 'fiber', 'grain', 'rock'] as const;
  const locks = (side: 'give' | 'want', given = give, wanted = want) =>
    kinds.map(r => tradeListLock(v, side, r, given, wanted));
  // What is given can't be asked for too.
  assert.deepEqual(locks('want'), ['You’re giving clay.', '', '', '', '']);
  // What is asked for can't be given too, nor what the player has none of: said first, since it holds either way.
  assert.deepEqual(locks('give'), [
    '',
    'You have no timber.',
    'You have no fiber.',
    'You’re asking for grain.',
    'You have no rock.',
  ]);
  // With the form empty, only the lists of what the player has none of.
  assert.deepEqual(locks('give', emptyHand(), emptyHand()).map(Boolean), [false, true, true, false, true]);
  assert.deepEqual(locks('want', emptyHand(), emptyHand()), ['', '', '', '', '']);
  // The cards offered are gone: the list still opens, to take its number out.
  const spent = viewFor({ ...s, players: s.players.map((p, i) => (i ? p : { ...p, hand: emptyHand() })) }, 0);
  assert.equal(tradeAmountLimit(spent, 'give', 'clay', give, want), 0);
  assert.equal(tradeListLock(spent, 'give', 'clay', give, want), '');
  assert.equal(tradeListLock(spent, 'give', 'fiber', give, want), 'You have no fiber.');
  // Nobody having cards to ask for is said under the form; the lists that ask stay open.
  s.players[1].hand.timber = 0;
  s.players[2].hand.rock = 0;
  assert.equal(tradeAmountLimit(viewFor(s, 0), 'want', 'rock', give, emptyHand()), 0);
  assert.equal(tradeListLock(viewFor(s, 0), 'want', 'rock', give, emptyHand()), '');
});

test('a number that can’t be had any more says why, and no other does', () => {
  const s = fixture();
  s.turn = 0;
  const give = { ...emptyHand(), clay: 3 };
  const want = { ...emptyHand(), timber: 2, rock: 4 };
  const why = (side: 'give' | 'want', resource: 'clay' | 'timber' | 'rock') =>
    tradeNumberProblem(viewFor(s, 0), side, resource, give, want);
  assert.deepEqual([why('give', 'clay'), why('want', 'timber'), why('want', 'rock')], ['', '', '']);
  // A spends a clay, then the rest.
  s.players[0].hand.clay = 2;
  assert.equal(why('give', 'clay'), 'You have only 2 clay.');
  s.players[0].hand.clay = 0;
  assert.equal(why('give', 'clay'), 'You have no clay.');
  // C spends a card: no hand holds the 4 asked of rock, and one still holds the 2 asked of timber.
  s.players[2].hand.rock = 3;
  assert.deepEqual(
    [why('want', 'timber'), why('want', 'rock')],
    ['', 'No one you can trade with has that many cards.'],
  );
  s.players[1].hand.timber = 0;
  s.players[2].hand.rock = 0;
  assert.equal(why('want', 'timber'), 'No one you can trade with has any cards.');
  // A list that shows 0 has nothing to say of its number.
  assert.equal(tradeNumberProblem(viewFor(s, 0), 'want', 'grain', give, want), '');
  assert.equal(tradeNumberProblem(viewFor(s, 0), 'give', 'grain', give, want), '');
});

test('a player with no cards is told so, not asked to pick what to give', () => {
  const s = fixture();
  s.turn = 0;
  s.players[0].hand = emptyHand();
  const v = viewFor(s, 0);
  const want = { ...emptyHand(), rock: 1 };
  assert.equal(tradeProblem(v, emptyHand(), emptyHand()), 'You have no cards to give.');
  assert.equal(tradeProblem(v, emptyHand(), want), 'You have no cards to give.');
  assert.equal(tradeShortfall(v, emptyHand(), want), false, 'in grey: nothing in the form is missing');
  // A number left in the form from before the cards went is still the first thing to put right.
  assert.match(tradeProblem(v, { ...emptyHand(), clay: 1 }, want), /no longer/);
  // With a card to give, the form asks for both sides as before.
  s.players[0].hand.clay = 1;
  assert.match(tradeProblem(viewFor(s, 0), emptyHand(), emptyHand()), /Pick what/);
});

test('offers still require owned resources and different resource types', () => {
  const v = viewFor(fixture(), 0);
  const give = { ...emptyHand(), clay: 1 };
  const want = { ...emptyHand(), timber: 1 };
  assert.equal(tradeAmountLimit(v, 'want', 'clay', give, want), 0);
  assert.equal(tradeAmountLimit(v, 'give', 'timber', give, want), 0);
  // The form shows this one in red, and no other.
  assert.equal(tradeShortfall(v, give, want), false);
  give.clay = 4;
  assert.match(tradeProblem(v, give, want), /no longer/);
  assert.equal(tradeShortfall(v, give, want), true);
  give.clay = 1;
  want.clay = 1;
  assert.match(tradeProblem(v, give, want), /different/);
  assert.equal(tradeShortfall(v, give, want), false);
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
    assert.equal(
      tradeShortfall(v, { ...emptyHand(), clay: 9 }, { ...emptyHand(), timber: 9 }),
      false,
      'the closed form’s note stays grey',
    );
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
