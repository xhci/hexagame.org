import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Action,
  type GameState,
  type Hand,
  type Rng,
  addPlayer,
  applyAction,
  awaitsAnswer,
  canBuildLink,
  canBuildOutpost,
  canPickUp,
  cleanName,
  cornerOpen,
  describeBundle,
  emptyHand,
  expireOffers,
  GameError,
  generateBoard,
  handSize,
  HISTORY_LIMIT,
  longestPathway,
  NAME_TAKEN,
  nameTaken,
  newGame,
  nextOfferExpiry,
  OFFER_TTL_MS,
  OFFERS_KEPT,
  piecesLeft,
  points,
  POST_RESOURCES,
  POST_SPOTS,
  POST_START_TILE,
  raidVictims,
  redNumbersApart,
  RESOURCES,
  setupPlayer,
  supplyRate,
  TOKEN_SEQUENCE,
  viewFor,
  YIELD,
} from '../shared/game.ts';

function seeded(seed = 1): Rng {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

const dice = (a: number, b: number): Rng => {
  let i = 0;
  return () => ((i++ % 2 ? b : a) - 0.5) / 6;
};

function lobby(n = 3) {
  const s = newGame('test');
  for (let i = 0; i < n; i++) addPlayer(s, `Player ${i}`, `secret${i}`);
  return s;
}

function started(n = 3) {
  const s = lobby(n);
  applyAction(s, 0, { action: 'start' }, seeded());
  return s;
}

function inPlay(n = 3) {
  const s = started(n);
  while (s.phase === 'setup') {
    const p = setupPlayer(s);
    const corner = s.corners.findIndex((_, i) => cornerOpen(s, i));
    applyAction(s, p, { action: 'place', corner }, seeded());
    const link = s.links.findIndex(l => l.owner === null && (l.a === corner || l.b === corner));
    applyAction(s, p, { action: 'link', link }, seeded());
    applyAction(s, p, { action: 'end' }, seeded());
  }
  return s;
}

function grant(s: GameState, p: number, bundle: Partial<Hand>) {
  for (const r of RESOURCES) {
    s.supply[r] += s.players[p].hand[r] - (bundle[r] ?? 0);
    s.players[p].hand[r] = bundle[r] ?? 0;
  }
}

function conservation(s: GameState) {
  for (const r of RESOURCES) assert.equal(s.supply[r] + s.players.reduce((n, p) => n + p.hand[r], 0), 19, r);
}

function actionState() {
  const s = inPlay();
  s.rolled = [1, 1];
  return s;
}

function cardState(kind: 'cavalry' | 'freePaths' | 'discovery' | 'seizure') {
  const s = inPlay();
  s.players[s.turn].progressCards.push({ kind, bought: 0, revealed: false });
  return s;
}

function path(s: GameState, length: number, from = 0): number[] {
  function walk(c: number, vertices: Set<number>, links: number[]): number[] | null {
    if (links.length === length) return links;
    for (let i = 0; i < s.links.length; i++) {
      const l = s.links[i];
      if (l.a !== c && l.b !== c) continue;
      const next = l.a === c ? l.b : l.a;
      if (vertices.has(next)) continue;
      const found = walk(next, new Set([...vertices, next]), [...links, i]);
      if (found) return found;
    }
    return null;
  }
  return walk(from, new Set([from]), [])!;
}

test('the Trading Posts sit in the same places on every board, as on a printed frame', () => {
  // Which ring-corner tiles have a post on their middle coast edge: the same three, top-left,
  // right and bottom-left on screen, whichever of the six corners the token spiral starts from.
  const looks = new Set<string>(),
    starts = new Set<string>();
  for (let seed = 0; seed < 300; seed++) {
    const b = generateBoard(seeded(seed));
    const corners = b.tiles.flatMap((t, i) =>
      [t.q, t.r, -t.q - t.r].includes(0) && Math.max(Math.abs(t.q), Math.abs(t.r), Math.abs(t.q + t.r)) === 2
        ? [i]
        : [],
    );
    const coastOnly = (c: number, i: number) => b.corners[c].tiles.length === 1 && b.corners[c].tiles[0] === i;
    looks.add(
      corners
        .filter(i => b.posts.some(p => p.corners.every(c => coastOnly(c, i))))
        .map(i => `${b.tiles[i].q},${b.tiles[i].r}`)
        .sort()
        .join(' '),
    );
    starts.add(`${b.tiles[0].q},${b.tiles[0].r}`);
  }
  assert.deepEqual([...looks], ['-2,2 0,-2 2,0']);
  assert.equal(starts.size, 6, 'the spiral still starts from all six corners');
});

test('random numbers are shuffled over the land, with no 6 or 8 beside another', () => {
  const touch = (a: { q: number; r: number }, b: { q: number; r: number }) =>
    Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r), Math.abs(a.q - b.q + a.r - b.r)) === 1;
  const orders = new Set<string>();
  for (let seed = 0; seed < 300; seed++) {
    const b = generateBoard(seeded(seed), 'random');
    // The same 18 numbers, one on each tile but the barren land.
    assert.deepEqual(
      b.tiles
        .filter(t => t.die !== null)
        .map(t => t.die)
        .sort(),
      [...TOKEN_SEQUENCE].sort(),
    );
    assert.equal(b.tiles.find(t => t.terrain === 'barrenLand')!.die, null);
    const red = b.tiles.filter(t => t.die === 6 || t.die === 8);
    red.forEach((a, i) =>
      red
        .slice(i + 1)
        .forEach(c =>
          assert.ok(!touch(a, c), `seed ${seed}: ${a.die} at ${a.q},${a.r} beside ${c.die} at ${c.q},${c.r}`),
        ),
    );
    assert.ok(redNumbersApart(b.tiles));
    orders.add(b.tiles.map(t => t.die).join());
  }
  assert.equal(orders.size, 300, 'every seed lays the numbers out differently');
  // Standard boards follow the spiral, which never puts two red numbers side by side either.
  for (let seed = 0; seed < 100; seed++) {
    assert.ok(redNumbersApart(generateBoard(seeded(seed), 'standard').tiles), `seed ${seed}`);
  }
});

test('the numbers layout leaves the rest of the board as it was', () => {
  for (let seed = 0; seed < 50; seed++) {
    assert.deepEqual(generateBoard(seeded(seed)), generateBoard(seeded(seed), 'standard'));
    const random = generateBoard(seeded(seed), 'random');
    const standard = generateBoard(seeded(seed));
    // The same seed gives the same terrain, places and Trading Posts; only the numbers move.
    assert.deepEqual(
      random.tiles.map(({ q, r, terrain }) => ({ q, r, terrain })),
      standard.tiles.map(({ q, r, terrain }) => ({ q, r, terrain })),
      `seed ${seed}`,
    );
    assert.deepEqual(random.posts, standard.posts, `seed ${seed}`);
    assert.deepEqual(random.links, standard.links, `seed ${seed}`);
  }
});

test('any player can choose the numbers layout in the lobby, and the game starts with it', () => {
  const s = lobby();
  assert.equal(s.numbers, 'standard');
  applyAction(s, 2, { action: 'numbers', numbers: 'random' }, seeded());
  assert.equal(viewFor(s, 0).numbers, 'random', 'every player sees the choice');
  applyAction(s, 1, { action: 'numbers', numbers: 'standard' }, seeded());
  applyAction(s, 0, { action: 'numbers', numbers: 'random' }, seeded());
  assert.throws(
    () => applyAction(s, 0, { action: 'numbers', numbers: 'spiral' as never }, seeded()),
    /standard or random/,
  );
  assert.equal(s.numbers, 'random');
  applyAction(s, 0, { action: 'start' }, seeded(9));
  const spiral = generateBoard(seeded(9)).tiles.map(t => t.die);
  assert.notDeepEqual(
    s.tiles.map(t => t.die),
    spiral,
    'the numbers are not in the spiral order',
  );
  assert.ok(redNumbersApart(s.tiles));
  assert.ok(s.log.includes('The production numbers are laid out at random, with no 6 or 8 beside another.'));
  assert.throws(() => applyAction(s, 1, { action: 'numbers', numbers: 'standard' }, seeded()), /when the game starts/);
  assert.equal(s.numbers, 'random');
});

test('a game saved before the numbers layout starts with standard numbers', () => {
  const s = lobby();
  delete s.numbers;
  applyAction(s, 0, { action: 'start' }, seeded(9));
  assert.deepEqual(
    s.tiles.map(t => t.die),
    generateBoard(seeded(9)).tiles.map(t => t.die),
  );
  assert.ok(!s.log.some(line => line.includes('at random')));
});

test('the log is kept whole up to its limit, and then loses its oldest line', () => {
  const s = newGame('history');
  const history = Array.from({ length: HISTORY_LIMIT - 1 }, (_, i) => `Event ${i}`);
  s.log = [...history];
  addPlayer(s, 'Player', 'secret');
  assert.deepEqual(s.log, [...history, 'Player joined.']);
  assert.deepEqual(viewFor(s, 0).log, s.log);
  addPlayer(s, 'Other', 'other');
  assert.deepEqual(s.log, [...history.slice(1), 'Player joined.', 'Other joined.']);
});

test('variable boards have exact land/token counts, connected graph, and nine nonoverlapping coastal posts', () => {
  for (let seed = 0; seed < 30; seed++) {
    const b = generateBoard(seeded(seed));
    assert.equal(b.tiles.length, 19);
    assert.equal(b.corners.length, 54);
    assert.equal(b.links.length, 72);
    assert.deepEqual(
      b.tiles.filter(t => t.die !== null).map(t => t.die),
      TOKEN_SEQUENCE,
    );
    for (const [terrain, count] of Object.entries({
      clayHills: 3,
      timberlands: 4,
      fiberMeadows: 4,
      grainFields: 4,
      rockyHighlands: 3,
      barrenLand: 1,
    })) {
      assert.equal(b.tiles.filter(t => t.terrain === terrain).length, count);
    }
    // Every place can be reached from every other along the edges.
    const reached = new Set([0]);
    for (const c of reached) {
      for (const l of b.links) {
        if (l.a === c) reached.add(l.b);
        if (l.b === c) reached.add(l.a);
      }
    }
    assert.equal(reached.size, 54);
    assert.equal(b.posts.length, 9);
    assert.equal(new Set(b.posts.flatMap(p => p.corners)).size, 18);
    // Each post is on an edge of the coast: two joined places with one tile between them.
    for (const {
      corners: [a, c],
    } of b.posts) {
      assert.ok(
        b.links.some(l => (l.a === a && l.b === c) || (l.a === c && l.b === a)),
        `seed ${seed}`,
      );
      assert.equal(b.corners[a].tiles.filter(t => b.corners[c].tiles.includes(t)).length, 1, `seed ${seed}`);
    }
  }
});

test('the nine Trading Posts are shuffled freely onto the nine standard coast spots', () => {
  // Walk the coast counterclockwise (the token spiral's way: tiles 0-11 in order) from the first
  // edge of a ring-corner tile, and read which post sits on which edge.
  const kinds = [...POST_RESOURCES].map(r => r ?? 'any').sort();
  const seen = new Set<string>();
  for (let seed = 0; seed < 300; seed++) {
    const b = generateBoard(seeded(seed));
    const shared = (a: number, c: number) => b.corners[a].tiles.filter(t => b.corners[c].tiles.includes(t));
    const coast = b.links.filter(l => shared(l.a, l.b).length === 1);
    let ordered = [coast[0]];
    for (let end = coast[0].b; ordered.length < coast.length;) {
      const next = coast.find(l => !ordered.includes(l) && (l.a === end || l.b === end))!;
      ordered.push(next);
      end = next.a === end ? next.b : next.a;
    }
    const tile = (l: (typeof coast)[number]) => shared(l.a, l.b)[0];
    const i = ordered.findIndex((l, k) => k > 0 && tile(l) !== tile(ordered[k - 1]));
    if (tile(ordered[i]) !== (tile(ordered[i - 1]) + 1) % 12) ordered = ordered.reverse();
    // Count from the first edge of the fixed corner tile, whatever corner the spiral starts from.
    const first = b.tiles.findIndex(t => t.q === POST_START_TILE[0] && t.r === POST_START_TILE[1]);
    assert.equal(ordered.filter(m => tile(m) === first).length, 3, 'the fixed tile is a ring-corner tile');
    const start = ordered.findIndex((l, k) => tile(l) === first && tile(ordered.at(k - 1)!) !== first);
    ordered = [...ordered.slice(start), ...ordered.slice(0, start)];
    const postOn = (l: (typeof coast)[number]) => b.posts.find(p => p.corners.includes(l.a) && p.corners.includes(l.b));
    const at = ordered.flatMap((l, k) => (postOn(l) ? [k] : []));
    assert.equal(b.posts.length, 9);
    // Posts always sit on the standard spots, and never closer than three edges apart.
    assert.deepEqual(at, POST_SPOTS, `seed ${seed}: posts at ${at}`);
    at.forEach((k, n) => assert.ok((at[(n + 1) % at.length] - k + 30) % 30 >= 3, `seed ${seed}: posts at ${at}`));
    // Four 3:1 posts and one 2:1 post per resource.
    assert.deepEqual(b.posts.map(p => p.resource ?? 'any').sort(), kinds, `seed ${seed}`);
    at.forEach((k, n) => seen.add(`${n}:${postOn(ordered[k])!.resource ?? 'any'}`));
  }
  // Any kind of post can come on any spot: no post is tied to another, or to one side of the coast.
  for (let n = 0; n < 9; n++) {
    for (const kind of new Set(kinds)) {
      assert.ok(seen.has(`${n}:${kind}`), `no ${kind} post on spot ${n} in 300 boards`);
    }
  }
});

test('number tokens can start at all six corners while preserving ring order and barren skip', () => {
  const corners = [
    [0, -2],
    [2, -2],
    [2, 0],
    [0, 2],
    [-2, 2],
    [-2, 0],
  ];
  for (let corner = 0; corner < 6; corner++) {
    let calls = 0;
    const random = seeded(42);
    const board = generateBoard(() => (calls++ === 18 ? (corner + 0.5) / 6 : random()));
    assert.deepEqual([board.tiles[0].q || 0, board.tiles[0].r || 0], corners[corner]);
    assert.deepEqual(
      board.tiles.filter(t => t.die !== null).map(t => t.die),
      TOKEN_SEQUENCE,
    );
    assert.equal(board.tiles.find(t => t.terrain === 'barrenLand')!.die, null);
    for (const [offset, size] of [
      [0, 12],
      [12, 6],
    ]) {
      const ring = board.tiles.slice(offset, offset + size);
      for (let i = 0; i < size; i++) {
        const a = ring[i],
          b = ring[(i + 1) % size];
        const dq = a.q - b.q,
          dr = a.r - b.r;
        assert.equal(Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)), 1);
      }
    }
    assert.equal(board.tiles[18].q, 0);
    assert.equal(board.tiles[18].r, 0);
  }
});

test('setup chooses highest roll, places paired pieces in snake order, grants only second resources', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const rolled = lobby(4);
    applyAction(rolled, 0, { action: 'start' }, seeded(seed));
    const totals = rolled.log.flatMap(line => {
      const dice = / rolls (\d) \+ (\d) for first player\.$/.exec(line);
      return dice ? [Number(dice[1]) + Number(dice[2])] : [];
    });
    assert.equal(totals.length, 4);
    assert.equal(totals[rolled.firstPlayer], Math.max(...totals), `seed ${seed}: rolls of ${totals}`);
  }
  const s = started(4);
  const first = s.firstPlayer;
  const order: number[] = [];
  assert.equal(s.deck.length, 25);
  assert.equal(s.deck.filter(c => c === 'cavalry').length, 14);
  assert.equal(s.tiles[s.raider!].terrain, 'barrenLand');
  for (let step = 0; step < 8; step++) {
    const p = setupPlayer(s);
    order.push(p);
    const c = s.corners.findIndex((_, i) => cornerOpen(s, i));
    const expected = emptyHand();
    if (step >= 4)
      for (const t of s.corners[c].tiles) {
        const r = YIELD[s.tiles[t].terrain];
        if (r) expected[r]++;
      }
    applyAction(s, p, { action: 'place', corner: c }, seeded());
    assert.deepEqual(s.players[p].hand, expected);
    assert.equal(s.setupStep, step);
    assert.throws(() => applyAction(s, p, { action: 'place', corner: c }, seeded()), /Path/);
    const l = s.links.findIndex(l => l.a === c || l.b === c);
    const neighbor = s.links[l].a === c ? s.links[l].b : s.links[l].a;
    assert.equal(cornerOpen(s, neighbor), false);
    applyAction(s, p, { action: 'link', link: l }, seeded());
    assert.equal(setupPlayer(s), p, 'placing the Path must not pass the turn');
    applyAction(s, p, { action: 'end' }, seeded());
  }
  assert.deepEqual(
    order,
    [0, 1, 2, 3, 3, 2, 1, 0].map(i => (i + first) % 4),
  );
  assert.equal(s.turn, first);
  assert.equal(s.phase, 'play');
  conservation(s);
});

test('only the active player can place or upgrade pieces, including setup and free Paths', () => {
  const setup = started();
  const other = (setupPlayer(setup) + 1) % setup.players.length;
  const before = structuredClone(setup);
  assert.throws(() => applyAction(setup, other, { action: 'place', corner: 0 }, seeded()), /isn't your turn/);
  assert.throws(() => applyAction(setup, other, { action: 'link', link: 0 }, seeded()), /isn't your turn/);
  assert.deepEqual(setup, before);
  for (const freePaths of [0, 2]) {
    const s = actionState();
    s.freePaths = freePaths;
    const snapshot = structuredClone(s);
    const inactive = (s.turn + 1) % s.players.length;
    for (const action of [
      { action: 'build', corner: 0 },
      { action: 'upgrade', corner: 0 },
      { action: 'link', link: 0 },
    ] as const) {
      assert.throws(() => applyAction(s, inactive, action, seeded()), /isn't your turn/);
      assert.deepEqual(s, snapshot);
    }
  }
});

test('in play, a piece is paid for only on its player’s turn after the roll, and only Free Paths places any before it', () => {
  const { s, run, at } = builder({ clay: 5, timber: 5, fiber: 5, grain: 5, rock: 5 });
  for (const i of [0, 1]) s.links[run[i]].owner = 0;
  // One of each piece, which player 0 has the cards and the place for.
  const pieces: Action[] = [
    { action: 'link', link: run[2] },
    { action: 'build', corner: at(1) },
    { action: 'upgrade', corner: 0 },
  ];
  const refused = (state: GameState, player: number, why: RegExp, when: string, tried = pieces) => {
    for (const piece of tried) {
      const copy = structuredClone(state);
      assert.throws(() => applyAction(copy, player, piece, seeded()), why, `${piece.action} ${when}`);
    }
  };
  const placed = (state: GameState, when: string) => {
    for (const piece of pieces) {
      assert.doesNotThrow(() => applyAction(structuredClone(state), 0, piece, seeded()), `${piece.action} ${when}`);
    }
  };
  placed(s, 'after the roll');
  refused(s, 1, /isn't your turn/, 'on another player’s turn');

  s.rolled = null;
  refused(s, 0, /Roll the dice first/, 'before the roll');
  refused(s, 1, /isn't your turn/, 'before another player’s roll');

  // An Action Card can be played before the roll, as in the tabletop game. Three of them put nothing on the board...
  const freeTile = (state: GameState) => state.tiles.findIndex((_, t) => t !== state.raider);
  for (const kind of ['cavalry', 'seizure', 'discovery'] as const) {
    const t = structuredClone(s);
    t.players[0].progressCards = [{ kind, bought: 0, revealed: false }];
    applyAction(t, 0, { action: 'playCard', card: 0, resource: 'clay', resources: { clay: 2 } }, seeded());
    if (kind === 'cavalry') {
      refused(t, 0, /Roll the dice first/, 'before the roll, with the Raider to move');
      applyAction(t, 0, { action: 'raider', tile: freeTile(t) }, seeded());
    }
    refused(t, 0, /Roll the dice first/, `before the roll, after ${kind}`);
  }
  // ...and Free Paths puts down its two Paths, free, and nothing more.
  const t = structuredClone(s);
  t.players[0].progressCards = [{ kind: 'freePaths', bought: 0, revealed: false }];
  applyAction(t, 0, { action: 'playCard', card: 0 }, seeded());
  const hand = { ...t.players[0].hand };
  refused(t, 0, /Roll the dice first/, 'before the roll, with free Paths to place', pieces.slice(1));
  refused(t, 1, /isn't your turn/, 'with another player’s free Paths to place');
  for (let i = 0; i < 2; i++) {
    const link = t.links.findIndex((_, l) => l !== run[2] && canBuildLink(t, l, 0));
    applyAction(t, 0, { action: 'link', link }, seeded());
  }
  assert.deepEqual(t.players[0].hand, hand, 'the two Paths cost nothing');
  assert.equal(t.freePaths, 0);
  refused(t, 0, /Roll the dice first/, 'before the roll, once the free Paths are placed');

  // A 7 comes first too: its discards, then the Raider.
  applyAction(s, 0, { action: 'roll' }, dice(3, 4));
  refused(s, 0, /discards/, 'with cards to discard');
  applyAction(s, 0, { action: 'discard', resources: { clay: 3, timber: 3, fiber: 3, grain: 2, rock: 1 } }, seeded());
  refused(s, 0, /Raider/, 'with the Raider to move');
  applyAction(s, 0, { action: 'raider', tile: freeTile(s) }, seeded());
  placed(s, 'once a 7 is dealt with');

  // The turn over, the next player has a roll of their own to make.
  applyAction(s, 0, { action: 'end' }, seeded());
  assert.equal(s.turn, 1);
  refused(s, 0, /isn't your turn/, 'once the turn is over');
  refused(s, 1, /Roll the dice first/, 'before the next player’s roll');
  conservation(s);
});

test('whatever the players try, through whole games, the only pieces placed before a roll are a card’s two free Paths', () => {
  const random = seeded(20261207);
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const indexes = <T>(items: T[], keep: (item: T, i: number) => boolean) =>
    items.map((item, i) => (keep(item, i) ? i : -1)).filter(i => i >= 0);
  /** Something for `p` to try: as often as not a piece, on a spot that would take one of theirs. */
  const attempt = (s: GameState, p: number): Action | undefined => {
    const cards = s.players[p].progressCards;
    const one = <T>(items: T[], action: (item: T) => Action) => {
      const item = pick(items);
      return item === undefined ? undefined : action(item);
    };
    if (s.discards[p]) {
      const resources = emptyHand();
      for (let n = s.discards[p]; n > 0; n--) resources[RESOURCES.find(r => s.players[p].hand[r] > resources[r])!]++;
      return { action: 'discard', resources };
    }
    switch (Math.floor(random() * 12)) {
      case 0:
      case 1:
      case 2:
        return one(
          indexes(s.links, (_, i) => canBuildLink(s, i, p)),
          link => ({ action: 'link', link }),
        );
      case 3:
      case 4:
        return one(
          indexes(s.corners, (_, i) => canBuildOutpost(s, i, p)),
          corner => ({ action: 'build', corner }),
        );
      case 5:
      case 6:
        return one(
          indexes(s.corners, c => c.owner === p && !c.town),
          corner => ({ action: 'upgrade', corner }),
        );
      case 7:
        return one(
          indexes(cards, c => !c.revealed),
          card => ({ action: 'playCard', card, resource: 'rock', resources: { rock: 1, grain: 1 } }),
        );
      case 8:
        return one(
          indexes(s.tiles, (_, t) => t !== s.raider),
          tile => ({ action: 'raider', tile, victim: pick(raidVictims(s, tile, p)) }),
        );
      case 9:
        return one(
          indexes(s.links, (_, i) => canPickUp(s, p, 'link', i)),
          link => ({ action: 'pickup', link }),
        );
      case 10:
        return { action: 'roll' };
      default:
        return { action: 'end' };
    }
  };
  /** How many pieces are on the board, a Town counting as two: the Outpost and its upgrade. */
  const onBoard = (state: GameState) =>
    state.links.filter(l => l.owner !== null).length +
    state.corners.reduce((n, c) => n + Number(c.owner !== null) + Number(c.town), 0);
  /** What the rules refused for want of a roll, by the kind of action. */
  const toldToRoll: Record<string, number> = {};
  let s = inPlay(),
    atTurnStart = onBoard(s),
    pieces = 0,
    freeBeforeRoll = 0,
    games = 0;
  for (let step = 0; step < 6000; step++) {
    if (s.phase === 'over') {
      s = inPlay();
      atTurnStart = onBoard(s);
      games++;
    }
    // Cards for any piece and an Action Card of each kind, so that only the rules are in the way.
    s.players.forEach((player, p) => {
      grant(s, p, { clay: 2, timber: 2, fiber: 1, grain: 3, rock: 3 });
      for (const kind of ['cavalry', 'seizure', 'discovery', 'freePaths'] as const) {
        if (!player.progressCards.some(c => c.kind === kind && !c.revealed)) {
          player.progressCards.push({ kind, bought: 0, revealed: false });
        }
      }
    });
    // Mostly the player whose turn it is, or one with cards to discard.
    const owing = s.discards.findIndex(Boolean);
    const p = owing >= 0 ? owing : random() < 0.8 ? s.turn : Math.floor(random() * s.players.length);
    const action = attempt(s, p);
    if (!action) continue;
    const next = structuredClone(s);
    try {
      applyAction(next, p, action, random);
    } catch (error) {
      if (!(error instanceof GameError)) throw error;
      if (error.message === 'Roll the dice first.') toldToRoll[action.action] = (toldToRoll[action.action] ?? 0) + 1;
      continue;
    }
    const said = `step ${step}: ${JSON.stringify(action)}`;
    const placed = onBoard(next) - onBoard(s);
    if (placed) assert.equal(p, s.turn, `${said} moved a piece out of turn`);
    if (placed > 0) pieces++;
    if (placed && !s.rolled) {
      // A free Path of the card going down, or coming up to be placed elsewhere: no cards change hands.
      assert.match(action.action, /^(link|pickup)$/, `${said} before the roll`);
      assert.ok(placed > 0 ? s.freePaths > 0 : next.freePaths > s.freePaths, `${said} was not a free Path`);
      assert.deepEqual(next.players[p].hand, s.players[p].hand, `${said} moved cards before the roll`);
      assert.ok(onBoard(next) - atTurnStart <= 2, `${said} is a third piece before the roll`);
      if (placed > 0) freeBeforeRoll++;
    }
    if (next.turn !== s.turn) atTurnStart = onBoard(next);
    s = next;
  }
  // The games had pieces to place and turns to end; each kind of piece was tried before a roll, and Free Paths used.
  assert.ok(pieces > 200, `${pieces} pieces`);
  assert.ok(games > 3, `${games} games`);
  assert.ok(freeBeforeRoll > 20, `${freeBeforeRoll} free Paths placed before a roll`);
  for (const kind of ['link', 'build', 'upgrade']) {
    assert.ok(toldToRoll[kind] > 20, `${kind} was refused before the roll ${toldToRoll[kind] ?? 0} times`);
  }
});

test('production uses the sum once, doubles pay once, Towns pay two, Raider blocks', () => {
  const s = inPlay();
  s.corners.forEach(c => {
    c.owner = null;
    c.town = false;
  });
  s.tiles.forEach(t => {
    t.die = 12;
  });
  const t = s.tiles.findIndex(t => YIELD[t.terrain]);
  s.tiles[t].die = 6;
  const r = YIELD[s.tiles[t].terrain]!;
  const c = s.corners.find(c => c.tiles.includes(t))!;
  c.owner = 0;
  c.town = true;
  const before = s.players[0].hand[r];
  applyAction(s, s.turn, { action: 'roll' }, dice(3, 3));
  assert.equal(s.players[0].hand[r], before + 2);
  assert.equal(s.mustRaid, false);
  for (let p = 0; p < 3; p++) {
    assert.ok(viewFor(s, p).log.includes(`${s.players[0].name} received 2 ${r}.`), 'every player is told who got what');
    assert.equal('logRecipients' in viewFor(s, p), false);
  }
  s.rolled = null;
  s.raider = t;
  applyAction(s, s.turn, { action: 'roll' }, dice(3, 3));
  assert.equal(s.players[0].hand[r], before + 2);
  conservation(s);
});

test('what a roll pays is one line, in seat order, and a roll that pays nobody adds none', () => {
  const s = inPlay();
  s.corners.forEach(c => {
    c.owner = null;
    c.town = false;
  });
  s.tiles.forEach(t => {
    t.die = 12;
  });
  const t = s.tiles.findIndex(t => YIELD[t.terrain]);
  const r = YIELD[s.tiles[t].terrain]!;
  s.tiles[t].die = 6;
  const corners = s.corners.filter(c => c.tiles.includes(t));
  corners[0].owner = 2;
  corners[0].town = true;
  corners[1].owner = 0;
  applyAction(s, s.turn, { action: 'roll' }, dice(3, 3));
  const [a, , c] = s.players.map(p => p.name);
  assert.equal(s.log.at(-1), `${a} received 1 ${r}; ${c} received 2 ${r}.`);
  s.rolled = null;
  const lines = s.log.length;
  applyAction(s, s.turn, { action: 'roll' }, dice(4, 4));
  assert.equal(s.log.length, lines + 1, 'only the roll');
});

test('private log lines go to a seat, not to a name', () => {
  const s = lobby();
  s.players[0].name = 'Same';
  s.players[1].name = 'Same';
  s.log = ['You stole 1 fiber from Other.', 'Other stole 1 timber from you.', 'Same built a Path.'];
  s.logRecipients = { 0: 0, 1: 1 };
  const saved = JSON.parse(JSON.stringify(s));
  assert.deepEqual(viewFor(saved, 0).log, [s.log[0], s.log[2]]);
  assert.deepEqual(viewFor(saved, 1).log, [s.log[1], s.log[2]]);
  assert.deepEqual(viewFor(saved, 2).log, [s.log[2]]);
});

test('shortage pays nobody with multiple recipients and pays remainder to a sole recipient', () => {
  for (const multiple of [false, true]) {
    const s = inPlay();
    s.corners.forEach(c => {
      c.owner = null;
    });
    s.tiles.forEach(t => {
      t.die = 12;
    });
    const t = s.tiles.findIndex(t => YIELD[t.terrain]);
    const r = YIELD[s.tiles[t].terrain]!;
    s.tiles[t].die = 6;
    const corners = s.corners.filter(c => c.tiles.includes(t));
    corners[0].owner = 0;
    corners[0].town = true;
    if (multiple) corners[1].owner = 1;
    s.supply[r] = 1;
    const before = s.players[0].hand[r];
    const lines = s.log.length;
    applyAction(s, s.turn, { action: 'roll' }, dice(2, 4));
    assert.equal(s.players[0].hand[r], before + (multiple ? 0 : 1));
    const rolled = s.log.slice(lines);
    assert.equal(
      rolled.some(line => line.includes(' received ')),
      !multiple,
    );
    if (!multiple) assert.ok(rolled.includes(`${s.players[0].name} received 1 ${r}.`));
  }
});

test("a shortage that pays nobody is in everyone's log, with what was owed and what is left", () => {
  // [who is owed some, what the supply holds, the log line, if any]. Player 0 has a Town, player 1 an Outpost.
  for (const [owners, left, says] of [
    [[0, 1], 2, '3 owed, 2 in the supply'],
    [[0, 1], 0, '3 owed, 0 in the supply'],
    [[0], 0, '2 owed, 0 in the supply'],
    [[0], 1, null],
    [[0, 1], 3, null],
  ] as const) {
    const s = inPlay();
    s.corners.forEach(c => {
      c.owner = null;
      c.town = false;
    });
    s.tiles.forEach(t => {
      t.die = 12;
    });
    const t = s.tiles.findIndex((t, i) => YIELD[t.terrain] && i !== s.raider);
    const r = YIELD[s.tiles[t].terrain]!;
    s.tiles[t].die = 6;
    const corners = s.corners.filter(c => c.tiles.includes(t));
    for (const owner of owners) {
      corners[owner].owner = owner;
      corners[owner].town = owner === 0;
    }
    s.supply[r] = left;
    applyAction(s, s.turn, { action: 'roll' }, dice(2, 4));
    const expected = says ? [`${r[0].toUpperCase()}${r.slice(1)} ran short: ${says}, so nobody got any.`] : [];
    for (let p = 0; p < 3; p++) {
      assert.deepEqual(
        viewFor(s, p).log.filter(line => line.includes('ran short')),
        expected,
      );
    }
    assert.equal(s.supply[r], says ? left : 0);
  }
});

test('seven blocks actions until exact chosen discards and Raider theft resolve', () => {
  const s = inPlay(),
    p = s.turn,
    victim = (p + 1) % 3;
  grant(s, p, { timber: 9 });
  grant(s, victim, { rock: 7 });
  applyAction(s, p, { action: 'roll' }, dice(3, 4));
  assert.equal(s.discards[p], 4);
  assert.equal(s.discards[victim], 0);
  assert.throws(() => applyAction(s, p, { action: 'end' }, seeded()), /discards/);
  assert.throws(() => applyAction(s, p, { action: 'discard', resources: { timber: 3 } }, seeded()), /exactly 4/);
  applyAction(s, p, { action: 'discard', resources: { timber: 4 } }, seeded());
  const discarded = `${s.players[p].name} discarded 4 timber.`;
  assert.equal(s.log.at(-1), discarded);
  s.players.forEach((_, i) => assert.ok(viewFor(s, i).log.includes(discarded), 'every player is told what went back'));
  const t = s.corners.find(c => c.owner === victim)!.tiles.find(t => t !== s.raider)!;
  assert.throws(() => applyAction(s, p, { action: 'raider', tile: s.raider! }, seeded()), /different/);
  applyAction(s, p, { action: 'raider', tile: t, victim }, seeded());
  assert.equal(s.players[p].hand.rock, 1);
  assert.equal(s.players[victim].hand.rock, 6);
  conservation(s);
  const [thief, robbed] = [s.players[p].name, s.players[victim].name];
  const other = 3 - p - victim;
  assert.equal(viewFor(s, p).log.at(-2), `You stole 1 rock from ${robbed}.`);
  assert.equal(viewFor(s, victim).log.at(-2), `${thief} stole 1 rock from you.`);
  assert.equal(
    viewFor(s, other).log.at(-2),
    `${thief} stole a resource from ${robbed}.`,
    'the others are not told what was taken',
  );
  for (let i = 0; i < 3; i++) assert.equal(viewFor(s, i).log.filter(line => line.includes(' stole')).length, 1);
});

test('a second-round starting Outpost tells everyone what it received, and what it gave back if picked up', () => {
  const s = started(3);
  const place = () => {
    const corner = s.corners.findIndex(
      (c, i) => cornerOpen(s, i) && c.tiles.filter(t => YIELD[s.tiles[t].terrain]).length >= 2,
    );
    const p = setupPlayer(s);
    applyAction(s, p, { action: 'place', corner }, seeded());
    return { p, corner, name: s.players[p].name };
  };
  const first = place();
  assert.equal(s.log.at(-1), `${first.name} placed a starting Outpost.`, 'the first round pays nothing');
  applyAction(s, first.p, { action: 'pickup', corner: first.corner }, seeded());
  assert.equal(s.log.at(-1), `${first.name} picked up their starting Outpost.`);
  while (s.setupStep < s.players.length) {
    const { p, corner } = place();
    const link = s.links.findIndex(l => l.owner === null && (l.a === corner || l.b === corner));
    applyAction(s, p, { action: 'link', link }, seeded());
    applyAction(s, p, { action: 'end' }, seeded());
  }
  const before = { ...s.supply };
  const { p, corner, name } = place();
  const paid = emptyHand();
  for (const t of s.corners[corner].tiles) {
    const r = YIELD[s.tiles[t].terrain];
    if (r) paid[r]++;
  }
  const received = `${name} placed a starting Outpost and received ${describeBundle(paid)}.`;
  for (let i = 0; i < 3; i++) assert.equal(viewFor(s, i).log.at(-1), received);
  applyAction(s, p, { action: 'pickup', corner }, seeded());
  assert.equal(s.log.at(-1), `${name} picked up their starting Outpost and returned ${describeBundle(paid)}.`);
  assert.deepEqual(s.supply, before);
});

test('supply rates depend on structure ownership; stock, costs, and no gifts enforced', () => {
  const s = actionState(),
    p = s.turn;
  s.corners.forEach(c => {
    c.owner = null;
  });
  grant(s, p, { clay: 10 });
  assert.equal(supplyRate(s, p, 'clay'), 4);
  applyAction(s, p, { action: 'supply', give: 'clay', get: 'rock' }, seeded());
  assert.equal(s.players[p].hand.clay, 6);
  const traded = `${s.players[p].name} traded 4 clay to the supply for 1 rock.`;
  assert.equal(s.log.at(-1), traded);
  s.players.forEach((_, i) => assert.ok(viewFor(s, i).log.includes(traded), 'every player is told of the trade'));
  s.corners[s.posts.find(post => post.resource === null)!.corners[0]].owner = p;
  assert.equal(supplyRate(s, p, 'clay'), 3);
  s.corners[s.posts.find(post => post.resource === 'clay')!.corners[0]].owner = p;
  assert.equal(supplyRate(s, p, 'clay'), 2);
  for (const offer of [
    { give: { clay: 1 }, want: {} },
    { give: { clay: 3 }, want: { clay: 1 } },
  ]) {
    assert.throws(() => applyAction(s, p, { action: 'offer', ...offer }, seeded()), /gifts/);
  }
  // The rate is paid in full, and the supply can't give what it has run out of.
  grant(s, p, { clay: 1 });
  assert.throws(() => applyAction(s, p, { action: 'supply', give: 'clay', get: 'rock' }, seeded()), /need 2 clay/);
  grant(s, p, { clay: 2 });
  const other = (p + 1) % 3;
  grant(s, other, { rock: s.supply.rock + s.players[other].hand.rock });
  assert.equal(s.supply.rock, 0);
  assert.throws(
    () => applyAction(s, p, { action: 'supply', give: 'clay', get: 'rock' }, seeded()),
    /supply must have rock/,
  );
  assert.equal(s.players[p].hand.clay, 2);
  conservation(s);
});

test('trades require the active player, valid quantities and resources still in both hands', () => {
  const s = actionState(),
    p = s.turn,
    a = (p + 1) % 3,
    b = (p + 2) % 3;
  grant(s, a, { clay: 2 });
  grant(s, b, { rock: 1 });
  grant(s, p, { rock: 1 });
  applyAction(s, a, { action: 'offer', give: { clay: 2 }, want: { rock: 1 } }, seeded());
  assert.throws(() => applyAction(s, b, { action: 'accept', offer: s.offers[0].id }, seeded()), /turn/);
  applyAction(s, p, { action: 'accept', offer: s.offers[0].id }, seeded());
  assert.equal(s.players[p].hand.clay, 2);
  conservation(s);
  assert.throws(
    () => applyAction(s, p, { action: 'offer', give: { clay: -1 }, want: { rock: 1 } }, seeded()),
    /Invalid/,
  );
  // An offer stands while either side spends what it names; the trade is refused when it comes to it.
  for (const short of [a, p]) {
    grant(s, a, { clay: 2 });
    grant(s, p, { rock: 1 });
    applyAction(s, a, { action: 'offer', give: { clay: 2 }, want: { rock: 1 } }, seeded());
    grant(s, short, short === a ? { clay: 1 } : {});
    const before = structuredClone(s);
    assert.throws(() => applyAction(s, p, { action: 'accept', offer: s.offers[0].id }, seeded()), /still have/);
    assert.deepEqual(s, before);
  }
});

test('Paths cannot cross opponents, costs return to supply, piece limits apply', () => {
  const s = actionState(),
    p = s.turn;
  s.corners.forEach(c => {
    c.owner = null;
  });
  s.links.forEach(l => {
    l.owner = null;
  });
  const run = path(s, 16);
  s.links[run[0]].owner = p;
  grant(s, p, { clay: 3, timber: 3 });
  applyAction(s, p, { action: 'link', link: run[1] }, seeded());
  assert.equal(s.players[p].hand.clay, 2);
  const second = s.links[run[1]],
    third = s.links[run[2]];
  const joint = [second.a, second.b].find(c => c === third.a || c === third.b)!;
  s.corners[joint].owner = (p + 1) % 3;
  assert.equal(canBuildLink(s, run[2], p), false);
  s.corners[joint].owner = null;
  run.slice(0, 15).forEach(i => {
    s.links[i].owner = p;
  });
  assert.throws(() => applyAction(s, p, { action: 'link', link: run[15] }, seeded()), /pieces/);
  conservation(s);
});

test('Town costs and structure inventories, including returning an Outpost on upgrade', () => {
  const s = actionState(),
    p = s.turn;
  const c = s.corners.findIndex(c => c.owner === p);
  grant(s, p, { rock: 3, grain: 2 });
  const before = points(s, p);
  applyAction(s, p, { action: 'upgrade', corner: c }, seeded());
  assert.equal(points(s, p), before + 1);
  assert.equal(handSize(s.players[p].hand), 0);
  conservation(s);
  const targets = s.corners.filter(c => c.owner === null).slice(0, 3);
  targets.forEach(c => {
    c.owner = p;
    c.town = true;
  });
  const other = s.corners.findIndex(c => c.owner === p && !c.town);
  assert.throws(() => applyAction(s, p, { action: 'upgrade', corner: other }, seeded()), /Town pieces/);
});

test('pieces left to place count down from the limits, and an upgrade gives the Outpost back', () => {
  const s = actionState(),
    p = s.turn;
  const left = () => (['path', 'outpost', 'town'] as const).map(kind => piecesLeft(s, p, kind));
  assert.deepEqual(left(), [13, 3, 4], 'two Outposts and two Paths are down after setup');
  grant(s, p, { rock: 3, grain: 2 });
  applyAction(s, p, { action: 'upgrade', corner: s.corners.findIndex(c => c.owner === p) }, seeded());
  assert.deepEqual(left(), [13, 4, 3]);
  s.links.forEach(l => {
    l.owner = p;
  });
  assert.equal(piecesLeft(s, p, 'path'), 0, 'never below none');
  assert.deepEqual(
    (['path', 'outpost', 'town'] as const).map(kind => piecesLeft(s, (p + 1) % 3, kind)),
    [15, 3, 4],
    'each player has their own',
  );
});

test('Progress deck is finite, private, purchased with correct resources, and new Action Cards wait', () => {
  const s = actionState(),
    p = s.turn;
  grant(s, p, { rock: 1, grain: 1, fiber: 1 });
  s.deck = ['cavalry'];
  applyAction(s, p, { action: 'buyProgress' }, seeded());
  assert.equal(s.deck.length, 0);
  assert.equal(handSize(s.players[p].hand), 0);
  assert.throws(() => applyAction(s, p, { action: 'playCard', card: 0 }, seeded()), /turn you took/);
  assert.throws(() => applyAction(s, p, { action: 'buyProgress' }, seeded()), /empty/);
  const v = viewFor(s, (p + 1) % 3);
  assert.equal('deck' in v, false);
  assert.equal('progressCards' in v.players[p], false);
  assert.equal(v.players[p].progressCount, 1);
  assert.ok(!JSON.stringify(v).includes('secret'));
  conservation(s);
});

test('Cavalry can precede rolling, moves Raider without discards, awards Strongest Force and limits Action Cards', () => {
  const s = cardState('cavalry'),
    p = s.turn;
  s.players[p].cavalry = 2;
  grant(s, p, { timber: 9 });
  applyAction(s, p, { action: 'playCard', card: 0 }, seeded());
  assert.equal(s.forceHolder, p);
  assert.ok(s.mustRaid);
  assert.ok(s.discards.every(n => n === 0));
  assert.throws(() => applyAction(s, p, { action: 'roll' }, dice(1, 1)), /Raider/);
  const t = s.tiles.findIndex(
    (_, t) => t !== s.raider && !s.corners.some(c => c.owner !== null && c.owner !== p && c.tiles.includes(t)),
  );
  applyAction(s, p, { action: 'raider', tile: t }, seeded());
  applyAction(s, p, { action: 'roll' }, dice(1, 1));
  assert.throws(() => applyAction(s, p, { action: 'playCard', card: 0 }, seeded()), /only one/);
  conservation(s);
});

test('Resource Seizure takes every opponent’s selected resource and Discovery takes two available cards', () => {
  const s = cardState('seizure'),
    p = s.turn;
  s.players.forEach((_, i) => grant(s, i, { clay: i + 1 }));
  applyAction(s, p, { action: 'playCard', card: 0, resource: 'clay' }, seeded());
  assert.equal(s.players[p].hand.clay, 6);
  conservation(s);

  const d = cardState('discovery'),
    q = d.turn,
    before = d.players[q].hand.rock;
  assert.throws(() => applyAction(d, q, { action: 'playCard', card: 0, resources: { rock: 3 } }, seeded()), /two/);
  applyAction(d, q, { action: 'playCard', card: 0, resources: { rock: 2 } }, seeded());
  assert.equal(d.players[q].hand.rock, before + 2);
  const took = `${d.players[q].name} took 2 rock from the supply.`;
  assert.deepEqual(d.log.slice(-2), [took, `${d.players[q].name} played Resource Discovery.`]);
  d.players.forEach((_, i) => assert.ok(viewFor(d, i).log.includes(took), 'every player is told what was taken'));
  conservation(d);
});

test('Free Paths resolves before roll and stops at remaining piece count', () => {
  const s = cardState('freePaths'),
    p = s.turn;
  const before = { ...s.players[p].hand };
  applyAction(s, p, { action: 'playCard', card: 0 }, seeded());
  assert.equal(s.freePaths, 2);
  assert.throws(() => applyAction(s, p, { action: 'roll' }, dice(1, 1)), /free Paths/);
  for (let i = 0; i < 2; i++) {
    applyAction(s, p, { action: 'link', link: s.links.findIndex((_, i) => canBuildLink(s, i, p)) }, seeded());
  }
  assert.deepEqual(s.players[p].hand, before);
  assert.equal(s.freePaths, 0);
  conservation(s);

  const t = cardState('freePaths'),
    q = t.turn;
  t.links.forEach(l => {
    l.owner = null;
  });
  t.corners.forEach(c => {
    c.owner = null;
  });
  const run = path(t, 15);
  run.slice(0, 14).forEach(i => {
    t.links[i].owner = q;
  });
  applyAction(t, q, { action: 'playCard', card: 0 }, seeded());
  applyAction(t, q, { action: 'link', link: run[14] }, seeded());
  assert.equal(t.freePaths, 0);
});

test('Longest Pathway counts trails, blocks at opposing structures, and awards the five-edge bonus', () => {
  const s = actionState(),
    p = s.turn;
  s.corners.forEach(c => {
    c.owner = null;
  });
  s.links.forEach(l => {
    l.owner = null;
  });
  const run = path(s, 6);
  run.slice(0, 4).forEach(i => {
    s.links[i].owner = p;
  });
  grant(s, p, { clay: 2, timber: 2 });
  applyAction(s, p, { action: 'link', link: run[4] }, seeded());
  assert.equal(longestPathway(s, p), 5);
  assert.equal(s.pathwayHolder, p);
  const a = s.links[run[2]],
    b = s.links[run[3]];
  const joint = [a.a, a.b].find(c => c === b.a || c === b.b)!;
  s.corners[joint].owner = (p + 1) % 3;
  assert.equal(longestPathway(s, p), 3);
  applyAction(s, p, { action: 'link', link: run[5] }, seeded());
  assert.equal(s.pathwayHolder, null);
});

test('Achievements remain hidden below ten, newly bought ones win immediately, only on own turn', () => {
  const s = actionState(),
    p = s.turn;
  s.corners.forEach(c => {
    c.owner = null;
    c.town = false;
  });
  s.corners.slice(0, 4).forEach(c => {
    c.owner = p;
    c.town = true;
  });
  assert.equal(points(s, p), 8);
  s.deck = ['achievement', 'achievement'];
  grant(s, p, { rock: 2, grain: 2, fiber: 2 });
  applyAction(s, p, { action: 'buyProgress' }, seeded());
  assert.equal(s.winner, null);
  assert.equal(points(s, p, true), 9);
  assert.equal(viewFor(s, p).progressCards[0].kind, 'achievement');
  const shown = viewFor(s, (p + 1) % 3).players[p];
  assert.deepEqual([shown.points, shown.progressCount, shown.played], [8, 1, []], 'the others see a card, not a Point');
  applyAction(s, p, { action: 'buyProgress' }, seeded());
  assert.equal(s.winner, p);
  assert.equal(points(s, p), 10);
  assert.ok(s.players[p].progressCards.every(c => c.revealed));

  const t = actionState(),
    q = t.turn,
    next = (q + 1) % 3;
  t.players[next].progressCards = Array.from({ length: 8 }, () => ({
    kind: 'achievement' as const,
    bought: 0,
    revealed: false,
  }));
  grant(t, q, { clay: 1 });
  applyAction(t, q, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } }, seeded());
  assert.equal(t.winner, null);
  assert.equal(viewFor(t, q).players[next].points, 2, 'ten Points are not shown before their turn comes');
  applyAction(t, q, { action: 'end' }, seeded());
  assert.equal(t.winner, next);
  assert.equal(viewFor(t, q).players[next].points, 10);
});

test('colors can be selected without duplicates, and lavender is offered in three-player games', () => {
  const s = lobby();
  applyAction(s, 0, { action: 'color', color: 2 }, seeded());
  assert.deepEqual(
    s.players.map(p => p.color),
    [2, 1, 0],
  );
  applyAction(s, 0, { action: 'color', color: 3 }, seeded());
  assert.deepEqual(
    s.players.map(p => p.color),
    [3, 1, 0],
  );
  assert.throws(() => applyAction(s, 0, { action: 'color', color: 4 }, seeded()), /four colors/);
  assert.throws(() => applyAction(s, 0, { action: 'color', color: -1 }, seeded()), /four colors/);
  addPlayer(s, 'Fourth', 'fourth');
  assert.equal(new Set(s.players.map(p => p.color)).size, 4);
});

test('any seated player can start the game, once there are enough players', () => {
  for (const player of [0, 1, 2, 3]) {
    const s = lobby(4);
    applyAction(s, player, { action: 'start' }, seeded());
    assert.equal(s.phase, 'setup', `player ${player} starts it`);
  }
  for (const player of [0, 1]) {
    const s = lobby(2);
    assert.throws(() => applyAction(s, player, { action: 'start' }, seeded()), /at least 3 players/);
    assert.equal(s.phase, 'lobby');
  }
});

test('any color can be chosen before the other players join, and newcomers take a free one', () => {
  const s = lobby(1);
  // Alone in the lobby, the first player can still take the last color.
  applyAction(s, 0, { action: 'color', color: 3 }, seeded());
  addPlayer(s, 'Bo', 'bo');
  addPlayer(s, 'Cy', 'cy');
  assert.deepEqual(
    s.players.map(p => p.color),
    [3, 0, 1],
  );
  // A second player can take a color nobody holds yet.
  applyAction(s, 1, { action: 'color', color: 2 }, seeded());
  addPlayer(s, 'Di', 'di');
  assert.deepEqual(
    s.players.map(p => p.color),
    [3, 2, 1, 0],
  );
});

test('a three-player game can start holding lavender and keeps its colors', () => {
  const s = lobby();
  applyAction(s, 2, { action: 'color', color: 3 }, seeded());
  applyAction(s, 0, { action: 'start' }, seeded());
  assert.equal(s.phase, 'setup');
  assert.deepEqual(
    viewFor(s, 0).players.map(p => p.color),
    [0, 1, 3],
  );
});

test('a color goes to the first player who chooses it; unchosen seats give way', () => {
  const s = lobby();
  applyAction(s, 0, { action: 'color', color: 2 }, seeded());
  applyAction(s, 1, { action: 'color', color: 0 }, seeded());
  assert.deepEqual(
    s.players.map(p => p.color),
    [2, 0, 1],
  );
  assert.throws(() => applyAction(s, 2, { action: 'color', color: 2 }, seeded()), /Player 0 already chose/);
  assert.throws(() => applyAction(s, 0, { action: 'color', color: 0 }, seeded()), /Player 1 already chose/);
  // Choosing your own color again is harmless, and a player may still move to a free color.
  applyAction(s, 0, { action: 'color', color: 2 }, seeded());
  applyAction(s, 2, { action: 'color', color: 1 }, seeded());
  assert.deepEqual(
    s.players.map(p => p.color),
    [2, 0, 1],
  );
});

test('Longest Pathway retains a tied holder, becomes unheld after a break, and transfers to a unique leader', () => {
  // Three disjoint straight pathways isolate bonus ownership from board geometry.
  const s = actionState(),
    p = s.turn,
    other = (p + 1) % 3;
  s.corners = Array.from({ length: 21 }, (_, i) => ({ x: i, y: 0, tiles: [], owner: null, town: false }));
  s.links = Array.from({ length: 18 }, (_, i) => {
    const start = Math.floor(i / 6) * 7 + (i % 6);
    return { a: start, b: start + 1, owner: i < 5 ? p : i >= 6 && i < 11 ? other : null };
  });
  s.posts = [];
  s.pathwayHolder = p;
  grant(s, p, { clay: 1, timber: 1 });
  // A build refreshes bonuses, preserving an existing tie.
  s.corners[14].owner = p;
  applyAction(s, p, { action: 'link', link: 12 }, seeded());
  assert.equal(s.pathwayHolder, p);
  s.corners[3].owner = other;
  grant(s, p, { clay: 1, timber: 1 });
  applyAction(s, p, { action: 'link', link: 13 }, seeded());
  assert.equal(s.pathwayHolder, other);
  // The holder now breaks below five and no pathway qualifies.
  s.corners[10].owner = p;
  grant(s, p, { clay: 1, timber: 1 });
  applyAction(s, p, { action: 'link', link: 14 }, seeded());
  assert.equal(s.pathwayHolder, null);
});

test('closed pathways count each Path once and branches cannot reuse an edge', () => {
  const s = actionState();
  s.corners.forEach(c => {
    c.owner = null;
  });
  s.links.forEach(l => {
    l.owner = null;
  });
  const tile = 18;
  const corners = new Set(s.corners.map((c, i) => (c.tiles.includes(tile) ? i : -1)));
  s.links
    .filter(l => corners.has(l.a) && corners.has(l.b))
    .forEach(l => {
      l.owner = 0;
    });
  assert.equal(longestPathway(s, 0), 6);
  const branch = s.links.find(l => l.owner === null && (corners.has(l.a) || corners.has(l.b)))!;
  branch.owner = 0;
  assert.equal(longestPathway(s, 0), 7);
});

test('Strongest Force retains ties and transfers only to a larger played cavalry', () => {
  const s = cardState('cavalry'),
    p = s.turn,
    other = (p + 1) % 3;
  s.players[p].cavalry = 2;
  s.players[other].cavalry = 3;
  s.forceHolder = other;
  applyAction(s, p, { action: 'playCard', card: 0 }, seeded());
  assert.equal(s.forceHolder, other);
  s.mustRaid = false;
  s.actionPlayed = false;
  s.turnNumber++;
  s.players[p].progressCards.push({ kind: 'cavalry', bought: 0, revealed: false });
  applyAction(s, p, { action: 'playCard', card: 1 }, seeded());
  assert.equal(s.forceHolder, p);
});

test('malformed indices and unknown resources do not mutate a working game', () => {
  const s = actionState(),
    p = s.turn;
  for (const bad of [
    { action: 'raider', tile: 'length' },
    { action: 'link', link: -1 },
    { action: 'playCard', card: 1.5 },
  ]) {
    const before = JSON.stringify(s);
    assert.throws(() => applyAction(s, p, bad as any, seeded()), /valid/);
    assert.equal(JSON.stringify(s), before);
  }
  const before = JSON.stringify(s);
  assert.throws(
    () => applyAction(s, p, { action: 'offer', give: { gold: 1 } as any, want: { clay: 1 } }, seeded()),
    /Invalid/,
  );
  assert.equal(JSON.stringify(s), before);
});

test('every setup turn requires a free Outpost and adjacent Path before advancing, for three or four players', () => {
  for (const count of [3, 4]) {
    const s = started(count);
    for (let step = 0; step < count * 2; step++) {
      const player = setupPlayer(s);
      assert.throws(
        () => applyAction(s, player, { action: 'link', link: s.links.findIndex(l => l.owner === null) }, seeded()),
        /new Outpost/,
      );
      const corner = s.corners.findIndex((_, i) => cornerOpen(s, i));
      applyAction(s, player, { action: 'place', corner }, seeded());
      assert.equal(setupPlayer(s), player, 'placing the Outpost must not pass the turn');
      assert.equal(s.setupStep, step);
      assert.throws(() => applyAction(s, player, { action: 'end' }, seeded()), /Outpost and its Path/);
      const remote = s.links.findIndex(l => l.owner === null && l.a !== corner && l.b !== corner);
      assert.throws(() => applyAction(s, player, { action: 'link', link: remote }, seeded()), /adjacent/);
      const hand = { ...s.players[player].hand };
      const link = s.links.findIndex(l => l.owner === null && (l.a === corner || l.b === corner));
      applyAction(s, player, { action: 'link', link }, seeded());
      assert.deepEqual(s.players[player].hand, hand, 'starting Paths cost no resources');
      assert.equal(s.setupStep, step, 'the turn waits for its player to end it');
      applyAction(s, player, { action: 'end' }, seeded());
      assert.equal(s.setupStep, step + 1);
    }
    for (let player = 0; player < count; player++) {
      assert.equal(s.corners.filter(c => c.owner === player).length, 2);
      assert.equal(s.links.filter(l => l.owner === player).length, 2);
    }
    assert.equal(s.phase, 'play');
    conservation(s);
  }
});

test('server rejects all trade actions before production completes or while effects are unresolved', () => {
  const blocked: Partial<GameState>[] = [
    { phase: 'lobby' },
    { phase: 'setup' },
    { phase: 'over' },
    { rolled: null },
    { mustRaid: true },
    { discards: [0, 1, 0] },
    { freePaths: 1 },
  ];
  /** A turn with an offer open each way: the other player's, and the active player's that they accepted. */
  const table = () => {
    const s = actionState(),
      p = s.turn,
      other = (p + 1) % 3;
    grant(s, p, { clay: 4 });
    grant(s, other, { timber: 2 });
    s.offers = [
      { id: 1, from: other, give: { timber: 1 }, want: { clay: 1 } },
      { id: 2, from: p, give: { clay: 1 }, want: { timber: 1 }, accepted: [other] },
    ];
    return { s, p, other };
  };
  const { p, other } = table();
  const actions: Action[] = [
    { action: 'offer', give: { clay: 1 }, want: { timber: 1 } },
    { action: 'accept', offer: 1 },
    { action: 'reject', offer: 1 },
    { action: 'trade', offer: 2, player: other },
    { action: 'supply', give: 'clay', get: 'rock' },
    { action: 'cancelOffer' },
  ];
  // Each of them goes through while trading is open, so below it is the state of the game that stops it.
  for (const action of actions) applyAction(table().s, p, action, seeded());
  for (const change of blocked) {
    const { s } = table();
    Object.assign(s, change);
    for (const action of actions) {
      const before = structuredClone(s);
      assert.throws(() => applyAction(s, p, action, seeded()));
      assert.deepEqual(s, before, 'rejected trade must not transfer resources or change offers');
    }
  }
});

test('either side can initiate player trades, but every acceptance involves the active player', () => {
  const s = actionState(),
    active = s.turn,
    a = (active + 1) % 3,
    b = (active + 2) % 3;
  grant(s, active, { clay: 4 });
  grant(s, a, { timber: 3 });
  grant(s, b, { rock: 3 });
  applyAction(s, a, { action: 'offer', give: { timber: 1 }, want: { clay: 1 } }, seeded());
  const first = s.offers[0].id;
  assert.throws(() => applyAction(s, b, { action: 'accept', offer: first }, seeded()), /whose turn/);
  applyAction(s, active, { action: 'accept', offer: first }, seeded());
  applyAction(s, active, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } }, seeded());
  applyAction(s, b, { action: 'accept', offer: s.offers[0].id }, seeded());
  applyAction(s, active, { action: 'trade', offer: s.offers[0].id, player: b }, seeded());
  assert.equal(s.players[active].hand.timber, 1);
  assert.equal(s.players[active].hand.rock, 1);
  applyAction(s, a, { action: 'offer', give: { timber: 1 }, want: { clay: 1 } }, seeded());
  applyAction(s, active, { action: 'end' }, seeded());
  assert.equal(s.offers.length, 0);
  conservation(s);
});

test('an offer lists who rejected it and goes once everyone it is open to has', () => {
  for (const count of [3, 4]) {
    const s = inPlay(count);
    s.rolled = [1, 1];
    const active = s.turn;
    const others = [...Array(count).keys()].filter(i => i !== active);
    grant(s, active, { clay: 1 });
    applyAction(s, active, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } }, seeded());
    const { id } = s.offers[0];
    assert.throws(() => applyAction(s, active, { action: 'reject', offer: id }, seeded()), /another player/);
    others.forEach((player, n) => {
      // Rejecting takes no cards: these players may hold none of what is wanted.
      applyAction(s, player, { action: 'reject', offer: id }, seeded());
      if (n === others.length - 1) return;
      assert.deepEqual(s.offers[0].rejected, others.slice(0, n + 1));
      assert.throws(() => applyAction(s, player, { action: 'reject', offer: id }, seeded()), /already rejected/);
      assert.throws(() => applyAction(s, player, { action: 'accept', offer: id }, seeded()), /already rejected/);
    });
    assert.deepEqual(s.offers, []);
    const line = `Your offer of 1 clay for 1 rock was rejected by ${others.map(i => s.players[i].name).join(', ')}.`;
    for (let i = 0; i < count; i++) {
      assert.equal(viewFor(s, i).log.includes(line), i === active, 'only its maker is told');
    }
    conservation(s);
  }
});

test('a rejection leaves the offer open to the others, and a new offer starts with none', () => {
  const s = actionState(),
    active = s.turn,
    a = (active + 1) % 3,
    b = (active + 2) % 3;
  grant(s, active, { clay: 1 });
  grant(s, b, { rock: 1 });
  applyAction(s, active, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } }, seeded());
  applyAction(s, a, { action: 'reject', offer: s.offers[0].id }, seeded());
  applyAction(s, active, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } }, seeded());
  assert.equal(s.offers[0].rejected, undefined);
  applyAction(s, a, { action: 'reject', offer: s.offers[0].id }, seeded());
  applyAction(s, b, { action: 'accept', offer: s.offers[0].id }, seeded());
  applyAction(s, active, { action: 'trade', offer: s.offers[0].id, player: b }, seeded());
  assert.equal(s.players[active].hand.rock, 1);
  assert.deepEqual(s.offers, []);
  conservation(s);
});

test('an offer to the active player goes once they reject it, and nobody else can, or touches other offers', () => {
  const s = actionState(),
    active = s.turn,
    a = (active + 1) % 3,
    b = (active + 2) % 3;
  grant(s, a, { timber: 1 });
  grant(s, b, { rock: 1 });
  applyAction(s, a, { action: 'offer', give: { timber: 1 }, want: { clay: 1 } }, seeded());
  applyAction(s, b, { action: 'offer', give: { rock: 1 }, want: { clay: 1 } }, seeded());
  const [first, second] = s.offers;
  assert.throws(() => applyAction(s, b, { action: 'reject', offer: first.id }, seeded()), /whose turn/);
  applyAction(s, active, { action: 'reject', offer: first.id }, seeded());
  assert.deepEqual(s.offers, [second]);
  assert.match(viewFor(s, a).log.at(-1)!, /^Your offer of 1 timber for 1 clay was rejected by /);
  assert.throws(() => applyAction(s, active, { action: 'reject', offer: first.id }, seeded()), /current offer/);
});

/** Player `s.turn` offers 1 clay for 1 rock at time 0 to three others, who each hold a rock. */
function offered() {
  const s = inPlay(4);
  s.rolled = [1, 1];
  const active = s.turn;
  const others = [1, 2, 3].map(i => (active + i) % 4);
  s.players.forEach((_, i) => grant(s, i, {}));
  grant(s, active, { clay: 1 });
  for (const i of others) grant(s, i, { rock: 1 });
  const act = (player: number, action: Action) => applyAction(s, player, action, seeded(), 0);
  act(active, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } });
  return { s, active, others, act, offer: s.offers[0].id };
}

test('accepting the active player’s offer moves nothing until they choose whom to trade with', () => {
  const {
    s,
    active,
    others: [a, b, c],
    act,
    offer,
  } = offered();
  const hands = structuredClone(s.players.map(p => p.hand));
  assert.throws(() => act(active, { action: 'trade', offer, player: a }), /has accepted/);
  act(a, { action: 'accept', offer });
  act(b, { action: 'accept', offer });
  assert.deepEqual(
    s.players.map(p => p.hand),
    hands,
  );
  assert.deepEqual(s.offers[0].accepted, [a, b]);
  assert.equal(s.offers[0].expiresAt, OFFER_TTL_MS, 'the third can still answer');
  assert.throws(() => act(a, { action: 'accept', offer }), /already accepted/);
  assert.throws(() => act(a, { action: 'trade', offer, player: a }), /isn't your turn/);
  assert.throws(() => act(active, { action: 'trade', offer, player: c }), /has accepted/);
  for (const player of ['length', null, 1.5]) {
    assert.throws(() => act(active, { action: 'trade', offer, player } as any), /has accepted/);
  }
  assert.throws(() => act(active, { action: 'trade', offer: offer + 1, player: a }), /current offer/);
  act(active, { action: 'trade', offer, player: b });
  assert.equal(s.players[b].hand.clay, 1);
  assert.equal(s.players[b].hand.rock, 0);
  assert.equal(s.players[a].hand.rock, 1);
  assert.equal(s.players[active].hand.rock, 1);
  assert.equal(s.players[active].hand.clay, 0);
  assert.deepEqual(s.offers, []);
  assert.equal(s.log.at(-1), `${s.players[active].name} traded 1 clay to ${s.players[b].name} for 1 rock.`);
});

test('an acceptance needs the cards, can be changed to a rejection, and is checked again at the trade', () => {
  const {
    s,
    active,
    others: [a, b, c],
    act,
    offer,
  } = offered();
  grant(s, c, {});
  assert.throws(() => act(c, { action: 'accept', offer }), /don’t have/);
  act(a, { action: 'accept', offer });
  act(b, { action: 'accept', offer });
  act(a, { action: 'reject', offer });
  assert.deepEqual(s.offers[0].accepted, [b]);
  assert.deepEqual(s.offers[0].rejected, [a]);
  assert.throws(() => act(active, { action: 'trade', offer, player: a }), /has accepted/);
  assert.throws(() => act(a, { action: 'accept', offer }), /already rejected/);
  grant(s, b, {});
  const before = structuredClone(s.players.map(p => p.hand));
  assert.throws(() => act(active, { action: 'trade', offer, player: b }), /still have/);
  assert.deepEqual(
    s.players.map(p => p.hand),
    before,
  );
  act(c, { action: 'reject', offer });
  assert.equal(s.offers[0].expiresAt, undefined, 'everyone has answered');
  act(b, { action: 'reject', offer });
  assert.deepEqual(s.offers, [], 'nobody accepts any more');
});

test('the active player can reject everyone, and the log says so only if someone had accepted', () => {
  for (const accepts of [true, false]) {
    const {
      s,
      active,
      others: [a],
      act,
      offer,
    } = offered();
    if (accepts) act(a, { action: 'accept', offer });
    act(active, { action: 'cancelOffer' });
    assert.deepEqual(s.offers, []);
    assert.equal(s.players[a].hand.rock, 1);
    assert.equal(/without trading/.test(s.log.at(-1)!), accepts);
  }
});

test('of the offers a player makes in one turn only the last few are remembered, and each other player’s stay', () => {
  const s = actionState();
  grant(s, 0, { clay: 1 });
  grant(s, 1, { timber: 1 });
  const offer = (p: number, give: Partial<Hand>) =>
    applyAction(s, p, { action: 'offer', give, want: { rock: 1 } }, seeded(), 0);
  offer(1, { timber: 1 });
  for (let i = 0; i < 20 * OFFERS_KEPT; i++) offer(0, { clay: 1 });
  const remembered = (p: number) => s.recentOffers!.filter(o => o.from === p).map(o => o.id);
  const last = s.nextOfferId - 1;
  assert.deepEqual(remembered(1), [1]);
  assert.deepEqual(
    remembered(0),
    Array.from({ length: OFFERS_KEPT }, (_, i) => last - OFFERS_KEPT + 1 + i),
  );

  // The open offer is always among them, so a trade is still marked on it.
  grant(s, 1, { rock: 1 });
  applyAction(s, 1, { action: 'accept', offer: last }, seeded(), 0);
  applyAction(s, 0, { action: 'trade', offer: last, player: 1 }, seeded(), 0);
  assert.deepEqual(
    s.recentOffers!.filter(o => o.traded).map(o => o.id),
    [last],
  );
});

test('the next offer shortens a list of offers saved before there was a limit, and drops those older than a round', () => {
  const s = actionState();
  s.turnNumber = 10;
  grant(s, 0, { clay: 1 });
  const saved = (id: number, turn: number, from: number) => ({
    id,
    turn,
    from,
    to: [0, 1, 2].filter(p => p !== from),
    give: { clay: 1 },
    want: { rock: 1 },
  });
  // Turn 7 is a round ago at a table of three; 8 and 10 are not.
  s.recentOffers = [7, 8, 10].flatMap((turn, t) =>
    Array.from({ length: 1000 }, (_, i) => saved(1000 * t + i + 1, turn, turn === 10 ? 0 : 1)),
  );
  s.nextOfferId = 3001;
  applyAction(s, 0, { action: 'offer', give: { clay: 1 }, want: { rock: 1 } }, seeded(), 0);
  const ids = (turn: number) => s.recentOffers!.filter(o => o.turn === turn).map(o => o.id);
  assert.deepEqual(ids(7), []);
  assert.deepEqual(ids(8), [1996, 1997, 1998, 1999, 2000]);
  assert.deepEqual(ids(10), [2997, 2998, 2999, 3000, 3001]);
});

test('running out of time rejects for those who have not answered, and withdraws an offer nobody accepted', () => {
  const {
    s,
    active,
    others: [a, b, c],
    act,
    offer,
  } = offered();
  act(a, { action: 'accept', offer });
  act(b, { action: 'reject', offer });
  assert.equal(expireOffers(s, OFFER_TTL_MS - 1), false);
  assert.equal(awaitsAnswer(s, s.offers[0], c), true);
  assert.equal(expireOffers(s, OFFER_TTL_MS), true);
  assert.deepEqual(s.offers[0].rejected, [b, c]);
  assert.deepEqual(s.offers[0].accepted, [a]);
  assert.equal(nextOfferExpiry(s), null, 'the accepted offer waits for its maker');
  assert.equal(expireOffers(s, OFFER_TTL_MS * 9), false);
  assert.throws(() => act(c, { action: 'accept', offer }), /ran out of time/);
  act(active, { action: 'trade', offer, player: a });
  assert.equal(s.players[a].hand.clay, 1);
  conservation(s);

  const quiet = offered();
  expireOffers(quiet.s, OFFER_TTL_MS);
  assert.deepEqual(quiet.s.offers, []);
  for (let i = 0; i < 4; i++) {
    assert.equal(
      viewFor(quiet.s, i).log.at(-1) === 'Your offer of 1 clay for 1 rock ran out of time.',
      i === quiet.active,
    );
  }
});

test('only the active player uses supply or Trading Posts, and trades may alternate with builds', () => {
  const s = actionState(),
    active = s.turn,
    other = (active + 1) % 3;
  s.posts = [];
  grant(s, active, { clay: 6, timber: 1 });
  grant(s, other, { rock: 4 });
  const ownCorner = s.corners.findIndex(c => c.owner === other);
  s.posts.push({ corners: [ownCorner, ownCorner], resource: 'rock' });
  assert.equal(supplyRate(s, other, 'rock'), 2);
  assert.throws(() => applyAction(s, other, { action: 'supply', give: 'rock', get: 'grain' }, seeded()), /turn/);
  applyAction(s, active, { action: 'supply', give: 'clay', get: 'grain' }, seeded());
  applyAction(s, active, { action: 'link', link: s.links.findIndex((_, i) => canBuildLink(s, i, active)) }, seeded());
  applyAction(s, active, { action: 'offer', give: { grain: 1 }, want: { rock: 1 } }, seeded());
  applyAction(s, other, { action: 'accept', offer: s.offers[0].id }, seeded());
  applyAction(s, active, { action: 'trade', offer: s.offers[0].id, player: other }, seeded());
  assert.equal(s.players[active].hand.rock, 1);
  conservation(s);
});

test('history trims to 100 entries and keeps private recipients aligned across trims', () => {
  const s = lobby();
  s.log = Array.from({ length: 150 }, (_, i) => `Event ${i}`);
  s.logRecipients = { 0: 0, 50: 0, 51: 1, 149: 2 };
  addPlayer(s, 'Fourth', 'secret3');
  assert.equal(s.log.length, 100);
  assert.equal(s.log[0], 'Event 51');
  assert.deepEqual(s.logRecipients, { 0: 1, 98: 2 });
  assert.ok(!viewFor(s, 0).log.includes('Event 51'));
  assert.ok(viewFor(s, 1).log.includes('Event 51'));
  assert.ok(!viewFor(s, 1).log.includes('Event 149'));
  applyAction(s, 0, { action: 'start' }, seeded());
  assert.equal(s.log.length, 100);
  assert.ok(!viewFor(s, 0).log.includes('Event 149'));
  assert.ok(viewFor(s, 2).log.includes('Event 149'));
});

test('the pathway lengths kept on the game match the board after every action', () => {
  const rng = seeded(7),
    s = inPlay(4);
  const act = (p: number, action: Action) => {
    applyAction(s, p, action, rng);
    assert.deepEqual(
      viewFor(s, 0).players.map(v => v.pathway),
      s.players.map((_, i) => longestPathway(s, i)),
      action.action,
    );
    assert.ok(!('pathways' in viewFor(s, 0)));
  };
  let built = 0;
  for (let turn = 0; turn < 120 && s.phase === 'play'; turn++) {
    const p = s.turn;
    act(p, { action: 'roll' });
    if (s.mustRaid)
      act(p, {
        action: 'raider',
        tile: (s.raider! + 1) % s.tiles.length,
        victim: raidVictims(s, (s.raider! + 1) % s.tiles.length, p)[0],
      });
    for (const r of RESOURCES) {
      s.supply[r] = 19;
      for (const q of s.players) q.hand[r] = 0;
    }
    grant(s, p, { clay: 2, timber: 2, fiber: 1, grain: 1 });
    const link = s.links.findIndex((_, i) => canBuildLink(s, i, p));
    if (link >= 0 && s.links.filter(l => l.owner === p).length < 15) {
      act(p, { action: 'link', link });
      built++;
    }
    const corner = s.corners.findIndex((_, i) => canBuildOutpost(s, i, p));
    if (corner >= 0 && s.corners.filter(c => c.owner === p && !c.town).length < 5) {
      act(p, { action: 'build', corner });
      built++;
    }
    if (s.phase === 'play') act(p, { action: 'end' });
  }
  assert.ok(built > 40, `only ${built} structures were built`);
  assert.ok(Math.max(...s.pathways!) >= 5);
});

test('a name keeps only what can be seen, in its plain form', () => {
  assert.equal(cleanName('  Ada  '), 'Ada');
  assert.equal(cleanName('Ada\u202Egnol'), 'Adagnol', 'direction overrides');
  assert.equal(cleanName('A\u200Bd\u200Da\uFEFF'), 'Ada', 'zero-width characters');
  assert.equal(cleanName('A\u0000d\u0085a\u007F'), 'Ada', 'control characters, C1 included');
  assert.equal(cleanName('\uFF21\uFF44\uFF41'), 'Ada', 'full-width letters');
  assert.equal(cleanName('Ada\u00A0\u3000 \t Lovelace'), 'Ada Lovelace', 'every kind of space is one space');
  assert.equal(cleanName('<b>Ada</b>'), 'bAda/b');
  assert.equal(cleanName('Zo\u00EB'), 'Zo\u00EB', 'accents stay');
  assert.equal(cleanName('\u0639\u0644\u064A'), '\u0639\u0644\u064A', 'other alphabets stay');
  for (const blank of ['', '   ', '\u200B\u200B', '\u3164', '\u202E', '<>', null, undefined]) {
    assert.throws(() => cleanName(blank), /Choose a name first/, JSON.stringify(blank));
  }
});

test('a name is cut to 20 characters without splitting one', () => {
  assert.equal(cleanName('a'.repeat(30)), 'a'.repeat(20));
  const cut = cleanName('a'.repeat(19) + '\u{1F600}\u{1F600}');
  assert.equal([...cut].length, 20);
  assert.ok(cut.endsWith('\u{1F600}'), 'the emoji is whole');
  assert.equal(cleanName('a'.repeat(19) + ' b'), 'a'.repeat(19), 'no space left at the end');
});

test('a letter of a name keeps three marks at most', () => {
  // Strokes through a letter: they join none, and the plain form leaves them in the order they came.
  const kept = '\u0336\u0337\u0338';
  const marks = kept + kept;
  assert.equal(cleanName(`Z${marks}a${marks}`), `Z${kept}a${kept}`, 'a pile is cut down');
  assert.equal([...cleanName(`Z${marks.repeat(10)}`)].length, 4, 'however many came');
  assert.equal(
    cleanName('e\u0301\u0302\u0303\u0304\u0305'),
    '\u00E9\u0302\u0303\u0304',
    'an accent that is part of its letter is not counted',
  );
  assert.equal(cleanName('\u0E17\u0E35\u0E48'), '\u0E17\u0E35\u0E48', 'Thai vowel and tone marks');
  assert.equal(
    cleanName('\u0921\u093C\u094B\u0902'),
    '\u0921\u093C\u094B\u0902',
    'Devanagari nukta, vowel and anusvara',
  );
});

test('two players in a game cannot have the same name', () => {
  const s = newGame('names');
  addPlayer(s, 'Ada', 't0');
  for (const same of ['Ada', 'ada', ' ADA ', 'A\u200Bda', '\uFF21da', 'Ada\u202E']) {
    assert.throws(() => addPlayer(s, same, 't1'), new RegExp(NAME_TAKEN), JSON.stringify(same));
  }
  assert.equal(s.players.length, 1);
  assert.equal(addPlayer(s, 'Adam', 't1'), 1);
  assert.equal(nameTaken(s, 'adam'), true);
  assert.equal(nameTaken(s, 'Grace'), false);
});

/** A setup game where the next player has placed an Outpost, and its Path if asked. */
function placing(s: GameState, withLink: boolean) {
  const p = setupPlayer(s);
  const corner = s.corners.findIndex((_, i) => cornerOpen(s, i));
  applyAction(s, p, { action: 'place', corner }, seeded());
  const link = s.links.findIndex(l => l.owner === null && (l.a === corner || l.b === corner));
  if (withLink) applyAction(s, p, { action: 'link', link }, seeded());
  return { p, corner, link };
}

/**
 * What a game is worth comparing after a piece is picked up: everything but the log, the move count
 * and the pathway lengths the rules keep.
 */
function withoutHistory(s: GameState) {
  const { log, logRecipients, moves, pathways, ...rest } = structuredClone(s);
  return rest;
}

/** A bare board in play with one Outpost for player 0 at the start of a straight run of edges. */
function builder(hand: Partial<Hand>) {
  const s = actionState();
  s.turn = 0;
  s.corners.forEach(c => {
    c.owner = null;
    c.town = false;
  });
  s.links.forEach(l => {
    l.owner = null;
  });
  const run = path(s, 4);
  s.corners[0].owner = 0;
  grant(s, 0, hand);
  const at = (i: number) => {
    const a = s.links[run[i]],
      b = s.links[run[i + 1]];
    return a.a === b.a || a.a === b.b ? a.a : a.b;
  };
  return { s, run, at };
}

test('setup pieces can be picked up and placed elsewhere until their player ends the turn', () => {
  for (const round of [1, 2]) {
    const s = started();
    while (s.setupStep < (round === 1 ? 0 : s.players.length)) {
      const { p } = placing(s, true);
      applyAction(s, p, { action: 'end' }, seeded());
    }
    const clean = withoutHistory(s);

    // The Outpost alone.
    let { p, corner } = placing(s, false);
    const other = (p + 1) % s.players.length;
    assert.throws(
      () => applyAction(structuredClone(s), other, { action: 'pickup', corner }, seeded()),
      /isn't your turn/,
    );
    assert.throws(
      () =>
        applyAction(
          structuredClone(s),
          p,
          { action: 'pickup', corner: s.corners.findIndex((_, i) => i !== corner) },
          seeded(),
        ),
      /only pick up/,
    );
    applyAction(s, p, { action: 'pickup', corner }, seeded());
    assert.deepEqual(withoutHistory(s), clean, `round ${round}: resources and board go back`);

    // Both pieces, by way of the Outpost.
    ({ p, corner } = placing(s, true));
    applyAction(s, p, { action: 'pickup', corner }, seeded());
    assert.deepEqual(withoutHistory(s), clean);

    // The Path alone, moved to another edge; nothing else can be placed meanwhile.
    const first = placing(s, true);
    const spare = s.links.findIndex(
      (l, i) => i !== first.link && l.owner === null && (l.a === first.corner || l.b === first.corner),
    );
    assert.throws(() => applyAction(structuredClone(s), p, { action: 'link', link: spare }, seeded()), /End your turn/);
    assert.throws(
      () =>
        applyAction(
          structuredClone(s),
          p,
          { action: 'place', corner: s.corners.findIndex((_, i) => cornerOpen(s, i)) },
          seeded(),
        ),
      /End your turn/,
    );
    const hand = { ...s.players[p].hand };
    applyAction(s, p, { action: 'pickup', link: first.link }, seeded());
    assert.equal(s.links[first.link].owner, null);
    assert.equal(s.corners[first.corner].owner, p);
    assert.throws(() => applyAction(structuredClone(s), p, { action: 'end' }, seeded()), /Outpost and its Path/);
    applyAction(s, p, { action: 'link', link: spare }, seeded());
    assert.deepEqual(s.players[p].hand, hand);
    applyAction(s, p, { action: 'end' }, seeded());
    assert.throws(() => applyAction(s, p, { action: 'pickup', link: spare }, seeded()), /turn|only pick up/);
    conservation(s);
  }
});

test('the last setup turn waits for its player too, and a game saved mid-turn by a server from before that finishes normally', () => {
  const s = started();
  // Saved by a version without these fields, with the Outpost down.
  const { p, corner, link } = placing(s, false);
  delete s.setupLink;
  delete s.builds;
  delete s.beforeBuilds;
  applyAction(s, p, { action: 'link', link }, seeded());
  applyAction(s, p, { action: 'pickup', corner }, seeded());
  while (s.phase === 'setup') {
    const turn = placing(s, true);
    assert.equal(s.phase, 'setup');
    applyAction(s, turn.p, { action: 'end' }, seeded());
  }
  assert.equal(s.turnNumber, 1);
  // Nothing from setup can be picked up in play.
  assert.throws(
    () => applyAction(s, s.turn, { action: 'pickup', corner: s.corners.findIndex(c => c.owner === s.turn) }, seeded()),
    /only pick up/,
  );
});

test('a position sent as null is no position: nothing is picked up, placed or counted', () => {
  // With nothing placed yet, `setupCorner` and `setupLink` are null themselves.
  for (const round of [1, 2]) {
    const s = started();
    while (s.setupStep < (round === 1 ? 0 : s.players.length)) {
      const { p } = placing(s, true);
      applyAction(s, p, { action: 'end' }, seeded());
    }
    const p = setupPlayer(s);
    const before = structuredClone(s);
    for (const action of [
      { action: 'pickup', corner: null },
      { action: 'pickup', link: null },
      { action: 'place', corner: null },
      { action: 'link', link: null },
    ]) {
      assert.throws(
        () => applyAction(s, p, action as unknown as Action, seeded()),
        (error: unknown) => error instanceof GameError && /valid board position/.test(error.message),
        JSON.stringify(action),
      );
    }
    assert.deepEqual(s, before);
  }
});

test('picking up a piece in play returns its cost, and is refused while another piece depends on it', () => {
  const { s, run, at } = builder({ clay: 4, timber: 4, fiber: 1, grain: 3, rock: 3 });
  const clean = withoutHistory(s);
  for (const i of [0, 1]) applyAction(s, 0, { action: 'link', link: run[i] }, seeded());
  applyAction(s, 0, { action: 'build', corner: at(1) }, seeded());
  applyAction(s, 0, { action: 'upgrade', corner: at(1) }, seeded());
  conservation(s);
  for (const i of [0, 1]) {
    assert.equal(canPickUp(s, 0, 'link', run[i]), false);
    assert.throws(
      () => applyAction(structuredClone(s), 0, { action: 'pickup', link: run[i] }, seeded()),
      /depends on this one/,
    );
  }
  assert.throws(
    () => applyAction(structuredClone(s), 1, { action: 'pickup', corner: at(1) }, seeded()),
    /isn't your turn/,
  );
  // The Town comes off first, then the Outpost under it.
  applyAction(s, 0, { action: 'pickup', corner: at(1) }, seeded());
  assert.equal(s.corners[at(1)].town, false);
  assert.equal(s.players[0].hand.rock, 3);
  assert.equal(s.players[0].hand.grain, 2);
  applyAction(s, 0, { action: 'pickup', corner: at(1) }, seeded());
  assert.equal(s.corners[at(1)].owner, null);
  assert.equal(canPickUp(s, 0, 'link', run[0]), false);
  assert.equal(canPickUp(s, 0, 'link', run[1]), true);
  applyAction(s, 0, { action: 'pickup', link: run[1] }, seeded());
  applyAction(s, 0, { action: 'pickup', link: run[0] }, seeded());
  assert.deepEqual(withoutHistory(s), clean);
  conservation(s);
});

test('a Town cannot be turned back once its Outpost piece has been used again', () => {
  const { s, run, at } = builder({ clay: 1, timber: 1, fiber: 1, grain: 3, rock: 3 });
  s.links[run[0]].owner = 0;
  s.links[run[1]].owner = 0;
  let spare = 4;
  s.corners.forEach((c, i) => {
    if (
      spare &&
      i !== at(1) &&
      i !== 0 &&
      c.owner === null &&
      !s.links.some(l => (l.a === i || l.b === i) && (l.a === at(1) || l.b === at(1)))
    ) {
      c.owner = 0;
      spare--;
    }
  });
  applyAction(s, 0, { action: 'upgrade', corner: 0 }, seeded());
  applyAction(s, 0, { action: 'build', corner: at(1) }, seeded());
  assert.equal(canPickUp(s, 0, 'corner', 0), false);
  assert.throws(
    () => applyAction(structuredClone(s), 0, { action: 'pickup', corner: 0 }, seeded()),
    /depends on this one/,
  );
  assert.equal(canPickUp(s, 0, 'corner', at(1)), true);
});

test('pieces stay put once anything that cannot be undone happens, but not for offers', () => {
  const settle: [string, (s: GameState) => void][] = [
    ['supply trade', s => applyAction(s, 0, { action: 'supply', give: 'rock', get: 'fiber' }, seeded())],
    ['Progress Card', s => applyAction(s, 0, { action: 'buyProgress' }, seeded())],
    [
      'Action Card',
      s => {
        s.players[0].progressCards.push({ kind: 'discovery', bought: 0, revealed: false });
        applyAction(
          s,
          0,
          { action: 'playCard', card: s.players[0].progressCards.length - 1, resources: { clay: 2 } },
          seeded(),
        );
      },
    ],
    [
      'accepted trade',
      s => {
        grant(s, 1, { timber: 1 });
        applyAction(s, 1, { action: 'offer', give: { timber: 1 }, want: { rock: 1 } }, seeded());
        applyAction(s, 0, { action: 'accept', offer: s.offers[0].id }, seeded());
      },
    ],
    [
      'own offer traded',
      s => {
        grant(s, 1, { timber: 1 });
        applyAction(s, 0, { action: 'offer', give: { rock: 1 }, want: { timber: 1 } }, seeded());
        applyAction(s, 1, { action: 'accept', offer: s.offers[0].id }, seeded());
        applyAction(s, 0, { action: 'trade', offer: s.offers[0].id, player: 1 }, seeded());
      },
    ],
    [
      'end of turn',
      s => {
        applyAction(s, 0, { action: 'end' }, seeded());
        s.turn = 0;
        s.rolled = [1, 1];
      },
    ],
  ];
  for (const [name, act] of settle) {
    const { s, run } = builder({ clay: 1, timber: 1, fiber: 1, grain: 1, rock: 4 });
    applyAction(s, 0, { action: 'link', link: run[0] }, seeded());
    act(s);
    assert.equal(canPickUp(s, 0, 'link', run[0]), false, name);
    assert.throws(() => applyAction(s, 0, { action: 'pickup', link: run[0] }, seeded()), /only pick up/, name);
  }

  const { s, run } = builder({ clay: 1, timber: 1, rock: 1 });
  grant(s, 1, { timber: 1 });
  applyAction(s, 0, { action: 'link', link: run[0] }, seeded());
  applyAction(s, 1, { action: 'offer', give: { timber: 1 }, want: { rock: 1 } }, seeded());
  applyAction(s, 0, { action: 'offer', give: { rock: 1 }, want: { fiber: 1 } }, seeded());
  applyAction(s, 0, { action: 'cancelOffer' }, seeded());
  applyAction(s, 0, { action: 'reject', offer: s.offers[0].id }, seeded());
  // An answer to the active player's offer moves no cards either.
  applyAction(s, 0, { action: 'offer', give: { rock: 1 }, want: { timber: 1 } }, seeded());
  applyAction(s, 1, { action: 'accept', offer: s.offers[0].id }, seeded());
  applyAction(s, 0, { action: 'pickup', link: run[0] }, seeded());
  assert.equal(s.players[0].hand.clay, 1);
  conservation(s);
  // A refused action settles nothing.
  applyAction(s, 0, { action: 'link', link: run[0] }, seeded());
  assert.throws(() => applyAction(s, 0, { action: 'buyProgress' }, seeded()), /costs/);
  assert.equal(canPickUp(s, 0, 'link', run[0]), true);
});

test('free Paths picked up are free again, and a paid one takes the place of one picked up', () => {
  const { s, run } = builder({ clay: 1, timber: 1 });
  s.rolled = null;
  s.players[0].progressCards.push({ kind: 'freePaths', bought: 0, revealed: false });
  applyAction(s, 0, { action: 'playCard', card: s.players[0].progressCards.length - 1 }, seeded());
  applyAction(s, 0, { action: 'link', link: run[0] }, seeded());
  assert.equal(s.freePaths, 1);
  applyAction(s, 0, { action: 'pickup', link: run[0] }, seeded());
  assert.equal(s.freePaths, 2);
  assert.equal(s.players[0].hand.clay, 1);
  for (const i of [0, 1]) applyAction(s, 0, { action: 'link', link: run[i] }, seeded());
  assert.equal(s.freePaths, 0);
  // With both placed, another may be bought after the roll; before it, rolling settles the free ones.
  const rolled = structuredClone(s);
  applyAction(rolled, 0, { action: 'roll' }, dice(1, 1));
  assert.equal(canPickUp(rolled, 0, 'link', run[1]), false);
  s.rolled = [1, 1];
  applyAction(s, 0, { action: 'link', link: run[2] }, seeded());
  assert.equal(s.players[0].hand.clay, 0);
  // Picking up the last free one is refused while the paid one rests on it; picking up the paid one refunds it.
  assert.throws(
    () => applyAction(structuredClone(s), 0, { action: 'pickup', link: run[1] }, seeded()),
    /depends on this one/,
  );
  applyAction(s, 0, { action: 'pickup', link: run[2] }, seeded());
  assert.equal(s.players[0].hand.clay, 1);
  assert.equal(s.freePaths, 0);
  // Built as a branch instead, the paid one takes over the free one's place.
  const end = s.links[run[0]];
  const side = s.links.findIndex(
    (l, i) =>
      !run.includes(i) &&
      l.owner === null &&
      (l.a === end.a || l.b === end.a || l.a === end.b || l.b === end.b) &&
      canBuildLink(s, i, 0),
  );
  applyAction(s, 0, { action: 'link', link: side }, seeded());
  applyAction(s, 0, { action: 'pickup', link: run[1] }, seeded());
  assert.equal(s.links[side].owner, 0);
  assert.equal(s.players[0].hand.clay, 1);
  assert.equal(s.freePaths, 0);
  conservation(s);
});

test('picking up the Path that took Longest Pathway gives it back to the player who held it', () => {
  const { s } = builder({ clay: 3, timber: 3 });
  const mine = path(s, 6);
  const theirs = path(s, 6, s.corners.length - 1).slice(0, 5);
  const corners = (links: number[]) => new Set(links.flatMap(l => [s.links[l].a, s.links[l].b]));
  assert.ok(
    [...corners(mine)].every(c => !corners(theirs).has(c)),
    'the two runs are apart',
  );
  for (const l of mine.slice(0, 3)) s.links[l].owner = 0;
  for (const l of theirs) s.links[l].owner = 1;
  s.pathwayHolder = 1;
  for (const l of mine.slice(3, 5)) applyAction(s, 0, { action: 'link', link: l }, seeded());
  assert.equal(s.pathwayHolder, 1, 'a tie leaves it with its holder');
  applyAction(s, 0, { action: 'link', link: mine[5] }, seeded());
  assert.equal(s.pathwayHolder, 0);
  applyAction(s, 0, { action: 'pickup', link: mine[5] }, seeded());
  assert.equal(s.pathwayHolder, 1, 'the tie is as it was');
  assert.deepEqual(s.pathways?.slice(0, 2), [5, 5]);
});
