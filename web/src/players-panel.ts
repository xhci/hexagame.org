// The list of players beside the turn: during a game what each of them
// holds, and once it is over where their Points came from.

import { type GameView, WIN_POINTS } from '../../shared/game.ts';
import { esc } from './html.ts';
import { rejoinButton } from './links.ts';
import { PLAYER_COLORS } from './palette.ts';
import { type PointSources, hiddenPoints, pointSources } from './scoreboard.ts';

/** One column of the list of players. */
interface PlayerColumn {
  head: string;
  /** Its label where the rows are stacked, on a narrow page. */
  short: string;
  value: (player: number) => number;
  /** The count in words, for whoever points at it. */
  about: (n: number, player: number) => string;
  /** Whether the player holds the award the column decides. */
  holder?: (player: number) => boolean;
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** During a game: what each player holds. Once it is over: where their Points came from. */
function playerColumns(v: GameView): PlayerColumn[] {
  if (v.phase === 'over') {
    const from = (key: keyof PointSources, head: string, short: string, about: string): PlayerColumn => ({
      head,
      short,
      value: p => pointSources(v, p)[key],
      about: n => `${plural(n, 'Point')} from ${about}`,
    });
    return [
      from('outposts', 'Outposts', 'outposts', 'Outposts, 1 each'),
      from('towns', 'Towns', 'towns', 'Towns, 2 each'),
      from('pathway', 'Pathway', 'pathway', 'Longest Pathway'),
      from('force', 'Force', 'force', 'Strongest Force'),
      from('achievements', 'Achievements', 'achiev.', 'Achievement Cards, 1 each'),
    ];
  }
  return [
    {
      head: 'Cards',
      short: 'cards',
      value: p => v.players[p].cards,
      about: n => plural(n, 'resource card'),
    },
    {
      head: 'Pathway',
      short: 'pathway',
      value: p => v.players[p].pathway,
      holder: p => v.pathwayHolder === p,
      about: (n, p) =>
        `Longest pathway: ${plural(n, 'Path')}${v.pathwayHolder === p ? ' · holds Longest Pathway, 2 Points' : ''}`,
    },
    {
      head: 'Cavalry',
      short: 'cavalry',
      value: p => v.players[p].cavalry,
      holder: p => v.forceHolder === p,
      about: (n, p) =>
        `${plural(n, 'Cavalry Card')} played${v.forceHolder === p ? ' · holds Strongest Force, 2 Points' : ''}`,
    },
    {
      head: 'Progress',
      short: 'progress',
      value: p => v.players[p].progressCount,
      about: n => `${plural(n, 'unplayed Progress Card')}`,
    },
  ];
}

/**
 * "+1" beside the viewer's own Points: what their unplayed Achievement Cards
 * are worth, which no one else is shown.
 */
function secretPoints(n: number): string {
  if (!n) return '';
  const one = n === 1;
  const about =
    `${n} hidden ${one ? 'Point' : 'Points'} from Achievement Cards in your hand. ` +
    `Only you see ${one ? 'it' : 'them'}, and ${one ? 'it counts' : 'they count'} toward winning.`;
  return (
    `<span class="secret-points" title="${about}">+${n}` +
    '<span class="visually-hidden"> hidden, shown only to you</span></span>'
  );
}

/** One player's count in one column. `secret` is the viewer's hidden Points, where the column has them to add. */
function stat(column: PlayerColumn, player: number, secret: string): string {
  const n = column.value(player);
  const holds = column.holder?.(player) ?? false;
  const award = holds
    ? `<span class="visually-hidden">, ${column.head === 'Pathway' ? 'Longest Pathway' : 'Strongest Force'}</span>`
    : '';
  return (
    `<span class="stat ${holds ? 'holder' : ''} ${n || secret ? '' : 'none'}" title="${column.about(n, player)}">` +
    `<span class="count"><b>${n}</b>${secret}</span><small> ${column.short}${award}</small></span>`
  );
}

/**
 * The list of players. Without `links`, an away player's row has no button
 * for their rejoin link: rejoinLinks has it, for a page that puts it elsewhere.
 */
export function playersPanel(v: GameView, links = true): string {
  const columns = playerColumns(v);
  const hidden = hiddenPoints(v);
  const rows = v.players.map((p, i) => {
    const active = v.active === i;
    const won = v.winner === i;
    // A bot is never connected, and never away. A program that joined from
    // outside is a bot too, but it can be away like a person.
    const presence = p.bot ? ['bot'] : [p.program ? 'bot' : '', p.connected ? '' : 'away'];
    const tags = [i === v.you ? 'you' : '', won ? 'Winner' : '', ...presence].filter(Boolean);
    const mine = i === v.you ? hidden : 0;
    // Only the Achievements column of a finished game has the viewer's hidden cards to add.
    const stats = columns.map(c => stat(c, i, c.head === 'Achievements' ? secretPoints(mine) : '')).join('');
    const name = esc(p.name);
    return (
      `<li class="${active ? 'active' : ''} ${won ? 'winner' : ''}" ${active ? 'aria-current="true"' : ''}` +
      ` style="--player-color:${PLAYER_COLORS[p.color]}">` +
      `<span class="who"><span class="dot"></span><span class="name" title="${name}">${name}</span>` +
      tags.map(t => `<em>${t}</em>`).join('') +
      (links ? rejoinButton(p, i, v.you, 'Rejoin link') : '') +
      '</span>' +
      `<span class="stats">${stats}</span>` +
      `<span class="points" title="Points. ${WIN_POINTS} win."><b>${p.points}</b>` +
      `<small>/${WIN_POINTS}<span class="visually-hidden"> Points</span></small>${secretPoints(mine)}</span></li>`
    );
  });
  const heads = columns.map(c => `<span>${c.head}</span>`).join('');
  return (
    '<section class="shared-panel player-panel" aria-label="Players">' +
    `<ul class="scoreboard ${v.phase === 'over' ? 'final' : ''}"` +
    ` style="--stats:${columns.length};--gaps:${columns.length - 1}">` +
    '<li class="scoreboard-head" aria-hidden="true"><span>Player</span>' +
    `<span class="stats">${heads}</span><span>Points</span></li>` +
    rows.join('') +
    '</ul></section>'
  );
}

/**
 * A line for each away player whose rejoin link the viewer can pass on, with
 * the button for it. A phone's rows are too short for the button, and for the
 * link itself where it has to be shown.
 */
export function rejoinLinks(v: GameView): string {
  const lines = v.players
    .map((p, i) => {
      const button = rejoinButton(p, i, v.you);
      return button ? `<p><span><strong>${esc(p.name)}</strong> is away.</span>${button}</p>` : '';
    })
    .join('');
  return lines ? `<section class="rejoin-links" aria-label="Away players">${lines}</section>` : '';
}
