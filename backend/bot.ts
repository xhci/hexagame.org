// A computer player: what a bot does next, from the view the server would
// send it. It sees what a person in its seat would see and no more: its own
// hand and Progress Cards, and of the others only what everyone sees. The
// service (service.ts) asks it for one move at a time and plays it after a
// short pause, as if it were sent.
//
// Nothing here searches ahead. A bot keeps a few goals (a Town, an Outpost, a
// Path toward a corner for one, a Progress Card), each worth something, and
// more the sooner it can pay for it, and values a hand by how far it goes
// toward them. It builds what it can afford, best first; trades with the
// supply or the other players when that brings a goal closer; and answers
// others' offers by the same measure. It moves the Raider where it stops most
// and robs most, plays its Action Cards when they help, and gives up the
// cards it needs least after a 7.
//
// A move depends on the view, the time and the style it is given, and on
// nothing else: a bot keeps nothing between moves. What it has done this turn
// is read from the game: its offers from `recentOffers`, the bots' moves from
// `botMoves`. Every choice is the same for the same view, so a game
// with a fixed seed (DICE_SEED) plays the same way every time.

import {
  type Action,
  type CardKind,
  type GameState,
  type GameView,
  type Hand,
  type Offer,
  type OfferRecord,
  type Resource,
  FORCE_MIN,
  HAND_LIMIT,
  OFFER_TTL_MS,
  OUTPOST_COST,
  PATHWAY_MIN,
  PATH_COST,
  PROGRESS_COST,
  RESOURCES,
  SUPPLY_EACH,
  TOWN_COST,
  WIN_POINTS,
  YIELD,
  awaitsAnswer,
  canBuildLink,
  cornerOpen,
  emptyHand,
  handSize,
  hasPiece,
  hasResources,
  longestPathway,
  pips,
  raidVictims,
  supplyRate,
  tradingOpen,
  trailsFrom,
} from '../shared/game.ts';

/**
 * The numbers a bot weighs its choices by. Passed in with every move and
 * never kept, so a level of play is a choice of these.
 */
export interface BotStyle {
  /** How much a trade offered to it must raise its hand's worth for it to accept. */
  tradeBar: number;
  /**
   * How much more, for each Point a player may have at LEADER_POINTS or past
   * it, a trade with them must raise it.
   */
  leaderToll: number;
  /** How much an offer of its own must raise it, on its turn or to another bot on theirs. */
  askBar: number;
  /** How much an offer it makes unasked to a person on their turn must raise it. */
  askPersonBar: number;
  /** How much a counter to a person's offer, which they asked for, must raise it. */
  counterBar: number;
  /** What a second card given for one costs beyond its worth to the hand: a card in a rival's hand. */
  extraCard: number;
  /** How likely it guesses an even trade is to be taken. */
  takeChance: number;
  /** How much likelier it guesses each extra card makes that. */
  generosity: number;
  /** How many of a resource it guesses a player holds before it asks them for one. */
  holdsAt: number;
  /** What a tile is worth to the Raider for each chance in 36 of others' production it stops. */
  raidBlock: number;
  /** What a player is worth robbing for each card in their hand, up to `raidCards`. */
  raidSteal: number;
  /** The most cards of a hand that count toward robbing it. */
  raidCards: number;
  /** What a player is worth robbing for each of their Points. */
  raidPoints: number;
  /**
   * How much more a corner some other player's Path reaches is worth, for
   * taking it first. Zero: it blocks only by accident.
   */
  block: number;
  /** What one more Path is worth toward Longest Pathway when it neither takes it nor keeps it. */
  pathwayStep: number;
  /**
   * What a Path that takes Longest Pathway from no one or another player is
   * worth as a goal: two Points for two cards.
   */
  takePathway: number;
}

/** How bots play now. */
export const BOT_STYLE: BotStyle = Object.freeze({
  tradeBar: 0.15,
  leaderToll: 0.6,
  askBar: 1,
  askPersonBar: 1.5,
  counterBar: 0.4,
  extraCard: 0.3,
  takeChance: 0.5,
  generosity: 0.3,
  holdsAt: 0.8,
  raidBlock: 1,
  raidSteal: 0.8,
  raidCards: 10,
  raidPoints: 1.5,
  block: 0,
  pathwayStep: 3,
  takePathway: 7,
});

/** How long a bot waits for answers to its offer before it takes it back. */
export const BOT_OFFER_PATIENCE_MS = 20_000;
/** Offers a bot makes on its own turn, and on each turn of a person's. */
const OFFERS_PER_TURN = 1;
/** Offers the bots together make a person on that person's turn. */
const ASKS_OF_A_PERSON = 2;
/**
 * A bot that has seen the bots make this many moves in one turn ends it. No
 * sensible turn comes near. What people do in the turn isn't counted: a
 * person could otherwise end every bot's turn for it by making offers.
 */
const MOVES_PER_TURN = 60;
/**
 * A player who may have this many Points, counting every hidden card as an
 * Achievement, is close to winning.
 */
const LEADER_POINTS = WIN_POINTS - 2;

type Cost = Partial<Hand>;

/** `now`: built as soon as the hand pays for it, whatever cards it takes from other goals. */
interface Goal {
  kind: 'town' | 'outpost' | 'path' | 'card';
  cost: Cost;
  value: number;
  target: number;
  now?: boolean;
}

/**
 * How much a chance of each resource counts toward a corner, beside how scarce
 * it is on the board. Grain and rock pay for Towns and Progress Cards, which
 * win more games than spreading out does.
 */
const RESOURCE_WORTH: Record<Resource, number> = { clay: 0.9, timber: 0.9, fiber: 0.85, grain: 1.2, rock: 1.3 };

/**
 * A Town, an Outpost or a Progress Card counts PACE / (PACE + rolls until the
 * bot can pay for it) of what it would if the bot could pay now, before the
 * goals are scaled back to the total they had.
 */
const PACE = 2;
/** A goal further off than this many rolls counts as this far. */
const MAX_ROLLS = 60;

/** How much of its worth a tile keeps while the Raider is on it: the Raider moves on. */
const RAIDED_WORTH = 0.6;

const indices = (length: number) => Array.from({ length }, (_, i) => i);
const zero = () => Object.fromEntries(RESOURCES.map(r => [r, 0])) as Record<Resource, number>;

/** The first of `items` with the highest score: the same items always give the same choice. */
function best<T>(items: Iterable<T>, score: (item: T) => number): T | undefined {
  let top: T | undefined,
    topScore = -Infinity;
  for (const item of items) {
    const s = score(item);
    if (s > topScore) {
      top = item;
      topScore = s;
    }
  }
  return top;
}

const sum = (cost: Cost) => handSize(cost);
const add = (hand: Hand, cost: Cost, sign = 1): Hand => {
  const out = { ...hand };
  for (const r of RESOURCES) out[r] += sign * (cost[r] ?? 0);
  return out;
};

/** Cards still needed for `cost`. */
const missing = (hand: Hand, cost: Cost) => RESOURCES.reduce((n, r) => n + Math.max(0, (cost[r] ?? 0) - hand[r]), 0);

/** The offers made this turn, from the game. */
const offersThisTurn = (v: Pick<GameState, 'recentOffers' | 'turnNumber'>) =>
  (v.recentOffers ?? []).filter(o => o.turn === v.turnNumber);

/** How many offers `player` has made this turn. */
export const offersMade = (v: Pick<GameState, 'recentOffers' | 'turnNumber'>, player: number) =>
  offersThisTurn(v).filter(o => o.from === player).length;

/**
 * What the bot knows of the table, worked out once for each move: the
 * board's corners and edges as lists, everyone's production, and how valuable
 * and how scarce each resource is.
 */
class Table {
  readonly v: GameView;
  readonly me: number;
  readonly style: BotStyle;
  /** For each corner, the edges that meet at it. */
  readonly linksAt: number[][];
  /** For each player, each resource's chances in 36 across their Outposts and Towns. */
  readonly made: Record<Resource, number>[];
  /** For each player, what the dice gave them on this turn's roll, as the board shows it. */
  readonly got: Record<Resource, number>[];
  /** Each resource's chances in 36 across the bot's own Outposts and Towns. */
  readonly production: Record<Resource, number>;
  /** Each resource's worth beside the others: scarce on this board is worth more. */
  readonly weight: Record<Resource, number>;
  /**
   * How hard each resource is to come by in a trade: scarce on the board, made
   * by none of its land, and in few hands.
   */
  readonly scarcity: Record<Resource, number>;
  /** The bot's Points, counting its hidden Achievement Cards. */
  readonly points: number;
  /**
   * The most cards it can end its turn with and expect to keep them all if a 7
   * comes before its next.
   */
  readonly handLimit: number;
  private readonly values = new Map<number, number>();
  private trails: Map<number, number> | null = null;

  constructor(v: GameView, style: BotStyle) {
    this.v = v;
    this.me = v.you;
    this.style = style;
    this.linksAt = v.corners.map(() => []);
    v.links.forEach((l, i) => {
      this.linksAt[l.a].push(i);
      this.linksAt[l.b].push(i);
    });
    const onBoard = zero();
    for (const t of v.tiles) {
      const r = YIELD[t.terrain];
      if (r) onBoard[r] += pips(t.die);
    }
    const mean = RESOURCES.reduce((n, r) => n + onBoard[r], 0) / RESOURCES.length;
    this.weight = Object.fromEntries(
      RESOURCES.map(r => [r, Math.min(1.5, Math.max(0.75, mean / (onBoard[r] || 1)))]),
    ) as Record<Resource, number>;
    // Everyone's production in one pass over the corners, and what this turn's roll gave.
    const total = v.rolled ? v.rolled[0] + v.rolled[1] : 0;
    this.made = v.players.map(zero);
    this.got = v.players.map(zero);
    for (const c of v.corners) {
      if (c.owner === null) continue;
      for (const t of c.tiles) {
        const r = YIELD[v.tiles[t].terrain];
        if (!r) continue;
        this.made[c.owner][r] += pips(v.tiles[t].die) * (c.town ? 2 : 1);
        if (v.tiles[t].die === total && t !== v.raider) this.got[c.owner][r] += c.town ? 2 : 1;
      }
    }
    this.production = this.made[this.me];
    const held = RESOURCES.map(r => SUPPLY_EACH - v.supply[r]);
    const heldMean = held.reduce((a, b) => a + b, 0) / RESOURCES.length;
    this.scarcity = Object.fromEntries(
      RESOURCES.map((r, i) => [
        r,
        this.weight[r] *
          (this.production[r] ? 1 : 1.25) *
          Math.min(1.5, Math.max(0.75, (heldMean + 1) / (held[i] + 1))),
      ]),
    ) as Record<Resource, number>;
    const hidden = v.progressCards.filter(c => c.kind === 'achievement' && !c.revealed).length;
    this.points = v.players[this.me].points + hidden;
    // Cards from the others' rolls before its next turn, on average.
    const income = (RESOURCES.reduce((n, r) => n + this.production[r], 0) / 36) * (v.players.length - 1);
    this.handLimit = HAND_LIMIT - Math.floor(income);
  }

  productionOf(player: number): Record<Resource, number> {
    return this.made[player];
  }

  /**
   * How many of `r` player `p` likely holds: their cards shared out as their
   * land makes each resource, with a little of each for what trades and the
   * Raider bring, and at least what this turn's roll just gave them.
   */
  holds(p: number, r: Resource): number {
    const made = this.made[p];
    const cards = this.v.players[p].cards;
    const total = RESOURCES.reduce((n, x) => n + made[x], 0);
    return Math.min(cards, Math.max(this.got[p][r], (cards * (made[r] + 2)) / (total + 10)));
  }

  /**
   * Whether player `p` has been asked for `r` in the last round without
   * trading it: they turned it down, so likely have none to give, or another
   * offer for it waits on them now.
   */
  asked(p: number, r: Resource): boolean {
    const round = this.v.turnNumber - this.v.players.length;
    return (this.v.recentOffers ?? []).some(o => o.turn > round && o.want[r] && o.to.includes(p) && !o.traded);
  }

  /** Whether an Outpost could go here: as `cornerOpen`, from the edges at the corner alone. */
  open(corner: number): boolean {
    const v = this.v;
    return (
      v.corners[corner].owner === null &&
      this.linksAt[corner].every(i => {
        const l = v.links[i];
        return v.corners[l.a === corner ? l.b : l.a].owner === null;
      })
    );
  }

  private touchesOwn(corner: number): boolean {
    return this.linksAt[corner].some(i => this.v.links[i].owner === this.me);
  }

  /**
   * `canBuildOutpost` and `canBuildLink` for the bot, from the edges at a
   * corner rather than every edge.
   */
  canOutpost(corner: number): boolean {
    return this.open(corner) && this.touchesOwn(corner);
  }

  canPath(link: number): boolean {
    const v = this.v,
      l = v.links[link];
    return (
      l.owner === null &&
      [l.a, l.b].some(c => v.corners[c].owner === this.me || (v.corners[c].owner === null && this.touchesOwn(c)))
    );
  }

  /**
   * What an Outpost here would add: its tiles' chances, more for a resource
   * the bot lacks, and its Trading Post.
   */
  cornerValue(corner: number): number {
    const known = this.values.get(corner);
    if (known !== undefined) return known;
    const v = this.v;
    let value = 0,
      chances = 0;
    const here = new Set<Resource>();
    for (const t of v.corners[corner].tiles) {
      const r = YIELD[v.tiles[t].terrain];
      if (!r) continue;
      chances += pips(v.tiles[t].die);
      value += pips(v.tiles[t].die) * this.weight[r] * RESOURCE_WORTH[r] * (t === v.raider ? RAIDED_WORTH : 1);
      if (!this.production[r] && !here.has(r)) value += 2.5;
      here.add(r);
    }
    const post = v.posts.find(p => p.corners.includes(corner));
    if (post) {
      if (post.resource === null) value += 1.5;
      else {
        const made =
          this.production[post.resource] +
          v.corners[corner].tiles
            .filter(t => YIELD[v.tiles[t].terrain] === post.resource)
            .reduce((n, t) => n + pips(v.tiles[t].die), 0);
        value += Math.min(4, 0.35 * made);
      }
    }
    // Taking a corner another player's Path already reaches, before they do.
    if (this.style.block && this.linksAt[corner].some(i => v.links[i].owner !== null && v.links[i].owner !== this.me)) {
      value += this.style.block * chances;
    }
    this.values.set(corner, value);
    return value;
  }

  /**
   * About how many rolls of the dice until the bot holds `cost`: from what its
   * Outposts and Towns produce, with its spare cards, and the income the cost
   * doesn't use, traded with the supply at the bot's rates.
   */
  rollsToAfford(hand: Hand, cost: Cost): number {
    const v = this.v;
    const short = Object.fromEntries(RESOURCES.map(r => [r, Math.max(0, (cost[r] ?? 0) - hand[r])])) as Record<
      Resource,
      number
    >;
    const need = RESOURCES.filter(r => short[r] > 0);
    if (!need.length) return 0;
    // Each roll's spare income, shared among the resources the bot is short of.
    const spare =
      RESOURCES.filter(r => !cost[r]).reduce((n, r) => n + this.production[r] / 36 / supplyRate(v, this.me, r), 0) /
      need.length;
    const rate = (r: Resource) => Math.max(1e-3, this.production[r] / 36 + spare);
    // Cards the cost doesn't use go to the supply first, for what would take longest.
    let credit = RESOURCES.reduce(
      (n, r) => n + Math.floor(Math.max(0, hand[r] - (cost[r] ?? 0)) / supplyRate(v, this.me, r)),
      0,
    );
    for (; credit > 0; credit--) {
      const r = best(
        need.filter(x => short[x] > 0),
        x => short[x] / rate(x),
      );
      if (!r) return 0;
      short[r]--;
    }
    return Math.min(MAX_ROLLS, Math.max(...need.map(r => short[r] / rate(r))));
  }

  /** What a corner the bot holds produces, for choosing which Outpost becomes a Town. */
  yieldAt(corner: number): number {
    const v = this.v;
    return v.corners[corner].tiles.reduce((n, t) => {
      const r = YIELD[v.tiles[t].terrain];
      return n + (r ? pips(v.tiles[t].die) * this.weight[r] * (t === v.raider ? RAIDED_WORTH : 1) : 0);
    }, 0);
  }

  /**
   * Edges from `from` to each corner, over edges nobody has built on and
   * never through a corner another player holds.
   */
  distances(from: number): Map<number, number> {
    const v = this.v;
    const seen = new Map([[from, 0]]);
    let frontier = [from];
    for (let d = 1; frontier.length && d <= 4; d++) {
      const next: number[] = [];
      for (const corner of frontier) {
        const owner = v.corners[corner].owner;
        if (owner !== null && owner !== this.me) continue;
        for (const i of this.linksAt[corner]) {
          const l = v.links[i];
          if (l.owner !== null) continue;
          const other = l.a === corner ? l.b : l.a;
          if (!seen.has(other)) {
            seen.set(other, d);
            next.push(other);
          }
        }
      }
      frontier = next;
    }
    return seen;
  }

  /** Whether the bot's own pieces reach this corner: an Outpost or Town, or a Path. */
  reaches(corner: number): boolean {
    return this.v.corners[corner].owner === this.me || this.touchesOwn(corner);
  }

  /**
   * What a Path on this edge is worth: the best corner for an Outpost it
   * leads toward, less for each edge still to build, and more where it wins
   * or keeps Longest Pathway.
   */
  pathValue(link: number, buildable: Set<number>): number {
    const v = this.v,
      l = v.links[link];
    const far = this.reaches(l.a) && !this.reaches(l.b) ? l.b : this.reaches(l.b) && !this.reaches(l.a) ? l.a : null;
    let value = 0;
    if (far !== null && hasPiece(v, this.me, 'outpost')) {
      for (const [corner, d] of this.distances(far)) {
        if (buildable.has(corner) || !this.open(corner)) continue;
        value = Math.max(value, this.cornerValue(corner) * 0.7 ** d);
      }
    }
    return value + this.pathwayGain(link);
  }

  /**
   * How long the bot's pathway would be with a Path on this edge. Most Paths
   * hang off one end of its network, so the longest pathway through one is it
   * and the longest that starts at that end, worked out once for every corner
   * of the network for each move. Only a Path that joins two parts of the
   * network, or closes a loop, needs the whole count again.
   */
  private pathwayWith(link: number): number {
    const v = this.v;
    const l = v.links[link];
    const mine = v.players[this.me].pathway;
    const atA = this.touchesOwn(l.a);
    const atB = this.touchesOwn(l.b);
    if (atA && atB) {
      const links = v.links.map((x, i) => (i === link ? { ...x, owner: this.me } : x));
      return longestPathway({ corners: v.corners, links }, this.me);
    }
    this.trails ??= trailsFrom(v, this.me);
    const end = atA ? l.a : atB ? l.b : null;
    return Math.max(mine, 1 + (end === null ? 0 : (this.trails.get(end) ?? 0)));
  }

  /** Whether a Path on this edge would take Longest Pathway from no one or from another player. */
  takesPathway(link: number): boolean {
    const v = this.v;
    if (v.pathwayHolder === this.me) return false;
    const others = Math.max(0, ...v.players.map((p, i) => (i === this.me ? 0 : p.pathway)));
    const longer = this.pathwayWith(link);
    return longer >= PATHWAY_MIN && longer > others;
  }

  /** What one more Path on this edge does for Longest Pathway, in Points-ish. */
  private pathwayGain(link: number): number {
    const v = this.v;
    const mine = v.players[this.me].pathway;
    const others = Math.max(0, ...v.players.map((p, i) => (i === this.me ? 0 : p.pathway)));
    // Most Paths add one to the pathway; one that joins two parts of the network may add more.
    const l = v.links[link];
    if (mine + 1 < Math.max(4, others) && !(this.touchesOwn(l.a) && this.touchesOwn(l.b))) return 0;
    const longer = this.pathwayWith(link);
    if (longer <= mine) return 0;
    // Taking the tile is worth two Points; keeping it ahead of a rival nearly as much.
    if (v.pathwayHolder !== this.me && longer >= PATHWAY_MIN && longer > others) return 40;
    if (v.pathwayHolder === this.me) return longer <= others + 1 ? 15 : 0;
    return longer >= 4 ? this.style.pathwayStep : 0;
  }

  /**
   * Whether the bot's Cavalry, played and held, with `more` still to come,
   * would take Strongest Force: at least three, and more than any other
   * player has played, since a tie doesn't take it.
   */
  forceWithin(more: number): boolean {
    const v = this.v;
    if (v.forceHolder === this.me) return false;
    const held = v.progressCards.filter(c => c.kind === 'cavalry' && !c.revealed).length;
    const rival = Math.max(0, ...v.players.map((p, i) => (i === this.me ? 0 : p.cavalry)));
    return v.players[this.me].cavalry + held + more >= Math.max(FORCE_MIN, rival + 1);
  }
}

/**
 * The goals worth saving for now, most valuable first, and the best edge for a
 * Path whether or not it is one.
 */
function goals(t: Table): { goals: Goal[]; corners: number[]; paths: number[]; link?: number } {
  const v = t.v,
    me = t.me;
  const out: Goal[] = [];
  const close = t.points >= LEADER_POINTS ? 1.5 : 1;
  const outposts = v.corners.map((c, i) => (c.owner === me && !c.town ? i : -1)).filter(i => i >= 0);
  if (outposts.length && hasPiece(v, me, 'town')) {
    const corner = best(outposts, i => t.yieldAt(i))!;
    out.push({ kind: 'town', cost: TOWN_COST, value: close * (3 + 0.2 * t.yieldAt(corner)), target: corner });
  }
  const corners = hasPiece(v, me, 'outpost') ? indices(v.corners.length).filter(i => t.canOutpost(i)) : [];
  if (corners.length) {
    const corner = best(corners, i => t.cornerValue(i))!;
    out.push({
      kind: 'outpost',
      cost: OUTPOST_COST,
      value: close * (3 + 0.15 * t.cornerValue(corner)),
      target: corner,
    });
  }
  const paths = hasPiece(v, me, 'path') ? indices(v.links.length).filter(i => t.canPath(i)) : [];
  let link: number | undefined;
  if (paths.length) {
    const buildable = new Set(corners);
    let worth = -Infinity;
    for (const i of paths) {
      const value = t.pathValue(i, buildable);
      if (value > worth) {
        link = i;
        worth = value;
      }
    }
    // Taking Longest Pathway is two Points for two cards: the bot builds that
    // Path as soon as it can pay, before goals it saves for. Otherwise, with a
    // corner to build on, Paths wait.
    if (t.takesPathway(link!)) {
      out.push({ kind: 'path', cost: PATH_COST, value: close * t.style.takePathway, target: link!, now: true });
    } else if (worth > 0) {
      out.push({ kind: 'path', cost: PATH_COST, value: (corners.length ? 0.3 : 1.2) + 0.1 * worth, target: link! });
    }
  }
  if (v.deckCount > 0) {
    const cavalry = v.players[me].cavalry + v.progressCards.filter(c => c.kind === 'cavalry' && !c.revealed).length;
    // One more Cavalry would take the Force.
    const race = cavalry >= 1 && t.forceWithin(1) ? 0.8 : 0;
    // Nothing left to build toward: cards are the way to more Points.
    const stuck = out.some(g => g.kind !== 'path') ? 0 : 1.5;
    out.push({ kind: 'card', cost: PROGRESS_COST, value: close * (1.6 + race + stuck), target: -1 });
  }
  // The longer the bot must wait to pay for a goal, the less it counts beside
  // the others, so the bot saves for what its own Outposts and Towns bring
  // soonest. Paths keep their value: they are cheap, and would crowd out the
  // rest.
  const ranked = out.filter(g => g.kind !== 'path');
  const total = ranked.reduce((n, g) => n + g.value, 0);
  for (const g of ranked) g.value *= PACE / (PACE + t.rollsToAfford(v.hand, g.cost));
  const scaled = ranked.reduce((n, g) => n + g.value, 0);
  if (scaled > 0) {
    for (const g of ranked) g.value *= total / scaled;
  }
  out.sort((a, b) => b.value - a.value);
  return { goals: out, corners, paths, link };
}

/**
 * What a hand is worth to the bot: how far its cards go toward each goal,
 * most valuable goal first, with a goal nearly met worth more than two half
 * met. Cards left over are worth a little, and more than 7 cards risk a 7.
 */
function worth(hand: Hand, plan: Goal[]): number {
  const left = { ...hand };
  let value = 0;
  for (const goal of plan) {
    let have = 0;
    for (const r of RESOURCES) {
      const take = Math.min(left[r], goal.cost[r] ?? 0);
      have += take;
      left[r] -= take;
    }
    const done = have / sum(goal.cost);
    value += goal.value * done * done;
  }
  const wanted = new Set(plan.flatMap(g => RESOURCES.filter(r => g.cost[r])));
  for (const r of RESOURCES) value += left[r] * (wanted.has(r) ? 0.15 : 0.08) * 0.85 ** Math.max(0, left[r] - 1);
  const size = handSize(hand);
  return value - 0.4 * Math.max(0, size - HAND_LIMIT);
}

/** The bot's view of a trade between players: what its hand gains, or -Infinity if it can't pay. */
function tradeGain(t: Table, plan: Goal[], give: Cost, get: Cost, before = worth(t.v.hand, plan)): number {
  const hand = t.v.hand;
  if (!hasResources(hand, give)) return -Infinity;
  return worth(add(add(hand, give, -1), get), plan) - before;
}

/**
 * Points player `p` may have: those they show, and every Progress Card they
 * hold, as if each were an Achievement.
 */
const reach = (t: Table, p: number) => t.v.players[p].points + t.v.players[p].progressCount;

/**
 * Whether a trade that gives player `p` the cards `gets` for `gives` could
 * let them win: they are a build or two from 10 Points, and the cards they
 * get go into one that their hand would then be big enough for. From what
 * everyone sees, so it errs toward yes.
 */
function mayWinWith(t: Table, p: number, gets: Cost, gives: Cost): boolean {
  const v = t.v,
    them = v.players[p];
  const short = WIN_POINTS - reach(t, p);
  if (short > 2) return false;
  const cards = them.cards + sum(gets) - sum(gives);
  const helps = (cost: Cost) => cards >= sum(cost) && RESOURCES.some(r => gets[r] && cost[r]);
  // A Point a build: an Outpost, a Town, or a Progress Card that may be an Achievement.
  if (short <= 1 && [OUTPOST_COST, TOWN_COST, PROGRESS_COST].some(helps)) return true;
  // Two Points: a Path that takes Longest Pathway, or two builds.
  const others = Math.max(0, ...v.players.map((x, i) => (i === p ? 0 : x.pathway)));
  const longer = them.pathway + 1;
  if (v.pathwayHolder !== p && longer >= PATHWAY_MIN && longer > others && helps(PATH_COST)) return true;
  return cards >= sum(PROGRESS_COST) + sum(OUTPOST_COST) && [OUTPOST_COST, TOWN_COST, PROGRESS_COST].some(helps);
}

/**
 * How much more than usual a trade with player `p` must be worth to the bot,
 * for each Point they may have toward the end.
 */
const leaderToll = (t: Table, p: number) => t.style.leaderToll * Math.max(0, reach(t, p) - LEADER_POINTS + 1);

/**
 * Whether to accept another player's offer that waits for this bot: never one
 * that could win them the game, and from a player near the end, only one
 * that is worth more to the bot the nearer they are.
 */
function accepts(t: Table, plan: Goal[], offer: Offer): boolean {
  if (mayWinWith(t, offer.from, offer.want, offer.give)) return false;
  return tradeGain(t, plan, offer.want, offer.give) > t.style.tradeBar + leaderToll(t, offer.from);
}

/**
 * Where the Raider goes, and whom it robs: one score for each tile, the
 * production it stops of the others' pieces there, less of the bot's own,
 * and the best player there to rob, by the cards they hold and their Points.
 */
function raid(t: Table): Action {
  const v = t.v,
    me = t.me,
    s = t.style;
  const loot = (p: number) => {
    const { cards, points } = v.players[p];
    return cards ? s.raidSteal * Math.min(cards, s.raidCards) + s.raidPoints * points : 0;
  };
  // One pass over the corners: for each tile, the others' pieces, the bot's
  // own, and the best player to rob.
  const others = new Array<number>(v.tiles.length).fill(0);
  const own = new Array<number>(v.tiles.length).fill(0);
  const robbed = new Array<number>(v.tiles.length).fill(0);
  for (const c of v.corners) {
    if (c.owner === null) continue;
    const value = c.owner === me ? 0 : loot(c.owner);
    for (const tile of c.tiles) {
      (c.owner === me ? own : others)[tile] += c.town ? 2 : 1;
      robbed[tile] = Math.max(robbed[tile], value);
    }
  }
  const score = (tile: number) => {
    const die = pips(v.tiles[tile].die);
    return s.raidBlock * die * others[tile] - (own[tile] ? 3 * die * own[tile] + 5 : 0) + robbed[tile];
  };
  const tile = best(
    indices(v.tiles.length).filter(i => i !== v.raider),
    score,
  )!;
  const victim = best(raidVictims(v, tile, me), loot);
  return victim === undefined ? { action: 'raider', tile } : { action: 'raider', tile, victim };
}

/** The cards to give back after a 7: each time, the one whose loss costs the hand least. */
function discard(t: Table, plan: Goal[]): Action {
  let hand = { ...t.v.hand };
  const gone = emptyHand();
  for (let n = t.v.discards[t.me]; n > 0; n--) {
    const r = best(
      RESOURCES.filter(r => hand[r] > 0),
      r => worth(add(hand, { [r]: 1 }, -1), plan) + hand[r] * 1e-3,
    )!;
    hand = add(hand, { [r]: 1 }, -1);
    gone[r]++;
  }
  return { action: 'discard', resources: gone };
}

/** The Action Card to play now, if one is worth playing. `rolled` is whether the dice are down. */
function cardToPlay(t: Table, plan: Goal[], paths: number[], rolled: boolean): Action | null {
  const v = t.v,
    me = t.me;
  if (v.actionPlayed) return null;
  const playable = (kind: CardKind) =>
    v.progressCards.findIndex(c => c.kind === kind && !c.revealed && c.bought !== v.turnNumber);
  const cavalry = playable('cavalry');
  if (cavalry >= 0) {
    const rival = Math.max(0, ...v.players.map((p, i) => (i === me ? 0 : p.cavalry)));
    const played = v.players[me].cavalry + 1;
    const force = v.forceHolder !== me && played >= FORCE_MIN && played > rival;
    const blocked =
      v.raider !== null &&
      v.corners.some(c => c.owner === me && c.tiles.includes(v.raider!)) &&
      pips(v.tiles[v.raider].die) >= 3;
    const race = t.forceWithin(0);
    // Before the roll only to free its own land or win the Force; after it, only on its way
    // to the Force, and when there is someone to rob.
    const someone = v.players.some((p, i) => i !== me && p.cards > 0);
    if (force || blocked || (rolled && race && someone)) return { action: 'playCard', card: cavalry };
  }
  if (!rolled) return null;
  const discovery = playable('discovery');
  if (discovery >= 0) {
    const pairs = RESOURCES.flatMap((a, i) => RESOURCES.slice(i).map(b => [a, b] as const)).filter(
      ([a, b]) => v.supply[a] >= (a === b ? 2 : 1) && v.supply[b] >= 1,
    );
    const pair = best(pairs, ([a, b]) => worth(add(add(v.hand, { [a]: 1 }), { [b]: 1 }), plan));
    if (pair) {
      const [a, b] = pair;
      return { action: 'playCard', card: discovery, resources: a === b ? { [a]: 2 } : { [a]: 1, [b]: 1 } };
    }
  }
  const seizure = playable('seizure');
  if (seizure >= 0) {
    // Guess what the others hold from what their land makes.
    const expected = zero();
    v.players.forEach((p, i) => {
      if (i === me || !p.cards) return;
      const made = t.productionOf(i);
      const total = RESOURCES.reduce((n, r) => n + made[r], 0) || 1;
      for (const r of RESOURCES) expected[r] += (p.cards * made[r]) / total;
    });
    const r = best(
      RESOURCES,
      r => worth(add(v.hand, { [r]: Math.floor(expected[r]) }), plan) - worth(v.hand, plan) + expected[r] * 0.01,
    )!;
    if (expected[r] >= 2) return { action: 'playCard', card: seizure, resource: r };
  }
  const freePaths = playable('freePaths');
  if (freePaths >= 0 && paths.length && plan.some(g => g.kind === 'path')) {
    return { action: 'playCard', card: freePaths };
  }
  return null;
}

/** The trade with the supply that does the hand most good, if any is worth making. */
function supplyTrade(t: Table, plan: Goal[]): Action | null {
  const v = t.v;
  const before = worth(v.hand, plan);
  let top: Action | null = null,
    topGain = 0.25;
  for (const give of RESOURCES) {
    const rate = supplyRate(v, t.me, give);
    if (v.hand[give] < rate) continue;
    for (const get of RESOURCES) {
      if (get === give || !v.supply[get]) continue;
      const gain = worth(add(add(v.hand, { [give]: rate }, -1), { [get]: 1 }), plan) - before;
      if (gain > topGain) {
        top = { action: 'supply', give, get };
        topGain = gain;
      }
    }
  }
  return top;
}

/** Whether one trade of one card, or two of a kind, for one would let the hand pay for `cost`. */
const oneTradeFrom = (hand: Hand, cost: Cost) =>
  missing(hand, cost) === 1 && RESOURCES.some(r => hand[r] > (cost[r] ?? 0));

/**
 * An offer to the other players that would let the bot pay for an Outpost
 * or a Town it can't pay for now, or for a Path while it has no corner to
 * build an Outpost on, or for a Progress Card while none of those is one
 * trade away: one card or two for one. A trade that only helps a little
 * isn't worth asking everyone to answer. An offer to a bot on its turn,
 * which nobody else can answer, may be any trade worth `least`.
 *
 * It asks only for what one of `to` likely holds and hasn't been asked for
 * in the last round, and never for a trade that could win them the game.
 * Among the trades worth `least`, it offers the one it gains most from
 * times how likely it guesses it is to be taken: two cards for one is
 * likelier taken, the more so for a resource that is hard to come by.
 */
function offerToMake(t: Table, plan: Goal[], to: number[], least: number, free = false): Action | null {
  const v = t.v,
    s = t.style;
  if (!to.some(p => v.players[p].cards > 0)) return null;
  const unpaid = plan.filter(g => !hasResources(v.hand, g.cost));
  // With a corner to build on, the bot saves for the Outpost and its Paths wait (goals).
  const corner = plan.some(g => g.kind === 'outpost');
  const near = unpaid.some(g => g.kind !== 'card' && oneTradeFrom(v.hand, g.cost));
  const builds = unpaid.filter(g => (g.kind === 'path' ? !corner : g.kind !== 'card' || !near));
  if (!free && !builds.length) return null;
  const before = worth(v.hand, plan);
  let top: Action | null = null,
    topScore = -Infinity;
  for (const want of RESOURCES) {
    const takers = to.filter(p => t.holds(p, want) >= s.holdsAt && !t.asked(p, want));
    if (!takers.length) continue;
    const odds = (n: number) =>
      Math.min(1, s.takeChance / t.scarcity[want] + s.generosity * t.scarcity[want] * (n - 1));
    for (const give of RESOURCES) {
      if (give === want) continue;
      for (const n of [1, 2]) {
        if (v.hand[give] < n) continue;
        const after = add(add(v.hand, { [give]: n }, -1), { [want]: 1 });
        if (!free && !builds.some(g => hasResources(after, g.cost))) continue;
        if (takers.every(p => mayWinWith(t, p, { [give]: n }, { [want]: 1 }))) continue;
        const gain = tradeGain(t, plan, { [give]: n }, { [want]: 1 }, before) - (n - 1) * s.extraCard;
        if (gain <= least) continue;
        const score = gain * odds(n);
        if (score > topScore) {
          top = { action: 'offer', give: { [give]: n }, want: { [want]: 1 } };
          topScore = score;
        }
      }
    }
  }
  return top;
}

/**
 * A counter to an offer a person made on their turn that the bot didn't
 * take: their cards for one card fewer of what they asked, or one of
 * theirs for one of the bot's. Asked for, so it may be worth less to the
 * bot than an offer it makes unasked.
 */
function counterOffer(t: Table, plan: Goal[], theirs: OfferRecord): Action | null {
  const v = t.v,
    s = t.style;
  const before = worth(v.hand, plan);
  let top: Action | null = null,
    topGain = s.counterBar + leaderToll(t, theirs.from);
  const consider = (give: Cost, want: Cost) => {
    if (!sum(give) || !sum(want) || RESOURCES.some(r => give[r] && want[r])) return;
    if (RESOURCES.some(r => want[r] && t.asked(theirs.from, r)) || mayWinWith(t, theirs.from, give, want)) return;
    const gain = tradeGain(t, plan, give, want, before);
    if (gain > topGain) {
      top = { action: 'offer', give, want };
      topGain = gain;
    }
  };
  // What they asked for, one card fewer.
  for (const r of RESOURCES) {
    if (sum(theirs.want) < 2 || !theirs.want[r]) continue;
    const fewer = { ...theirs.want, [r]: theirs.want[r]! - 1 };
    if (!fewer[r]) delete fewer[r];
    consider(fewer, theirs.give);
  }
  for (const got of RESOURCES) {
    if (!theirs.give[got]) continue;
    for (const give of RESOURCES) {
      if (v.hand[give]) consider({ [give]: 1 }, { [got]: 1 });
    }
  }
  return top;
}

/**
 * What the bot does with its own open offer: trade with whoever accepted it,
 * wait for answers, or take it back. Null while it waits.
 */
function ownOffer(t: Table, offer: Offer, now: number): Action | null {
  const v = t.v;
  // Never the trade that could win the game for the one it trades with.
  const accepted = (offer.accepted ?? []).filter(
    p => v.players[p].cards >= handSize(offer.want) && !mayWinWith(t, p, offer.give, offer.want),
  );
  if (accepted.length && hasResources(v.hand, offer.give)) {
    const partner = best(accepted, p => -v.players[p].points)!;
    return { action: 'trade', offer: offer.id, player: partner };
  }
  // On a person's turn their Accept trades at once: the offer goes once it could win them the game.
  if (offer.from !== v.turn && mayWinWith(t, v.turn, offer.give, offer.want)) return { action: 'cancelOffer' };
  const waiting = v.players.some((_, i) => awaitsAnswer(v, offer, i));
  const posted = (offer.expiresAt ?? now) - OFFER_TTL_MS;
  if (waiting && !offer.accepted?.length && now - posted < BOT_OFFER_PATIENCE_MS) return null;
  return { action: 'cancelOffer' };
}

/**
 * The bot's next move, or null if it has none now: it isn't its turn and
 * nothing waits for it, or it is waiting for answers to its offer.
 * `now` is the server's time in milliseconds, for offers; `style` the
 * numbers it plays by. It reads nothing else and changes nothing.
 */
export function botMove(v: GameView, now: number, style: BotStyle = BOT_STYLE): Action | null {
  const me = v.you;
  if (v.phase === 'setup') {
    if (v.active !== me) return null;
    const t = new Table(v, style);
    if (v.setupCorner === null) {
      return {
        action: 'place',
        corner: best(
          indices(v.corners.length).filter(i => cornerOpen(v, i)),
          i => t.cornerValue(i),
        )!,
      };
    }
    if (typeof v.setupLink === 'number') return { action: 'end' };
    const beside = t.linksAt[v.setupCorner].filter(i => v.links[i].owner === null);
    // Toward the best corner a later Outpost could take: the starting Outpost is too close to count.
    const toward = (link: number) => {
      const l = v.links[link];
      const far = l.a === v.setupCorner ? l.b : l.a;
      let value = 0;
      for (const [corner, d] of t.distances(far)) {
        if (d >= 1 && cornerOpen(v, corner)) value = Math.max(value, t.cornerValue(corner) * 0.7 ** d);
      }
      return value;
    };
    return { action: 'link', link: best(beside, toward)! };
  }
  if (v.phase !== 'play') return null;

  const open = tradingOpen(v);
  const answer = open ? v.offers.find(o => awaitsAnswer(v, o, me)) : undefined;
  const mine = v.offers.find(o => o.from === me);
  const offered = offersMade(v, me);
  // Most moves of a bot that isn't playing its turn are none: decided before the work below.
  if (v.active !== me && !v.discards[me] && !answer && (!open || (!mine && offered >= OFFERS_PER_TURN))) return null;

  const t = new Table(v, style);
  // An offer of its own needs no goals: answered before they are worked out.
  if (mine && !v.discards[me] && !answer && (v.active !== me || open)) return ownOffer(t, mine, now);
  const { goals: plan, paths, corners, link } = goals(t);

  if (v.discards[me]) return discard(t, plan);
  // Answer an offer that waits for this bot, one at a time.
  if (answer) return { action: accepts(t, plan, answer) ? 'accept' : 'reject', offer: answer.id };
  // On another player's turn, one offer to them, taken back as on its own turn: to a
  // person, a counter to an offer of theirs it didn't take, or else if a trade would
  // all but finish a goal, while they have been asked little this turn; to a bot,
  // any trade worth making.
  if (v.active !== me) {
    if (v.players[v.turn].bot) return offerToMake(t, plan, [v.turn], style.askBar, true);
    const asked = offersThisTurn(v).filter(o => o.from !== v.turn);
    if (asked.length >= ASKS_OF_A_PERSON) return null;
    const theirs = offersThisTurn(v)
      .filter(
        o =>
          o.from === v.turn &&
          o.to.includes(me) &&
          !o.traded &&
          !v.offers.some(x => x.id === o.id && x.accepted?.includes(me)),
      )
      .at(-1);
    return (theirs && counterOffer(t, plan, theirs)) ?? offerToMake(t, plan, [v.turn], style.askPersonBar);
  }

  if (v.freePaths) return { action: 'link', link: best(paths, i => t.pathValue(i, new Set(corners)))! };
  if (v.mustRaid) return v.discards.some(Boolean) ? null : raid(t);
  if (!v.rolled) return cardToPlay(t, plan, paths, false) ?? { action: 'roll' };
  if (!open) return null;
  if ((v.botMoves ?? 0) >= MOVES_PER_TURN) return { action: 'end' };

  const card = cardToPlay(t, plan, paths, true);
  if (card) return card;

  // Build the most valuable thing it can afford, unless that spends cards a
  // more valuable goal that is nearly met needs. With more than 7 cards, build anyway.
  const build = buildFrom(v, plan, handSize(v.hand) > HAND_LIMIT);
  if (build) return build;

  const trade = supplyTrade(t, plan);
  if (trade) return trade;
  if (offered < OFFERS_PER_TURN) {
    const others = v.players.map((_, i) => i).filter(i => i !== me);
    const offer = offerToMake(t, plan, others, style.askBar);
    if (offer) return offer;
  }
  // About to end its turn with more cards than it can expect to keep through
  // the others' rolls, and no trade to finish what it saves for: it builds
  // what it can after all, and over the limit, a Path leading nowhere in
  // particular is worth more than the half of its cards a 7 would take.
  if (handSize(v.hand) > t.handLimit) {
    const spend = buildFrom(v, plan, true);
    if (spend) return spend;
    if (handSize(v.hand) > HAND_LIMIT && link !== undefined && hasResources(v.hand, PATH_COST)) {
      return { action: 'link', link };
    }
  }
  return { action: 'end' };
}

/**
 * The most valuable goal the hand pays for, as a move, unless it spends cards
 * a more valuable goal that is nearly met needs and `anyway` is false.
 */
function buildFrom(v: GameView, plan: Goal[], anyway: boolean): Action | null {
  for (const goal of plan) {
    if (!hasResources(v.hand, goal.cost)) continue;
    const after = add(v.hand, goal.cost, -1);
    const spoils = plan.some(
      g =>
        g.value > goal.value &&
        !hasResources(v.hand, g.cost) &&
        missing(v.hand, g.cost) <= 2 &&
        missing(after, g.cost) > missing(v.hand, g.cost),
    );
    if (spoils && !anyway && !goal.now) continue;
    if (goal.kind === 'town') return { action: 'upgrade', corner: goal.target };
    if (goal.kind === 'outpost') return { action: 'build', corner: goal.target };
    if (goal.kind === 'path') return { action: 'link', link: goal.target };
    return { action: 'buyProgress' };
  }
  return null;
}

/**
 * A move the rules accept whatever the bot's reasons, for when the move
 * `botMove` chose was refused: the game must not wait on a bot.
 */
export function fallbackMove(v: GameView): Action | null {
  const me = v.you;
  const first = (n: number, keep: (i: number) => boolean) => indices(n).find(keep);
  if (v.phase === 'setup') {
    if (v.active !== me) return null;
    if (v.setupCorner === null) return { action: 'place', corner: first(v.corners.length, i => cornerOpen(v, i))! };
    if (typeof v.setupLink === 'number') return { action: 'end' };
    return {
      action: 'link',
      link: first(
        v.links.length,
        i => v.links[i].owner === null && (v.links[i].a === v.setupCorner || v.links[i].b === v.setupCorner),
      )!,
    };
  }
  if (v.phase !== 'play') return null;
  if (v.discards[me]) {
    const hand = { ...v.hand };
    const gone = emptyHand();
    for (let n = v.discards[me]; n > 0; n--) {
      const r = best(RESOURCES, r => hand[r])!;
      hand[r]--;
      gone[r]++;
    }
    return { action: 'discard', resources: gone };
  }
  const offer = v.offers.find(o => awaitsAnswer(v, o, me));
  if (offer && tradingOpen(v)) return { action: 'reject', offer: offer.id };
  if (v.active !== me) return null;
  if (v.freePaths) {
    const link = first(v.links.length, i => canBuildLink(v, i, me));
    if (link !== undefined) return { action: 'link', link };
  }
  if (v.mustRaid) {
    if (v.discards.some(Boolean)) return null;
    const tile = first(v.tiles.length, i => i !== v.raider)!;
    const victims = raidVictims(v, tile, me);
    return victims.length ? { action: 'raider', tile, victim: victims[0] } : { action: 'raider', tile };
  }
  if (!v.rolled) return { action: 'roll' };
  if (v.offers.some(o => o.from === me)) return { action: 'cancelOffer' };
  return { action: 'end' };
}

/**
 * The bots in a game that may have a move to make now, the one the game
 * waits on first. The service asks only these, and only when this is not
 * empty does it keep the game on its clock.
 */
export function botsToAsk(state: GameState): number[] {
  if (state.phase !== 'setup' && state.phase !== 'play') return [];
  const bots = state.players.map((p, i) => (p.bot ? i : -1)).filter(i => i >= 0);
  if (!bots.length) return [];
  if (state.phase === 'setup') {
    const n = state.players.length,
      step = state.setupStep;
    const active = (state.firstPlayer + (step < n ? step : 2 * n - 1 - step)) % n;
    return bots.includes(active) ? [active] : [];
  }
  const discarding = bots.filter(b => state.discards[b]);
  if (discarding.length) return discarding;
  const open = tradingOpen(state);
  const answering = open ? bots.filter(b => state.offers.some(o => awaitsAnswer(state, o, b))) : [];
  const active = bots.includes(state.turn) ? [state.turn] : [];
  // Once trading opens, the other bots may make the player whose turn it is an offer, and
  // later take it back: asked before a bot whose turn it is, which would otherwise end it first.
  const offering = open
    ? bots.filter(
        b => b !== state.turn && (state.offers.some(o => o.from === b) || offersMade(state, b) < OFFERS_PER_TURN),
      )
    : [];
  return [...new Set([...answering, ...offering, ...active])];
}
