// What to tell a player whose cards another player has just taken, or who has
// just taken another's.

import { RESOURCES, describeBundle, emptyHand, type GameView } from '../../shared/game.ts';

/**
 * Describes resources that moved between players because of a Raider theft or
 * Resource Seizure, from the point of view of `next.you`: the player who lost
 * cards, or the Raider's mover who took one. Everyone else gets null.
 */
export function resourceWarning(previous: GameView | null, next: GameView): string | null {
  if (!previous || previous.id !== next.id || previous.you !== next.you || previous.active === null) return null;
  // A server that restarted without its last moves may bring the game back as
  // it was saved before it started, with other players in it. Nothing was
  // stolen there, and the two views don't have the same seats to compare.
  if (next.phase === 'lobby' || next.players.length !== previous.players.length) return null;
  const actor = previous.active;
  const before = previous.players[actor].played.filter(c => c === 'seizure').length;
  const after = next.players[actor].played.filter(c => c === 'seizure').length;
  const seizure = after > before;
  const raid = previous.mustRaid && !next.mustRaid && previous.raider !== next.raider;
  if (!seizure && !raid) return null;
  const change = (sign: 1 | -1) => {
    const bundle = emptyHand();
    for (const resource of RESOURCES) {
      bundle[resource] = Math.max(0, sign * (next.hand[resource] - previous.hand[resource]));
    }
    return RESOURCES.some(r => bundle[r]) ? bundle : null;
  };
  if (actor === next.you) {
    if (!raid) return null;
    const stolen = change(1);
    const victim = next.players.findIndex((p, i) => i !== actor && p.cards < previous.players[i].cards);
    return stolen && victim >= 0 ? `You stole ${describeBundle(stolen)} from ${next.players[victim].name}.` : null;
  }
  const lost = change(-1);
  if (!lost) return null;
  const who = next.players[actor].name;
  return seizure
    ? `${who} played Resource Seizure. You lost ${describeBundle(lost)}.`
    : `${who} moved the Raider and stole ${describeBundle(lost)} from you.`;
}
