// What a sensible player does next, from the view the server sends them. The
// browser test (full-game.test.ts) asks this at every step and then does it
// through the page, so the game it plays is a plausible one that ends, on
// whatever board and with whatever rolls the seed gives.
//
// Nothing here touches a page, and nothing here is clever: build a Town when
// the cards are there, else an Outpost, else a Path toward a free corner, and
// trade toward whichever of those is nearest.

import {
  type CardKind,
  type GameView,
  type Hand,
  type Offer,
  type Resource,
  OUTPOST_COST,
  PATH_COST,
  PROGRESS_COST,
  RESOURCES,
  TOWN_COST,
  YIELD,
  canBuildLink,
  canBuildOutpost,
  cornerOpen,
  hasPiece,
  hasResources,
  raidVictims,
  supplyRate,
} from '../../shared/game.ts';

export type Step =
  | { do: 'upgrade'; corner: number }
  | { do: 'outpost'; corner: number }
  | { do: 'path'; link: number }
  | { do: 'supply'; rate: number; give: Resource; get: Resource }
  | { do: 'offer'; give: Resource; want: Resource }
  | { do: 'buyCard' }
  | {
      do: 'playCard';
      card: number;
      kind: Exclude<CardKind, 'achievement'>;
      resource: Resource;
      resources: [Resource, Resource];
    }
  | { do: 'end' };

/** How many of the 36 rolls give a number. */
const chances = (die: number | null) => (die === null ? 0 : 6 - Math.abs(7 - die));

/** What a corner yields: the chances of its tiles, and a little for each different resource. */
function worth(v: GameView, corner: number): number {
  const tiles = v.corners[corner].tiles.filter(t => YIELD[v.tiles[t].terrain]);
  return tiles.reduce((sum, t) => sum + chances(v.tiles[t].die), 0) + new Set(tiles.map(t => v.tiles[t].terrain)).size;
}

/** The first of `items` with the highest score: the same view always gives the same choice. */
function best<T>(items: T[], score: (item: T) => number): T | undefined {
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

const indices = (length: number) => Array.from({ length }, (_, i) => i);

/**
 * Edges from `from` to the nearest corner an Outpost could go on, over edges
 * nobody else has built on.
 */
function edgesToOpenCorner(v: GameView, me: number, from: number): number {
  const seen = new Set([from]);
  let frontier = [from];
  for (let distance = 0; frontier.length; distance++) {
    const next: number[] = [];
    for (const corner of frontier) {
      if (cornerOpen(v, corner)) return distance;
      // A pathway can't go on through someone else's Outpost.
      if (v.corners[corner].owner !== null && v.corners[corner].owner !== me) continue;
      for (const link of v.links) {
        if ((link.a !== corner && link.b !== corner) || (link.owner !== null && link.owner !== me)) continue;
        const other = link.a === corner ? link.b : link.a;
        if (!seen.has(other)) {
          seen.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return Infinity;
}

/** The Path that brings the player nearest to a corner for an Outpost, if any Path does. */
function pathToward(v: GameView, me: number, candidates: number[]): number | undefined {
  const distance = (link: number) =>
    Math.min(edgesToOpenCorner(v, me, v.links[link].a), edgesToOpenCorner(v, me, v.links[link].b));
  const link = best(candidates, i => -distance(i));
  return link !== undefined && distance(link) < Infinity ? link : undefined;
}

/** Where to put the starting Outpost. */
export function setupCorner(v: GameView): number {
  return best(
    indices(v.corners.length).filter(i => cornerOpen(v, i)),
    i => worth(v, i),
  )!;
}

/** Which edge beside the starting Outpost gets its Path. */
export function setupLink(v: GameView): number {
  const beside = indices(v.links.length).filter(
    i => v.links[i].owner === null && (v.links[i].a === v.setupCorner || v.links[i].b === v.setupCorner),
  );
  return pathToward(v, v.you, beside) ?? beside[0];
}

/** Which cards to give up after a 7: one at a time from whatever the player holds most of. */
export function discardChoice(v: GameView): Hand {
  const left = { ...v.hand };
  const gone: Hand = { clay: 0, timber: 0, fiber: 0, grain: 0, rock: 0 };
  for (let n = v.discards[v.you]; n > 0; n--) {
    const resource = best([...RESOURCES], r => left[r])!;
    left[resource]--;
    gone[resource]++;
  }
  return gone;
}

/** Where the Raider goes: off the player's own tiles, onto the leader's best one. */
export function raid(v: GameView): { tile: number; victim?: number } {
  const me = v.you;
  const mine = (t: number) => v.corners.some(c => c.owner === me && c.tiles.includes(t));
  const robbable = (t: number) => raidVictims(v, t, me).filter(p => v.players[p].cards > 0);
  const tile = best(
    indices(v.tiles.length).filter(t => t !== v.raider),
    t =>
      (mine(t) ? -1000 : 0) + Math.max(0, ...robbable(t).map(p => 10 * v.players[p].points)) + chances(v.tiles[t].die),
  )!;
  const victims = raidVictims(v, tile, me);
  return { tile, victim: best(victims, p => (v.players[p].cards > 0 ? 100 : 0) + v.players[p].points) };
}

/** Whether a player takes an offer made to them: yes, if they hold what it asks for. */
export function accepts(v: GameView, offer: Offer): boolean {
  return hasResources(v.hand, offer.want);
}

interface Goal {
  cost: Partial<Hand>;
  missing: number;
}

/**
 * What the player is saving for: the nearest of a Town, an Outpost, and a Path
 * toward a corner for one.
 */
function goal(v: GameView, canOutpost: boolean, canPath: boolean): Goal | null {
  const me = v.you;
  const costs: Partial<Hand>[] = [];
  if (hasPiece(v, me, 'town') && v.corners.some(c => c.owner === me && !c.town)) costs.push(TOWN_COST);
  if (canOutpost) costs.push(OUTPOST_COST);
  else if (canPath) costs.push(PATH_COST);
  const goals = costs.map(cost => ({
    cost,
    missing: RESOURCES.reduce((sum, r) => sum + Math.max(0, (cost[r] ?? 0) - v.hand[r]), 0),
  }));
  return best(goals, g => -g.missing) ?? null;
}

/**
 * The next thing to do in the action phase of the player's own turn.
 * `mayOffer` is whether a trade with the other players is worth trying now.
 */
export function nextStep(v: GameView, mayOffer: boolean): Step {
  const me = v.you;
  const can = (cost: Partial<Hand>) => hasResources(v.hand, cost);
  const paths = hasPiece(v, me, 'path') ? indices(v.links.length).filter(i => canBuildLink(v, i, me)) : [];
  // Free Paths come before everything else, and the rules drop them when no Path can be built.
  if (v.freePaths) return { do: 'path', link: pathToward(v, me, paths) ?? paths[0] };

  const corners = hasPiece(v, me, 'outpost') ? indices(v.corners.length).filter(i => canBuildOutpost(v, i, me)) : [];
  const path = corners.length || !hasPiece(v, me, 'outpost') ? undefined : pathToward(v, me, paths);
  const saving = goal(v, corners.length > 0, path !== undefined);
  const need = (r: Resource) => Math.max(0, (saving?.cost[r] ?? 0) - v.hand[r]);
  const spare = (r: Resource) => v.hand[r] - (saving?.cost[r] ?? 0);
  const wanted = [...RESOURCES].sort((a, b) => need(b) - need(a));

  const card = v.actionPlayed
    ? -1
    : v.progressCards.findIndex(c => !c.revealed && c.kind !== 'achievement' && c.bought !== v.turnNumber);
  if (card >= 0) {
    const supplied = wanted.filter(r => v.supply[r] > 1);
    return {
      do: 'playCard',
      card,
      kind: v.progressCards[card].kind as Exclude<CardKind, 'achievement'>,
      resource: wanted[0],
      resources: [supplied[0], supplied[1]],
    };
  }

  const outposts = indices(v.corners.length).filter(i => v.corners[i].owner === me && !v.corners[i].town);
  if (outposts.length && hasPiece(v, me, 'town') && can(TOWN_COST)) {
    return { do: 'upgrade', corner: best(outposts, i => worth(v, i))! };
  }
  if (corners.length && can(OUTPOST_COST)) return { do: 'outpost', corner: best(corners, i => worth(v, i))! };
  if (path !== undefined && can(PATH_COST)) return { do: 'path', link: path };

  // Cards the plan doesn't need buy a Progress Card: a big hand loses half to a 7.
  const progress: Partial<Hand> = PROGRESS_COST;
  if (v.deckCount && RESOURCES.every(r => !progress[r] || spare(r) >= progress[r])) return { do: 'buyCard' };
  if (saving?.missing) {
    const get = wanted.find(r => need(r) > 0 && v.supply[r] > 0);
    const give = best(
      RESOURCES.filter(r => spare(r) >= supplyRate(v, me, r)),
      r => spare(r) - supplyRate(v, me, r),
    );
    if (get && give) return { do: 'supply', rate: supplyRate(v, me, give), give, get };
    const extra = best(
      RESOURCES.filter(r => spare(r) >= 1 && !need(r)),
      spare,
    );
    if (mayOffer && extra && wanted[0] && need(wanted[0])) return { do: 'offer', give: extra, want: wanted[0] };
  }
  return { do: 'end' };
}
