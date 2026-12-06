// One whole game, from the first starting Outpost to the win, played by the
// players of player.ts at a table. The table is whatever carries their moves
// to the rules: the pages of real browsers in full-game.test.ts, and the
// rules themselves in ../full-game.test.ts, which is quick enough to run with
// every other test and says at once when a change to the rules or to the
// players leaves the browser's game without one of its steps.

import { type GameView, type Hand, type Offer, type Resource } from '../../shared/game.ts';
import { type Step, accepts, discardChoice, nextStep, raid, setupCorner, setupLink } from './player.ts';

/** The seed the browser's server is started with (DICE_SEED), and how many play. */
export const SEED = 177;
export const PLAYERS = 3;

/**
 * Offers to the other players in one game. Each costs the browser half a
 * second: see `answer` in full-game.test.ts.
 */
const MAX_OFFERS = 4;

/** Far more turns than any game has taken. A game that gets here is stuck. */
const MAX_TURNS = 400;
const MAX_STEPS = 60;

/**
 * What the game's players can do, each as the player numbered `player`. A call
 * returns once the move has been made and every player's view has it.
 */
export interface Table {
  view(player: number): Promise<GameView>;
  /** During setup. */
  placeOutpost(player: number, corner: number): Promise<void>;
  placePath(player: number, link: number): Promise<void>;
  pickUpOutpost(player: number, corner: number): Promise<void>;
  roll(player: number): Promise<void>;
  endTurn(player: number): Promise<void>;
  discard(player: number, cards: Hand): Promise<void>;
  moveRaider(player: number, tile: number, victim: number | undefined): Promise<void>;
  /** During play: a Path, an Outpost, or a Town where an Outpost is. */
  build(player: number, step: Extract<Step, { do: 'path' | 'outpost' | 'upgrade' }>): Promise<void>;
  /**
   * During play: picks up the piece `build` has just placed, or turns the Town
   * back into an Outpost.
   */
  pickUp(player: number, step: Extract<Step, { do: 'path' | 'outpost' | 'upgrade' }>): Promise<void>;
  supply(player: number, step: Extract<Step, { do: 'supply' }>): Promise<void>;
  /** One card for one. */
  offer(player: number, give: Resource, want: Resource): Promise<void>;
  withdraw(player: number): Promise<void>;
  answer(player: number, offer: Offer, accept: boolean): Promise<void>;
  trade(player: number, offer: Offer, partner: number): Promise<void>;
  buyCard(player: number): Promise<void>;
  playCard(player: number, step: Extract<Step, { do: 'playCard' }>): Promise<void>;
}

/** Every kind of step a game can have. The seed's game has each at least once. */
export const STEPS = [
  'pickup',
  'roll',
  'discard',
  'raid',
  'path',
  'outpost',
  'upgrade',
  'playPickup',
  'supply',
  'withdrawn',
  'traded',
  'refused',
  'buyCard',
  'cavalry',
  'seizure',
  'discovery',
  'freePaths',
] as const;

export type Counts = Record<(typeof STEPS)[number], number>;

export interface Played {
  turns: number;
  winner: number;
  steps: Counts;
}

/**
 * Plays the game at the table until someone wins. `turnEnded` is called
 * between turns with the number of turns played, for a table that wants to do
 * something of its own there.
 */
export async function playGame(table: Table, turnEnded?: (turns: number) => Promise<void>): Promise<Played> {
  const steps = Object.fromEntries(STEPS.map(step => [step, 0])) as Counts;
  const over = async () => (await table.view(0)).phase === 'over';

  // Setup. The first player changes their mind once, so a piece is picked up too.
  for (let first = true; (await table.view(0)).phase === 'setup'; first = false) {
    const player = (await table.view(0)).active!;
    const corner = setupCorner(await table.view(player));
    await table.placeOutpost(player, corner);
    if (first) {
      await table.pickUpOutpost(player, corner);
      await table.placeOutpost(player, corner);
      steps.pickup++;
    }
    await table.placePath(player, setupLink(await table.view(player)));
    await table.endTurn(player);
  }

  const moveRaider = async (player: number) => {
    const { tile, victim } = raid(await table.view(player));
    await table.moveRaider(player, tile, victim);
    steps.raid++;
  };

  let offers = 0;
  // The first Path, Outpost and Town built in play are each picked up and built again.
  const changedMind = new Set<string>();
  for (let turns = 1; turns <= MAX_TURNS; turns++) {
    const player = (await table.view(0)).turn;
    await table.roll(player);
    steps.roll++;
    const rolled = await table.view(player);
    if (rolled.mustRaid) {
      for (let other = 0; other < rolled.players.length; other++) {
        if (!rolled.discards[other]) continue;
        await table.discard(other, discardChoice(await table.view(other)));
        steps.discard++;
      }
      await moveRaider(player);
    }

    let offered = false;
    for (let n = 0; ; n++) {
      if (n > MAX_STEPS) throw new Error(`Turn ${turns} doesn't end.`);
      if (await over()) break;
      const view = await table.view(player);
      const step = nextStep(view, !offered && offers < MAX_OFFERS);
      if (step.do === 'end') {
        await table.endTurn(player);
        break;
      }
      if (step.do === 'path' || step.do === 'outpost' || step.do === 'upgrade') {
        await table.build(player, step);
        steps[step.do]++;
        // Not a piece that has just won the game: that one stays.
        if (!changedMind.has(step.do) && !(await over())) {
          changedMind.add(step.do);
          await table.pickUp(player, step);
          await table.build(player, step);
          steps.playPickup++;
        }
      } else if (step.do === 'supply') {
        await table.supply(player, step);
        steps.supply++;
      } else if (step.do === 'buyCard') {
        await table.buyCard(player);
        steps.buyCard++;
      } else if (step.do === 'playCard') {
        await table.playCard(player, step);
        steps[step.kind]++;
        // Cavalry moves the Raider, unless its third card has just won the game.
        if ((await table.view(player)).mustRaid && !(await over())) await moveRaider(player);
      } else {
        offered = true;
        // The game's first offer is posted, withdrawn and posted again.
        if (!offers++) {
          await table.offer(player, step.give, step.want);
          await table.withdraw(player);
          steps.withdrawn++;
        }
        await table.offer(player, step.give, step.want);
        const id = (await table.view(player)).offers.find(o => o.from === player)!.id;
        const open = async () => (await table.view(player)).offers.find(o => o.id === id);
        for (let other = 0; other < view.players.length; other++) {
          const offer = await open();
          // Gone once everyone has rejected it.
          if (other === player || !offer) continue;
          await table.answer(other, offer, accepts(await table.view(other), offer));
        }
        const offer = await open();
        if (offer?.accepted?.length) {
          await table.trade(player, offer, offer.accepted[0]);
          steps.traded++;
        } else steps.refused++;
      }
    }
    if (await over()) return { turns, winner: (await table.view(0)).winner!, steps };
    await turnEnded?.(turns);
  }
  throw new Error(`Nobody has won after ${MAX_TURNS} turns.`);
}
