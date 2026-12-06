// Draws the board as SVG: the tiles and their numbers, the Trading Posts, the
// Paths, and the Outposts and Towns, with a target over everything the player
// can click.

import { type GameView, type Tile, tilePoint } from '../../shared/game.ts';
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

/** The classes of a spot's group: what it is, and what a click on it would do. */
function classes(v: GameView, spot: Spot, base: string): string {
  const move = moveFor(v, spot);
  const chosen = ui.selected?.kind === spot.kind && ui.selected.index === spot.index;
  return [
    base,
    move?.affordable ? 'hint' : '',
    clickable(v, spot) ? 'clickable' : '',
    canTakeBack(v, spot) ? 'takeback' : '',
    chosen ? 'selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * What goes under a piece: its own shape again, which the style sheet draws wider. A selected
 * piece gets a dark line round it. One its player can still pick up
 * gets the line and a shadow. Every other piece gets a fainter shadow,
 * closer in.
 */
function underPiece(pieceClasses: string, shape: (attributes: string) => string): string {
  const names = pieceClasses.split(' ');
  const pickUp = names.includes('takeback');
  const shadow = shape(pickUp ? 'class="piece-shadow"' : 'class="piece-shadow settled"');
  return shadow + (pickUp || names.includes('selected') ? shape('class="piece-keyline"') : '');
}

/** A tile's production number, over one small hexagon for each of its chances in 36. */
function productionToken(die: number, cx: number, cy: number, rolled: boolean): string {
  const probability = 6 - Math.abs(7 - die);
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
  return (
    `<g class="production-token${frequent ? ' frequent' : ''}${rolled ? ' rolled' : ''}" role="img" aria-label="${label}">` +
    `<title>${label}</title>` +
    `<rect class="die" x="${cx - 14}" y="${cy - 15}" width="28" height="30" rx="6"/>` +
    `<text class="die-text" x="${cx}" y="${cy + 2}">${die}</text>` +
    `<g class="probability-hexes">${hexes}</g></g>`
  );
}

export function boardSvg(v: GameView, label = 'Game board'): string {
  const parts: string[] = [];
  // Fit the board and all Trading Post labels, leaving a small safe margin.
  const bounds = v.corners.map(c => px(c.x, c.y));
  // The number on the dice in the turn panel, marked on its tiles while the dice show it.
  const rolledNumber = v.phase === 'play' && v.rolled ? v.rolled[0] + v.rolled[1] : null;
  // The Raider's labels go over the marks around pieces just placed, which would hide them.
  const raiderLabels: string[] = [];

  v.tiles.forEach((tile, i) => {
    const [cx, cy] = px(...tilePoint(tile));
    parts.push(`<g class="${classes(v, { kind: 'tile', index: i }, 'tile land')}" data-tile="${i}">`);
    parts.push(`<polygon points="${hexPoints(tile, HEX - 1)}" fill="${TERRAIN[tile.terrain].color}"/>`);
    if (tile.die !== null) parts.push(productionToken(tile.die, cx, cy, tile.die === rolledNumber));
    if (v.mustRaid && ui.raidDestination === i) {
      parts.push(`<g class="raider-preview"><polygon points="${hexPoints(tile, HEX - 5)}"/></g>`);
      raiderLabels.push(`<g class="raider-preview"><text x="${cx}" y="${cy + 27}">Raider preview</text></g>`);
    }
    if (v.raider === i) {
      parts.push(`<polygon class="raider" points="${hexPoints(tile, HEX - 1)}"/>`);
      raiderLabels.push(`<text class="raider-text" x="${cx}" y="${cy + 28}">Raider</text>`);
    }
    parts.push('</g>');
  });

  // Corners whose Paths need the room: a wide corner target would cover their visible ends.
  const crowded = new Set<number>();
  const roadEnds = new Set<number>();

  // Marks around the pieces just placed go over the tiles and under every
  // piece and target. Each is the piece's own shape drawn wider, three times:
  // a pulse that spreads as it lands, a dark edge, and a gold outline. All of
  // one layer is drawn before the next, so the marks of an Outpost and its
  // Path join into one. Each redraw picks the animations up where they were,
  // on a clock that can't be set back.
  const now = performance.now();
  const halos = new Map(
    ui.recent.filter(r => now - r.placedAt < RECENT_MS).map(r => [`${r.kind} ${r.index}`, r.placedAt - now]),
  );
  const underPieces = parts.length;
  const haloLayers: Record<'ripple' | 'edge' | 'glow', string[]> = { ripple: [], edge: [], glow: [] };
  const halo = (key: string, shape: (attributes: string) => string) => {
    const since = halos.get(key);
    if (since === undefined) return;
    const fadeStart = since + RECENT_MS - RECENT_FADE_MS;
    const fade = `style="animation-duration:${RECENT_FADE_MS}ms;animation-delay:${fadeStart}ms"`;
    haloLayers.ripple.push(shape(`class="recent-ripple" style="animation-delay:${since}ms"`));
    haloLayers.edge.push(shape(`class="recent-edge" ${fade}`));
    haloLayers.glow.push(shape(`class="recent-glow" ${fade}`));
  };

  // Keep visible Paths clear of junctions without shrinking their hit areas.
  v.links.forEach((link, i) => {
    if (moveFor(v, { kind: 'link', index: i })) crowded.add(link.a).add(link.b);
    if (link.owner !== null) roadEnds.add(link.a).add(link.b);
    const [x1, y1] = px(v.corners[link.a].x, v.corners[link.a].y);
    const [x2, y2] = px(v.corners[link.b].x, v.corners[link.b].y);
    const length = Math.hypot(x2 - x1, y2 - y1);
    // Allow for each building's silhouette, its border, and the rounded road
    // cap. A free corner an Outpost can go on shows a dot, which the Path or
    // its mark stops short of.
    const clearance = (index: number) => {
      const corner = v.corners[index];
      if (corner.owner !== null) return corner.town ? 21 : 18;
      return moveFor(v, { kind: 'corner', index }) ? 13 : 7;
    };
    const startInset = clearance(link.a);
    const endInset = clearance(link.b);
    const ux = (x2 - x1) / length;
    const uy = (y2 - y1) / length;
    const line =
      `x1="${(x1 + ux * startInset).toFixed(1)}" y1="${(y1 + uy * startInset).toFixed(1)}" ` +
      `x2="${(x2 - ux * endInset).toFixed(1)}" y2="${(y2 - uy * endInset).toFixed(1)}"`;
    const lineShape = (attributes: string) => `<line ${attributes} ${line}/>`;
    // A hit area up to 32 units wide makes edges easy to click. It tapers to a
    // point at each junction along the bisector with the neighbouring edges,
    // so no two edges' areas overlap and a click always goes to the nearest
    // edge. Corners render above it.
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
    const hitPoints = hitCorners
      .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
      .join(' ');
    const owned = link.owner !== null;
    halo(`link ${i}`, lineShape);
    const linkClasses = classes(v, { kind: 'link', index: i }, owned ? 'link owned' : 'link');
    const drawn = owned
      ? underPiece(linkClasses, lineShape) +
        `<line class="road-edge" ${line}/>` +
        `<line class="road" ${line} stroke="${PLAYER_COLORS[v.players[link.owner!].color]}"/>`
      : `<line class="placement-outline" ${line}/><line class="mark" ${line}/>`;
    parts.push(
      `<g class="${linkClasses}" data-link="${i}">` +
        `<polygon class="edge-hit" points="${hitPoints}"/>` +
        drawn +
        '</g>',
    );
  });

  // Each post connects to its two eligible intersections, behind the pieces.
  v.posts.forEach(post => {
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
    const x = cx + nx * 46;
    const y = cy + ny * 46;
    bounds.push([x - 33, y - 10], [x + 33, y + 10]);
    const label = post.resource ? `2:1 ${post.resource}` : '3:1 any';
    parts.push(`<g class="post">`);
    for (const corner of [a, b]) {
      const [tx, ty] = px(corner.x, corner.y);
      parts.push(`<line class="post-connector" x1="${tx}" y1="${ty}" x2="${x}" y2="${y}"/>`);
    }
    parts.push(
      `<rect class="post-badge" x="${x - 33}" y="${y - 10}" width="66" height="20" rx="6"/>` +
        `<text x="${x}" y="${y + 3.5}" text-anchor="middle">${label}</text></g>`,
    );
  });

  // Corners last, so Outposts sit on top of Paths.
  v.corners.forEach((corner, i) => {
    const [cx, cy] = px(corner.x, corner.y);
    const x = cx.toFixed(1);
    const y = cy.toFixed(1);
    const silhouette = corner.town
      ? `M${cx - 11},${cy + 9} v-11 l11,-9 l11,9 v11 z`
      : `M${cx - 9},${cy + 7} l9,-15 l9,15 z`;
    const pieceShape = (attributes: string) => `<path ${attributes} d="${silhouette}"/>`;
    if (corner.owner !== null) halo(`corner ${i}`, pieceShape);
    const cornerClasses = classes(v, { kind: 'corner', index: i }, corner.owner === null ? 'corner' : 'corner owned');
    parts.push(`<g class="${cornerClasses}" data-corner="${i}">`);
    const post = v.posts.find(post => post.corners.includes(i));
    if (post) {
      const rate = post.resource ? `2 ${post.resource}` : '3 of any one resource';
      parts.push(
        `<title>Trading Post: ${rate} for 1 other resource. Build an Outpost or Town here to use it.</title>`,
      );
    }
    // A free corner is a generous target unless a Path beside it is what the
    // player is after: then it shrinks to its own dot, which ends just short
    // of where the Path's line begins.
    const tight = corner.owner === null &&
      (crowded.has(i) || roadEnds.has(i) && !moveFor(v, { kind: 'corner', index: i }));
    parts.push(`<circle class="hit" cx="${x}" cy="${y}" r="${tight ? 6 : 17}"/>`);
    if (corner.owner === null) {
      parts.push(`<circle class="mark" cx="${x}" cy="${y}" r="5"/>`);
    } else {
      const color = PLAYER_COLORS[v.players[corner.owner].color];
      parts.push(`${underPiece(cornerClasses, pieceShape)}<path class="piece" fill="${color}" d="${silhouette}"/>`);
    }
    parts.push('</g>');
  });

  parts.splice(underPieces, 0, ...haloLayers.ripple, ...haloLayers.edge, ...haloLayers.glow, ...raiderLabels);

  const left = Math.min(...bounds.map(([x]) => x)) - 14;
  const top = Math.min(...bounds.map(([, y]) => y)) - 14;
  const width = Math.max(...bounds.map(([x]) => x)) + 14 - left;
  const height = Math.max(...bounds.map(([, y]) => y)) + 14 - top;
  // Blurs a settled piece's shadow. The region is the whole board, in board
  // units: one sized to each shape would have no width under an upright Path
  // and draw nothing.
  const blur =
    `<defs><filter id="settled-shadow" filterUnits="userSpaceOnUse" x="${left}" y="${top}" width="${width}" height="${height}">` +
    '<feGaussianBlur stdDeviation="1.2"/></filter></defs>';
  const frame = `class="board" viewBox="${left} ${top} ${width} ${height}" role="img" aria-label="${label}"`;
  return `<svg ${frame}>${blur}${parts.join('')}</svg>`;
}
