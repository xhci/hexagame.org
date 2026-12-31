// Bots: the seats they take in the lobby, the moves backend/bot.ts chooses for them,
// and the service that plays those moves on its own clock.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botMove, botsToAsk, fallbackMove } from '../backend/bot.ts';
import { seededDice } from '../backend/dice.ts';
import { BOT_MOVE_MS, BOT_PATIENCE_MS, GameService } from '../backend/service.ts';
import { SqliteStore } from '../backend/sqlite-store.ts';
import {
  type Action,
  type CardKind,
  type GameState,
  type GameView,
  type NumberLayout,
  GameError,
  MAX_PLAYERS,
  OFFER_TTL_MS,
  RESOURCES,
  WIN_POINTS,
  addPlayer,
  applyAction,
  awaitsAnswer,
  cloneGame,
  emptyHand,
  expireOffers,
  newGame,
  points,
  seatProblem,
  tradingOpen,
  viewFor,
} from '../shared/game.ts';
import { applyPatch } from '../shared/patch.ts';
import { accepts, discardChoice, nextStep, raid, setupCorner, setupLink } from './browser/player.ts';

// ------------------------------------------------------------ the lobby ---

test('a lobby of one or two people can fill its seats with bots, and a person who comes later takes a bot’s seat', () => {
  const rng = seededDice(1);
  const s = newGame('g');
  addPlayer(s, 'Ada', 'a');
  applyAction(s, 0, { action: 'addBot' }, rng);
  const { name, bot, token, color, colorChosen, conn } = s.players[1];
  assert.deepEqual(
    { name, bot, token, color, colorChosen, conn },
    { name: 'Bot Ada', bot: true, token: '', color: 1, colorChosen: false, conn: null },
  );
  assert.equal(s.log.at(-1), 'Ada added Bot Ada.');

  addPlayer(s, 'Bo', 'b');
  applyAction(s, 2, { action: 'addBot' }, rng);
  assert.deepEqual(
    s.players.map(p => p.name),
    ['Ada', 'Bot Ada', 'Bo', 'Bot Bea'],
  );
  assert.throws(() => applyAction(s, 0, { action: 'addBot' }, rng), /full/);

  // Full, but a bot's seat is a person's for the taking: the last bot's, where it is.
  assert.equal(seatProblem(s), null);
  assert.equal(addPlayer(s, 'Cy', 'c'), 3);
  assert.deepEqual(
    { ...s.players[3], hand: undefined },
    {
      color: 3,
      colorChosen: false,
      name: 'Cy',
      token: 'c',
      conn: null,
      hand: undefined,
      progressCards: [],
      cavalry: 0,
    },
  );
  assert.equal(s.log.at(-1), 'Cy joined in place of Bot Bea.');

  // Three people need no bot, but the one they have stays until someone takes it out.
  applyAction(s, 0, { action: 'removeBot', player: 1 }, rng);
  assert.deepEqual(
    s.players.map(p => p.name),
    ['Ada', 'Bo', 'Cy'],
  );
  assert.equal(s.log.at(-1), 'Ada removed Bot Ada.');
  assert.throws(() => applyAction(s, 0, { action: 'addBot' }, rng), /fewer than 3 people/);
  addPlayer(s, 'Dee', 'd');
  assert.equal(seatProblem(s), 'This game is full.');
});

test('only a bot can be removed, and only in the lobby; bots are added only there', () => {
  const rng = seededDice(2);
  const s = newGame('g');
  addPlayer(s, 'Ada', 'a');
  addPlayer(s, 'Bo', 'b');
  applyAction(s, 1, { action: 'addBot' }, rng);
  for (const player of [0, 1, 3, -1, 1.5, 'x' as unknown as number]) {
    assert.throws(
      () => applyAction(s, 0, { action: 'removeBot', player }, rng),
      /Choose a bot to remove/,
      String(player),
    );
  }
  applyAction(s, 0, { action: 'start' }, rng);
  assert.throws(() => applyAction(s, 0, { action: 'removeBot', player: 2 }, rng), /before the game starts/);
  assert.throws(() => applyAction(s, 0, { action: 'addBot' }, rng), /before the game starts/);
});

test('a Remove names its bot, so one sent as another Remove moves the seats takes that bot or none', () => {
  const rng = seededDice(2);
  const s = newGame('g');
  addPlayer(s, 'Bo', 'b');
  addPlayer(s, 'Ada', 'a');
  applyAction(s, 0, { action: 'addBot' }, rng);
  applyAction(s, 0, { action: 'addBot' }, rng);
  const names = () => s.players.map(p => p.name);
  assert.deepEqual(names(), ['Bo', 'Ada', 'Bot Ada', 'Bot Bea']);
  // Bo and Ada both remove Bot Ada, in seat 2. Bo's is read first, and Bot Bea moves up into that seat.
  applyAction(s, 0, { action: 'removeBot', player: 2, name: 'Bot Ada' }, rng);
  assert.throws(
    () => applyAction(s, 1, { action: 'removeBot', player: 2, name: 'Bot Ada' }, rng),
    /That bot has already left the game/,
  );
  assert.deepEqual(names(), ['Bo', 'Ada', 'Bot Bea'], 'Ada’s takes no other bot in its place');

  // Bo adds a bot again before Ada's Remove is read. It doesn't get the name
  // Bot Ada had, so the Remove still takes none.
  applyAction(s, 0, { action: 'addBot' }, rng);
  assert.deepEqual(names(), ['Bo', 'Ada', 'Bot Bea', 'Bot Cy']);
  assert.throws(
    () => applyAction(s, 1, { action: 'removeBot', player: 2, name: 'Bot Ada' }, rng),
    /That bot has already left the game/,
  );
  assert.deepEqual(names(), ['Bo', 'Ada', 'Bot Bea', 'Bot Cy']);

  // Ada removes Bot Cy, in seat 3. Before it is read, Bo removes the bot ahead of it.
  applyAction(s, 0, { action: 'removeBot', player: 2, name: 'Bot Bea' }, rng);
  applyAction(s, 1, { action: 'removeBot', player: 3, name: 'Bot Cy' }, rng);
  assert.deepEqual(names(), ['Bo', 'Ada']);
  assert.equal(s.log.at(-1), 'Ada removed Bot Cy.');

  // A person whose name a bot could have is not one.
  const t = newGame('t');
  addPlayer(t, 'Bot Ada', 'a');
  addPlayer(t, 'Bo', 'b');
  applyAction(t, 0, { action: 'addBot' }, rng);
  assert.throws(
    () => applyAction(t, 1, { action: 'removeBot', player: 0, name: 'Bot Ada' }, rng),
    /That bot has already left the game/,
  );
  assert.equal(t.players.length, 3);
});

test('a bot takes a name no bot in the game has had, numbered once the names run out', () => {
  const rng = seededDice(2);
  const s = newGame('g');
  addPlayer(s, 'Ada', 'a');
  addPlayer(s, 'Bot Cy', 'c');
  const seen = new Set<string>();
  for (let i = 0; i < 8; i++) {
    applyAction(s, 0, { action: 'addBot' }, rng);
    const { name } = s.players[2];
    assert.ok(!seen.has(name), name);
    seen.add(name);
    applyAction(s, 0, { action: 'removeBot', player: 2, name }, rng);
  }
  assert.deepEqual(
    [...seen],
    ['Bot Ada', 'Bot Bea', 'Bot Dot', 'Bot Eli', 'Bot Fay', 'Bot Gus', 'Bot Ada 2', 'Bot Bea 2'],
    'none is a person’s name',
  );
});

test('a bot takes the first name and color free, gives its color up to a person who chooses it, and shows as a bot', () => {
  const rng = seededDice(3);
  const s = newGame('g');
  addPlayer(s, 'Bot Ada', 'a');
  applyAction(s, 0, { action: 'color', color: 1 }, rng);
  applyAction(s, 0, { action: 'addBot' }, rng);
  assert.deepEqual([s.players[1].name, s.players[1].color], ['Bot Bea', 0]);
  addPlayer(s, 'Bo', 'b');
  applyAction(s, 2, { action: 'color', color: 0 }, rng);
  assert.equal(s.players[1].color, 2, 'the bot moved to the lowest free color');
  const seen = viewFor(s, 0).players[1];
  assert.deepEqual([seen.bot, seen.connected, seen.rejoin], [true, false, null]);
  assert.equal(viewFor(s, 0).players[0].bot, false);
});

// ---------------------------------------------------- the bot's choices ---

/** A started game with these seats: a bot, or a player of the browser test. */
function table(seed: number, kinds: ('bot' | 'person')[], numbers: NumberLayout = 'standard') {
  const rng = seededDice(seed);
  const game = newGame('g');
  game.numbers = numbers;
  kinds.forEach((kind, i) => {
    addPlayer(game, `P${i}`, `t${i}`);
    game.players[i].bot = kind === 'bot' || undefined;
  });
  applyAction(game, 0, { action: 'start' }, rng, 0);
  return { game, rng };
}

/** What a player of the browser test does next, as a move: the yardstick for the bots. */
function personMove(v: GameView, offered: boolean): Action | null {
  const me = v.you;
  if (v.phase === 'setup') {
    if (v.active !== me) return null;
    if (v.setupCorner === null) return { action: 'place', corner: setupCorner(v) };
    return typeof v.setupLink === 'number' ? { action: 'end' } : { action: 'link', link: setupLink(v) };
  }
  if (v.phase !== 'play') return null;
  if (v.discards[me]) return { action: 'discard', resources: discardChoice(v) };
  const answer = tradingOpen(v) ? v.offers.find(o => awaitsAnswer(v, o, me)) : undefined;
  if (answer) return { action: accepts(v, answer) ? 'accept' : 'reject', offer: answer.id };
  if (v.active !== me) return null;
  if (v.mustRaid) {
    if (v.discards.some(Boolean)) return null;
    const { tile, victim } = raid(v);
    return victim === undefined ? { action: 'raider', tile } : { action: 'raider', tile, victim };
  }
  if (!v.rolled) return { action: 'roll' };
  const own = v.offers.find(o => o.from === me);
  if (own) {
    if (own.accepted?.length) return { action: 'trade', offer: own.id, player: own.accepted[0] };
    // Waits for the answers, as a person would, until they are all in or time runs out.
    return null;
  }
  const step = nextStep(v, !offered);
  switch (step.do) {
    case 'end':
      return { action: 'end' };
    case 'path':
      return { action: 'link', link: step.link };
    case 'outpost':
      return { action: 'build', corner: step.corner };
    case 'upgrade':
      return { action: 'upgrade', corner: step.corner };
    case 'supply':
      return { action: 'supply', give: step.give, get: step.get };
    case 'buyCard':
      return { action: 'buyProgress' };
    case 'offer':
      return { action: 'offer', give: { [step.give]: 1 }, want: { [step.want]: 1 } };
    case 'playCard': {
      const [a, b] = step.resources;
      return {
        action: 'playCard',
        card: step.card,
        ...(step.kind === 'seizure' ? { resource: step.resource } : {}),
        ...(step.kind === 'discovery' ? { resources: a === b ? { [a]: 2 } : { [a]: 1, [b]: 1 } } : {}),
      };
    }
  }
}

interface Played {
  game: GameState;
  moves: Map<string, number>;
  cards: Set<CardKind>;
  turns: number;
}

/**
 * Plays a game to the end with the rules alone, a second of the game's
 * clock for each move: the bots that may move are asked first, as the
 * service asks them, then the people. A bot's move the rules refuse fails
 * the test, and so does a fallback move they would refuse.
 */
function playOut(seed: number, kinds: ('bot' | 'person')[], numbers: NumberLayout = 'standard'): Played {
  const { game, rng } = table(seed, kinds, numbers);
  const offeredOn = new Map<number, number>();
  const moves = new Map<string, number>();
  const cards = new Set<CardKind>();
  let ms = 0;
  for (let step = 0; game.phase !== 'over'; step++) {
    assert.ok(step < 20_000, `seed ${seed}: the game doesn't end`);
    ms += 1000;
    if (expireOffers(game, ms)) continue;
    let moved = false;
    const people = kinds.map((_, i) => i).filter(i => kinds[i] === 'person');
    for (const player of [...botsToAsk(game), ...people]) {
      const view = viewFor(game, player);
      const action =
        kinds[player] === 'bot' ? botMove(view, ms) : personMove(view, offeredOn.get(player) === game.turnNumber);
      if (!action) continue;
      if (kinds[player] === 'bot') {
        // Where the game waits on the bot, it has a move the rules take whatever happens.
        // An offer to a person on their turn waits on nobody, and may come to nothing.
        const fallback = fallbackMove(view);
        assert.ok(
          fallback || (action.action === 'offer' && game.turn !== player),
          `seed ${seed}: no fallback for ${JSON.stringify(action)}`,
        );
        if (fallback) {
          assert.doesNotThrow(
            () => applyAction(cloneGame(game), player, fallback, seededDice(0), ms),
            `seed ${seed}: fallback ${JSON.stringify(fallback)}`,
          );
        }
        if (action.action === 'playCard') cards.add(game.players[player].progressCards[action.card].kind);
        moves.set(action.action, (moves.get(action.action) ?? 0) + 1);
      }
      if (action.action === 'offer') offeredOn.set(player, game.turnNumber);
      try {
        applyAction(game, player, action, rng, ms);
      } catch (error) {
        if (error instanceof GameError) {
          const move = `${JSON.stringify(action)} from ${kinds[player]} ${player}`;
          assert.fail(`seed ${seed}: the rules refused ${move}: ${error.message}`);
        }
        throw error;
      }
      moved = true;
      break;
    }
    // Only an offer waiting for its time to run out may leave nobody with a move.
    assert.ok(
      moved || game.offers.some(o => o.expiresAt !== undefined),
      `seed ${seed}: nobody has a move, turn ${game.turnNumber}`,
    );
  }
  return { game, moves, cards, turns: game.turnNumber };
}

test('bots alone play whole games by the rules, using every kind of move a player has', () => {
  const moves = new Map<string, number>();
  const cards = new Set<CardKind>();
  const turns: number[] = [];
  for (const numbers of ['standard', 'random'] as const) {
    for (let seed = 1; seed <= 8; seed++) {
      const played = playOut(seed, seed % 3 ? ['bot', 'bot', 'bot', 'bot'] : ['bot', 'bot', 'bot'], numbers);
      assert.ok(points(played.game, played.game.winner!, true) >= WIN_POINTS);
      turns.push(played.turns);
      for (const [action, n] of played.moves) moves.set(action, (moves.get(action) ?? 0) + n);
      for (const card of played.cards) cards.add(card);
    }
  }
  // Every move a person can make in a game but picking a piece back up, which a bot never needs,
  // and taking an offer back: bots ask only those likely to take an offer, who answer it at once,
  // so it is rare among bots alone. A test below has a bot take back an offer nobody answers.
  for (const action of [
    'place',
    'link',
    'end',
    'roll',
    'discard',
    'raider',
    'build',
    'upgrade',
    'buyProgress',
    'playCard',
    'supply',
    'offer',
    'accept',
    'reject',
    'trade',
  ]) {
    assert.ok(moves.get(action), `no bot made a ${action} move`);
  }
  assert.deepEqual([...cards].sort(), ['cavalry', 'discovery', 'freePaths', 'seizure']);
  turns.sort((a, b) => a - b);
  // Games of people take 60 to 80 turns; bots that dawdled would take far more.
  assert.ok(turns[turns.length >> 1] < 100, `median ${turns[turns.length >> 1]} turns`);
});

test('a bot wins more than its share of games against three players of the browser test', () => {
  let wins = 0;
  const games = 32;
  for (let seed = 1; seed <= games; seed++) {
    const kinds = Array.from({ length: 4 }, (_, i) => (i === seed % 4 ? 'bot' : 'person') as 'bot' | 'person');
    const { game } = playOut(seed, kinds);
    if (kinds[game.winner!] === 'bot') wins++;
  }
  // Its share is a quarter. They trade among themselves, taking any offer they
  // can pay for, and it still wins about two games in five: 14 of these.
  assert.ok(wins > games / 4, `the bot won ${wins} of ${games}`);
});

/** A game in play where it is player 0's turn after the roll, player 1 a bot holding `hand`. */
function trading(hand: Partial<Record<(typeof RESOURCES)[number], number>>) {
  const { game } = playOutSetup(5);
  game.turn = 0;
  game.rolled = [2, 3];
  give(game, 1, hand);
  return game;
}

/** A game with setup played by bots, then in play. */
function playOutSetup(seed: number) {
  const { game, rng } = table(seed, ['person', 'bot', 'bot']);
  for (const p of game.players) p.bot = true;
  while (game.phase === 'setup') {
    const [bot] = botsToAsk(game);
    applyAction(game, bot, botMove(viewFor(game, bot), 0)!, rng, 0);
  }
  delete game.players[0].bot;
  return { game, rng };
}

test('a bot accepts a trade that brings a goal closer and refuses one that sets it back, or helps a leader', () => {
  const game = trading({ rock: 2, grain: 2, fiber: 3 });
  const answer = (give: object, want: object) => {
    const s = cloneGame(game);
    applyAction(s, 0, { action: 'offer', give, want }, seededDice(0), 0);
    return botMove(viewFor(s, 1), 0)?.action;
  };
  for (const r of RESOURCES) game.players[0].hand[r] = 3;
  // A Town is three rock and two grain: one rock for a spare fiber finishes it.
  assert.equal(answer({ rock: 1 }, { fiber: 1 }), 'accept');
  assert.equal(answer({ fiber: 1 }, { rock: 1 }), 'reject');
  assert.equal(answer({ clay: 1 }, { grain: 1 }), 'reject');
  // The same good trade, from a player two Points from winning.
  game.pathwayHolder = 0;
  game.forceHolder = 0;
  for (const c of game.corners) if (c.owner === 0) c.town = true;
  assert.ok(points(game, 0) >= WIN_POINTS - 2);
  assert.equal(answer({ rock: 1 }, { fiber: 1 }), 'reject');
});

test('after a 7 a bot gives up the cards it needs least', () => {
  const game = trading({ rock: 3, grain: 2, clay: 5 });
  game.discards = [0, 5, 0];
  const action = botMove(viewFor(game, 1), 0);
  assert.equal(action?.action, 'discard');
  const gone = (action as Extract<Action, { action: 'discard' }>).resources;
  assert.deepEqual({ ...emptyHand(), ...gone }, { ...emptyHand(), clay: 5 }, 'it keeps the Town it holds');
});

test('a bot offers a trade it needs, waits for answers, trades with whoever accepted, and takes back an offer nobody answers', () => {
  // A rock short of a Town, with nothing it can build or get from the supply.
  const game = trading({ rock: 2, grain: 2, clay: 1 });
  game.turn = 1;
  // Player 2's land makes rock, and they hold enough cards to have one.
  give(game, 2, { grain: 2, clay: 2, timber: 2 });
  const offer = botMove(viewFor(game, 1), 0);
  assert.deepEqual(offer, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } });
  applyAction(game, 1, offer!, seededDice(0), 0);
  const id = game.offers[0].id;
  assert.equal(botMove(viewFor(game, 1), 1000), null, 'it waits for answers');
  // Nobody answers: it takes the offer back before its time is up.
  assert.deepEqual(botMove(viewFor(game, 1), OFFER_TTL_MS / 2), { action: 'cancelOffer' });
  // Someone accepts: it trades with them, not with a player who rejected.
  game.players[0].hand.rock = 2;
  applyAction(game, 2, { action: 'reject', offer: id }, seededDice(0), 2000);
  applyAction(game, 0, { action: 'accept', offer: id }, seededDice(0), 3000);
  assert.deepEqual(botMove(viewFor(game, 1), 4000), { action: 'trade', offer: id, player: 0 });
});

test('on a bot’s turn the other bots are asked first, and may offer it a trade they wouldn’t ask a person for', () => {
  // A grain for a spare clay brings a Town closer, but pays for nothing yet.
  const game = trading({ grain: 1, rock: 2, clay: 2 });
  assert.equal(botMove(viewFor(game, 1), 0), null, 'nothing to ask a person for');
  game.players[0].bot = true;
  give(game, 0, { grain: 2, fiber: 2 });
  assert.deepEqual(botsToAsk(game), [1, 2, 0], 'the others before the bot whose turn it is');
  assert.deepEqual(botMove(viewFor(game, 1), 0), { action: 'offer', give: { clay: 1 }, want: { grain: 1 } });
});

/** A copy of `value` that throws at any change to it, this module being strict. */
function frozen<T>(value: T): T {
  const freeze = (x: unknown) => {
    if (x && typeof x === 'object') {
      Object.freeze(x);
      Object.values(x).forEach(freeze);
    }
  };
  const copy = structuredClone(value);
  freeze(copy);
  return copy;
}

/** Gives player `p` exactly `hand`, the difference to or from the supply. */
function give(game: GameState, p: number, hand: Partial<Record<(typeof RESOURCES)[number], number>>) {
  for (const r of RESOURCES) {
    game.supply[r] += game.players[p].hand[r] - (hand[r] ?? 0);
    game.players[p].hand[r] = hand[r] ?? 0;
  }
}

test('a bot’s move follows from its view and the time alone, leaves the view as it was, and a seed plays the same game twice', () => {
  const play = (seed: number) => {
    const { game, rng } = table(seed, ['bot', 'bot', 'bot', 'bot']);
    let ms = 0;
    for (let step = 0; game.phase !== 'over'; step++) {
      assert.ok(step < 20_000, `seed ${seed}: the game doesn't end`);
      ms += 1000;
      if (expireOffers(game, ms)) continue;
      for (const player of botsToAsk(game)) {
        const view = viewFor(game, player),
          before = JSON.stringify(view);
        const action = botMove(view, ms);
        assert.equal(JSON.stringify(view), before, `seed ${seed}: the view changed`);
        assert.deepEqual(botMove(frozen(view), ms), action, `seed ${seed}: a copy of the view gave another move`);
        if (!action) continue;
        applyAction(game, player, action, rng, ms);
        break;
      }
    }
    return game;
  };
  for (const seed of [3, 4]) assert.deepEqual(play(seed).log, play(seed).log, `seed ${seed}`);
});

test('a bot chooses its move on a late-game board in well under a millisecond', () => {
  // About 0.1 ms on a laptop at the worst of these: the budget leaves room for a slow runner.
  const budgetMs = 1;
  let worst = 0;
  for (const seed of [1, 2, 3, 4]) {
    const { game } = playOut(seed, ['bot', 'bot', 'bot', 'bot']);
    for (let p = 0; p < game.players.length; p++) {
      // Its own turn after the roll, with a hand that builds nothing, so it weighs every trade.
      const s = cloneGame(game);
      Object.assign(s, {
        phase: 'play',
        winner: null,
        turn: p,
        rolled: [2, 4],
        mustRaid: false,
        discards: [0, 0, 0, 0],
        offers: [],
        actionPlayed: false,
        freePaths: 0,
        botMoves: 0,
      });
      give(s, p, { timber: 1, fiber: 5, grain: 2 });
      const view = viewFor(s, p);
      for (let i = 0; i < 50; i++) botMove(view, 0);
      const runs = 200,
        start = performance.now();
      for (let i = 0; i < runs; i++) botMove(view, 0);
      worst = Math.max(worst, (performance.now() - start) / runs);
    }
  }
  assert.ok(worst < budgetMs, `${worst.toFixed(3)} ms a move at worst`);
});

test('a bot asks for a card only players who likely hold one, and not again in the round once it was turned down', () => {
  // A rock short of a Town on its own turn. Player 0's land makes no rock; player 2's makes
  // a little.
  const game = trading({ rock: 2, grain: 2, clay: 1 });
  game.turn = 1;
  const wantsRock = (action: Action | null) => action?.action === 'offer' && !!action.want.rock;
  give(game, 0, { clay: 3 });
  give(game, 2, { grain: 1 });
  assert.ok(!wantsRock(botMove(viewFor(game, 1), 0)), 'nobody likely holds a rock');
  give(game, 2, { grain: 2, clay: 2, timber: 2 });
  const offer = botMove(viewFor(game, 1), 0);
  assert.deepEqual(offer, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } });
  applyAction(game, 1, offer!, seededDice(0), 0);
  const id = game.offers[0].id;
  applyAction(game, 0, { action: 'reject', offer: id }, seededDice(0), 0);
  applyAction(game, 2, { action: 'reject', offer: id }, seededDice(0), 0);
  // Its next turn, within the round: it doesn't ask them for a rock again.
  game.turnNumber++;
  assert.ok(!wantsRock(botMove(viewFor(game, 1), 0)), 'they turned it down this round');
});

test('a bot about to end its turn with more cards than it can expect to keep spends them, once no trade would finish what it saves for', () => {
  // A rock short of a Town that nobody likely has a rock for: seven cards now are likely eight
  // at the next 7.
  const game = trading({ rock: 2, grain: 2, fiber: 2, clay: 1 });
  game.turn = 1;
  give(game, 0, { clay: 1 });
  give(game, 2, { grain: 1 });
  assert.deepEqual(botMove(viewFor(game, 1), 0), { action: 'buyProgress' });
  // With three cards it keeps them for the Town.
  give(game, 1, { rock: 2, grain: 1 });
  assert.deepEqual(botMove(viewFor(game, 1), 0), { action: 'end' });
});

test('the Raider goes after a big hand before a small one when Points are close', () => {
  const game = trading({});
  Object.assign(game, { turn: 1, rolled: [3, 4], mustRaid: true, discards: [0, 0, 0] });
  // Player 2 a Point ahead, from an Achievement Card shown, not from land.
  game.players[2].progressCards.push({ kind: 'achievement', bought: 0, revealed: true });
  for (const [big, small] of [
    [0, 2],
    [2, 0],
  ]) {
    give(game, big, { clay: 4, grain: 3, fiber: 3 });
    give(game, small, { rock: 2 });
    const move = botMove(viewFor(game, 1), 0);
    assert.equal(move?.action === 'raider' ? move.victim : null, big, `ten cards with player ${big}`);
  }
});

/**
 * `n` edges in a row through corners nobody holds and edges nobody holds,
 * none at a corner of `avoid`: a pathway to hand a player in a test.
 */
function trail(game: GameState, n: number, avoid: Set<number>): number[] {
  const free = (c: number) => game.corners[c].owner === null && !avoid.has(c);
  const walk = (corner: number, links: number[], seen: Set<number>): number[] | null => {
    if (links.length === n) return links;
    for (let i = 0; i < game.links.length; i++) {
      const l = game.links[i];
      if (l.owner !== null || (l.a !== corner && l.b !== corner)) continue;
      const next = l.a === corner ? l.b : l.a;
      if (seen.has(next) || !free(next)) continue;
      const found = walk(next, [...links, i], new Set([...seen, next]));
      if (found) return found;
    }
    return null;
  };
  for (let c = 0; c < game.corners.length; c++) {
    const found = free(c) && walk(c, [], new Set([c]));
    if (found) return found;
  }
  throw new Error(`no ${n} free edges in a row`);
}

/** Gives `player` the Paths on `links`, keeping them clear of other trails later handed out. */
function lay(game: GameState, player: number, links: number[], avoid: Set<number>): void {
  for (const i of links) {
    game.links[i].owner = player;
    for (const c of [game.links[i].a, game.links[i].b]) {
      avoid.add(c);
      for (const l of game.links) if (l.a === c || l.b === c) avoid.add(l.a === c ? l.b : l.a);
    }
  }
  delete game.pathways;
}

test('a bot builds the Path that takes Longest Pathway, one that joins two of its pathways too', () => {
  const game = trading({ clay: 1, timber: 1 });
  game.turn = 1;
  const avoid = new Set<number>();
  lay(game, 0, trail(game, 5, avoid), avoid);
  game.pathwayHolder = 0;
  // Two pathways of three with one edge between them: that edge makes seven, past player 0's five.
  const seven = trail(game, 7, avoid);
  lay(game, 1, [...seven.slice(0, 3), ...seven.slice(4)], avoid);
  assert.equal(viewFor(game, 1).players[1].pathway, 3);
  assert.deepEqual(botMove(viewFor(game, 1), 0), { action: 'link', link: seven[3] });
});

test('a bot takes Longest Pathway as soon as it can pay, before an Outpost it saves for', () => {
  // A fiber short of an Outpost, with a pathway of four and nobody's longer.
  const game = trading({ clay: 1, timber: 1, grain: 1 });
  game.turn = 1;
  const avoid = new Set<number>();
  lay(game, 1, trail(game, 4, avoid), avoid);
  assert.equal(game.pathwayHolder, null);
  const move = botMove(viewFor(game, 1), 0);
  assert.equal(move?.action, 'link');
  applyAction(game, 1, move!, seededDice(0), 0);
  assert.equal(game.pathwayHolder, 1);
});

test('from a player near the end, a bot takes a good trade they can’t win with, and refuses one they could', () => {
  const game = trading({ rock: 3, clay: 1 });
  game.pathwayHolder = 0;
  game.forceHolder = 0;
  for (const c of game.corners) if (c.owner === 0) c.town = true;
  assert.equal(points(game, 0), WIN_POINTS - 2);
  const answer = (hand: Partial<Record<(typeof RESOURCES)[number], number>>) => {
    const s = cloneGame(game);
    give(s, 0, hand);
    applyAction(s, 0, { action: 'offer', give: { grain: 2 }, want: { rock: 1 } }, seededDice(0), 0);
    return botMove(viewFor(s, 1), 0)?.action;
  };
  assert.equal(answer({ grain: 2 }), 'accept', 'two cards, and a rock, build nothing');
  assert.equal(answer({ grain: 2, rock: 2, fiber: 2, timber: 1, clay: 1 }), 'reject', 'eight cards could build twice');
});

test('a bot that turns down a person’s offer may counter it with a trade it wouldn’t ask them for unasked', () => {
  // Saving for a Town: grain brings it closer but pays for nothing yet, so it wouldn't ask
  // player 0 for one.
  const game = trading({ rock: 3, clay: 3 });
  give(game, 0, { grain: 2, fiber: 1 });
  assert.equal(botMove(viewFor(game, 1), 0), null);
  // Player 0 offers grain, but for a rock the Town needs.
  applyAction(game, 0, { action: 'offer', give: { grain: 1 }, want: { rock: 1 } }, seededDice(0), 0);
  const answer = botMove(viewFor(game, 1), 1000)!;
  assert.equal(answer.action, 'reject');
  applyAction(game, 1, answer, seededDice(0), 1000);
  assert.deepEqual(botMove(viewFor(game, 1), 2000), { action: 'offer', give: { clay: 1 }, want: { grain: 1 } });
});

test('after the roll a bot plays Cavalry only when its Cavalry could take Strongest Force', () => {
  const game = trading({});
  game.turn = 1;
  game.players[0].hand.clay += 2;
  game.supply.clay -= 2;
  const bot = game.players[1];
  const older: (typeof bot.progressCards)[number] = { kind: 'cavalry', bought: game.turnNumber - 1, revealed: false };
  const move = (played: number, cards: typeof bot.progressCards) => {
    bot.cavalry = played;
    bot.progressCards = cards.map(c => ({ ...c }));
    return botMove(viewFor(game, 1), 0);
  };
  // One Cavalry and none played: it keeps the card, though there is someone to rob.
  assert.notEqual(move(0, [older])?.action, 'playCard');
  // One played and two held make three, enough for the Force: it plays one.
  assert.deepEqual(move(1, [older, older]), { action: 'playCard', card: 0 });
  // A Cavalry bought this turn can't be played yet, but counts toward the three:
  // it plays the older one.
  assert.deepEqual(move(1, [{ ...older, bought: game.turnNumber }, older]), { action: 'playCard', card: 1 });
  // A rival holds the Force with three played: three would only tie, which doesn't take it.
  game.players[2].cavalry = 3;
  game.forceHolder = 2;
  assert.notEqual(move(1, [older, older])?.action, 'playCard');
  // Holding the Force itself, it keeps its Cavalry.
  game.players[2].cavalry = 0;
  game.forceHolder = 1;
  assert.notEqual(move(3, [older])?.action, 'playCard');
});

test('a bot spends what it holds rather than save for a Town some rolls off, and saves for one a card away', () => {
  // Bot 1's Outposts are paid rock on 8 rolls in 36, grain on 5, and never fiber.
  // A rock and a grain short of a Town: it buys a Progress Card with what it holds.
  const far = trading({ fiber: 1, grain: 1, rock: 2 });
  far.turn = 1;
  assert.deepEqual(botMove(viewFor(far, 1), 0), { action: 'buyProgress' });
  // A rock short: it keeps the cards for the Town, and asks for the rock.
  const near = trading({ fiber: 1, grain: 2, rock: 2 });
  near.turn = 1;
  // Player 2 holds enough cards to have a rock: the bot asks only a likely holder.
  give(near, 2, { grain: 2, clay: 2, timber: 2 });
  assert.deepEqual(botMove(viewFor(near, 1), 0), { action: 'offer', give: { fiber: 1 }, want: { rock: 1 } });
});

test('a person’s moves in a bot’s turn don’t run it out; the bots’ own do, until the turn ends', () => {
  // The bot's turn after the roll, holding what a Progress Card costs.
  const game = trading({ fiber: 1, grain: 1, rock: 2 });
  game.turn = 1;
  // A person may take back an offer they never made, as often as they like.
  for (let i = 0; i < 100; i++) applyAction(game, 0, { action: 'cancelOffer' }, seededDice(0), 0);
  assert.equal(game.botMoves ?? 0, 0);
  assert.deepEqual(botMove(viewFor(game, 1), 0), { action: 'buyProgress' });
  // Bots that went on answering one another would never end the turn: after 60 moves of theirs it ends.
  for (let i = 0; i < 60; i++) applyAction(game, 2, { action: 'cancelOffer' }, seededDice(0), 0);
  assert.equal(game.botMoves, 60);
  assert.deepEqual(botMove(viewFor(game, 1), 0), { action: 'end' });
  applyAction(game, 1, { action: 'end' }, seededDice(0), 0);
  assert.equal(game.botMoves, 0);
});

// ------------------------------------------------------- in the service ---

/** The service with a fake network and clock, as in service.test.ts, and the bots' own seed. */
function harness(store = new SqliteStore(':memory:')) {
  const views = new Map<string, { seq: number; view: GameView }>();
  /** What brought each connection's last whole view, as the message said (none when it was asked for). */
  const stateEvents = new Map<string, unknown>();
  /** When each connection last heard of a change, and from whom. */
  const heard: { connection: string; ms: number; player: number }[] = [];
  const errors: string[] = [];
  let ms = 1_000_000_000;
  const service = new GameService(
    store,
    (connection, payload) => {
      const message = JSON.parse(JSON.stringify(payload));
      if (message.type === 'error') errors.push(`${connection}: ${message.message}`);
      if (message.type === 'state') {
        views.set(connection, { seq: message.seq, view: message.state });
        stateEvents.set(connection, message.event);
      }
      if (message.type === 'update') {
        const held = views.get(connection)!;
        assert.equal(message.seq, held.seq + 1, 'updates arrive in order with no gaps');
        views.set(connection, {
          seq: message.seq,
          view: message.changes ? applyPatch(held.view, message.changes) : held.view,
        });
        heard.push({ connection, ms, player: message.event.player });
      }
    },
    {},
    () => ms,
    seededDice(11),
  );
  const now = () => Math.floor(ms / 1000);
  return {
    store,
    service,
    heard,
    errors,
    tick: (milliseconds: number) => {
      ms += milliseconds;
      service.playBots(now());
      service.expireOffers(now());
    },
    ms: () => ms,
    say: (connection: string, message: object) => service.handleMessage(connection, JSON.stringify(message), now()),
    view: (connection: string) => views.get(connection)!.view,
    stateEvent: (connection: string) => stateEvents.get(connection),
    truth: (connection: string): GameView => {
      const { id, you } = views.get(connection)!.view;
      return JSON.parse(JSON.stringify(viewFor(store.getGame(id, now())!, you)));
    },
  };
}

test('one person and two bots play a whole game through the service, each bot move a pause after the last change', t => {
  const refused = t.mock.method(console, 'error', () => {});
  const net = harness();
  net.say('ada', { action: 'create', name: 'Ada' });
  net.say('ada', { action: 'addBot' });
  net.say('ada', { action: 'addBot' });
  assert.deepEqual(
    net.view('ada').players.map(p => [p.name, p.bot]),
    [
      ['Ada', false],
      ['Bot Ada', true],
      ['Bot Bea', true],
    ],
  );
  net.say('ada', { action: 'start' });
  let offered = -1;
  for (let step = 0; net.view('ada').phase !== 'over'; step++) {
    assert.ok(step < 100_000, 'the game ends');
    const v = net.view('ada');
    const action = personMove(v, offered === v.turnNumber);
    if (action) {
      if (action.action === 'offer') offered = v.turnNumber;
      net.say('ada', action);
      assert.deepEqual(net.errors, [], `the server refused ${JSON.stringify(action)}`);
    }
    net.tick(250);
  }
  assert.equal(refused.mock.callCount(), 0, 'no bot move was refused');
  assert.deepEqual(net.view('ada'), net.truth('ada'));
  const bots = net.heard.filter(h => h.player > 0);
  assert.ok(bots.length > 100, `${bots.length} bot moves`);
  // Each bot move came a whole pause after the change before it.
  for (const [i, h] of net.heard.entries()) {
    if (h.player > 0 && i > 0) {
      assert.ok(
        h.ms - net.heard[i - 1].ms >= BOT_MOVE_MS,
        `move ${i}: ${h.ms - net.heard[i - 1].ms} ms after the last`,
      );
    }
  }
  assert.equal(net.service.gamesWithBotsDue(), 0, 'a finished game is off the bots’ clock');
});

test('a player who keeps the game changing holds a bot up for its patience at most, and its turn still ends', () => {
  const net = harness();
  net.say('ada', { action: 'create', name: 'Ada' });
  net.say('ada', { action: 'addBot' });
  net.say('ada', { action: 'addBot' });
  net.say('ada', { action: 'start' });
  // Play on until a bot has rolled on its own turn.
  for (let step = 0; ; step++) {
    assert.ok(step < 20_000);
    const v = net.view('ada');
    if (v.phase === 'play' && v.turn !== 0 && tradingOpen(v)) break;
    const action = personMove(v, true);
    if (action) net.say('ada', action);
    net.tick(250);
  }
  const turn = net.view('ada').turnNumber;
  const rolled = net.heard.filter(h => h.player > 0).at(-1)!.ms;
  const from = net.heard.length;
  // Four times a second Ada takes back an offer she never made, which the rules allow, or
  // turns down one made to her. Each is a change, and starts the bot's pause again.
  for (let i = 0; net.view('ada').turnNumber === turn; i++) {
    assert.ok(i < 240, 'the bot ends its turn within a minute');
    const v = net.view('ada');
    const asked = v.offers.find(o => awaitsAnswer(v, o, 0));
    net.say('ada', asked ? { action: 'reject', offer: asked.id } : { action: 'cancelOffer' });
    assert.deepEqual(net.errors, []);
    net.tick(250);
  }
  const next = net.heard.slice(from).find(h => h.player > 0)!;
  assert.equal(next.ms - rolled, BOT_PATIENCE_MS, 'its next move comes when its patience runs out');
});

test('removing a bot moves the seats after it up, and their pages are given their whole view again', () => {
  const net = harness();
  net.say('ada', { action: 'create', name: 'Ada' });
  net.say('ada', { action: 'addBot' });
  const gameId = net.view('ada').id;
  net.say('bo', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.view('bo').you, 2);
  net.say('ada', { action: 'removeBot', player: 1 });
  assert.equal(net.view('bo').you, 1);
  assert.deepEqual(
    net.view('bo').players.map(p => p.name),
    ['Ada', 'Bo'],
  );
  // It says whose move brought it: Bo's page may have a move of its own on its way.
  assert.deepEqual(net.stateEvent('bo'), { player: 0, action: 'removeBot' });
  // Bo's moves are now made from seat 1.
  net.say('bo', { action: 'color', color: 3 });
  assert.deepEqual(net.errors, []);
  assert.deepEqual([net.view('ada').players[1].color, net.view('ada').players[1].colorChosen], [3, true]);
  assert.deepEqual(net.view('ada'), net.truth('ada'));
  assert.deepEqual(net.view('bo'), net.truth('bo'));
});

test('the whole view a player’s own Remove brings says it was theirs, from their new seat; one asked for says nothing', () => {
  const net = harness();
  net.say('ada', { action: 'create', name: 'Ada' });
  net.say('ada', { action: 'addBot' });
  net.say('bo', { action: 'join', gameId: net.view('ada').id, name: 'Bo' });
  net.say('bo', { action: 'removeBot', player: 1 });
  assert.deepEqual(net.errors, []);
  assert.equal(net.view('bo').you, 1);
  assert.deepEqual(net.stateEvent('bo'), { player: 1, action: 'removeBot' }, 'which answers the move');
  net.say('bo', { action: 'sync' });
  assert.equal(net.stateEvent('bo'), undefined);
  assert.deepEqual(net.view('bo'), net.truth('bo'));
});

test('a person joining a full lobby takes the last bot’s seat', () => {
  const net = harness();
  net.say('ada', { action: 'create', name: 'Ada' });
  for (let i = 1; i < MAX_PLAYERS; i++) net.say('ada', { action: 'addBot' });
  net.say('bo', { action: 'join', gameId: net.view('ada').id, name: 'Bo' });
  assert.deepEqual(net.errors, []);
  assert.equal(net.view('bo').you, 3);
  assert.deepEqual(
    net.view('ada').players.map(p => p.bot),
    [false, true, true, false],
  );
  assert.deepEqual(net.view('ada'), net.truth('ada'));
});

test('bots answer a person’s offer after the pause, and after a restart they wait for a player to come back', () => {
  const store = new SqliteStore(':memory:');
  const net = harness(store);
  net.say('ada', { action: 'create', name: 'Ada' });
  net.say('ada', { action: 'addBot' });
  net.say('ada', { action: 'addBot' });
  net.say('ada', { action: 'start' });
  const { id: gameId } = net.view('ada');
  const token = store.getGame(gameId, Math.floor(net.ms() / 1000))!.players[0].token;
  // Play on until Ada has rolled on her own turn with something to offer.
  for (let step = 0; ; step++) {
    assert.ok(step < 20_000);
    const v = net.view('ada');
    if (v.phase === 'play' && v.turn === 0 && tradingOpen(v) && !v.offers.length && RESOURCES.some(r => v.hand[r])) {
      break;
    }
    const action = personMove(v, true);
    if (action) net.say('ada', action);
    net.tick(250);
  }
  const give = RESOURCES.find(r => net.view('ada').hand[r])!;
  net.say('ada', { action: 'offer', give: { [give]: 1 }, want: { [RESOURCES.find(r => r !== give)!]: 1 } });
  const offer = net.view('ada').offers.find(o => o.from === 0)!;
  /**
   * Who has answered Ada's offer, or null once it is withdrawn, which takes everyone's rejection.
   */
  const answered = () => {
    const o = net.view('ada').offers.find(o => o.id === offer.id);
    return o ? [...(o.accepted ?? []), ...(o.rejected ?? [])].sort() : null;
  };
  net.tick(BOT_MOVE_MS - 250);
  assert.deepEqual(answered(), [], 'nobody answers within the pause');
  // One bot a pause, so both have answered within three.
  for (let i = 0; i < 12 && answered()?.length !== 2; i++) net.tick(250);
  assert.ok(answered() === null || answered()!.length === 2, `answered: ${JSON.stringify(answered())}`);
  // Ada ends her turn and leaves at once; the server restarts before the next bot rolls.
  if (net.view('ada').offers.length) net.say('ada', { action: 'cancelOffer' });
  net.say('ada', { action: 'end' });
  const moves = store.getGame(gameId, Math.floor(net.ms() / 1000))!.moves;
  const after = harness(store);
  after.tick(10 * BOT_MOVE_MS);
  assert.equal(store.getGame(gameId, Math.floor(after.ms() / 1000))!.moves, moves, 'nothing happens with nobody back');
  after.say('ada', { action: 'join', gameId, token });
  after.tick(BOT_MOVE_MS);
  assert.ok(store.getGame(gameId, Math.floor(after.ms() / 1000))!.moves! > moves!, 'the bot rolls once Ada is back');
});
