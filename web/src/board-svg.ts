// Draws the board as SVG: the tiles and their numbers, the Trading Posts, the
// Paths, and the Outposts and Towns, with a target over everything the player
// can click.

import { type GameView, type Tile, pips, tilePoint } from '../../shared/game.ts';
import { canTakeBack, clickable, moveFor } from './moves.ts';
import { PLAYER_COLORS, TERRAIN } from './palette.ts';
import { RECENT_FADE_MS, RECENT_MS } from './recent-pieces.ts';
import { type Spot, ui } from './state.ts';

/** From the middle of a tile to one of its corners, in SVG units. */
const HEX = 44;

/**
 * Lattice coordinates (see shared/game.ts) to SVG units. The lattice lays
 * tiles out flat-top in columns; this turns it a quarter turn so they show
 * pointy-top in rows of 3-4-5-4-3.
 */
function px(x: number, y: number): [number, number] {
  return [-((HEX * Math.sqrt(3)) / 2) * y, (HEX / 2) * x];
}

function hexPoints(tile: Tile, size: number): string {
  const [cx, cy] = px(...tilePoint(tile));
  return Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 3) * i + Math.PI / 6;
    return `${(cx + size * Math.cos(a)).toFixed(1)},${(cy + size * Math.sin(a)).toFixed(1)}`;
  }).join(' ');
}

/**
 * The classes of a spot's group: what it is, what a click on it would do, and
 * whether the move the page is waiting on was made on it.
 */
function classes(v: GameView, spot: Spot, base: string): string {
  const move = moveFor(v, spot);
  const at = (other: Spot | null | undefined) => other?.kind === spot.kind && other.index === spot.index;
  return [
    base,
    move?.affordable ? 'hint' : '',
    clickable(v, spot) ? 'clickable' : '',
    canTakeBack(v, spot) ? 'takeback' : '',
    at(ui.selected) ? 'selected' : '',
    at(ui.pending?.spot) ? 'sending' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Draws a piece's shape, or a mark in that shape, with the attributes it is given. */
type Shape = (attributes: string) => string;

/**
 * The color of the piece that the move the page is waiting on would put on
 * this free corner or edge, or '' if it would put none there. The board
 * draws that piece at once, and the style sheet fades it in and out until the
 * server's answer puts it there for good, or doesn't.
 */
function comingPiece(v: GameView, kind: 'corner' | 'link', index: number): string {
  const spot = ui.pending?.spot;
  return spot?.kind === kind && spot.index === index ? PLAYER_COLORS[v.players[v.you].color] : '';
}

/**
 * What goes under a piece: its own shape again, which the style sheet draws wider. A selected
 * piece gets a dark line round it. One its player can still pick up
 * gets the line and a shadow. Every other piece gets a fainter shadow,
 * closer in.
 */
function underPiece(pieceClasses: string, shape: Shape): string {
  const names = pieceClasses.split(' ');
  const pickUp = names.includes('takeback');
  const shadow = shape(pickUp ? 'class="piece-shadow"' : 'class="piece-shadow settled"');
  return shadow + (pickUp || names.includes('selected') ? shape('class="piece-keyline"') : '');
}

/** A tile's production number, over one small hexagon for each of its chances in 36. */
function productionToken(die: number, cx: number, cy: number, rolled: boolean): string {
  const probability = pips(die);
  const frequent = die === 6 || die === 8;
  const label = `${die}: ${probability} chances in 36${rolled ? ', rolled this turn' : ''}`;
  // One small hexagon for each chance in 36, pointing up like the tiles.
  const hexes = Array.from({ length: probability }, (_, n) => {
    const hx = cx + (n - (probability - 1) / 2) * 4.3;
    const hy = cy + 9;
    const points = Array.from({ length: 6 }, (_, k) => {
      const a = (Math.PI / 3) * k + Math.PI / 6;
      return `${(hx + 1.7 * Math.cos(a)).toFixed(2)},${(hy + 1.7 * Math.sin(a)).toFixed(2)}`;
    }).join(' ');
    return `<polygon points="${points}"/>`;
  }).join('');
  const kinds = `production-token${frequent ? ' frequent' : ''}${rolled ? ' rolled' : ''}`;
  return (
    `<g class="${kinds}" role="img" aria-label="${label}">` +
    `<title>${label}</title>` +
    `<rect class="die" x="${cx - 14}" y="${cy - 15}" width="28" height="30" rx="6"/>` +
    `<text class="die-text" x="${cx}" y="${cy + 2}">${die}</text>` +
    `<g class="probability-hexes">${hexes}</g></g>`
  );
}

/**
 * One tile: its land and its number, with the Raider on it or the outline of
 * where the Raider would go. Their labels come back apart: they are drawn
 * later, over the marks around pieces just placed, which would hide them.
 */
function tileSvg(v: GameView, i: number, rolledNumber: number | null): { tile: string; labels: string } {
  const tile = v.tiles[i];
  const [cx, cy] = px(...tilePoint(tile));
  let drawn = `<g class="${classes(v, { kind: 'tile', index: i }, 'tile land')}" data-tile="${i}">`;
  let labels = '';
  drawn += `<polygon points="${hexPoints(tile, HEX - 1)}" fill="${TERRAIN[tile.terrain].color}"/>`;
  if (tile.die !== null) drawn += productionToken(tile.die, cx, cy, tile.die === rolledNumber);
  if (v.mustRaid && ui.raidDestination === i) {
    drawn += `<g class="raider-preview"><polygon points="${hexPoints(tile, HEX - 5)}"/></g>`;
    labels += `<g class="raider-preview"><text x="${cx}" y="${cy + 27}">Raider preview</text></g>`;
  }
  if (v.raider === i) {
    drawn += `<polygon class="raider" points="${hexPoints(tile, HEX - 1)}"/>`;
    labels += `<text class="raider-text" x="${cx}" y="${cy + 28}">Raider</text>`;
  }
  return { tile: `${drawn}</g>`, labels };
}

/** The marks around the pieces just placed, collected as the pieces are drawn. */
interface RecentMarks {
  /** Marks the piece at `key` ("link 12", "corner 30") if it was just placed. */
  add: (key: string, shape: Shape) => void;
  /** All the marks, lowest layer first. */
  svg: () => string;
}

/**
 * Each mark is the piece's own shape drawn wider, three times: a pulse that
 * spreads as it lands, a dark edge, and a gold outline. All of one layer is
 * drawn before the next, so the marks of an Outpost and its Path join into
 * one. Each redraw picks the animations up where they were, on a clock that
 * can't be set back.
 */
function recentMarks(): RecentMarks {
  const now = performance.now();
  const placed = new Map(
    ui.recent.filter(r => now - r.placedAt < RECENT_MS).map(r => [`${r.kind} ${r.index}`, r.placedAt - now]),
  );
  const layers: Record<'ripple' | 'edge' | 'glow', string[]> = { ripple: [], edge: [], glow: [] };
  return {
    add(key, shape) {
      const since = placed.get(key);
      if (since === undefined) return;
      const fadeStart = since + RECENT_MS - RECENT_FADE_MS;
      const fade = `style="animation-duration:${RECENT_FADE_MS}ms;animation-delay:${fadeStart}ms"`;
      layers.ripple.push(shape(`class="recent-ripple" style="animation-delay:${since}ms"`));
      layers.edge.push(shape(`class="recent-edge" ${fade}`));
      layers.glow.push(shape(`class="recent-glow" ${fade}`));
    },
    svg: () => [...layers.ripple, ...layers.edge, ...layers.glow].join(''),
  };
}

/**
 * An edge's hit area, up to 32 units wide to make it easy to click. It tapers
 * to a point at each junction along the bisector with the neighbouring edges,
 * so no two edges' areas overlap and a click always goes to the nearest edge.
 * Corners render above it.
 */
function edgeHitPoints(x1: number, y1: number, x2: number, y2: number): string {
  const length = Math.hypot(x2 - x1, y2 - y1);
  const ux = (x2 - x1) / length;
  const uy = (y2 - y1) / length;
  const taper = 16 / Math.sqrt(3);
  const nx = -uy * 16;
  const ny = ux * 16;
  const ax = x1 + ux * taper;
  const ay = y1 + uy * taper;
  const bx = x2 - ux * taper;
  const by = y2 - uy * taper;
  const hitCorners = [
    [x1, y1],
    [ax + nx, ay + ny],
    [bx + nx, by + ny],
    [x2, y2],
    [bx - nx, by - ny],
    [ax - nx, ay - ny],
  ];
  return hitCorners.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
}

/** A building's outline: its corners, as steps right and down from the corner of the board it stands on. */
type Outline = [number, number][];
const OUTPOST: Outline = [
  [-9, 7],
  [0, -8],
  [9, 7],
];
const TOWN: Outline = [
  [-11, 9],
  [-11, -2],
  [0, -11],
  [11, -2],
  [11, 9],
];

/**
 * How far short of an open corner a Path stops, which makes it 18 units long
 * on an edge of 44. That is also clear of the dot a free corner shows when an
 * Outpost can go on it.
 */
const PATH_INSET = 13;
/** Half the width of a Path with its white edge, which is also how far its round ends reach past its line. */
const PATH_HALF_WIDTH = 4.5;
/** Between a Path's round end and a building: the building's border, and a little of the board. */
const BUILDING_GAP = 2.3;

/**
 * How far a building pushes out the end of a Path that leaves its corner in
 * the direction (ux, uy), so that the Path stops clear of the farthest part of
 * the outline that lies under its width. Nothing, where the outline ends short
 * of where a Path stops anyway.
 */
function buildingPush(outline: Outline, ux: number, uy: number): number {
  let reach = 0;
  outline.forEach(([xa, ya], n) => {
    const [xb, yb] = outline[(n + 1) % outline.length];
    // How far each end of this side of the outline is to one side of the Path's line.
    const offA = xa * uy - ya * ux;
    const offB = xb * uy - yb * ux;
    // The part of the side that is under the Path, as fractions of the way along it.
    let from = 0;
    let to = 1;
    if (offA !== offB) {
      const cuts = [-PATH_HALF_WIDTH, PATH_HALF_WIDTH].map(off => (off - offA) / (offB - offA));
      from = Math.max(0, Math.min(...cuts));
      to = Math.min(1, Math.max(...cuts));
    } else if (Math.abs(offA) > PATH_HALF_WIDTH) {
      return;
    }
    if (from > to) return;
    for (const t of [from, to]) reach = Math.max(reach, (xa + (xb - xa) * t) * ux + (ya + (yb - ya) * t) * uy);
  });
  return Math.max(0, reach + PATH_HALF_WIDTH + BUILDING_GAP - PATH_INSET);
}

/** One edge: its hit area, and the Path on it or the mark of where one could go. */
function linkSvg(v: GameView, i: number, marks: RecentMarks): string {
  const link = v.links[i];
  const [x1, y1] = px(v.corners[link.a].x, v.corners[link.a].y);
  const [x2, y2] = px(v.corners[link.b].x, v.corners[link.b].y);
  const length = Math.hypot(x2 - x1, y2 - y1);
  const ux = (x2 - x1) / length;
  const uy = (y2 - y1) / length;
  // Keep a visible Path clear of its junctions without shrinking its hit
  // area. It stops the same way short of every open corner, and so does the
  // mark of where one could go. A building pushes its end of the Path out, and
  // the other end gives back half of that: so the Path is a little shorter
  // than the rest and a little off the middle of its edge, not much of either.
  const push = (index: number, awayX: number, awayY: number) => {
    const corner = v.corners[index];
    return corner.owner === null ? 0 : buildingPush(corner.town ? TOWN : OUTPOST, awayX, awayY);
  };
  const startPush = push(link.a, ux, uy);
  const endPush = push(link.b, -ux, -uy);
  const startInset = PATH_INSET + startPush - endPush / 2;
  const endInset = PATH_INSET + endPush - startPush / 2;
  const line =
    `x1="${(x1 + ux * startInset).toFixed(1)}" y1="${(y1 + uy * startInset).toFixed(1)}" ` +
    `x2="${(x2 - ux * endInset).toFixed(1)}" y2="${(y2 - uy * endInset).toFixed(1)}"`;
  const lineShape: Shape = attributes => `<line ${attributes} ${line}/>`;
  const owned = link.owner !== null;
  marks.add(`link ${i}`, lineShape);
  const linkClasses = classes(v, { kind: 'link', index: i }, owned ? 'link owned' : 'link');
  const road = (color: string) => `<line class="road-edge" ${line}/><line class="road" ${line} stroke="${color}"/>`;
  const coming = comingPiece(v, 'link', i);
  const drawn = owned
    ? underPiece(linkClasses, lineShape) + road(PLAYER_COLORS[v.players[link.owner!].color])
    : `<line class="placement-outline" ${line}/><line class="mark" ${line}/>${coming && road(coming)}`;
  return (
    `<g class="${linkClasses}" data-link="${i}">` +
    `<polygon class="edge-hit" points="${edgeHitPoints(x1, y1, x2, y2)}"/>` +
    drawn +
    '</g>'
  );
}

/** A Trading Post's badge: its rate over what it takes, upright, in a box this size. */
const POST_WIDTH = 34;
const POST_HEIGHT = 23;
/**
 * Between a coast edge and the nearest part of its post's badge: room for a
 * Path on the edge and the line round it, and for a Town on either corner.
 */
const POST_GAP = 10;

/**
 * One Trading Post: its badge, just off the coast, and a line to each of its
 * two corners. Returns the badge's opposite corners too, for the board to
 * make room for.
 */
function postSvg(v: GameView, post: GameView['posts'][number]): { post: string; reach: [number, number][] } {
  const a = v.corners[post.corners[0]];
  const b = v.corners[post.corners[1]];
  const [ax, ay] = px(a.x, a.y);
  const [bx, by] = px(b.x, b.y);
  const cx = (ax + bx) / 2;
  const cy = (ay + by) / 2;
  // Push the badge straight out from the coast edge (not radially from the
  // board centre), so it sits between its two corners and both connectors
  // show as a V.
  const edge = Math.hypot(bx - ax, by - ay);
  let nx = (ay - by) / edge;
  let ny = (bx - ax) / edge;
  if (nx * cx + ny * cy < 0) {
    nx = -nx;
    ny = -ny;
  }
  // As far out as leaves the gap between the edge and the badge's nearest
  // corner or side, whichever way the edge lies.
  const out = POST_GAP + (POST_WIDTH / 2) * Math.abs(nx) + (POST_HEIGHT / 2) * Math.abs(ny);
  const x = cx + nx * out;
  const y = cy + ny * out;
  const left = x - POST_WIDTH / 2;
  const top = y - POST_HEIGHT / 2;
  const [rate, takes] = post.resource ? ['2:1', post.resource] : ['3:1', 'any'];
  const connectors = [
    [ax, ay],
    [bx, by],
  ].map(([tx, ty]) => `<line class="post-connector" x1="${tx}" y1="${ty}" x2="${x}" y2="${y}"/>`);
  return {
    post:
      `<g class="post">${connectors.join('')}` +
      `<rect class="post-badge" x="${left}" y="${top}" width="${POST_WIDTH}" height="${POST_HEIGHT}" rx="5"/>` +
      `<text class="post-rate" x="${x}" y="${y - 1.5}">${rate}</text>` +
      `<text class="post-takes" x="${x}" y="${y + 7.5}">${takes}</text></g>`,
    reach: [
      [left, top],
      [left + POST_WIDTH, top + POST_HEIGHT],
    ],
  };
}

/**
 * One corner: its hit area, and the Outpost or Town on it or the dot where
 * one could go. A free corner is a generous target unless it is `tight`: then
 * it shrinks to its own dot, which ends just short of where a Path's line
 * begins.
 */
function cornerSvg(v: GameView, i: number, tight: boolean, marks: RecentMarks): string {
  const corner = v.corners[i];
  const [cx, cy] = px(corner.x, corner.y);
  const x = cx.toFixed(1);
  const y = cy.toFixed(1);
  const outline = corner.town ? TOWN : OUTPOST;
  const silhouette = `M${outline.map(([dx, dy]) => `${cx + dx},${cy + dy}`).join(' L')} z`;
  const pieceShape: Shape = attributes => `<path ${attributes} d="${silhouette}"/>`;
  if (corner.owner !== null) marks.add(`corner ${i}`, pieceShape);
  const cornerClasses = classes(v, { kind: 'corner', index: i }, corner.owner === null ? 'corner' : 'corner owned');
  let drawn = `<g class="${cornerClasses}" data-corner="${i}">`;
  const post = v.posts.find(post => post.corners.includes(i));
  if (post) {
    const rate = post.resource ? `2 ${post.resource}` : '3 of any one resource';
    drawn += `<title>Trading Post: ${rate} for 1 other resource. Build an Outpost or Town here to use it.</title>`;
  }
  drawn += `<circle class="hit" cx="${x}" cy="${y}" r="${tight ? 6 : 17}"/>`;
  if (corner.owner === null) {
    const coming = comingPiece(v, 'corner', i);
    drawn += `<circle class="mark" cx="${x}" cy="${y}" r="5"/>`;
    if (coming) drawn += `<path class="piece" fill="${coming}" d="${silhouette}"/>`;
  } else {
    const color = PLAYER_COLORS[v.players[corner.owner].color];
    drawn += `${underPiece(cornerClasses, pieceShape)}<path class="piece" fill="${color}" d="${silhouette}"/>`;
  }
  return `${drawn}</g>`;
}

/**
 * The whole board, in layers from the bottom up: the tiles, the marks around
 * pieces just placed and the Raider's labels, the edges and their Paths, the
 * Trading Posts, and last the corners, so Outposts sit on top of Paths.
 */
export function boardSvg(v: GameView, label = 'Game board'): string {
  // The number on the dice in the turn panel, marked on its tiles while the dice show it.
  const rolledNumber = v.phase === 'play' && v.rolled ? v.rolled[0] + v.rolled[1] : null;
  const tiles = v.tiles.map((_, i) => tileSvg(v, i, rolledNumber));
  const marks = recentMarks();

  // Corners whose Paths need the room: a wide corner target would cover their visible ends.
  const crowded = new Set<number>();
  const roadEnds = new Set<number>();
  const links = v.links.map((link, i) => {
    if (moveFor(v, { kind: 'link', index: i })) crowded.add(link.a).add(link.b);
    if (link.owner !== null) roadEnds.add(link.a).add(link.b);
    return linkSvg(v, i, marks);
  });

  const posts = v.posts.map(post => postSvg(v, post));

  // A free corner's target shrinks when a Path beside it is what the player is after.
  const corners = v.corners.map((corner, i) => {
    const tight =
      corner.owner === null && (crowded.has(i) || (roadEnds.has(i) && !moveFor(v, { kind: 'corner', index: i })));
    return cornerSvg(v, i, tight, marks);
  });

  // Fit the land, with room past each coast corner for a Town and the marks
  // round it, and the Trading Posts' badges, with a little water past each.
  const bounds = [
    ...v.corners.map(c => [...px(c.x, c.y), 14]),
    ...posts.flatMap(p => p.reach.map(([x, y]) => [x, y, 4])),
  ];
  const left = Math.min(...bounds.map(([x, , room]) => x - room));
  const top = Math.min(...bounds.map(([, y, room]) => y - room));
  const width = Math.max(...bounds.map(([x, , room]) => x + room)) - left;
  const height = Math.max(...bounds.map(([, y, room]) => y + room)) - top;
  // Blurs a settled piece's shadow. The region is the whole board, in board
  // units: one sized to each shape would have no width under an upright Path
  // and draw nothing.
  const region = `x="${left}" y="${top}" width="${width}" height="${height}"`;
  const blur =
    `<defs><filter id="settled-shadow" filterUnits="userSpaceOnUse" ${region}>` +
    '<feGaussianBlur stdDeviation="1.2"/></filter></defs>';
  // While a move is on its way, a click on the board waits for its answer.
  const waiting = ui.pending ? ' waiting' : '';
  const frame = `class="board${waiting}" viewBox="${left} ${top} ${width} ${height}" role="img" aria-label="${label}"`;
  const layers = [
    ...tiles.map(t => t.tile),
    marks.svg(),
    ...tiles.map(t => t.labels),
    ...links,
    ...posts.map(p => p.post),
    ...corners,
  ];
  return `<svg ${frame}>${blur}${layers.join('')}</svg>`;
}
