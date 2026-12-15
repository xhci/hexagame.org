// What the page works out about trades for itself: what the offer form
// allows, which supply trade to suggest, what is wrong with an offer, and
// when the offers on the page have changed.

import {
  RESOURCES,
  SUPPLY_EACH,
  awaitsAnswer,
  handSize,
  tradingOpen,
  hasResources,
  supplyRate,
  type GameView,
  type Offer,
  type Hand,
  type Resource,
} from '../../shared/game.ts';

export { tradingOpen } from '../../shared/game.ts';

/**
 * The most of one resource the offer form lets the player ask for: as many
 * cards as the fullest hand the offer could be paid from. On the player's own
 * turn an offer goes to every other player, and on another's turn only to the
 * player whose turn it is. Their hands are hidden, so how many cards each
 * holds is all there is to go by. No hand has more of a resource than the
 * game has of it.
 */
export function mostWanted(v: Pick<GameView, 'players' | 'turn' | 'you'>): number {
  const partners = v.players.filter((_, i) => i !== v.you && (v.turn === v.you || i === v.turn));
  return Math.min(SUPPLY_EACH, Math.max(0, ...partners.map(p => p.cards)));
}

/** How many of a resource the offer form lets the player give, or ask for. */
export function tradeAmountLimit(
  v: GameView,
  side: 'give' | 'want',
  resource: Resource,
  give: Hand,
  want: Hand,
): number {
  if (side === 'give') return want[resource] ? 0 : v.hand[resource];
  return give[resource] ? 0 : mostWanted(v);
}

/**
 * Why a list of the offer form has nothing to choose, or '' if it has. The
 * page shows such a list as one that can't be opened, and says this of it: the
 * player holds none of the resource to give, is asking for it and can't give it
 * too, or is giving it and can't ask for it too. Never a list that shows a
 * number picked earlier, which is there to take out.
 */
export function tradeListLock(
  v: Pick<GameView, 'hand'>,
  side: 'give' | 'want',
  resource: Resource,
  give: Hand,
  want: Hand,
): string {
  const [own, other] = side === 'give' ? [give, want] : [want, give];
  if (own[resource]) return '';
  // Before the other side: taking the resource out of that would not open this list.
  if (side === 'give' && !v.hand[resource]) return `You have no ${resource}.`;
  if (!other[resource]) return '';
  return side === 'give' ? `You’re asking for ${resource}.` : `You’re giving ${resource}.`;
}

const NO_CARDS_TO_ASK_FOR = 'No one you can trade with has any cards.';
const TOO_MANY_ASKED = 'No one you can trade with has that many cards.';

/**
 * Why the number a list of the offer form shows can't be had any more, or ''
 * if it can: the player holds fewer of the resource than it gives, or no hand
 * it could be paid from holds as many cards as it asks for. The number stays
 * in the form, marked, for the player to change; the list says this of it.
 */
export function tradeNumberProblem(
  v: Pick<GameView, 'hand' | 'players' | 'turn' | 'you'>,
  side: 'give' | 'want',
  resource: Resource,
  give: Hand,
  want: Hand,
): string {
  if (side === 'want') {
    const most = mostWanted(v);
    if (want[resource] <= most) return '';
    return most ? TOO_MANY_ASKED : NO_CARDS_TO_ASK_FOR;
  }
  const held = v.hand[resource];
  if (give[resource] <= held) return '';
  return held ? `You have only ${held} ${resource}.` : `You have no ${resource}.`;
}

/**
 * Whether the form's problem is one of cards that aren't there: the player no
 * longer holds what it offers, or it asks for more than any hand it could be
 * paid from holds. The page shows such a note in red.
 */
export function tradeShortfall(v: GameView, give: Hand, want: Hand): boolean {
  return tradingOpen(v) && (!hasResources(v.hand, give) || askedTooMuch(v, want));
}

/** A number picked while a hand was fuller stays in the form until the player changes it. */
function askedTooMuch(v: GameView, want: Hand): boolean {
  const most = mostWanted(v);
  return RESOURCES.some(r => want[r] > most);
}

export function tradeProblem(v: GameView, give: Hand, want: Hand): string {
  if (!tradingOpen(v)) return 'Trading is available during the Action Phase.';
  if (!hasResources(v.hand, give)) return 'You no longer have all the resources offered.';
  if (!handSize(v.hand)) return 'You have no cards to give.';
  const most = mostWanted(v);
  if (askedTooMuch(v, want)) return most ? TOO_MANY_ASKED : NO_CARDS_TO_ASK_FOR;
  if (RESOURCES.some(r => give[r] && want[r])) return 'Give and receive different resource types.';
  // Said before the form is called empty: there is nothing to pick while nobody could pay.
  if (!most) return NO_CARDS_TO_ASK_FOR;
  if (!RESOURCES.some(r => give[r]) || !RESOURCES.some(r => want[r])) {
    return 'Pick what you’ll give and what you want.';
  }
  if (RESOURCES.some(r => !Number.isInteger(want[r]) || want[r] < 0)) {
    return `Request between 0 and ${most} of each resource.`;
  }
  return '';
}

export interface SupplyTrade {
  give: Resource;
  get: Resource;
}

/** Reconciles a saved selection with the posts and supply in the latest view. */
export function normalizeSupplyTrade(v: GameView, rate: number, trade: SupplyTrade): SupplyTrade {
  const eligible = RESOURCES.filter(resource => supplyRate(v, v.you, resource) === rate);
  if (!eligible.length) return trade;
  const give = eligible.includes(trade.give) ? trade.give : eligible[0];
  const get =
    trade.get !== give
      ? trade.get
      : (RESOURCES.find(resource => resource !== give && v.supply[resource] > 0) ??
        RESOURCES.find(resource => resource !== give)!);
  return { give, get };
}

/**
 * The notes on an offer that say who lacks the cards it needs, which the page
 * shows in red. Other hands are hidden, so another player counts as short only
 * when they hold fewer cards than their side.
 */
export function offerShortfalls(v: GameView, offer: Offer): string[] {
  const name = (i: number) => v.players[i].name;
  if (offer.from === v.you) {
    const notes = hasResources(v.hand, offer.give) ? [] : ['You no longer have all you offered.'];
    if (offer.from !== v.turn) return notes;
    return [
      ...notes,
      ...(offer.accepted ?? [])
        .filter(i => v.players[i].cards < handSize(offer.want))
        .map(i => `${name(i)} no longer has the cards you asked for.`),
    ];
  }
  const answering = awaitsAnswer(v, offer, v.you);
  if (!answering && !offer.accepted?.includes(v.you)) return [];
  const notes = hasResources(v.hand, offer.want) ? [] : ['You don’t have the cards this asks for.'];
  // Only the active player's acceptance makes the trade at once, so only they
  // need the maker to hold it.
  if (answering && v.active === v.you && v.players[offer.from].cards < handSize(offer.give)) {
    notes.push(`${name(offer.from)} no longer has the cards offered.`);
  }
  return notes;
}

/**
 * Whether an offer waits for this player: to answer it, or to choose among
 * those who accepted theirs.
 */
export function offerNeedsYou(v: Pick<GameView, 'turn' | 'you'>, offer: Offer): boolean {
  return awaitsAnswer(v, offer, v.you) || (offer.from === v.you && !!offer.accepted?.length);
}

/**
 * Whether an update brings something to show this player in the trade offers:
 * an offer to answer or of their own, or an acceptance of theirs.
 */
export function offerNews(previous: GameView | null, next: GameView): boolean {
  return next.offers.some(offer => {
    const before = previous?.id === next.id ? previous.offers.find(o => o.id === offer.id) : undefined;
    if (!before) return offer.from === next.you || offerNeedsYou(next, offer);
    return offer.from === next.you && !!offer.accepted?.some(i => !before.accepted?.includes(i));
  });
}

/**
 * Whether an update moves the offers' buttons: an offer comes or goes, this
 * player's own answer changes them, or a red note above them comes or goes.
 */
export function offersMoved(previous: GameView | null, next: GameView): boolean {
  if (!previous) return false;
  const key = (v: GameView) =>
    v.offers
      .map(
        o => `${o.id}:${awaitsAnswer(v, o, v.you)}:${!!o.accepted?.includes(v.you)}:${offerShortfalls(v, o).join('|')}`,
      )
      .join();
  return key(previous) !== key(next);
}
