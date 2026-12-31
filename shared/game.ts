// The rules of the game: the board, what each move does, and what each player
// is shown. The server applies every move with them, and the page asks them
// the same questions to show what can be done.
//
// Nothing here reads a clock or rolls a die for itself. The server passes in
// its dice (`Rng`) and the time, so the same moves on the same dice always
// give the same game.
//
// Words used throughout:
//   tile     one of the 19 hexagons of land
//   corner   a point where tiles meet; an Outpost or a Town stands on one
//   link     an edge between two corners; a Path lies on one
//   post     a Trading Post, on two neighbouring corners of the coast
//   player   where a function takes a number, a seat: an index into `players`
//
// In this order:
//   Resources, costs and limits
//   The board, and how one is generated
//   What may be built where
//   The state of a game, and the actions players take
//   Longest Pathway, Strongest Force and Points
//   A new game and its log
//   The lobby: names, seats, colors and bots
//   Whose turn it is, and what must happen first
//   Trade offers
//   Pieces placed this turn, which can be picked up again
//   Applying an action
//   Views: what each player is sent

// --------------------------------------------- resources, costs and limits ---

export const RESOURCES = ['clay', 'timber', 'fiber', 'grain', 'rock'] as const;
export type Resource = (typeof RESOURCES)[number];
/** How many cards of each resource: a player's hand, or the supply. */
export type Hand = Record<Resource, number>;

export type Terrain = 'clayHills' | 'timberlands' | 'fiberMeadows' | 'grainFields' | 'rockyHighlands' | 'barrenLand';
/** What each terrain pays out when its number is rolled. */
export const YIELD: Record<Terrain, Resource | null> = {
  clayHills: 'clay',
  timberlands: 'timber',
  fiberMeadows: 'fiber',
  grainFields: 'grain',
  rockyHighlands: 'rock',
  barrenLand: null,
};

export const PATH_COST = { clay: 1, timber: 1 };
export const OUTPOST_COST = { clay: 1, timber: 1, fiber: 1, grain: 1 };
export const TOWN_COST = { rock: 3, grain: 2 };
export const PROGRESS_COST = { rock: 1, grain: 1, fiber: 1 };

/** The pieces each player has to place. */
export const PIECE_LIMITS = { path: 15, outpost: 5, town: 4 } as const;
export type PieceKind = keyof typeof PIECE_LIMITS;

export const WIN_POINTS = 10;
/** A pathway shorter than this never holds Longest Pathway. */
export const PATHWAY_MIN = 5;
/** Fewer Cavalry Cards played than this never hold Strongest Force. */
export const FORCE_MIN = 3;
/** A player holding more cards than this when a 7 is rolled gives up half of them. */
export const HAND_LIMIT = 7;
/** Cards of each resource in the game, all in the supply at the start. */
export const SUPPLY_EACH = 19;

export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 4;
/**
 * A bot can be added to a lobby with fewer people than this in it: one or
 * two. Bots then fill the seats up to MAX_PLAYERS.
 */
export const BOT_PEOPLE_LIMIT = MIN_PLAYERS;
/** Names for bots, the first one nobody in the game has. More than a lobby's other seats can take. */
export const BOT_NAMES = ['Bot Ada', 'Bot Bea', 'Bot Cy', 'Bot Dot', 'Bot Eli', 'Bot Fay', 'Bot Gus'];
/** One color per seat. All of them are offered in the lobby, however many players have joined. */
export const COLOR_COUNT = MAX_PLAYERS;

/** A player trade offer is withdrawn automatically this long after it is posted. */
export const OFFER_TTL_MS = 60_000;
/**
 * How many of the offers a player makes in one turn are remembered, the
 * latest. A turn can last as long as its player likes, and every offer is sent
 * to the whole table and saved with all those remembered.
 */
export const OFFERS_KEPT = 5;
/** A game is deleted this long after its last move... */
export const IDLE_TTL_SECONDS = 48 * 60 * 60;
/** ...or this long after someone wins. */
export const FINISHED_TTL_SECONDS = 15 * 60;
/** The log keeps this many lines, the latest. */
export const HISTORY_LIMIT = 100;

export const CARD_NAMES = {
  cavalry: 'Cavalry',
  seizure: 'Resource Seizure',
  freePaths: 'Free Paths',
  discovery: 'Resource Discovery',
  achievement: 'Achievement',
};
export type CardKind = keyof typeof CARD_NAMES;
/** The Progress Card deck: how many of each kind. */
const DECK: Record<CardKind, number> = { cavalry: 14, seizure: 2, freePaths: 2, discovery: 2, achievement: 5 };

// Messages the server sends that the page knows by their wording.

/** Sent for a game that has expired and been deleted, or never existed. */
export const GAME_GONE = 'This game no longer exists.';
/**
 * Sent to a connection whose seat another connection has just taken with the
 * seat's token. The page stops and offers to take the seat back.
 */
export const SEAT_MOVED = 'This game is now open in another tab or window, and your seat went with it.';
/** Sent when a rejoin link is used after its player came back, or after someone else used it. */
export const REJOIN_GONE =
  'This rejoin link no longer works: that player is already back in the game. Ask for a new link if they leave again.';
/** Sent when Play again is asked of a game that hasn't ended. */
export const GAME_NOT_OVER = 'The game is not over yet.';
/** Sent when a `join` is refused because another player in the game has the name. The form asks for another. */
export const NAME_TAKEN = 'Someone in this game already has that name. Choose another.';
/**
 * Sent when a `join` asks for a new seat in a game that has started. Nobody
 * new sits down in one: the page offers the seats of the players who are
 * away instead, for one of them coming back.
 */
export const GAME_STARTED = 'This game has already started.';
/** Sent when a `join` asks to return as a player the game doesn't have. */
export const NOT_PLAYING = 'Nobody in this game plays under that name.';
/**
 * Sent when a `join` asks to return as a player who is in the game right
 * now. The seat stays theirs.
 */
export const PLAYER_HERE =
  'That player is in the game right now, in another browser or tab. A seat can be returned to only while its player is away.';
/**
 * Sent to a browser that asks to return with a seat token the game no longer
 * knows: its player has since come back from another browser, which holds
 * the seat now. The page offers the seats of the players who are away.
 */
export const SEAT_GONE =
  'This browser no longer holds your seat in this game: it was returned to from another browser. ' +
  'You can return to it here once it is away there.';

/** A source of chance: each call gives a number from 0 up to, but not including, 1. */
export type Rng = () => number;

/** A move the rules refuse. Its message is written for the player who made it. */
export class GameError extends Error {}

function fail(message: string): never {
  throw new GameError(message);
}

/** Shuffles `items` in place, and returns them. */
function shuffle<T>(items: T[], rng: Rng): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function emptyHand(): Hand {
  return { clay: 0, timber: 0, fiber: 0, grain: 0, rock: 0 };
}

export function handSize(hand: Partial<Hand>): number {
  return RESOURCES.reduce((sum, r) => sum + (hand[r] ?? 0), 0);
}

export function hasResources(hand: Hand, bundle: Partial<Hand>): boolean {
  return RESOURCES.every(r => hand[r] >= (bundle[r] ?? 0));
}

/** Moves the cards of `bundle` from one hand to another. The caller checks they are there. */
function move(from: Hand, to: Hand, bundle: Partial<Hand>): void {
  for (const r of RESOURCES) {
    const n = bundle[r] ?? 0;
    from[r] -= n;
    to[r] += n;
  }
}

/** "2 clay, 1 rock", for the log and for refusals. */
export function describeBundle(bundle: Partial<Hand>): string {
  return (
    RESOURCES.filter(r => bundle[r])
      .map(r => `${bundle[r]} ${r}`)
      .join(', ') || 'nothing'
  );
}

/** Resource amounts as a player sent them: checked, with the zeroes left out. */
function parseBundle(raw: unknown): Partial<Hand> {
  const wellFormed =
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    Object.keys(raw).every(key => RESOURCES.includes(key as Resource));
  if (!wellFormed) fail('Invalid resource amounts.');
  // No amount can be more than every card in the game.
  const most = RESOURCES.length * SUPPLY_EACH;
  const bundle: Partial<Hand> = {};
  for (const r of RESOURCES) {
    const n = (raw as Hand)[r] ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > most) fail('Invalid resource amounts.');
    if (n) bundle[r] = n;
  }
  return bundle;
}

// ------------------------------------------------------------- the board ---

/**
 * A land tile. `q` and `r` say where it is among the hexagons, the middle one
 * at 0, 0 (axial coordinates). `die` is its production number, null for the
 * barren land.
 */
export interface Tile {
  q: number;
  r: number;
  terrain: Terrain;
  die: number | null;
}

/**
 * A point where tiles meet. `x` and `y` say where it is on the lattice that
 * `cornerPoints` lays out; `tiles` lists the one, two or three tiles it
 * touches. `owner` is the player whose Outpost stands here, or whose Town if
 * `town` is set.
 */
export interface Corner {
  x: number;
  y: number;
  tiles: number[];
  owner: number | null;
  town: boolean;
}

/** An edge between corners `a` and `b`, `a` the lower. `owner` is the player whose Path lies on it. */
export interface Link {
  a: number;
  b: number;
  owner: number | null;
}

/** A Trading Post on two corners of the coast: 2:1 for its resource, or 3:1 for any if it has none. */
export interface TradingPost {
  corners: [number, number];
  resource: Resource | null;
}

export interface Board {
  tiles: Tile[];
  corners: Corner[];
  links: Link[];
  posts: TradingPost[];
}

/** How many tiles of each terrain a board has. */
const TERRAIN_COUNTS: Record<Terrain, number> = {
  clayHills: 3,
  timberlands: 4,
  fiberMeadows: 4,
  grainFields: 4,
  rockyHighlands: 3,
  barrenLand: 1,
};
/** The production numbers in the order a standard board lays them out, along the spiral of tiles. */
export const TOKEN_SEQUENCE = [5, 2, 6, 3, 8, 10, 9, 12, 11, 4, 8, 10, 9, 4, 5, 6, 3, 11];

/** How many of the 36 rolls of two dice give a production number: none for a tile without one. */
export function pips(die: number | null): number {
  return die === null ? 0 : 6 - Math.abs(7 - die);
}
/**
 * How a new board lays out its production numbers: standard follows
 * TOKEN_SEQUENCE around the spiral; random shuffles them, with no two red numbers side by side.
 */
export const NUMBER_LAYOUTS = ['standard', 'random'] as const;
export type NumberLayout = (typeof NUMBER_LAYOUTS)[number];
/** The numbers rolled most often after 7, printed in red. */
export const RED_NUMBERS = [6, 8];
/**
 * The nine coast edges that hold a Trading Post: the standard spots, never closer than three
 * edges apart. The coast has 30 edges, counted counterclockwise from the first edge of
 * POST_START_TILE.
 */
export const POST_SPOTS = [3, 6, 9, 13, 16, 19, 23, 26, 29];
/**
 * The ring-corner tile, by lattice position, that the spots are counted from. It keeps the
 * posts in one place on screen whatever corner the token spiral starts from: harbors on the
 * top-left, right and bottom-left corner tiles, as on the rulebook's frame.
 */
export const POST_START_TILE: [number, number] = [2, -2];
/** The nine Trading Posts: four 3:1 posts (no resource) and one 2:1 post per resource. */
export const POST_RESOURCES: (Resource | null)[] = [null, null, null, null, ...RESOURCES];

/** Whether two tiles share an edge. */
function tilesTouch(a: Tile, b: Tile): boolean {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) === 1;
}

/** Whether no two tiles with red numbers share an edge. */
export function redNumbersApart(tiles: Tile[]): boolean {
  const red = tiles.filter(t => t.die !== null && RED_NUMBERS.includes(t.die));
  return red.every((a, i) => red.slice(i + 1).every(b => !tilesTouch(a, b)));
}

/** Where a tile's middle is on the lattice of corners. */
export function tilePoint(tile: Tile): [number, number] {
  return [3 * tile.q, 2 * tile.r + tile.q];
}

/** The six corners of a tile on the lattice, in order around the hex. */
export function cornerPoints(tile: Tile): [number, number][] {
  const [cx, cy] = tilePoint(tile);
  return [
    [cx + 2, cy],
    [cx + 1, cy + 1],
    [cx - 1, cy + 1],
    [cx - 2, cy],
    [cx - 1, cy - 1],
    [cx + 1, cy - 1],
  ];
}

/**
 * A new board: the terrain shuffled over the tiles, the numbers laid out as
 * `numbers` says, and the Trading Posts shuffled over their spots.
 */
export function generateBoard(rng: Rng, numbers: NumberLayout = 'standard'): Board {
  const terrains = shuffle(
    Object.entries(TERRAIN_COUNTS).flatMap(([terrain, count]) => Array<Terrain>(count).fill(terrain as Terrain)),
    rng,
  );
  // The spiral starts from one of the six corners of the board, each as likely.
  const startCorner = Math.floor(rng() * 6);
  let token = 0;
  const tiles: Tile[] = spiralCells(startCorner).map(([q, r], i) => ({
    q,
    r,
    terrain: terrains[i],
    die: terrains[i] === 'barrenLand' ? null : TOKEN_SEQUENCE[token++],
  }));
  const graph = buildGraph(tiles);
  const posts = placePosts(tiles, graph, rng);
  // This comes last, so a seed lays out the same terrain and posts as a standard board.
  if (numbers === 'random') shuffleNumbers(tiles, rng);
  return { tiles, ...graph, posts };
}

/**
 * Where the 19 tiles are, in the order the numbers are laid out: the outer
 * ring counterclockwise, then the inner ring, then the middle. The whole
 * spiral is turned `sixths` sixths of a turn, so that it starts from another
 * corner of the board.
 */
function spiralCells(sixths: number): [number, number][] {
  const cells: [number, number][] = [];
  for (const radius of [2, 1]) {
    let q = 0;
    let r = -radius;
    for (const [dq, dr] of [
      [-1, 1],
      [0, 1],
      [1, 0],
      [1, -1],
      [0, -1],
      [-1, 0],
    ]) {
      for (let i = 0; i < radius; i++) {
        cells.push([q, r]);
        q += dq;
        r += dr;
      }
    }
  }
  cells.push([0, 0]);
  for (const cell of cells) {
    for (let turn = 0; turn < sixths; turn++) {
      const [q, r] = cell;
      cell[0] = -r || 0; // never -0
      cell[1] = q + r;
    }
  }
  return cells;
}

/** Derives the corners and edges of the land tiles. */
function buildGraph(tiles: Tile[]): { corners: Corner[]; links: Link[] } {
  const corners: Corner[] = [];
  const links: Link[] = [];
  const cornerIds = new Map<string, number>();
  const linkIds = new Set<string>();
  tiles.forEach((tile, t) => {
    const ids = cornerPoints(tile).map(([x, y]) => {
      const key = `${x},${y}`;
      if (!cornerIds.has(key)) {
        cornerIds.set(key, corners.length);
        corners.push({ x, y, tiles: [], owner: null, town: false });
      }
      const id = cornerIds.get(key)!;
      corners[id].tiles.push(t);
      return id;
    });
    ids.forEach((a, k) => {
      const b = ids[(k + 1) % 6];
      const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
      if (!linkIds.has(key)) {
        linkIds.add(key);
        links.push({ a: Math.min(a, b), b: Math.max(a, b), owner: null });
      }
    });
  });
  return { corners, links };
}

/** Shuffles the nine Trading Posts over POST_SPOTS. */
function placePosts(tiles: Tile[], graph: { corners: Corner[]; links: Link[] }, rng: Rng): TradingPost[] {
  // An edge of the coast has one tile beside it; every other edge has two.
  const tilesBeside = (l: Link) => graph.corners[l.a].tiles.filter(t => graph.corners[l.b].tiles.includes(t));
  const coast = graph.links.filter(l => tilesBeside(l).length === 1);
  const tileOf = (l: Link) => tilesBeside(l)[0];

  // Walk the coast from any edge, each edge joined to the last.
  const ordered: Link[] = [coast[0]];
  let end = coast[0].b;
  while (ordered.length < coast.length) {
    const next = coast.find(l => !ordered.includes(l) && touches(l, end))!;
    ordered.push(next);
    end = otherEnd(next, end);
  }
  // Turn the walk to go counterclockwise, the same way as the token spiral: tiles 0-11 are
  // the outer ring in that order, so the walk must pass from each ring tile to the next.
  const turn = ordered.findIndex((l, i) => i > 0 && tileOf(l) !== tileOf(ordered[i - 1]));
  if (tileOf(ordered[turn]) !== (tileOf(ordered[turn - 1]) + 1) % 12) ordered.reverse();

  // The coast repeats a run of three edges on a ring-corner tile, then two on a side tile.
  // Count the spots from the first edge of one fixed ring-corner tile, not from wherever the
  // token spiral starts, so the posts sit in the same places on every board, as on a printed
  // frame. That tile gets no post.
  const first = tiles.findIndex(t => t.q === POST_START_TILE[0] && t.r === POST_START_TILE[1]);
  const start = ordered.findIndex((l, i) => tileOf(l) === first && tileOf(ordered.at(i - 1)!) !== first);
  const resources = shuffle([...POST_RESOURCES], rng);
  return POST_SPOTS.map((edge, i) => {
    const l = ordered[(start + edge) % ordered.length];
    return { corners: [l.a, l.b], resource: resources[i] };
  });
}

/**
 * Shuffles the production numbers over the land until no two red numbers
 * touch, so every such layout is equally likely. About one shuffle in seven
 * passes; a thousand failures in a row means the rng is broken.
 */
function shuffleNumbers(tiles: Tile[], rng: Rng): void {
  const land = tiles.filter(t => t.die !== null);
  for (let tries = 1; ; tries++) {
    const dice = shuffle(
      land.map(t => t.die),
      rng,
    );
    land.forEach((t, i) => {
      t.die = dice[i];
    });
    if (redNumbersApart(tiles)) break;
    if (tries === 1000) throw new Error('No layout kept the red numbers apart in 1,000 shuffles.');
  }
}

// ----------------------------------------------- what may be built where ---

/** The corners and links of a board, with what stands on them: all these questions need. */
type Graph = Pick<GameState, 'corners' | 'links'>;

const touches = (link: Link, corner: number): boolean => link.a === corner || link.b === corner;
const otherEnd = (link: Link, corner: number): number => (link.a === corner ? link.b : link.a);

/** Whether an Outpost could stand here: the corner is empty, and so is every corner one edge away. */
export function cornerOpen(graph: Graph, corner: number): boolean {
  return (
    graph.corners[corner]?.owner === null &&
    graph.links.every(l => !touches(l, corner) || graph.corners[otherEnd(l, corner)].owner === null)
  );
}

function touchesOwnLink(graph: Graph, corner: number, player: number): boolean {
  return graph.links.some(l => l.owner === player && touches(l, corner));
}

export function canBuildOutpost(graph: Graph, corner: number, player: number): boolean {
  return cornerOpen(graph, corner) && touchesOwnLink(graph, corner, player);
}

/**
 * Whether the player's Path could lie here: the edge is empty, and one end
 * holds their Outpost or Town, or is empty and reached by one of their Paths.
 */
export function canBuildLink(graph: Graph, link: number, player: number): boolean {
  const l = graph.links[link];
  if (!l || l.owner !== null) return false;
  return [l.a, l.b].some(corner => {
    const owner = graph.corners[corner].owner;
    return owner === player || (owner === null && touchesOwnLink(graph, corner, player));
  });
}

/** Pieces already on the board, shared by validation and placement hints. */
export function pieceCount(graph: Graph, player: number, kind: PieceKind): number {
  if (kind === 'path') return graph.links.filter(link => link.owner === player).length;
  return graph.corners.filter(corner => corner.owner === player && corner.town === (kind === 'town')).length;
}

/** Pieces of a kind a player still has to place. An Outpost upgraded to a Town comes back. */
export function piecesLeft(graph: Graph, player: number, kind: PieceKind): number {
  return Math.max(0, PIECE_LIMITS[kind] - pieceCount(graph, player, kind));
}

export function hasPiece(graph: Graph, player: number, kind: PieceKind): boolean {
  return piecesLeft(graph, player, kind) > 0;
}

/** The trade with the supply a player gets for a resource: 4 of it for 1, or 3 or 2 with a Trading Post. */
export function supplyRate(state: Pick<GameState, 'posts' | 'corners'>, player: number, resource: Resource): number {
  let rate = 4;
  for (const post of state.posts) {
    if (!post.corners.some(c => state.corners[c].owner === player)) continue;
    if (post.resource === resource) rate = 2;
    else if (post.resource === null) rate = Math.min(rate, 3);
  }
  return rate;
}

/** The players, other than `player`, with an Outpost or Town beside a tile: those the Raider can rob there. */
export function raidVictims(
  state: { corners: Corner[]; players: readonly unknown[] },
  tile: number,
  player: number,
): number[] {
  return state.players
    .map((_, i) => i)
    .filter(p => p !== player && state.corners.some(c => c.owner === p && c.tiles.includes(tile)));
}

// ------------------------------------------------------ the state of a game ---

/** A Progress Card in a hand. `bought` is the turn it was taken on; `revealed` is set once it is played or shown. */
export interface ProgressCard {
  kind: CardKind;
  bought: number;
  revealed: boolean;
}

export interface Player {
  /** Which of the page's colors, from 0. `colorChosen` is false while it is only the one the seat was given. */
  color: number;
  colorChosen: boolean;
  name: string;
  /** The secret that lets a browser take this seat. */
  token: string;
  /** The connection in this seat, or null while the player is away. */
  conn: string | null;
  /** The code in the link that brings an away player back from any browser. */
  rejoin?: string;
  hand: Hand;
  progressCards: ProgressCard[];
  /** Cavalry Cards played. */
  cavalry: number;
  /**
   * For the player who opened the game's `nextGame`: their seat's token
   * there. Only their own view has it, so a page that never heard the
   * server's answer can still take that seat. Dropped when
   * a rejoin link gives this seat a new token.
   */
  nextToken?: string;
  /**
   * A seat the server plays. Its token is empty, so no
   * connection can take it, and it never has a rejoin code. Absent for
   * people, and in games saved before bots.
   */
  bot?: boolean;
}

/**
 * `expiresAt` is when answers close, in epoch milliseconds; absent once nobody
 * is left to answer. `accepted` and `rejected` list the players who have
 * answered, in order; each is absent until one does. Running out of time
 * counts as rejecting. Only the active player's offers are accepted this way:
 * they then choose whom to trade with.
 */
export interface Offer {
  id: number;
  from: number;
  give: Partial<Hand>;
  want: Partial<Hand>;
  expiresAt?: number;
  accepted?: number[];
  rejected?: number[];
}

/**
 * An offer made in the last round, kept after it closes: on which turn, who
 * made it, who could take it, what it gave and wanted, and whether anyone
 * did.
 */
export interface OfferRecord {
  id: number;
  turn: number;
  from: number;
  to: number[];
  give: Partial<Hand>;
  want: Partial<Hand>;
  traded?: boolean;
}

/** A piece placed this turn, on corner or link `index`. `paid` is false for a Path placed free. */
export interface Build {
  kind: PieceKind;
  index: number;
  paid: boolean;
}

/**
 * lobby: players join, and nothing is on the board. setup: each player
 * places two Outposts, each with a Path. play: turns, until someone wins.
 */
export type Phase = 'lobby' | 'setup' | 'play' | 'over';

export interface GameState extends Board {
  /** The game's ID, which is in its share link. */
  id: string;
  phase: Phase;
  players: Player[];
  /** The cards of each resource that are in nobody's hand. */
  supply: Hand;
  /** The Progress Cards not yet taken. The next one taken is the last. */
  deck: CardKind[];
  /** The tile the Raider is on, or null before the game starts. */
  raider: number | null;
  /** In play, the player whose turn it is. In setup, see `setupPlayer`. */
  turn: number;
  firstPlayer: number;
  /** How many setup turns have ended. Each player has two. */
  setupStep: number;
  /** During setup, the corner of the Outpost its player has just placed, until they end the turn. */
  setupCorner: number | null;
  /** This turn's dice, or null until they are rolled. */
  rolled: [number, number] | null;
  /** The active player has the Raider to move, after a 7 or a Cavalry Card. */
  mustRaid: boolean;
  /** For each player, how many cards a 7 still has them give up. */
  discards: number[];
  /** Turns of play so far, this one included: 1 for the first, 0 before it. */
  turnNumber: number;
  /** Whether the active player has played an Action Card this turn. */
  actionPlayed: boolean;
  /** Free Paths the active player has still to place. */
  freePaths: number;
  /** The open trade offers, at most one from each player. */
  offers: Offer[];
  nextOfferId: number;
  /** Who holds Longest Pathway and Strongest Force, if anyone. */
  pathwayHolder: number | null;
  forceHolder: number | null;
  winner: number | null;
  /** What has happened, oldest first: the last HISTORY_LIMIT lines. */
  log: string[];
  /** How the board's production numbers are laid out. Absent in older saved games, which are standard. */
  numbers?: NumberLayout;
  /** During setup, the Path beside `setupCorner`, until its player ends the turn. Absent in older saved games. */
  setupLink?: number | null;
  /**
   * What the active player has built since they last did anything that can't
   * be taken back, oldest first: these pieces can be picked up again.
   * Absent in older saved games.
   */
  builds?: Build[];
  /** Who held Longest Pathway, and how many free Paths were left, before the first of `builds`. */
  beforeBuilds?: { pathwayHolder: number | null; freePaths: number } | null;
  /** Each player's longest pathway, kept by updateBonuses. Absent until the first Path. */
  pathways?: number[];
  /**
   * The offers made in the last round, oldest first, so that a player can see
   * what was asked already and of whom. Ones older than a round go when the
   * next offer is made, and so do all but a player's last OFFERS_KEPT of a
   * turn. Absent until the first.
   */
  recentOffers?: OfferRecord[];
  /**
   * How many moves the bots have made this turn. One that sees too many ends
   * its turn (backend/bot.ts). A person's moves are left out, so nobody can
   * run a bot's turn out for it. Absent until a bot moves, and in older saved games.
   */
  botMoves?: number;
  /** For each line of the log that only one player may read, by its index: that player. */
  logRecipients?: Record<number, number>;
  /**
   * How many player actions have been saved. Clients remember the highest
   * they've seen, so one that sees it go down knows the server lost moves
   * (a power cut can drop the last few saves). Absent until the first action.
   */
  moves?: number;
  /**
   * Once the game is over, the lobby a player opened from it with Play again,
   * and that player's seat here. Every player sees it.
   * Absent until someone does, and in games saved before Play again existed.
   */
  nextGame?: { id: string; by: number };
  /**
   * How far through the bots' names the lobby has got (botName): each new
   * bot takes the next name, so none has a name an earlier one had.
   * Absent until the first bot, and in games saved before it was kept.
   */
  botsSeated?: number;
}

/** What a player can send. Each is refused unless the rules allow it of that player now. */
export type Action =
  // In the lobby.
  | { action: 'color'; color: number }
  | { action: 'numbers'; numbers: NumberLayout }
  /**
   * Seat a bot, or take one away. `name` says which: the seats after a bot
   * move up when it goes, so another player's Remove can move this one's bot
   * to another seat before the server reads it. Without `name`, as from a
   * page before it, the bot in seat `player`.
   */
  | { action: 'addBot' }
  | { action: 'removeBot'; player: number; name?: string }
  | { action: 'start' }
  // In setup: a starting Outpost, then `link` for the Path beside it, then `end`.
  | { action: 'place'; corner: number }
  // On a turn.
  | { action: 'roll' }
  | { action: 'discard'; resources: Partial<Hand> }
  | { action: 'raider'; tile: number; victim?: number }
  | { action: 'link'; link: number }
  | { action: 'build'; corner: number }
  | { action: 'upgrade'; corner: number }
  /** Takes back a piece placed this turn: the last one built on the corner, or the Path on the edge. */
  | { action: 'pickup'; corner: number }
  | { action: 'pickup'; link: number }
  | { action: 'buyProgress' }
  /** `resource` is for Resource Seizure, `resources` for Resource Discovery. */
  | { action: 'playCard'; card: number; resource?: Resource; resources?: Partial<Hand> }
  | { action: 'reveal' }
  | { action: 'end' }
  // Trades, with the supply and between players.
  | { action: 'supply'; give: Resource; get: Resource }
  | { action: 'offer'; give: Partial<Hand>; want: Partial<Hand> }
  | { action: 'cancelOffer' }
  | { action: 'accept'; offer: number }
  | { action: 'reject'; offer: number }
  /** The active player completes their own offer with one of the players who accepted it. */
  | { action: 'trade'; offer: number; player: number };

/** The action of one kind, with what it carries. */
type ActionOf<Kind extends Action['action']> = Extract<Action, { action: Kind }>;

// ------------------------------ Longest Pathway, Strongest Force and Points ---

export function longestPathway(graph: Graph, player: number): number {
  return Math.max(0, ...trailsFrom(graph, player).values());
}

/**
 * For each corner the player's Paths touch, the longest pathway of theirs
 * that starts there. A pathway uses no Path twice, and stops at a corner
 * another player has built on.
 */
export function trailsFrom(graph: Graph, player: number): Map<number, number> {
  // Only the player's own Paths (at most 15) can be part of a pathway.
  const own = graph.links.filter(l => l.owner === player);
  const used = new Set<Link>();
  const walk = (corner: number, start: boolean): number => {
    const owner = graph.corners[corner].owner;
    if (!start && owner !== null && owner !== player) return 0;
    let best = 0;
    for (const l of own) {
      if (used.has(l) || !touches(l, corner)) continue;
      used.add(l);
      best = Math.max(best, 1 + walk(otherEnd(l, corner), false));
      used.delete(l);
    }
    return best;
  };
  const trails = new Map<number, number>();
  for (const corner of new Set(own.flatMap(l => [l.a, l.b]))) trails.set(corner, walk(corner, true));
  return trails;
}

/**
 * A player's Points: 1 for an Outpost, 2 for a Town, 2 each for Longest
 * Pathway and Strongest Force, and 1 for each Achievement Card they have
 * shown. With `hidden`, the Achievement Cards still in their hand count too.
 */
export function points(state: GameState, player: number, hidden = false): number {
  const pieces = state.corners.reduce((n, c) => n + (c.owner === player ? (c.town ? 2 : 1) : 0), 0);
  const achievements = state.players[player].progressCards.filter(
    c => c.kind === 'achievement' && (hidden || c.revealed),
  ).length;
  return pieces + (state.pathwayHolder === player ? 2 : 0) + (state.forceHolder === player ? 2 : 0) + achievements;
}

/** Works out again who holds Longest Pathway and Strongest Force. Called after anything that may change them. */
function updateBonuses(state: GameState): void {
  // Pathways change only when a Path or Outpost is built, so they are
  // worked out here and kept, not worked out again for every view.
  const sizes = state.players.map((_, p) => longestPathway(state, p));
  state.pathways = sizes;
  const best = Math.max(...sizes);
  if (best < PATHWAY_MIN) {
    state.pathwayHolder = null;
  } else if (state.pathwayHolder === null || sizes[state.pathwayHolder] !== best) {
    // The holder keeps it while theirs is the longest, even if another's is as long.
    // Otherwise it goes to whoever has the longest alone, and to nobody if two do.
    state.pathwayHolder = sizes.filter(s => s === best).length === 1 ? sizes.indexOf(best) : null;
  }

  // Strongest Force changes hands only to a player with more Cavalry than its holder, alone.
  const cavalry = state.players.map(p => p.cavalry);
  const strongest = Math.max(...cavalry);
  const beatsHolder = state.forceHolder === null || strongest > cavalry[state.forceHolder];
  if (strongest >= FORCE_MIN && beatsHolder && cavalry.filter(n => n === strongest).length === 1) {
    state.forceHolder = cavalry.indexOf(strongest);
  }
}

/** Ends the game if the player whose turn it is has the Points to win, showing their Achievement Cards. */
function checkWin(state: GameState): void {
  if (state.phase !== 'play' || points(state, state.turn, true) < WIN_POINTS) return;
  const winner = state.players[state.turn];
  for (const card of winner.progressCards) {
    if (card.kind === 'achievement') card.revealed = true;
  }
  state.phase = 'over';
  state.winner = state.turn;
  state.offers = [];
  log(state, `${winner.name} wins with ${points(state, state.turn)} Points!`);
}

// --------------------------------------------------- a new game and its log ---

export function newGame(id: string): GameState {
  return {
    id,
    phase: 'lobby',
    players: [],
    tiles: [],
    corners: [],
    links: [],
    posts: [],
    supply: Object.fromEntries(RESOURCES.map(r => [r, SUPPLY_EACH])) as Hand,
    deck: [],
    raider: null,
    turn: 0,
    firstPlayer: 0,
    setupStep: 0,
    setupCorner: null,
    rolled: null,
    mustRaid: false,
    discards: [],
    turnNumber: 0,
    actionPlayed: false,
    freePaths: 0,
    offers: [],
    nextOfferId: 1,
    pathwayHolder: null,
    forceHolder: null,
    winner: null,
    log: [],
    numbers: 'standard',
    setupLink: null,
    builds: [],
    beforeBuilds: null,
  };
}

/**
 * A copy of the game that can be changed without changing the original. The
 * parts of the board that never change once generated (tiles, posts and each
 * corner's tile list) are shared with the original instead of copied.
 */
export function cloneGame(state: GameState): GameState {
  const { tiles, posts, corners, links, ...rest } = state;
  return {
    ...structuredClone(rest),
    tiles,
    posts,
    corners: corners.map(c => ({ ...c })),
    links: links.map(l => ({ ...l })),
  };
}

/** Retain recent history and shift private-entry recipients with their entries. */
export function trimGameHistory(state: GameState): void {
  const removed = state.log.length - HISTORY_LIMIT;
  if (removed <= 0) return;
  state.log = state.log.slice(removed);
  if (state.logRecipients) {
    state.logRecipients = Object.fromEntries(
      Object.entries(state.logRecipients)
        .filter(([index]) => Number(index) >= removed && Number(index) < removed + HISTORY_LIMIT)
        .map(([index, recipient]) => [Number(index) - removed, recipient]),
    );
  }
}

/** Adds a line to the log. With a `recipient`, only that player is shown it. */
function log(state: GameState, line: string, recipient?: number): void {
  if (recipient !== undefined) (state.logRecipients ??= {})[state.log.length] = recipient;
  state.log.push(line);
  trimGameHistory(state);
}

// ------------------------------------------------------------- the lobby ---

/** The most characters a name has. The name form stops at as many. */
export const NAME_MAX = 20;

/** The most accents and other marks that follow one letter of a name, after any that are part of the letter (é). */
const NAME_MARKS_MAX = 3;

/** Marks past the most a letter carries, after those it keeps. */
const EXTRA_MARKS = new RegExp(`(\\p{M}{${NAME_MARKS_MAX}})\\p{M}+`, 'gu');

/**
 * A name as it will be shown: at most NAME_MAX characters, with nothing in it
 * that can't be seen or that changes how the text around it reads.
 *
 * Names appear in the log and in trade offers beside other players', so one
 * must not be able to pass for another or for a line of the log. Compatibility
 * forms (full-width letters, ligatures, odd spaces) become the plain ones
 * (NFKC). Control and format characters go, and so does everything else that
 * draws nothing: direction overrides, zero-width characters, the Hangul
 * filler. That also takes the joiners out of some emoji sequences, which then
 * show as their parts. A letter keeps its first few marks, as many as
 * ordinary writing puts on one, and loses the rest: a pile of them is drawn
 * over the lines above and below.
 */
export function cleanName(raw: unknown): string {
  // Anything but a string counts as no name: `String` throws on some values JSON can carry.
  const visible = (typeof raw === 'string' ? raw : '')
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}<>]/gu, '')
    .replace(EXTRA_MARKS, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  // By code point, so a character outside the basic plane is never cut in half.
  const name = [...visible].slice(0, NAME_MAX).join('').trim();
  return name || fail('Choose a name first.');
}

/**
 * Whether a player in the game already has this (cleaned) name, ignoring
 * case. Letters of different alphabets that look alike still count as different.
 */
export function nameTaken(state: Pick<GameState, 'players'>, name: string): boolean {
  const key = name.toLowerCase();
  return state.players.some(p => p.name.toLowerCase() === key);
}

/**
 * The seat of the person who plays under this name, told apart as
 * `nameTaken` tells names apart, or -1 if nobody does. A bot's seat is nobody's.
 */
export function seatNamed(state: Pick<GameState, 'players'>, name: string): number {
  const key = name.toLowerCase();
  return state.players.findIndex(p => !p.bot && p.name.toLowerCase() === key);
}

/**
 * What a game's link is told of the game before anyone joins from it:
 * whether it has started, and the people who are away from it, by name and
 * color. One of them who has come back in a browser without their seat
 * chooses themselves from these.
 */
export interface AwaySeats {
  started: boolean;
  away: { name: string; color: number }[];
}

export function awaySeats(state: Pick<GameState, 'phase' | 'players'>): AwaySeats {
  const away = state.players.filter(p => !p.bot && p.conn === null).map(({ name, color }) => ({ name, color }));
  return { started: state.phase !== 'lobby', away };
}

/** Why nobody new can take a seat in this game, or null if they can. A bot's seat counts as free to a person. */
export function seatProblem(state: GameState): string | null {
  if (state.phase !== 'lobby') return GAME_STARTED;
  if (state.players.length >= MAX_PLAYERS && !state.players.some(p => p.bot)) return 'This game is full.';
  return null;
}

/** A player as they sit down: nothing in hand. */
function newPlayer(name: string, token: string, color: number): Player {
  return { color, colorChosen: false, name, token, conn: null, hand: emptyHand(), progressCards: [], cavalry: 0 };
}

/** The lowest color no player has. */
function freeColor(state: GameState): number {
  let color = 0;
  while (state.players.some(p => p.color === color)) color++;
  return color;
}

/** The seat of the last bot, or -1 if there is none. */
function lastBot(state: Pick<GameState, 'players'>): number {
  for (let i = state.players.length - 1; i >= 0; i--) {
    if (state.players[i].bot) return i;
  }
  return -1;
}

/** Seats a person, and returns their seat. Throws if the game has no seat for them or their name is taken. */
export function addPlayer(state: GameState, name: string, token: string): number {
  const problem = seatProblem(state);
  if (problem) fail(problem);
  name = cleanName(name);
  if (nameTaken(state, name)) fail(NAME_TAKEN);
  if (state.players.length >= MAX_PLAYERS) {
    // A full lobby with a bot in it: the person takes the last bot's seat
    // where it is, so no other seat moves, and its color, which no bot
    // chooses.
    const seat = lastBot(state);
    const bot = state.players[seat];
    state.players[seat] = newPlayer(name, token, bot.color);
    log(state, `${name} joined in place of ${bot.name}.`);
    return seat;
  }
  // A chosen color may be any of them, so the newcomer takes the lowest one nobody holds.
  state.players.push(newPlayer(name, token, freeColor(state)));
  log(state, `${name} joined.`);
  return state.players.length - 1;
}

/** How many seats people hold, as opposed to bots. */
export function peopleIn(state: { players: readonly { bot?: boolean }[] }): number {
  return state.players.filter(p => !p.bot).length;
}

/** Why nobody can add a bot to this game now, or null if a player can. */
export function botProblem(state: Pick<GameState, 'phase'> & { players: readonly { bot?: boolean }[] }): string | null {
  if (state.phase !== 'lobby') return 'Bots are added before the game starts.';
  if (peopleIn(state) >= BOT_PEOPLE_LIMIT) {
    return `Bots fill in when fewer than ${BOT_PEOPLE_LIMIT} people are playing.`;
  }
  if (state.players.length >= MAX_PLAYERS) return 'This game is full.';
  return null;
}

/**
 * The name of the `n`th bot seated in a game, from 0: the names in turn, then
 * again with a number ("Bot Ada 2").
 */
function botName(n: number): string {
  const round = Math.floor(n / BOT_NAMES.length);
  return BOT_NAMES[n % BOT_NAMES.length] + (round ? ` ${round + 1}` : '');
}

/**
 * Seats a bot under the next name no bot in this game has had, and no person
 * has, and the lowest free color. Returns its seat. A removed bot's name isn't
 * given to the next, so a Remove of it read late is refused (removeBot) and
 * doesn't take the newcomer.
 */
function addBot(state: GameState): number {
  let n = state.botsSeated ?? 0;
  while (nameTaken(state, botName(n))) n++;
  state.botsSeated = n + 1;
  state.players.push({ ...newPlayer(botName(n), '', freeColor(state)), bot: true });
  return state.players.length - 1;
}

/**
 * Colors are first come, first served. A seat whose color was never chosen
 * gives it up to a chosen color, moving to the lowest free one.
 */
function settleLobbyColors(state: GameState): void {
  const used = new Set(state.players.filter(p => p.colorChosen).map(p => p.color));
  for (const p of state.players) {
    if (p.colorChosen) continue;
    if (used.has(p.color)) {
      let free = 0;
      while (used.has(free)) free++;
      p.color = free;
    }
    used.add(p.color);
  }
}

// ------------------------------- whose turn it is, and what must happen first ---

/** Whose setup turn it is: round the table from the first player, then back the other way. */
export function setupPlayer(state: GameState): number {
  const n = state.players.length;
  const place = state.setupStep < n ? state.setupStep : 2 * n - 1 - state.setupStep;
  return (state.firstPlayer + place) % n;
}

/** The player whose turn it is, in setup or in play; null in the lobby and once the game is over. */
export function activePlayer(state: GameState): number | null {
  if (state.phase === 'setup') return setupPlayer(state);
  return state.phase === 'play' ? state.turn : null;
}

type PendingActions = Pick<GameState, 'mustRaid' | 'discards' | 'freePaths'>;
type ActionPhase = PendingActions & Pick<GameState, 'phase' | 'rolled'>;

/** What the turn is waiting for before anything else can be done, or null if nothing. */
export function pendingActionProblem(state: PendingActions): string | null {
  if (state.mustRaid || state.discards.some(Boolean)) return 'Resolve discards and move the Raider first.';
  if (state.freePaths) return 'Place your free Paths first.';
  return null;
}

/** Why nobody can build, buy or trade now, or null if they can: the dice are rolled and nothing is pending. */
export function actionPhaseProblem(state: ActionPhase): string | null {
  if (state.phase !== 'play') return 'The game is not in progress.';
  if (!state.rolled) return 'Roll the dice first.';
  return pendingActionProblem(state);
}

export function tradingOpen(state: ActionPhase): boolean {
  return actionPhaseProblem(state) === null;
}

function requireTurn(state: GameState, player: number): void {
  if (activePlayer(state) !== player) fail("It isn't your turn.");
}

function requireNothingPending(state: GameState): void {
  const problem = pendingActionProblem(state);
  if (problem) fail(problem);
}

function requireActionPhase(state: GameState): void {
  const problem = actionPhaseProblem(state);
  if (problem) fail(problem);
}

/** Takes what something costs from the player's hand to the supply, or refuses. */
function pay(state: GameState, player: number, cost: Partial<Hand>): void {
  const hand = state.players[player].hand;
  if (!hasResources(hand, cost)) fail(`This costs ${describeBundle(cost)}.`);
  move(hand, state.supply, cost);
}

// ---------------------------------------------------------- trade offers ---

/** Whether the offer is open to the player: trades must involve the player whose turn it is. */
export function offerOpenTo(state: Pick<GameState, 'turn'>, offer: Offer, player: number): boolean {
  return player !== offer.from && (offer.from === state.turn || player === state.turn);
}

/** Whether an open offer still waits for the player to accept or reject it. */
export function awaitsAnswer(state: Pick<GameState, 'turn'>, offer: Offer, player: number): boolean {
  return offerOpenTo(state, offer, player) && !offer.accepted?.includes(player) && !offer.rejected?.includes(player);
}

/** Whether anyone has still to answer the offer. */
function awaitsAnyone(state: GameState, offer: Offer): boolean {
  return state.players.some((_, i) => awaitsAnswer(state, offer, i));
}

/** Withdraws an offer nobody can accept any more. The answers go with it, so its maker is told in the log why. */
function withdrawUnaccepted(state: GameState, offer: Offer, why: string): void {
  state.offers = state.offers.filter(o => o !== offer);
  log(state, `Your offer of ${describeBundle(offer.give)} for ${describeBundle(offer.want)} ${why}.`, offer.from);
}

/** Moves the cards of a trade. What was built this turn can't be picked up after it. */
function completeTrade(state: GameState, offer: Offer, other: number): void {
  const from = state.players[offer.from].hand;
  const to = state.players[other].hand;
  if (!hasResources(from, offer.give) || !hasResources(to, offer.want)) {
    fail('Both players must still have the offered resources.');
  }
  move(from, to, offer.give);
  move(to, from, offer.want);
  const record = state.recentOffers?.find(o => o.id === offer.id);
  if (record) record.traded = true;
  state.offers = [];
  settleBuilds(state);
  // The log tells it from the side of the player whose turn it is.
  const [active, partner] = offer.from === state.turn ? [offer.from, other] : [other, offer.from];
  const [gave, got] = offer.from === state.turn ? [offer.give, offer.want] : [offer.want, offer.give];
  const names = state.players.map(p => p.name);
  log(state, `${names[active]} traded ${describeBundle(gave)} to ${names[partner]} for ${describeBundle(got)}.`);
}

/**
 * Closes answers on offers that have run out of time: those nobody accepted
 * are withdrawn. Returns whether any were due.
 */
export function expireOffers(state: GameState, now: number): boolean {
  const due = state.offers.filter(o => o.expiresAt !== undefined && o.expiresAt <= now);
  for (const offer of due) {
    if (!offer.accepted?.length) {
      withdrawUnaccepted(state, offer, 'ran out of time');
      continue;
    }
    const late = state.players.map((_, i) => i).filter(i => awaitsAnswer(state, offer, i));
    if (late.length) offer.rejected = [...(offer.rejected ?? []), ...late];
    delete offer.expiresAt;
  }
  return due.length > 0;
}

/** When the next offer runs out of time, or null if none will. */
export function nextOfferExpiry(state: GameState): number | null {
  const times = state.offers.flatMap(o => o.expiresAt ?? []);
  return times.length ? Math.min(...times) : null;
}

// ---------------------------------------------- pieces placed this turn ---

const BUILD_COST: Record<PieceKind, Partial<Hand>> = { path: PATH_COST, outpost: OUTPOST_COST, town: TOWN_COST };

/** Pieces the active player may try to pick up, as the corner or edge to choose on the board. */
export function pickable(
  state: Pick<GameState, 'phase' | 'setupCorner' | 'setupLink' | 'builds'>,
  kind: 'corner' | 'link',
  index: number,
): boolean {
  if (state.phase === 'setup') return index === (kind === 'corner' ? state.setupCorner : (state.setupLink ?? null));
  return state.phase === 'play' && findBuild(state.builds ?? [], kind, index) >= 0;
}

/** Where in `builds` the last piece placed on a corner or a link is, or -1. */
function findBuild(builds: Build[], kind: 'corner' | 'link', index: number): number {
  return builds.map(b => b.index === index && (b.kind === 'path') === (kind === 'link')).lastIndexOf(true);
}

/** Puts a piece on the board. Returns false, changing nothing, where the rules don't allow it. */
function putPiece(graph: Graph, player: number, { kind, index }: Pick<Build, 'kind' | 'index'>): boolean {
  if (!hasPiece(graph, player, kind)) return false;
  if (kind === 'path') {
    if (!canBuildLink(graph, index, player)) return false;
    graph.links[index].owner = player;
  } else if (kind === 'outpost') {
    if (!canBuildOutpost(graph, index, player)) return false;
    graph.corners[index].owner = player;
  } else {
    const corner = graph.corners[index];
    if (corner.owner !== player || corner.town) return false;
    corner.town = true;
  }
  return true;
}

function takePiece(graph: Graph, { kind, index }: Pick<Build, 'kind' | 'index'>): void {
  if (kind === 'path') graph.links[index].owner = null;
  else if (kind === 'outpost') graph.corners[index].owner = null;
  else graph.corners[index].town = false;
}

/** Remembers a piece about to be placed, so it can be picked up. Call before the board or bonuses change. */
function recordBuild(state: GameState, kind: PieceKind, index: number, paid: boolean): void {
  if (!state.builds?.length) {
    state.builds = [];
    state.beforeBuilds = { pathwayHolder: state.pathwayHolder, freePaths: state.freePaths };
  }
  state.builds.push({ kind, index, paid });
}

/** From here on the pieces built so far stay where they are. */
function settleBuilds(state: GameState): void {
  state.builds = [];
  state.beforeBuilds = null;
}

/** Free Paths that can't be placed, for want of a piece or of anywhere to put one, are lost. */
function settleFreePaths(state: GameState): void {
  const player = state.turn;
  const canPlace = hasPiece(state, player, 'path') && state.links.some((_, i) => canBuildLink(state, i, player));
  if (!canPlace) state.freePaths = 0;
}

/**
 * Picks up one piece built this turn. Every piece in `builds` comes off and is
 * paid back, then the others go back in the order they were built, so costs,
 * free Paths and Longest Pathway end up as if the piece had never been
 * placed. Refused if one of the others could not have been built without it.
 */
function pickUpBuild(state: GameState, player: number, at: number): void {
  const builds = state.builds!;
  const before = state.beforeBuilds!;
  const me = state.players[player];
  for (const build of [...builds].reverse()) {
    takePiece(state, build);
    if (build.paid) move(state.supply, me.hand, BUILD_COST[build.kind]);
  }
  state.pathwayHolder = before.pathwayHolder;
  state.freePaths = before.freePaths;
  settleBuilds(state);
  for (const { kind, index } of builds.filter((_, i) => i !== at)) {
    const paid = kind !== 'path' || !state.freePaths;
    recordBuild(state, kind, index, paid);
    if (!putPiece(state, player, { kind, index })) {
      fail('Another piece you placed this turn depends on this one. Pick that one up first.');
    }
    if (paid) move(me.hand, state.supply, BUILD_COST[kind]);
    else state.freePaths--;
    if (kind === 'path') settleFreePaths(state);
    if (kind !== 'town') updateBonuses(state);
  }
  updateBonuses(state);
}

/** Whether a piece can be picked up now, for the board and its controls. */
export function canPickUp(
  state: Pick<GameState, 'phase' | 'setupCorner' | 'setupLink' | 'builds' | 'corners' | 'links'>,
  player: number,
  kind: 'corner' | 'link',
  index: number,
): boolean {
  if (!pickable(state, kind, index)) return false;
  if (state.phase === 'setup') return true;
  // Try it on a copy of the board: every piece off, then all but this one back on.
  const builds = state.builds!;
  const graph: Graph = { corners: state.corners.map(c => ({ ...c })), links: state.links.map(l => ({ ...l })) };
  for (const build of [...builds].reverse()) takePiece(graph, build);
  const at = findBuild(builds, kind, index);
  return builds.every((build, i) => i === at || putPiece(graph, player, build));
}

/**
 * Actions that leave what was built this turn free to be picked up. Offers and
 * answers move no cards; a trade that does settles the pieces itself.
 */
const KEEPS_BUILDS: Action['action'][] = [
  'link',
  'build',
  'upgrade',
  'pickup',
  'offer',
  'cancelOffer',
  'accept',
  'reject',
  'trade',
];

// ----------------------------------------------------- applying an action ---

/**
 * Applies a player's action and counts it as a move. Throws, counting nothing,
 * if the action isn't allowed. `now` is epoch milliseconds, used to time trade offers.
 *
 * An action that is refused may already have changed `state`: apply it to a
 * copy (`cloneGame`), and keep the copy only if this returns.
 */
export function applyAction(state: GameState, player: number, action: Action, rng: Rng, now = Date.now()): void {
  // Read first: a bot taken out of the lobby moves the seats after it.
  const bot = !!state.players[player]?.bot;
  act(state, player, action, rng, now);
  if (!KEEPS_BUILDS.includes(action.action)) settleBuilds(state);
  state.moves = (state.moves ?? 0) + 1;
  if (action.action === 'end' && state.phase === 'play') state.botMoves = 0;
  else if (bot) state.botMoves = (state.botMoves ?? 0) + 1;
}

/** Not null: a client can send that for a position, and it is no position. */
const NO_POSITION = Symbol('no position');

/**
 * The board position or card an action names, as it was sent: anything at
 * all, until it is checked. NO_POSITION if the action names none.
 */
function positionIn(action: Action): unknown {
  switch (action.action) {
    case 'place':
    case 'build':
    case 'upgrade':
      return action.corner;
    case 'link':
      return action.link;
    case 'pickup':
      return 'link' in action ? action.link : action.corner;
    case 'raider':
      return action.tile;
    case 'playCard':
      return action.card;
    default:
      return NO_POSITION;
  }
}

function act(state: GameState, player: number, action: Action, rng: Rng, now: number): void {
  const position = positionIn(action);
  if (position !== NO_POSITION && (!Number.isInteger(position) || (position as number) < 0)) {
    fail('Choose a valid board position or card.');
  }
  if (!state.players[player]) fail('You are not in this game.');
  if (state.phase === 'over') fail('The game is over.');
  switch (action.action) {
    case 'color':
      chooseColor(state, player, action);
      break;
    case 'numbers':
      chooseNumbers(state, action);
      break;
    case 'addBot':
      seatBot(state, player);
      break;
    case 'removeBot':
      removeBot(state, player, action);
      break;
    case 'start':
      startGame(state, rng);
      break;
    case 'place':
      placeStartingOutpost(state, player, action);
      break;
    case 'roll':
      roll(state, player, rng);
      break;
    case 'discard':
      discard(state, player, action);
      break;
    case 'raider':
      moveRaider(state, player, action, rng);
      break;
    case 'link':
      buildPath(state, player, action);
      break;
    case 'build':
      buildOutpost(state, player, action);
      break;
    case 'upgrade':
      upgradeToTown(state, player, action);
      break;
    case 'pickup':
      pickUp(state, player, action);
      break;
    case 'buyProgress':
      buyProgressCard(state, player);
      break;
    case 'playCard':
      playProgressCard(state, player, action);
      break;
    case 'reveal':
      revealToWin(state, player);
      break;
    case 'end':
      endTurn(state, player);
      break;
    case 'supply':
      tradeWithSupply(state, player, action);
      break;
    case 'offer':
      makeOffer(state, player, action, now);
      break;
    case 'cancelOffer':
      cancelOffer(state, player);
      break;
    case 'accept':
      acceptOffer(state, player, action);
      break;
    case 'reject':
      rejectOffer(state, player, action);
      break;
    case 'trade':
      tradeWithPlayer(state, player, action);
      break;
    default:
      fail('Unknown action.');
  }
  checkWin(state);
}

// In the lobby.

function chooseColor(state: GameState, player: number, { color }: ActionOf<'color'>): void {
  const me = state.players[player];
  if (state.phase !== 'lobby') fail('Choose colors before starting.');
  if (!Number.isInteger(color) || color < 0 || color >= COLOR_COUNT) fail('Choose one of the four colors.');
  const holder = state.players.find(p => p !== me && p.colorChosen && p.color === color);
  if (holder) fail(`${holder.name} already chose that color.`);
  me.color = color;
  me.colorChosen = true;
  settleLobbyColors(state);
}

function chooseNumbers(state: GameState, { numbers }: ActionOf<'numbers'>): void {
  if (state.phase !== 'lobby') fail('The numbers are laid out when the game starts.');
  if (!NUMBER_LAYOUTS.includes(numbers)) fail('Choose standard or random numbers.');
  state.numbers = numbers;
}

function seatBot(state: GameState, player: number): void {
  const problem = botProblem(state);
  if (problem) fail(problem);
  const bot = state.players[addBot(state)];
  log(state, `${state.players[player].name} added ${bot.name}.`);
}

/** Takes a bot out of the lobby. The seats after it move up one: the server tells their connections. */
function removeBot(state: GameState, player: number, action: ActionOf<'removeBot'>): void {
  const me = state.players[player];
  if (state.phase !== 'lobby') fail('Bots can only be removed before the game starts.');
  // A bot's name is its own in the game (nameTaken), stays with it when it
  // moves up a seat, and goes to no bot seated after it (addBot).
  const named = typeof action.name === 'string';
  const seat = named
    ? state.players.findIndex(p => p.bot && p.name === action.name)
    : Number.isInteger(action.player)
      ? action.player
      : -1;
  const bot = state.players[seat];
  // By name, the bot may have gone already: another player removed it, or a person took its seat.
  if (!bot?.bot) fail(named ? 'That bot has already left the game.' : 'Choose a bot to remove.');
  state.players.splice(seat, 1);
  log(state, `${me.name} removed ${bot.name}.`);
}

function rollDice(rng: Rng): [number, number] {
  return [1 + Math.floor(rng() * 6), 1 + Math.floor(rng() * 6)];
}

/** Lays out the board, shuffles the deck and rolls for who goes first. Setup follows. */
function startGame(state: GameState, rng: Rng): void {
  if (state.phase !== 'lobby') fail('This game has already started.');
  if (state.players.length < MIN_PLAYERS) fail(`You need at least ${MIN_PLAYERS} players.`);
  const numbers = state.numbers ?? 'standard';
  Object.assign(state, generateBoard(rng, numbers));
  state.deck = shuffle(
    Object.entries(DECK).flatMap(([kind, count]) => Array<CardKind>(count).fill(kind as CardKind)),
    rng,
  );
  const totals = state.players.map(player => {
    const dice = rollDice(rng);
    log(state, `${player.name} rolls ${dice[0]} + ${dice[1]} for first player.`);
    return dice[0] + dice[1];
  });
  const highest = Math.max(...totals);
  const tied = totals.map((total, i) => (total === highest ? i : -1)).filter(i => i >= 0);
  state.firstPlayer = tied[Math.floor(rng() * tied.length)];
  if (tied.length > 1) log(state, 'Highest-roll tie broken by a random draw.');
  state.turn = state.firstPlayer;
  state.raider = state.tiles.findIndex(tile => tile.terrain === 'barrenLand');
  state.discards = state.players.map(() => 0);
  state.phase = 'setup';
  if (numbers === 'random') log(state, 'The production numbers are laid out at random, with no 6 or 8 beside another.');
  const first = state.players[state.firstPlayer].name;
  log(state, `${first} goes first. Place an Outpost and adjacent Path in each setup round.`);
}

// In setup. The Path beside a starting Outpost is `buildPath`, below.

/**
 * What a starting Outpost here pays: in the second setup round, one card for
 * each producing tile beside it, and in the first, nothing.
 */
function setupYield(state: GameState, corner: number): Partial<Hand> {
  const bundle: Partial<Hand> = {};
  if (state.setupStep < state.players.length) return bundle;
  for (const tile of state.corners[corner].tiles) {
    const resource = YIELD[state.tiles[tile].terrain];
    if (resource) bundle[resource] = (bundle[resource] ?? 0) + 1;
  }
  return bundle;
}

/** " and received 1 clay, 1 rock" for a log line, or nothing if no cards moved. */
function andMoved(verb: string, bundle: Partial<Hand>): string {
  return handSize(bundle) ? ` and ${verb} ${describeBundle(bundle)}` : '';
}

function placeStartingOutpost(state: GameState, player: number, { corner }: ActionOf<'place'>): void {
  const me = state.players[player];
  if (state.phase !== 'setup') fail('Setup is finished.');
  requireTurn(state, player);
  if (typeof state.setupLink === 'number') fail('End your turn, or pick a piece up to place it elsewhere.');
  if (state.setupCorner !== null) fail('Place the adjacent starting Path first.');
  if (!cornerOpen(state, corner)) {
    fail('Outposts must be on empty intersections at least two edges from every structure.');
  }
  state.corners[corner].owner = player;
  state.setupCorner = corner;
  // The supply holds 19 of each and setup pays out at most 12 cards, so it never runs short.
  const paid = setupYield(state, corner);
  move(state.supply, me.hand, paid);
  // Public: the board shows what the Outpost stands beside.
  log(state, `${me.name} placed a starting Outpost${andMoved('received', paid)}.`);
}

// On a turn.

function roll(state: GameState, player: number, rng: Rng): void {
  const me = state.players[player];
  requireTurn(state, player);
  if (state.phase !== 'play') fail('The game is not in progress.');
  requireNothingPending(state);
  if (state.rolled) fail('You have already rolled.');
  state.rolled = rollDice(rng);
  const total = state.rolled[0] + state.rolled[1];
  log(state, `${me.name} rolled ${state.rolled[0]} + ${state.rolled[1]} = ${total}.`);
  if (total === 7) {
    state.discards = state.players.map(p => (handSize(p.hand) > HAND_LIMIT ? Math.floor(handSize(p.hand) / 2) : 0));
    state.mustRaid = true;
    return;
  }
  distributeProduction(state, total);
}

/**
 * Pays out the tiles whose number was rolled: one card for an Outpost beside
 * one, two for a Town, none from the tile the Raider is on. A resource the
 * supply can't pay in full to everyone owed it pays nobody, unless only one
 * player is owed it: they get what is left.
 */
function distributeProduction(state: GameState, total: number): void {
  const gains = state.players.map(() => emptyHand());
  const received = state.players.map(() => emptyHand());
  for (const corner of state.corners) {
    if (corner.owner === null) continue;
    for (const tile of corner.tiles) {
      const resource = YIELD[state.tiles[tile].terrain];
      if (resource && state.tiles[tile].die === total && tile !== state.raider) {
        gains[corner.owner][resource] += corner.town ? 2 : 1;
      }
    }
  }
  for (const resource of RESOURCES) {
    const receivers = gains.map((gain, player) => (gain[resource] ? player : -1)).filter(player => player >= 0);
    const demand = gains.reduce((sum, gain) => sum + gain[resource], 0);
    const left = state.supply[resource];
    if (demand > left && (receivers.length > 1 || !left)) {
      // Public: the board and the supply already show both numbers.
      const name = resource[0].toUpperCase() + resource.slice(1);
      log(state, `${name} ran short: ${demand} owed, ${left} in the supply, so nobody got any.`);
      continue;
    }
    for (const player of receivers) {
      received[player][resource] = Math.min(gains[player][resource], state.supply[resource]);
      move(state.supply, state.players[player].hand, { [resource]: received[player][resource] });
    }
  }
  // Public, in one line: the board, the dice and the supply already show who was paid what.
  const paid = received.flatMap((resources, player) =>
    handSize(resources) ? [`${state.players[player].name} received ${describeBundle(resources)}`] : [],
  );
  if (paid.length) log(state, `${paid.join('; ')}.`);
}

/** After a 7: a player with too many cards returns half of them to the supply. */
function discard(state: GameState, player: number, action: ActionOf<'discard'>): void {
  const me = state.players[player];
  const owed = state.discards[player];
  if (state.phase !== 'play' || !owed) fail('You do not need to discard.');
  const bundle = parseBundle(action.resources);
  if (handSize(bundle) !== owed || !hasResources(me.hand, bundle)) {
    fail(`Choose exactly ${owed} resource cards from your hand.`);
  }
  move(me.hand, state.supply, bundle);
  state.discards[player] = 0;
  // Public: the supply already shows what came back to it.
  log(state, `${me.name} discarded ${describeBundle(bundle)}.`);
}

/**
 * Moves the Raider to another tile and steals a card, at random, from a
 * player with an Outpost or Town beside it. With one such player the victim
 * need not be named; with several it must be.
 */
function moveRaider(state: GameState, player: number, { tile, victim: named }: ActionOf<'raider'>, rng: Rng): void {
  const me = state.players[player];
  requireTurn(state, player);
  if (!state.mustRaid || state.discards.some(Boolean)) fail('Finish all required discards before moving the Raider.');
  if (!state.tiles[tile] || tile === state.raider) fail('Move the Raider to a different land tile.');
  const victims = raidVictims(state, tile, player);
  const victim = named ?? (victims.length === 1 ? victims[0] : undefined);
  if (victims.length && (victim === undefined || !victims.includes(victim))) {
    fail('Choose a player with a structure bordering that tile.');
  }
  if (!victims.length && victim !== undefined) fail('There is no eligible player on that tile.');
  if (victim !== undefined) stealCard(state, player, victim, rng);
  state.raider = tile;
  state.mustRaid = false;
  log(state, `${me.name} moved the Raider.`);
}

/** Moves one card, each card in the victim's hand as likely as another, to the thief. Nothing if the hand is empty. */
function stealCard(state: GameState, thief: number, victim: number, rng: Rng): void {
  const hand = state.players[victim].hand;
  let pick = Math.floor(rng() * handSize(hand));
  for (const r of RESOURCES) {
    if (pick < hand[r]) {
      move(hand, state.players[thief].hand, { [r]: 1 });
      // As at a table, only the thief and the victim learn what was taken. Each player gets a line of their own.
      const [by, from] = [state.players[thief].name, state.players[victim].name];
      state.players.forEach((_, p) => {
        if (p === thief) log(state, `You stole 1 ${r} from ${from}.`, p);
        else if (p === victim) log(state, `${by} stole 1 ${r} from you.`, p);
        else log(state, `${by} stole a resource from ${from}.`, p);
      });
      return;
    }
    pick -= hand[r];
  }
}

/** A Path: in setup, the free one beside the Outpost just placed; in play, one paid for or one of the free Paths. */
function buildPath(state: GameState, player: number, { link }: ActionOf<'link'>): void {
  const me = state.players[player];
  requireTurn(state, player);
  const l = state.links[link];
  if (!l || l.owner !== null) fail('Pick an empty edge.');
  if (state.phase === 'setup') {
    if (typeof state.setupLink === 'number') fail('End your turn, or pick a piece up to place it elsewhere.');
    if (state.setupCorner === null || !touches(l, state.setupCorner)) {
      fail('Place a Path adjacent to your new Outpost.');
    }
    l.owner = player;
    state.setupLink = link;
  } else {
    if (state.phase !== 'play') fail('The game is not in progress.');
    // Free Paths are placed as soon as their card is played, which may be before the roll, as in
    // the tabletop game: the one way a piece goes on the board before it. Every other Path waits.
    if (!state.freePaths) requireActionPhase(state);
    if (!canBuildLink(state, link, player)) {
      fail('Paths must connect to your network without crossing an opponent’s structure.');
    }
    if (!hasPiece(state, player, 'path')) fail('You have no Path pieces left.');
    recordBuild(state, 'path', link, !state.freePaths);
    if (state.freePaths) state.freePaths--;
    else pay(state, player, PATH_COST);
    l.owner = player;
    settleFreePaths(state);
  }
  log(state, `${me.name} built a Path.`);
  updateBonuses(state);
}

function buildOutpost(state: GameState, player: number, { corner }: ActionOf<'build'>): void {
  requireTurn(state, player);
  requireActionPhase(state);
  if (!canBuildOutpost(state, corner, player)) {
    fail('An Outpost needs your Path and must be at least two edges from every structure.');
  }
  if (!hasPiece(state, player, 'outpost')) fail('You have no Outpost pieces left. Upgrade one to a Town first.');
  pay(state, player, OUTPOST_COST);
  recordBuild(state, 'outpost', corner, true);
  state.corners[corner].owner = player;
  updateBonuses(state);
  log(state, `${state.players[player].name} built an Outpost.`);
}

function upgradeToTown(state: GameState, player: number, { corner }: ActionOf<'upgrade'>): void {
  requireTurn(state, player);
  requireActionPhase(state);
  const c = state.corners[corner];
  if (!c || c.owner !== player || c.town) fail('Choose one of your Outposts to upgrade.');
  if (!hasPiece(state, player, 'town')) fail('You have no Town pieces left.');
  pay(state, player, TOWN_COST);
  recordBuild(state, 'town', corner, true);
  c.town = true;
  log(state, `${state.players[player].name} upgraded an Outpost to a Town.`);
}

/** Takes back a piece placed this turn. In setup the Outpost takes its Path, and the cards it paid out, with it. */
function pickUp(state: GameState, player: number, action: ActionOf<'pickup'>): void {
  const me = state.players[player];
  requireTurn(state, player);
  const kind = 'link' in action ? 'link' : 'corner';
  const index = 'link' in action ? action.link : action.corner;
  if (!pickable(state, kind, index)) {
    fail('You can only pick up a piece you placed this turn, before rolling, trading, or using a Progress Card.');
  }
  if (state.phase === 'setup') {
    if (typeof state.setupLink === 'number') state.links[state.setupLink].owner = null;
    state.setupLink = null;
    const returned = kind === 'corner' ? setupYield(state, index) : {};
    move(me.hand, state.supply, returned);
    if (kind === 'corner') {
      state.corners[index].owner = null;
      state.setupCorner = null;
    }
    updateBonuses(state);
    const piece = kind === 'corner' ? 'Outpost' : 'Path';
    log(state, `${me.name} picked up their starting ${piece}${andMoved('returned', returned)}.`);
    return;
  }
  const at = findBuild(state.builds!, kind, index);
  const piece = state.builds![at].kind;
  pickUpBuild(state, player, at);
  if (piece === 'town') log(state, `${me.name} turned a Town back into an Outpost.`);
  else log(state, `${me.name} picked up ${piece === 'outpost' ? 'an Outpost' : 'a Path'}.`);
}

function buyProgressCard(state: GameState, player: number): void {
  const me = state.players[player];
  requireTurn(state, player);
  requireActionPhase(state);
  if (!state.deck.length) fail('The Progress Card deck is empty.');
  pay(state, player, PROGRESS_COST);
  me.progressCards.push({ kind: state.deck.pop()!, bought: state.turnNumber, revealed: false });
  log(state, `${me.name} took a Progress Card.`);
}

/** Plays an Action Card: one a turn, before or after the roll, and not on the turn it was taken. */
function playProgressCard(state: GameState, player: number, action: ActionOf<'playCard'>): void {
  const me = state.players[player];
  requireTurn(state, player);
  if (state.phase !== 'play') fail('The game is not in progress.');
  requireNothingPending(state);
  if (state.actionPlayed) fail('You may play only one Action Card per turn.');
  const card = me.progressCards[action.card];
  if (!card || card.revealed || card.kind === 'achievement') fail('Choose an unplayed Action Card.');
  if (card.bought === state.turnNumber) fail('You cannot play an Action Card on the turn you took it.');
  switch (card.kind) {
    case 'cavalry':
      me.cavalry++;
      state.mustRaid = true;
      updateBonuses(state);
      break;
    case 'seizure': {
      const resource = action.resource;
      if (!resource || !RESOURCES.includes(resource)) fail('Choose one resource type.');
      log(state, `${me.name} chose ${resource} for Resource Seizure.`);
      state.players.forEach((other, i) => {
        if (i === player || !other.hand[resource]) return;
        const amount = other.hand[resource];
        move(other.hand, me.hand, { [resource]: amount });
        log(state, `${me.name} took ${amount} ${resource} from ${other.name}.`);
      });
      break;
    }
    case 'discovery': {
      const bundle = parseBundle(action.resources);
      if (handSize(bundle) !== 2 || !hasResources(state.supply, bundle)) {
        fail('Choose two available resource cards from the shared supply.');
      }
      move(state.supply, me.hand, bundle);
      // Public: the supply already shows what was taken from it.
      log(state, `${me.name} took ${describeBundle(bundle)} from the supply.`);
      break;
    }
    case 'freePaths':
      state.freePaths = 2;
      settleFreePaths(state);
      break;
  }
  card.revealed = true;
  state.actionPlayed = true;
  log(state, `${me.name} played ${CARD_NAMES[card.kind]}.`);
}

/** Shows hidden Achievement Cards to win. It only checks that they would: `checkWin` then ends the game. */
function revealToWin(state: GameState, player: number): void {
  requireTurn(state, player);
  if (state.phase !== 'play' || points(state, player, true) < WIN_POINTS) {
    fail('Achievement Cards may only be revealed to win on your turn.');
  }
}

function endTurn(state: GameState, player: number): void {
  requireTurn(state, player);
  if (state.phase === 'setup') {
    if (typeof state.setupLink !== 'number') fail('Place your Outpost and its Path before ending your turn.');
    state.setupCorner = null;
    state.setupLink = null;
    state.setupStep++;
    if (state.setupStep === state.players.length * 2) {
      state.phase = 'play';
      state.turnNumber = 1;
    }
    return;
  }
  requireActionPhase(state);
  checkWin(state);
  if (state.winner !== null) return;
  state.offers = [];
  state.rolled = null;
  state.turn = (state.turn + 1) % state.players.length;
  state.turnNumber++;
  state.actionPlayed = false;
  log(state, `${state.players[state.turn].name}'s turn.`);
}

// Trades.

function tradeWithSupply(state: GameState, player: number, { give, get }: ActionOf<'supply'>): void {
  const me = state.players[player];
  requireTurn(state, player);
  requireActionPhase(state);
  if (!RESOURCES.includes(give) || !RESOURCES.includes(get) || give === get) {
    fail('Choose two different resource types.');
  }
  const rate = supplyRate(state, player, give);
  if (me.hand[give] < rate || !state.supply[get]) fail(`You need ${rate} ${give} and the supply must have ${get}.`);
  move(me.hand, state.supply, { [give]: rate });
  move(state.supply, me.hand, { [get]: 1 });
  // Public: the supply already shows both sides of the trade.
  log(state, `${me.name} traded ${rate} ${give} to the supply for 1 ${get}.`);
}

/** The offers still remembered: those made after turn `round`, and of each player's in one turn the last OFFERS_KEPT. */
function keptOffers(offers: OfferRecord[], round: number): OfferRecord[] {
  const newer = new Map<string, number>();
  const kept: OfferRecord[] = [];
  for (const offer of [...offers].reverse()) {
    if (offer.turn <= round) continue;
    const key = `${offer.turn} ${offer.from}`;
    const after = newer.get(key) ?? 0;
    newer.set(key, after + 1);
    if (after < OFFERS_KEPT) kept.push(offer);
  }
  return kept.reverse();
}

/** Posts an offer to the other players, in place of any the player had open. */
function makeOffer(state: GameState, player: number, action: ActionOf<'offer'>, now: number): void {
  requireActionPhase(state);
  const give = parseBundle(action.give);
  const want = parseBundle(action.want);
  if (!handSize(give) || !handSize(want) || RESOURCES.some(r => give[r] && want[r])) {
    fail('Trades need different resources on both sides; gifts and matching-resource trades are not allowed.');
  }
  if (!hasResources(state.players[player].hand, give)) fail("You don't have what you're offering.");
  state.offers = state.offers.filter(o => o.from !== player);
  const offer: Offer = { id: state.nextOfferId++, from: player, give, want, expiresAt: now + OFFER_TTL_MS };
  state.offers.push(offer);
  const to = state.players.map((_, i) => i).filter(i => offerOpenTo(state, offer, i));
  const record: OfferRecord = { id: offer.id, turn: state.turnNumber, from: player, to, give, want };
  state.recentOffers = keptOffers([...(state.recentOffers ?? []), record], state.turnNumber - state.players.length);
}

function cancelOffer(state: GameState, player: number): void {
  requireActionPhase(state);
  const offer = state.offers.find(o => o.from === player);
  state.offers = state.offers.filter(o => o.from !== player);
  if (offer?.accepted) {
    const terms = `${describeBundle(offer.give)} for ${describeBundle(offer.want)}`;
    log(state, `${state.players[player].name} withdrew their offer of ${terms} without trading.`);
  }
}

/** Another player's open offer that the player may still answer. */
function offerToAnswer(state: GameState, player: number, id: number): Offer {
  const offer = state.offers.find(o => o.id === id);
  if (!offer || offer.from === player) fail('Choose another player’s current offer.');
  if (!offerOpenTo(state, offer, player)) fail('Trades must involve the player whose turn it is.');
  if (offer.rejected?.includes(player)) fail('You already rejected this offer, or ran out of time.');
  return offer;
}

/**
 * The player whose turn it is accepting another's offer makes the trade.
 * Anyone accepting theirs only answers: the active player chooses whom to
 * trade with (`trade`).
 */
function acceptOffer(state: GameState, player: number, action: ActionOf<'accept'>): void {
  requireActionPhase(state);
  const offer = offerToAnswer(state, player, action.offer);
  if (offer.from !== state.turn) {
    completeTrade(state, offer, player);
    return;
  }
  if (offer.accepted?.includes(player)) fail('You already accepted this offer.');
  if (!hasResources(state.players[player].hand, offer.want)) {
    fail('You don’t have the resources this offer asks for.');
  }
  offer.accepted = [...(offer.accepted ?? []), player];
  if (!awaitsAnyone(state, offer)) delete offer.expiresAt;
}

function rejectOffer(state: GameState, player: number, action: ActionOf<'reject'>): void {
  requireActionPhase(state);
  const offer = offerToAnswer(state, player, action.offer);
  const rejected = [...(offer.rejected ?? []), player];
  offer.rejected = rejected;
  // Someone who accepted may change their mind until the trade is made.
  if (offer.accepted) {
    offer.accepted = offer.accepted.filter(i => i !== player);
    if (!offer.accepted.length) delete offer.accepted;
  }
  if (awaitsAnyone(state, offer)) return;
  delete offer.expiresAt;
  if (!offer.accepted) {
    const names = rejected.map(i => state.players[i].name).join(', ');
    withdrawUnaccepted(state, offer, `was rejected by ${names}`);
  }
}

function tradeWithPlayer(state: GameState, player: number, action: ActionOf<'trade'>): void {
  requireTurn(state, player);
  requireActionPhase(state);
  const offer = state.offers.find(o => o.id === action.offer && o.from === player);
  if (!offer) fail('Choose your own current offer.');
  if (!offer.accepted?.includes(action.player)) fail('Choose a player who has accepted your offer.');
  completeTrade(state, offer, action.player);
}

// ------------------------------------------------------------------ views ---

/** What every player is shown of one player. */
export interface PlayerView {
  color: number;
  colorChosen: boolean;
  name: string;
  connected: boolean;
  /** A seat the server plays: it is never connected and has no rejoin code. */
  bot: boolean;
  /** The code in the link that brings an away player back from any browser; null while they're here. */
  rejoin: string | null;
  /** How many resource cards they hold. */
  cards: number;
  /** Their Points, without the Achievement Cards still in their hand. */
  points: number;
  /** Their longest pathway, in Paths. */
  pathway: number;
  cavalry: number;
  /** Progress Cards in their hand, and the kinds of those they have played or shown. */
  progressCount: number;
  played: CardKind[];
}

/**
 * The game as one player is sent it: `you` is their seat, and the hand, the
 * cards and the private lines of the log are theirs.
 */
export interface GameView extends Omit<GameState, 'players' | 'deck' | 'logRecipients'> {
  players: PlayerView[];
  deckCount: number;
  you: number;
  hand: Hand;
  progressCards: ProgressCard[];
  active: number | null;
  /** Your seat's token in `nextGame`, if you opened it (Player's `nextToken`). */
  nextToken?: string;
}

// A view is two parts with no keys in common: what every player sees, and
// what only one player sees. A caller building several players' views of one
// state builds the shared part once.
type PrivateKey = 'log' | 'you' | 'hand' | 'progressCards' | 'nextToken';
export type SharedView = Omit<GameView, PrivateKey>;
export type PrivateView = Pick<GameView, PrivateKey>;

export function sharedView(state: GameState): SharedView {
  const { players, deck, logRecipients, log, pathways, ...rest } = state;
  return {
    ...rest,
    deckCount: deck.length,
    players: players.map((p, i) => ({
      color: p.color,
      colorChosen: p.colorChosen,
      name: p.name,
      connected: p.conn !== null,
      bot: !!p.bot,
      rejoin: p.conn === null ? (p.rejoin ?? null) : null,
      cards: handSize(p.hand),
      points: points(state, i),
      pathway: pathways?.[i] ?? longestPathway(state, i),
      cavalry: p.cavalry,
      progressCount: p.progressCards.filter(c => !c.revealed).length,
      played: p.progressCards.filter(c => c.revealed).map(c => c.kind),
    })),
    active: activePlayer(state),
  };
}

export function privateView(state: GameState, player: number): PrivateView {
  const { players, logRecipients } = state;
  const log = state.log.filter((_, index) => {
    const recipient = logRecipients?.[index];
    return recipient === undefined || recipient === player;
  });
  const { hand, progressCards, nextToken } = players[player];
  return { log, you: player, hand, progressCards, ...(nextToken ? { nextToken } : {}) };
}

export function viewFor(state: GameState, player: number): GameView {
  return { ...sharedView(state), ...privateView(state, player) };
}
