// Shared, deterministic rules engine. Randomness is injected by the server.
export const RESOURCES = ['clay', 'timber', 'fiber', 'grain', 'rock'] as const;
export type Resource = (typeof RESOURCES)[number];
export type Hand = Record<Resource, number>;
export type Terrain = 'clayHills' | 'timberlands' | 'fiberMeadows' | 'grainFields' | 'rockyHighlands' | 'barrenLand';
export const YIELD: Record<Terrain, Resource | null> = { clayHills: 'clay', timberlands: 'timber', fiberMeadows: 'fiber', grainFields: 'grain', rockyHighlands: 'rock', barrenLand: null };
export const PATH_COST = { clay: 1, timber: 1 };
export const OUTPOST_COST = { clay: 1, timber: 1, fiber: 1, grain: 1 };
export const TOWN_COST = { rock: 3, grain: 2 };
export const PROGRESS_COST = { rock: 1, grain: 1, fiber: 1 };
export const PIECE_LIMITS = { path: 15, outpost: 5, town: 4 } as const;
export const WIN_POINTS = 10;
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
export const RADIUS = 2;
/** A player trade offer is withdrawn automatically this long after it is posted. */
export const OFFER_TTL_MS = 60_000;
/** A game is deleted this long after its last move... */
export const IDLE_TTL_SECONDS = 6 * 60 * 60;
/** ...or this long after someone wins. */
export const FINISHED_TTL_SECONDS = 15 * 60;
/** Sent for a game that has expired and been deleted, or never existed. */
export const GAME_GONE = 'This game no longer exists.';
export const TOKEN_SEQUENCE = [5, 2, 6, 3, 8, 10, 9, 12, 11, 4, 8, 10, 9, 4, 5, 6, 3, 11];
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
export const CARD_NAMES = { cavalry: 'Cavalry', seizure: 'Resource Seizure', freePaths: 'Free Paths', discovery: 'Resource Discovery', achievement: 'Achievement' };
export type CardKind = keyof typeof CARD_NAMES;
export interface ProgressCard { kind: CardKind; bought: number; revealed: boolean }
export interface Tile { q: number; r: number; terrain: Terrain; die: number | null }
export interface Corner { x: number; y: number; tiles: number[]; owner: number | null; town: boolean }
export interface Link { a: number; b: number; owner: number | null }
export interface TradingPost { corners: [number, number]; resource: Resource | null }
export interface Board { tiles: Tile[]; corners: Corner[]; links: Link[]; posts: TradingPost[] }
export interface Player {
  color: number; colorChosen: boolean; name: string; token: string; conn: string | null; rejoin?: string; hand: Hand; progressCards: ProgressCard[]; cavalry: number;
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
export interface Offer { id: number; from: number; give: Partial<Hand>; want: Partial<Hand>; expiresAt?: number; accepted?: number[]; rejected?: number[] }
/**
 * An offer made in the last round, kept after it closes: on which turn, who
 * made it, who could take it, what it gave and wanted, and whether anyone
 * did.
 */
export interface OfferRecord { id: number; turn: number; from: number; to: number[]; give: Partial<Hand>; want: Partial<Hand>; traded?: boolean }
/** A piece placed this turn. `paid` is false for a Path placed free. */
export interface Build { kind: keyof typeof PIECE_LIMITS; index: number; paid: boolean }
export type Phase = 'lobby' | 'setup' | 'play' | 'over';
export interface GameState extends Board {
  id: string; phase: Phase; players: Player[]; supply: Hand; deck: CardKind[];
  raider: number | null; turn: number; firstPlayer: number; setupStep: number; setupCorner: number | null;
  rolled: [number, number] | null; mustRaid: boolean; discards: number[];
  turnNumber: number; actionPlayed: boolean; freePaths: number;
  offers: Offer[]; nextOfferId: number; pathwayHolder: number | null; forceHolder: number | null;
  winner: number | null; log: string[];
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
   * what was asked already and of whom. Ones
   * older than a round go when the next offer is made. Absent until the first.
   */
  recentOffers?: OfferRecord[];
  /** `moves` when this turn began, so that the moves of a turn can be counted. Absent in older saved games. */
  turnStartMoves?: number;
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
}
export type Action =
  | { action: 'color'; color: number } | { action: 'numbers'; numbers: NumberLayout } | { action: 'start' } | { action: 'place'; corner: number } | { action: 'roll' }
  /** In the lobby: seat a bot, or take one away by its seat. */
  | { action: 'addBot' } | { action: 'removeBot'; player: number }
  | { action: 'raider'; tile: number; victim?: number } | { action: 'discard'; resources: Partial<Hand> }
  | { action: 'link'; link: number } | { action: 'build'; corner: number } | { action: 'upgrade'; corner: number }
  | { action: 'buyProgress' } | { action: 'playCard'; card: number; resource?: Resource; resources?: Partial<Hand> }
  | { action: 'reveal' } | { action: 'supply'; give: Resource; get: Resource }
  | { action: 'offer'; give: Partial<Hand>; want: Partial<Hand> } | { action: 'cancelOffer' }
  | { action: 'accept'; offer: number } | { action: 'reject'; offer: number }
  /** The active player completes their own offer with one of the players who accepted it. */
  | { action: 'trade'; offer: number; player: number } | { action: 'end' }
  /** Takes back a piece placed this turn: the last one built on the corner, or the Path on the edge. */
  | { action: 'pickup'; corner: number } | { action: 'pickup'; link: number };
export type Rng = () => number;
export class GameError extends Error {}
function fail(message: string): never { throw new GameError(message); }
function shuffle<T>(items: T[], rng: Rng): T[] {
  for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  return items;
}
/** Whether two tiles share an edge. */
function tilesTouch(a: Tile, b: Tile): boolean {
  const dq = a.q - b.q, dr = a.r - b.r;
  return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) === 1;
}
/** Whether no two tiles with red numbers share an edge. */
export function redNumbersApart(tiles: Tile[]): boolean {
  const red = tiles.filter(t => t.die !== null && RED_NUMBERS.includes(t.die));
  return red.every((a, i) => red.slice(i + 1).every(b => !tilesTouch(a, b)));
}
export function generateBoard(rng: Rng, numbers: NumberLayout = 'standard'): Board {
  const terrains = shuffle<Terrain>([...Array(3).fill('clayHills'), ...Array(4).fill('timberlands'), ...Array(4).fill('fiberMeadows'), ...Array(4).fill('grainFields'), ...Array(3).fill('rockyHighlands'), 'barrenLand'], rng);
  // Rotate the counterclockwise rings to one of six equally likely start corners.
  const startCorner = Math.floor(rng() * 6);
  const cells: [number, number][] = [];
  for (const radius of [2, 1]) {
    let q = 0, r = -radius;
    for (const [dq, dr] of [[-1, 1], [0, 1], [1, 0], [1, -1], [0, -1], [-1, 0]]) {
      for (let i = 0; i < radius; i++) { cells.push([q, r]); q += dq; r += dr; }
    }
  }
  cells.push([0, 0]);
  for (const cell of cells) {
    for (let step = 0; step < startCorner; step++) {
      const [q, r] = cell;
      cell[0] = -r || 0;
      cell[1] = q + r;
    }
  }
  let token = 0;
  const tiles = cells.map(([q, r], i) => ({ q, r, terrain: terrains[i], die: terrains[i] === 'barrenLand' ? null : TOKEN_SEQUENCE[token++] }));
  const graph = buildGraph(tiles);
  const coast = graph.links.filter(l => graph.corners[l.a].tiles.filter(t => graph.corners[l.b].tiles.includes(t)).length === 1);
  const ordered: Link[] = [coast[0]];
  let end = coast[0].b;
  while (ordered.length < coast.length) {
    const next = coast.find(l => !ordered.includes(l) && (l.a === end || l.b === end))!;
    ordered.push(next); end = next.a === end ? next.b : next.a;
  }
  // Turn the walk to go counterclockwise, the same way as the token spiral: tiles 0-11 are
  // the outer ring in that order, so the walk must pass from each ring tile to the next.
  const tileOf = (l: Link) => graph.corners[l.a].tiles.find(t => graph.corners[l.b].tiles.includes(t))!;
  const turn = ordered.findIndex((l, i) => i > 0 && tileOf(l) !== tileOf(ordered[i - 1]));
  if (tileOf(ordered[turn]) !== (tileOf(ordered[turn - 1]) + 1) % 12) ordered.reverse();
  // The coast repeats a run of three edges on a ring-corner tile, then two on a side tile.
  // Count the spots from the first edge of one fixed ring-corner tile, not from wherever the
  // token spiral starts, so the posts sit in the same places on every board, as on a printed
  // frame. That tile gets no post.
  const first = tiles.findIndex(t => t.q === POST_START_TILE[0] && t.r === POST_START_TILE[1]);
  const start = ordered.findIndex((l, i) => tileOf(l) === first && tileOf(ordered.at(i - 1)!) !== first);
  const resources = shuffle([...POST_RESOURCES], rng);
  const posts = POST_SPOTS.map((edge, i) => {
    const l = ordered[(start + edge) % ordered.length];
    return { corners: [l.a, l.b] as [number, number], resource: resources[i] };
  });
  if (numbers === 'random') {
    // Shuffle again until no two red numbers touch, so every such layout is equally likely.
    // This comes last, so a seed lays out the same terrain and posts as a standard board.
    // About one shuffle in seven passes; a thousand failures in a row means the rng is broken.
    const land = tiles.filter(t => t.die !== null);
    for (let tries = 1; ; tries++) {
      const dice = shuffle(land.map(t => t.die), rng);
      land.forEach((t, i) => { t.die = dice[i]; });
      if (redNumbersApart(tiles)) break;
      if (tries === 1000) throw new Error('No layout kept the red numbers apart in 1,000 shuffles.');
    }
  }
  return { tiles, ...graph, posts };
}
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

type Graph = Pick<GameState, 'corners' | 'links'>;
export function cornerOpen(graph: Graph, corner: number): boolean {
  return graph.corners[corner]?.owner === null && graph.links.every(l =>
    l.a !== corner && l.b !== corner || graph.corners[l.a === corner ? l.b : l.a].owner === null);
}
function touchesOwnLink(graph: Graph, corner: number, player: number): boolean {
  return graph.links.some(l => l.owner === player && (l.a === corner || l.b === corner));
}
export function canBuildOutpost(graph: Graph, corner: number, player: number): boolean {
  return cornerOpen(graph, corner) && touchesOwnLink(graph, corner, player);
}
export function canBuildLink(graph: Graph, link: number, player: number): boolean {
  const l = graph.links[link];
  return !!l && l.owner === null && [l.a, l.b].some(c => graph.corners[c].owner === player ||
    graph.corners[c].owner === null && touchesOwnLink(graph, c, player));
}
/** Pieces already on the board, shared by validation and placement hints. */
export function pieceCount(graph: Graph, player: number, kind: keyof typeof PIECE_LIMITS): number {
  if (kind === 'path') return graph.links.filter(link => link.owner === player).length;
  return graph.corners.filter(corner => corner.owner === player && corner.town === (kind === 'town')).length;
}
/** Pieces of a kind a player still has to place. An Outpost upgraded to a Town comes back. */
export function piecesLeft(graph: Graph, player: number, kind: keyof typeof PIECE_LIMITS): number {
  return Math.max(0, PIECE_LIMITS[kind] - pieceCount(graph, player, kind));
}
export function hasPiece(graph: Graph, player: number, kind: keyof typeof PIECE_LIMITS): boolean {
  return piecesLeft(graph, player, kind) > 0;
}

type PendingActions = Pick<GameState, 'mustRaid' | 'discards' | 'freePaths'>;
type ActionPhase = PendingActions & Pick<GameState, 'phase' | 'rolled'>;

export function pendingActionProblem(state: PendingActions): string | null {
  if (state.mustRaid || state.discards.some(Boolean)) return 'Resolve discards and move the Raider first.';
  if (state.freePaths) return 'Place your free Paths first.';
  return null;
}
export function actionPhaseProblem(state: ActionPhase): string | null {
  if (state.phase !== 'play') return 'The game is not in progress.';
  if (!state.rolled) return 'Roll the dice first.';
  return pendingActionProblem(state);
}
export function tradingOpen(state: ActionPhase): boolean {
  return actionPhaseProblem(state) === null;
}

export function emptyHand(): Hand { return { clay: 0, timber: 0, fiber: 0, grain: 0, rock: 0 }; }
export function handSize(hand: Partial<Hand>): number { return RESOURCES.reduce((sum, r) => sum + (hand[r] ?? 0), 0); }
export function longestPathway(graph: Graph, player: number): number {
  return Math.max(0, ...trailsFrom(graph, player).values());
}
/** For each corner the player's Paths touch, the longest pathway of theirs that starts there. */
export function trailsFrom(graph: Graph, player: number): Map<number, number> {
  // Only the player's own Paths (at most 15) can be part of a pathway.
  const own = graph.links.filter(l => l.owner === player);
  const used = new Set<Link>();
  const walk = (corner: number, start: boolean): number => {
    const owner = graph.corners[corner].owner;
    if (!start && owner !== null && owner !== player) return 0;
    let best = 0;
    for (const l of own) {
      if (used.has(l) || l.a !== corner && l.b !== corner) continue;
      used.add(l); best = Math.max(best, 1 + walk(l.a === corner ? l.b : l.a, false)); used.delete(l);
    }
    return best;
  };
  const out = new Map<number, number>();
  for (const corner of new Set(own.flatMap(l => [l.a, l.b]))) out.set(corner, walk(corner, true));
  return out;
}
export function points(state: GameState, player: number, hidden = false): number {
  return state.corners.reduce((n, c) => n + (c.owner === player ? c.town ? 2 : 1 : 0), 0)
    + (state.pathwayHolder === player ? 2 : 0) + (state.forceHolder === player ? 2 : 0)
    + state.players[player].progressCards.filter(c => c.kind === 'achievement' && (hidden || c.revealed)).length;
}
function updateBonuses(state: GameState): void {
  // Pathways change only when a Path or Outpost is built, so they are
  // worked out here and kept, not worked out again for every view.
  const sizes = state.pathways = state.players.map((_, p) => longestPathway(state, p));
  const best = Math.max(...sizes);
  if (best < 5) state.pathwayHolder = null;
  else if (state.pathwayHolder === null || sizes[state.pathwayHolder] !== best) {
    state.pathwayHolder = sizes.filter(s => s === best).length === 1 ? sizes.indexOf(best) : null;
  }
  const cavalry = state.players.map(p => p.cavalry);
  const strongest = Math.max(...cavalry);
  if (strongest >= 3 && (state.forceHolder === null || strongest > cavalry[state.forceHolder])) {
    if (cavalry.filter(n => n === strongest).length === 1) state.forceHolder = cavalry.indexOf(strongest);
  }
}
export function newGame(id: string): GameState {
  return { id, phase: 'lobby', players: [], tiles: [], corners: [], links: [], posts: [], supply: Object.fromEntries(RESOURCES.map(r => [r, SUPPLY_EACH])) as Hand,
    deck: [], raider: null, turn: 0, firstPlayer: 0, setupStep: 0, setupCorner: null, rolled: null, mustRaid: false, discards: [],
    turnNumber: 0, actionPlayed: false, freePaths: 0, offers: [], nextOfferId: 1, pathwayHolder: null, forceHolder: null, winner: null, log: [],
    numbers: 'standard', setupLink: null, builds: [], beforeBuilds: null };
}
/**
 * A copy of the game that can be changed without changing the original. The
 * parts of the board that never change once generated (tiles, posts and each
 * corner's tile list) are shared with the original instead of copied.
 */
export function cloneGame(state: GameState): GameState {
  const { tiles, posts, corners, links, ...rest } = state;
  return { ...structuredClone(rest), tiles, posts, corners: corners.map(c => ({ ...c })), links: links.map(l => ({ ...l })) };
}
export const HISTORY_LIMIT = 100;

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

function log(state: GameState, line: string, recipient?: number): void {
  if (recipient !== undefined) (state.logRecipients ??= {})[state.log.length] = recipient;
  state.log.push(line);
  trimGameHistory(state);
}
/** Sent to a connection whose seat another connection has just taken with the seat's token. The page stops and offers to take the seat back. */
export const SEAT_MOVED = 'This game is now open in another tab or window, and your seat went with it.';
/** Sent when a rejoin link is used after its player came back, or after someone else used it. */
export const REJOIN_GONE = 'This rejoin link no longer works: that player is already back in the game. Ask for a new link if they leave again.';
/** Sent when Play again is asked of a game that hasn't ended. */
export const GAME_NOT_OVER = 'The game is not over yet.';
/** Sent when a `join` is refused because another player in the game has the name. The form asks for another. */
export const NAME_TAKEN = 'Someone in this game already has that name. Choose another.';
/**
 * A name as it will be shown: at most 20 characters, with nothing in it that
 * can't be seen or that changes how the text around it reads.
 *
 * Names appear in the log and in trade offers beside other players', so one
 * must not be able to pass for another or for a line of the log. Compatibility
 * forms (full-width letters, ligatures, odd spaces) become the plain ones
 * (NFKC). Control and format characters go, and so does everything else that
 * draws nothing: direction overrides, zero-width characters, the Hangul
 * filler. That also takes the joiners out of some emoji sequences, which then
 * show as their parts.
 */
export function cleanName(raw: unknown): string {
  // Anything but a string counts as no name: `String` throws on some values JSON can carry.
  const visible = (typeof raw === 'string' ? raw : '').normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}<>]/gu, '')
    .replace(/\s+/g, ' ').trim();
  // By code point, so a character outside the basic plane is never cut in half.
  const name = [...visible].slice(0, 20).join('').trim();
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
/** Colors are first come, first served. A seat whose color was never chosen gives it up to a chosen color, moving to the lowest free one. */
function settleLobbyColors(state: GameState): void {
  const used = new Set(state.players.filter(p => p.colorChosen).map(p => p.color));
  for (const p of state.players) {
    if (p.colorChosen) continue;
    if (used.has(p.color)) { let free = 0; while (used.has(free)) free++; p.color = free; }
    used.add(p.color);
  }
}
/** Why nobody new can take a seat in this game, or null if they can. A bot's seat counts as free to a person. */
export function seatProblem(state: GameState): string | null {
  if (state.phase !== 'lobby') return 'This game has already started.';
  if (state.players.length >= MAX_PLAYERS && !state.players.some(p => p.bot)) return 'This game is full.';
  return null;
}
/** The seat of the last bot, or -1 if there is none. */
function lastBot(state: Pick<GameState, 'players'>): number {
  for (let i = state.players.length - 1; i >= 0; i--) if (state.players[i].bot) return i;
  return -1;
}
export function addPlayer(state: GameState, name: string, token: string): number {
  const problem = seatProblem(state);
  if (problem) fail(problem);
  name = cleanName(name);
  if (nameTaken(state, name)) fail(NAME_TAKEN);
  if (state.players.length >= MAX_PLAYERS) {
    // A full lobby with a bot in it: the person takes the last bot's seat
    // where it is, so no other seat moves, and its color, which no bot
    // chooses.
    const seat = lastBot(state), bot = state.players[seat];
    state.players[seat] = { color: bot.color, colorChosen: false, name, token, conn: null, hand: emptyHand(), progressCards: [], cavalry: 0 };
    log(state, `${name} joined in place of ${bot.name}.`); return seat;
  }
  // A chosen color may be any of them, so the newcomer takes the lowest one nobody holds.
  let color = 0; while (state.players.some(p => p.color === color)) color++;
  state.players.push({ color, colorChosen: false, name, token, conn: null, hand: emptyHand(), progressCards: [], cavalry: 0 });
  log(state, `${state.players.at(-1)!.name} joined.`); return state.players.length - 1;
}
/** How many seats people hold, as opposed to bots. */
export function peopleIn(state: { players: readonly { bot?: boolean }[] }): number {
  return state.players.filter(p => !p.bot).length;
}
/** Why nobody can add a bot to this game now, or null if a player can. */
export function botProblem(state: Pick<GameState, 'phase'> & { players: readonly { bot?: boolean }[] }): string | null {
  if (state.phase !== 'lobby') return 'Bots are added before the game starts.';
  if (peopleIn(state) >= BOT_PEOPLE_LIMIT) return `Bots fill in when fewer than ${BOT_PEOPLE_LIMIT} people are playing.`;
  if (state.players.length >= MAX_PLAYERS) return 'This game is full.';
  return null;
}
/** Seats a bot under the first free name and the lowest free color. Returns its seat. */
function addBot(state: GameState): number {
  const name = BOT_NAMES.find(n => !nameTaken(state, n)) ?? fail('No name is left for a bot.');
  let color = 0; while (state.players.some(p => p.color === color)) color++;
  state.players.push({ color, colorChosen: false, name, token: '', conn: null, hand: emptyHand(), progressCards: [], cavalry: 0, bot: true });
  return state.players.length - 1;
}
export function setupPlayer(state: GameState): number {
  const n = state.players.length;
  return (state.firstPlayer + (state.setupStep < n ? state.setupStep : 2 * n - 1 - state.setupStep)) % n;
}
export function activePlayer(state: GameState): number | null {
  return state.phase === 'setup' ? setupPlayer(state) : state.phase === 'play' ? state.turn : null;
}
function parseBundle(raw: unknown): Partial<Hand> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !RESOURCES.includes(k as Resource))) fail('Invalid resource amounts.');
  const bundle: Partial<Hand> = {};
  for (const r of RESOURCES) {
    const n = (raw as Hand)[r] ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > 95) fail('Invalid resource amounts.');
    if (n) bundle[r] = n;
  }
  return bundle;
}
export function hasResources(hand: Hand, bundle: Partial<Hand>): boolean { return RESOURCES.every(r => hand[r] >= (bundle[r] ?? 0)); }
function move(from: Hand, to: Hand, bundle: Partial<Hand>): void { for (const r of RESOURCES) { const n = bundle[r] ?? 0; from[r] -= n; to[r] += n; } }
export function describeBundle(bundle: Partial<Hand>): string { return RESOURCES.filter(r => bundle[r]).map(r => `${bundle[r]} ${r}`).join(', ') || 'nothing'; }
function checkWin(state: GameState): void {
  if (state.phase !== 'play' || points(state, state.turn, true) < WIN_POINTS) return;
  state.players[state.turn].progressCards.filter(c => c.kind === 'achievement').forEach(c => { c.revealed = true; });
  state.phase = 'over'; state.winner = state.turn; state.offers = [];
  log(state, `${state.players[state.turn].name} wins with ${points(state, state.turn)} Points!`);
}
export function supplyRate(state: Pick<GameState, 'posts' | 'corners'>, player: number, resource: Resource): number {
  let rate = 4;
  for (const post of state.posts) if (post.corners.some(c => state.corners[c].owner === player)) {
    if (post.resource === resource) rate = 2;
    else if (post.resource === null) rate = Math.min(rate, 3);
  }
  return rate;
}
export function raidVictims(state: { corners: Corner[]; players: readonly unknown[] }, tile: number, player: number): number[] {
  return state.players.map((_, i) => i).filter(p => p !== player && state.corners.some(c => c.owner === p && c.tiles.includes(tile)));
}
function settleFreePaths(state: GameState): void {
  if (!hasPiece(state, state.turn, 'path') || !state.links.some((_, i) => canBuildLink(state, i, state.turn))) state.freePaths = 0;
}
/** Whether the offer is open to the player: trades must involve the player whose turn it is. */
export function offerOpenTo(state: Pick<GameState, 'turn'>, offer: Offer, player: number): boolean {
  return player !== offer.from && (offer.from === state.turn || player === state.turn);
}
const BUILD_COST: Record<Build['kind'], Partial<Hand>> = { path: PATH_COST, outpost: OUTPOST_COST, town: TOWN_COST };
/** Pieces the active player may try to pick up, as the corner or edge to choose on the board. */
export function pickable(state: Pick<GameState, 'phase' | 'setupCorner' | 'setupLink' | 'builds'>, kind: 'corner' | 'link', index: number): boolean {
  if (state.phase === 'setup') return index === (kind === 'corner' ? state.setupCorner : state.setupLink ?? null);
  return state.phase === 'play' && findBuild(state.builds ?? [], kind, index) >= 0;
}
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
function recordBuild(state: GameState, kind: Build['kind'], index: number, paid: boolean): void {
  if (!state.builds?.length) {
    state.builds = [];
    state.beforeBuilds = { pathwayHolder: state.pathwayHolder, freePaths: state.freePaths };
  }
  state.builds.push({ kind, index, paid });
}
/** From here on the pieces built so far stay where they are. */
function settleBuilds(state: GameState): void {
  state.builds = []; state.beforeBuilds = null;
}
/**
 * Picks up one piece built this turn. Every piece in `builds` comes off and is
 * paid back, then the others go back in the order they were built, so costs,
 * free Paths and Longest Pathway end up as if the piece had never been
 * placed. Refused if one of the others could not have been built without it.
 */
function pickUpBuild(state: GameState, player: number, at: number): void {
  const builds = state.builds!, before = state.beforeBuilds!, me = state.players[player];
  for (const build of [...builds].reverse()) {
    takePiece(state, build);
    if (build.paid) move(state.supply, me.hand, BUILD_COST[build.kind]);
  }
  state.pathwayHolder = before.pathwayHolder; state.freePaths = before.freePaths;
  settleBuilds(state);
  for (const { kind, index } of builds.filter((_, i) => i !== at)) {
    const paid = kind !== 'path' || !state.freePaths;
    recordBuild(state, kind, index, paid);
    if (!putPiece(state, player, { kind, index })) fail('Another piece you placed this turn depends on this one. Pick that one up first.');
    if (paid) move(me.hand, state.supply, BUILD_COST[kind]);
    else state.freePaths--;
    if (kind === 'path') settleFreePaths(state);
    if (kind !== 'town') updateBonuses(state);
  }
  updateBonuses(state);
}
/** Whether a piece can be picked up now, for the board and its controls. */
export function canPickUp(state: Pick<GameState, 'phase' | 'setupCorner' | 'setupLink' | 'builds' | 'corners' | 'links'>, player: number, kind: 'corner' | 'link', index: number): boolean {
  if (!pickable(state, kind, index)) return false;
  if (state.phase === 'setup') return true;
  const builds = state.builds!;
  const graph: Graph = { corners: state.corners.map(c => ({ ...c })), links: state.links.map(l => ({ ...l })) };
  for (const build of [...builds].reverse()) takePiece(graph, build);
  const at = findBuild(builds, kind, index);
  return builds.every((build, i) => i === at || putPiece(graph, player, build));
}
/** What the board's setup yields for an Outpost here: one card for each producing tile beside it. */
function setupYield(state: GameState, corner: number): Resource[] {
  return state.corners[corner].tiles.flatMap(t => YIELD[state.tiles[t].terrain] ?? []);
}
/**
 * Actions that leave what was built this turn free to be picked up. Offers and
 * answers move no cards; a trade that does settles the pieces itself.
 */
const KEEPS_BUILDS: Action['action'][] = ['link', 'build', 'upgrade', 'pickup', 'offer', 'cancelOffer', 'accept', 'reject', 'trade'];
/** Whether an open offer still waits for the player to accept or reject it. */
export function awaitsAnswer(state: Pick<GameState, 'turn'>, offer: Offer, player: number): boolean {
  return offerOpenTo(state, offer, player) && !offer.accepted?.includes(player) && !offer.rejected?.includes(player);
}
/** Withdraws an offer nobody can accept any more. The answers go with it, so its maker is told in the log why. */
function withdrawUnaccepted(state: GameState, offer: Offer, why: string): void {
  state.offers = state.offers.filter(o => o !== offer);
  log(state, `Your offer of ${describeBundle(offer.give)} for ${describeBundle(offer.want)} ${why}.`, offer.from);
}
/** Moves the cards of a trade. What was built this turn can't be picked up after it. */
function completeTrade(state: GameState, offer: Offer, other: number): void {
  const from = state.players[offer.from].hand, to = state.players[other].hand;
  if (!hasResources(from, offer.give) || !hasResources(to, offer.want)) fail('Both players must still have the offered resources.');
  move(from, to, offer.give); move(to, from, offer.want);
  const record = state.recentOffers?.find(o => o.id === offer.id);
  if (record) record.traded = true;
  state.offers = []; settleBuilds(state);
  const [active, partner] = offer.from === state.turn ? [offer.from, other] : [other, offer.from];
  const [gave, got] = offer.from === state.turn ? [offer.give, offer.want] : [offer.want, offer.give];
  log(state, `${state.players[active].name} traded ${describeBundle(gave)} to ${state.players[partner].name} for ${describeBundle(got)}.`);
}
/** Closes answers on offers that have run out of time: those nobody accepted are withdrawn. Returns whether any were due. */
export function expireOffers(state: GameState, now: number): boolean {
  const due = state.offers.filter(o => o.expiresAt !== undefined && o.expiresAt <= now);
  for (const offer of due) {
    if (!offer.accepted?.length) { withdrawUnaccepted(state, offer, 'ran out of time'); continue; }
    const late = state.players.map((_, i) => i).filter(i => awaitsAnswer(state, offer, i));
    if (late.length) offer.rejected = [...offer.rejected ?? [], ...late];
    delete offer.expiresAt;
  }
  return due.length > 0;
}
/** When the next offer runs out of time, or null if none will. */
export function nextOfferExpiry(state: GameState): number | null {
  const times = state.offers.flatMap(o => o.expiresAt ?? []);
  return times.length ? Math.min(...times) : null;
}
/**
 * Applies a player's action and counts it as a move. Throws, counting nothing,
 * if the action isn't allowed. `now` is epoch milliseconds, used to time trade offers.
 */
export function applyAction(state: GameState, player: number, action: Action, rng: Rng, now = Date.now()): void {
  act(state, player, action, rng, now);
  if (!KEEPS_BUILDS.includes(action.action)) settleBuilds(state);
  state.moves = (state.moves ?? 0) + 1;
  if (action.action === 'end' && state.phase === 'play') state.turnStartMoves = state.moves;
}
function rollDice(rng: Rng): [number, number] {
  return [1 + Math.floor(rng() * 6), 1 + Math.floor(rng() * 6)];
}

function startGame(state: GameState, rng: Rng): void {
  if (state.phase !== 'lobby') fail('This game has already started.');
  if (state.players.length < MIN_PLAYERS) fail(`You need at least ${MIN_PLAYERS} players.`);
  const numbers = state.numbers ?? 'standard';
  Object.assign(state, generateBoard(rng, numbers));
  state.deck = shuffle<CardKind>([
    ...Array(14).fill('cavalry'), 'seizure', 'seizure', 'freePaths', 'freePaths',
    'discovery', 'discovery', ...Array(5).fill('achievement'),
  ], rng);
  const totals = state.players.map(player => {
    const dice = rollDice(rng);
    log(state, `${player.name} rolls ${dice[0]} + ${dice[1]} for first player.`);
    return dice[0] + dice[1];
  });
  const highest = Math.max(...totals);
  const tied = totals.map((total, i) => total === highest ? i : -1).filter(i => i >= 0);
  state.firstPlayer = tied[Math.floor(rng() * tied.length)];
  if (tied.length > 1) log(state, 'Highest-roll tie broken by a random draw.');
  state.turn = state.firstPlayer;
  state.raider = state.tiles.findIndex(tile => tile.terrain === 'barrenLand');
  state.discards = state.players.map(() => 0);
  state.phase = 'setup';
  if (numbers === 'random') log(state, 'The production numbers are laid out at random, with no 6 or 8 beside another.');
  log(state, `${state.players[state.firstPlayer].name} goes first. Place an Outpost and adjacent Path in each setup round.`);
}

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
    const receivers = gains.map((gain, player) => gain[resource] ? player : -1).filter(player => player >= 0);
    const demand = gains.reduce((sum, gain) => sum + gain[resource], 0);
    const left = state.supply[resource];
    if (demand > left && (receivers.length > 1 || !left)) {
      // Public: the board and the supply already show both numbers.
      log(state, `${resource[0].toUpperCase()}${resource.slice(1)} ran short: ${demand} owed, ${left} in the supply, so nobody got any.`);
      continue;
    }
    for (const player of receivers) {
      received[player][resource] = Math.min(gains[player][resource], state.supply[resource]);
      move(state.supply, state.players[player].hand, { [resource]: received[player][resource] });
    }
  }
  received.forEach((resources, player) => {
    if (handSize(resources)) log(state, `${state.players[player].name} received ${describeBundle(resources)}.`, player);
  });
}

function playProgressCard(state: GameState, player: number, action: Extract<Action, { action: 'playCard' }>): void {
  const me = state.players[player];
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
      if (handSize(bundle) !== 2 || !hasResources(state.supply, bundle)) fail('Choose two available resource cards from the shared supply.');
      move(state.supply, me.hand, bundle);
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

/** Mutates a working copy; callers discard that copy on a rule violation. */
function act(state: GameState, player: number, action: Action, rng: Rng, now: number): void {
  const indexed = action.action === 'place' || action.action === 'build' || action.action === 'upgrade' ? action.corner : action.action === 'link' ? action.link : action.action === 'pickup' ? ('link' in action ? action.link : action.corner) : action.action === 'raider' ? action.tile : action.action === 'playCard' ? action.card : null;
  if (indexed !== null && (!Number.isInteger(indexed) || indexed < 0)) fail('Choose a valid board position or card.');
  const me = state.players[player];
  if (!me) fail('You are not in this game.');
  if (state.phase === 'over') fail('The game is over.');
  const needTurn = () => {
    if (activePlayer(state) !== player) fail("It isn't your turn.");
  };
  const clear = () => {
    const problem = pendingActionProblem(state);
    if (problem) fail(problem);
  };
  const actionPhase = () => {
    const problem = actionPhaseProblem(state);
    if (problem) fail(problem);
  };
  const pay = (cost: Partial<Hand>) => {
    if (!hasResources(me.hand, cost)) fail(`This costs ${describeBundle(cost)}.`);
    move(me.hand, state.supply, cost);
  };
  switch (action.action) {
    case 'color': {
      if (state.phase !== 'lobby') fail('Choose colors before starting.');
      if (!Number.isInteger(action.color) || action.color < 0 || action.color >= COLOR_COUNT) fail('Choose one of the four colors.');
      const holder = state.players.find(p => p !== me && p.colorChosen && p.color === action.color);
      if (holder) fail(`${holder.name} already chose that color.`);
      me.color = action.color; me.colorChosen = true; settleLobbyColors(state); break;
    }
    case 'numbers':
      if (state.phase !== 'lobby') fail('The numbers are laid out when the game starts.');
      if (!NUMBER_LAYOUTS.includes(action.numbers)) fail('Choose standard or random numbers.');
      state.numbers = action.numbers; break;
    case 'start':
      startGame(state, rng);
      break;
    case 'addBot': {
      const problem = botProblem(state);
      if (problem) fail(problem);
      log(state, `${me.name} added ${state.players[addBot(state)].name}.`); break;
    }
    case 'removeBot': {
      // The seats after it move up one: the server tells their connections.
      if (state.phase !== 'lobby') fail('Bots can only be removed before the game starts.');
      const bot = Number.isInteger(action.player) ? state.players[action.player] : undefined;
      if (!bot?.bot) fail('Choose a bot to remove.');
      state.players.splice(action.player, 1);
      log(state, `${me.name} removed ${bot.name}.`); break;
    }
    case 'place': {
      if (state.phase !== 'setup') fail('Setup is finished.'); needTurn();
      if (typeof state.setupLink === 'number') fail('End your turn, or pick a piece up to place it elsewhere.');
      if (state.setupCorner !== null) fail('Place the adjacent starting Path first.');
      if (!cornerOpen(state, action.corner)) fail('Outposts must be on empty intersections at least two edges from every structure.');
      state.corners[action.corner].owner = player; state.setupCorner = action.corner;
      // The supply holds 19 of each and setup pays out at most 12 cards, so it never runs short.
      if (state.setupStep >= state.players.length) for (const r of setupYield(state, action.corner)) move(state.supply, me.hand, { [r]: 1 });
      log(state, `${me.name} placed a starting Outpost.`); break;
    }
    case 'link': {
      needTurn();
      const l = state.links[action.link];
      if (!l || l.owner !== null) fail('Pick an empty edge.');
      if (state.phase === 'setup') {
        if (typeof state.setupLink === 'number') fail('End your turn, or pick a piece up to place it elsewhere.');
        if (state.setupCorner === null || l.a !== state.setupCorner && l.b !== state.setupCorner) fail('Place a Path adjacent to your new Outpost.');
        l.owner = player; state.setupLink = action.link;
      } else {
        if (state.phase !== 'play') fail('The game is not in progress.');
        if (!state.freePaths) actionPhase();
        if (!canBuildLink(state, action.link, player)) fail('Paths must connect to your network without crossing an opponent’s structure.');
        if (!hasPiece(state, player, 'path')) fail('You have no Path pieces left.');
        recordBuild(state, 'path', action.link, !state.freePaths);
        if (state.freePaths) state.freePaths--; else pay(PATH_COST);
        l.owner = player; settleFreePaths(state);
      }
      log(state, `${me.name} built a Path.`); updateBonuses(state); break;
    }
    case 'roll': {
      needTurn(); if (state.phase !== 'play') fail('The game is not in progress.'); clear();
      if (state.rolled) fail('You have already rolled.');
      state.rolled = rollDice(rng); const total = state.rolled[0] + state.rolled[1];
      log(state, `${me.name} rolled ${state.rolled[0]} + ${state.rolled[1]} = ${total}.`);
      if (total === 7) { state.discards = state.players.map(p => handSize(p.hand) > HAND_LIMIT ? Math.floor(handSize(p.hand) / 2) : 0); state.mustRaid = true; break; }
      distributeProduction(state, total);
      break;
    }
    case 'discard': {
      if (state.phase !== 'play' || !state.discards[player]) fail('You do not need to discard.');
      const bundle = parseBundle(action.resources);
      if (handSize(bundle) !== state.discards[player] || !hasResources(me.hand, bundle)) fail(`Choose exactly ${state.discards[player]} resource cards from your hand.`);
      move(me.hand, state.supply, bundle); state.discards[player] = 0; log(state, `${me.name} discarded ${handSize(bundle)} resources.`); break;
    }
    case 'raider': {
      needTurn(); if (!state.mustRaid || state.discards.some(Boolean)) fail('Finish all required discards before moving the Raider.');
      if (!state.tiles[action.tile] || action.tile === state.raider) fail('Move the Raider to a different land tile.');
      const victims = raidVictims(state, action.tile, player);
      const victim = action.victim ?? (victims.length === 1 ? victims[0] : undefined);
      if (victims.length && (victim === undefined || !victims.includes(victim))) fail('Choose a player with a structure bordering that tile.');
      if (!victims.length && victim !== undefined) fail('There is no eligible player on that tile.');
      if (victim !== undefined) {
        const hand = state.players[victim].hand; let pick = Math.floor(rng() * handSize(hand));
        // The log is public: only the thief and the victim learn what was taken, from their hands.
        for (const r of RESOURCES) { if (pick < hand[r]) { move(hand, me.hand, { [r]: 1 }); log(state, `${me.name} stole a resource from ${state.players[victim].name}.`); break; } pick -= hand[r]; }
      }
      state.raider = action.tile; state.mustRaid = false; log(state, `${me.name} moved the Raider.`); break;
    }
    case 'build': {
      needTurn(); actionPhase();
      if (!canBuildOutpost(state, action.corner, player)) fail('An Outpost needs your Path and must be at least two edges from every structure.');
      if (!hasPiece(state, player, 'outpost')) fail('You have no Outpost pieces left. Upgrade one to a Town first.');
      pay(OUTPOST_COST); recordBuild(state, 'outpost', action.corner, true); state.corners[action.corner].owner = player; updateBonuses(state); log(state, `${me.name} built an Outpost.`); break;
    }
    case 'upgrade': {
      needTurn(); actionPhase(); const c = state.corners[action.corner];
      if (!c || c.owner !== player || c.town) fail('Choose one of your Outposts to upgrade.');
      if (!hasPiece(state, player, 'town')) fail('You have no Town pieces left.');
      pay(TOWN_COST); recordBuild(state, 'town', action.corner, true); c.town = true; log(state, `${me.name} upgraded an Outpost to a Town.`); break;
    }
    case 'buyProgress': {
      needTurn(); actionPhase(); if (!state.deck.length) fail('The Progress Card deck is empty.'); pay(PROGRESS_COST);
      me.progressCards.push({ kind: state.deck.pop()!, bought: state.turnNumber, revealed: false }); log(state, `${me.name} took a Progress Card.`); break;
    }
    case 'playCard': {
      needTurn(); if (state.phase !== 'play') fail('The game is not in progress.'); clear();
      playProgressCard(state, player, action);
      break;
    }
    case 'reveal': needTurn(); if (state.phase !== 'play' || points(state, player, true) < WIN_POINTS) fail('Achievement Cards may only be revealed to win on your turn.'); break;
    case 'supply': {
      needTurn(); actionPhase(); const { give, get } = action;
      if (!RESOURCES.includes(give) || !RESOURCES.includes(get) || give === get) fail('Choose two different resource types.');
      const rate = supplyRate(state, player, give);
      if (me.hand[give] < rate || !state.supply[get]) fail(`You need ${rate} ${give} and the supply must have ${get}.`);
      move(me.hand, state.supply, { [give]: rate }); move(state.supply, me.hand, { [get]: 1 }); break;
    }
    case 'offer': {
      actionPhase(); const give = parseBundle(action.give), want = parseBundle(action.want);
      if (!handSize(give) || !handSize(want) || RESOURCES.some(r => give[r] && want[r])) fail('Trades need different resources on both sides; gifts and matching-resource trades are not allowed.');
      if (!hasResources(me.hand, give)) fail("You don't have what you're offering.");
      state.offers = state.offers.filter(o => o.from !== player);
      const offer: Offer = { id: state.nextOfferId++, from: player, give, want, expiresAt: now + OFFER_TTL_MS };
      state.offers.push(offer);
      const to = state.players.map((_, i) => i).filter(i => offerOpenTo(state, offer, i));
      const round = state.turnNumber - state.players.length;
      state.recentOffers = [...(state.recentOffers ?? []).filter(o => o.turn > round), { id: offer.id, turn: state.turnNumber, from: player, to, give, want }];
      break;
    }
    case 'cancelOffer': {
      actionPhase(); const offer = state.offers.find(o => o.from === player);
      state.offers = state.offers.filter(o => o.from !== player);
      if (offer?.accepted) log(state, `${me.name} withdrew their offer of ${describeBundle(offer.give)} for ${describeBundle(offer.want)} without trading.`);
      break;
    }
    case 'accept': {
      actionPhase(); const offer = state.offers.find(o => o.id === action.offer);
      if (!offer || offer.from === player) fail('Choose another player’s current offer.');
      if (!offerOpenTo(state, offer, player)) fail('Trades must involve the player whose turn it is.');
      if (offer.rejected?.includes(player)) fail('You already rejected this offer, or ran out of time.');
      if (offer.from !== state.turn) { completeTrade(state, offer, player); break; }
      // The active player's offer: this is an answer, and they choose whom to trade with.
      if (offer.accepted?.includes(player)) fail('You already accepted this offer.');
      if (!hasResources(me.hand, offer.want)) fail('You don’t have the resources this offer asks for.');
      offer.accepted = [...offer.accepted ?? [], player];
      if (!state.players.some((_, i) => awaitsAnswer(state, offer, i))) delete offer.expiresAt;
      break;
    }
    case 'reject': {
      actionPhase(); const offer = state.offers.find(o => o.id === action.offer);
      if (!offer || offer.from === player) fail('Choose another player’s current offer.');
      if (!offerOpenTo(state, offer, player)) fail('Trades must involve the player whose turn it is.');
      if (offer.rejected?.includes(player)) fail('You already rejected this offer, or ran out of time.');
      const rejected = offer.rejected = [...offer.rejected ?? [], player];
      // Someone who accepted may change their mind until the trade is made.
      if (offer.accepted) {
        offer.accepted = offer.accepted.filter(i => i !== player);
        if (!offer.accepted.length) delete offer.accepted;
      }
      if (state.players.some((_, i) => awaitsAnswer(state, offer, i))) break;
      delete offer.expiresAt;
      if (!offer.accepted) withdrawUnaccepted(state, offer, `was rejected by ${rejected.map(i => state.players[i].name).join(', ')}`);
      break;
    }
    case 'trade': {
      needTurn(); actionPhase();
      const offer = state.offers.find(o => o.id === action.offer && o.from === player);
      if (!offer) fail('Choose your own current offer.');
      if (!offer.accepted?.includes(action.player)) fail('Choose a player who has accepted your offer.');
      completeTrade(state, offer, action.player);
      break;
    }
    case 'pickup': {
      needTurn();
      const kind = 'link' in action ? 'link' : 'corner', index = indexed!;
      if (!pickable(state, kind, index)) fail('You can only pick up a piece you placed this turn, before rolling, trading, or using a Progress Card.');
      if (state.phase === 'setup') {
        if (typeof state.setupLink === 'number') state.links[state.setupLink].owner = null;
        state.setupLink = null;
        if (kind === 'corner') {
          if (state.setupStep >= state.players.length) for (const r of setupYield(state, index)) move(me.hand, state.supply, { [r]: 1 });
          state.corners[index].owner = null; state.setupCorner = null;
        }
        updateBonuses(state);
        log(state, `${me.name} picked up their starting ${kind === 'corner' ? 'Outpost' : 'Path'}.`);
      } else {
        const at = findBuild(state.builds!, kind, index), piece = state.builds![at].kind;
        pickUpBuild(state, player, at);
        log(state, piece === 'town' ? `${me.name} turned a Town back into an Outpost.` : `${me.name} picked up ${piece === 'outpost' ? 'an Outpost' : 'a Path'}.`);
      }
      break;
    }
    case 'end': {
      needTurn();
      if (state.phase === 'setup') {
        if (typeof state.setupLink !== 'number') fail('Place your Outpost and its Path before ending your turn.');
        state.setupCorner = null; state.setupLink = null; state.setupStep++;
        if (state.setupStep === state.players.length * 2) { state.phase = 'play'; state.turnNumber = 1; }
        break;
      }
      actionPhase(); checkWin(state); if (state.winner !== null) return;
      state.offers = []; state.rolled = null; state.turn = (state.turn + 1) % state.players.length; state.turnNumber++; state.actionPlayed = false;
      log(state, `${state.players[state.turn].name}'s turn.`); break;
    }
    default: fail('Unknown action.');
  }
  checkWin(state);
}
/** `rejoin` is the code in the link that brings an away player back from any browser; null while they're here. */
/** `bot` is a seat the server plays: it is never connected and has no rejoin code. */
export interface PlayerView { color: number; colorChosen: boolean; name: string; connected: boolean; bot: boolean; rejoin: string | null; cards: number; points: number; pathway: number; cavalry: number; progressCount: number; played: CardKind[] }
export interface GameView extends Omit<GameState, 'players' | 'deck' | 'logRecipients'> {
  players: PlayerView[]; deckCount: number; you: number; hand: Hand; progressCards: ProgressCard[]; active: number | null;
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
  return { ...rest, deckCount: deck.length, players: players.map((p, i) => ({ color: p.color, colorChosen: p.colorChosen, name: p.name, connected: p.conn !== null, bot: !!p.bot,
    rejoin: p.conn === null ? p.rejoin ?? null : null,
    cards: handSize(p.hand), points: points(state, i), pathway: pathways?.[i] ?? longestPathway(state, i), cavalry: p.cavalry,
    progressCount: p.progressCards.filter(c => !c.revealed).length, played: p.progressCards.filter(c => c.revealed).map(c => c.kind) })),
    active: activePlayer(state) };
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
