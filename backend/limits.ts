// Every limit the server keeps on connections, the waiting line, requests and
// memory, in one place. Game rules (players, pieces, how long games are kept)
// are in shared/game.ts, because the client needs them too; how often the
// browser checks its place in line is in shared/admission.ts for the same
// reason.
//
// One number sizes the rest: how many WebSockets may be open at once. The
// levels at which new games and new seats pause and the number of board
// layouts kept all follow from it (limitsFor), unless they are set themselves.
//
// Every limit here can be set from the environment, and each default is what
// a server gets when nothing is set. Whoever runs the server says what its
// machine can hold: nothing here measures the machine.
//
// Environment:
//   MAX_CONNECTIONS     open WebSockets allowed at once (default 3600)
//   CREATE_LIMIT        open WebSockets at which new games are paused
//                       (default 7/9 of MAX_CONNECTIONS: 2800)
//   CREATE_RESUME       new games start again below this many
//                       (default 1/36 of MAX_CONNECTIONS below CREATE_LIMIT: 2700)
//   JOIN_LIMIT          open WebSockets at which taking a new seat is paused
//                       (default 11/12 of MAX_CONNECTIONS: 3300)
//   JOIN_RESUME         new seats are allowed again below this many
//                       (default 1/36 of MAX_CONNECTIONS below JOIN_LIMIT: 3200)
//   MAX_CACHED_LAYOUTS  started games kept in memory
//                       (default one for every two of MAX_CONNECTIONS, at least 2000)
//   JOIN_TIMEOUT_MS     how long a socket has to create or join a game (default 30000)
//   TURN_AWAY_TIMEOUT_MS  how long a turned-away client has to close (default 5000)
//   MAX_UNADMITTED_PER_ADDRESS   WebSockets being turned away for want of a ticket, from one
//                                client address at once (default 10)
//   MAX_UNADMITTED      and from every address together (default 200)
//   MAX_MESSAGE_BYTES   the biggest message a client may send (default 16384)
//   MAX_BUFFERED_BYTES  unsent bytes a socket may hold before it is dropped (default 65536)
//   LISTEN_BACKLOG      connections the kernel holds until the server accepts them (default 4096)
//   MAX_CONNECTIONS_PER_ADDRESS  open WebSockets allowed from one client address (default 50)
//   MAX_TICKETS_PER_ADDRESS      places in the waiting line allowed from one client address (default 20)
//   MAX_RATE_LIMITED_ADDRESSES   client addresses each rate limit remembers (default 10000)
//   QUEUE_REQUESTS_PER_SECOND    requests to the line, and questions about a game, from one address
//                                (default half of MAX_TICKETS_PER_ADDRESS: 10)
//   QUEUE_REQUEST_BURST          and how many at once (default 5 times MAX_TICKETS_PER_ADDRESS: 100)
//   TICKETS_PER_MINUTE           tickets one address may take (default MAX_TICKETS_PER_ADDRESS: 20)
//   TICKET_BURST                 and how many at once (default MAX_CONNECTIONS_PER_ADDRESS: 50)
//   MESSAGES_PER_SECOND          messages a socket may send (default 10)
//   MESSAGE_BURST                and how many at once (default 40)
//   CREATES_PER_MINUTE           new games one client address may start (default 10)
//   CREATE_BURST_PER_ADDRESS     and how many at once (default 30)
//   CREATES_PER_DAY              and how many over a day (default 200)
//   LINE_MAX_LENGTH     tickets allowed in line at once (default 10000)
//   RESERVATION_MS      how long a ticket has to connect once it is in (default 20000)
//   STALE_TICKET_MS     how long a waiting ticket lasts with nobody asking about it (default 180000)
//   MAX_REQUEST_BODY_BYTES    the biggest request body taken (default 1024)
//   DATABASE_BUSY_TIMEOUT_MS  how long a database write waits for another (default 5000)
//   MIN_FREE_DISK_MB    new games are paused with less than this left on the database's disk (default 500)

/** Reads a positive whole number from the environment, or returns `fallback` if unset. */
export function envLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number, not "${raw}".`);
  return value;
}

// ------------------------------------------- limits from the socket limit ---

/**
 * Open WebSockets allowed at once when nothing says otherwise: 700 games of
 * 4 players, plus room for invitees and players returning to their seats.
 */
export const DEFAULT_MAX_CONNECTIONS = 3600;

export interface DerivedLimits {
  /** Open WebSockets at which taking a new seat is paused, and below which it resumes. */
  joinLimit: number;
  joinResume: number;
  /** Open WebSockets at which new games are paused, and below which they resume. */
  createLimit: number;
  createResume: number;
  /** Started games kept in memory, each with its board layout. */
  cachedLayouts: number;
}

/** Pause levels are whole hundreds from 1,000 sockets up, and whole numbers below that. */
const levelStep = (maxConnections: number) => (maxConnections >= 1000 ? 100 : 1);

/** Rounds a level down to the socket limit's step. */
function roundDown(maxConnections: number): (value: number) => number {
  const step = levelStep(maxConnections);
  return value => Math.floor(value / step) * step;
}

/**
 * The level below which a gate that pauses at `pauseAt` opens again: 1/36 of
 * the socket limit lower, and at least one step.
 */
function resumeBelow(pauseAt: number, maxConnections: number): number {
  const gap = Math.max(levelStep(maxConnections), roundDown(maxConnections)(maxConnections / 36));
  return Math.max(1, pauseAt - gap);
}

/**
 * Every limit that follows from the number of WebSockets allowed, in these
 * proportions:
 *
 *   new seats pause at   11/12 of it   (3,300 of 3,600)
 *   new games pause at   7/9 of it     (2,800)
 *   each resumes         1/36 of it lower (100)
 *   board layouts kept   one for every two sockets, at least 2,000
 *
 * From 1,000 sockets up, the pause levels are rounded down to a hundred.
 * Below 3 sockets there is no room for the levels: set them by hand.
 */
export function limitsFor(maxConnections: number): DerivedLimits {
  const down = roundDown(maxConnections);
  const joinLimit = Math.max(1, down((maxConnections * 11) / 12));
  const createLimit = Math.max(1, down((maxConnections * 7) / 9));
  return {
    joinLimit,
    joinResume: resumeBelow(joinLimit, maxConnections),
    createLimit,
    createResume: resumeBelow(createLimit, maxConnections),
    cachedLayouts: Math.max(2000, Math.ceil(maxConnections / 2)),
  };
}

// ----------------------------------------------------------- connections ---

/** Client messages are tiny; anything bigger is not from our client. */
export const MAX_MESSAGE_BYTES = envLimit('MAX_MESSAGE_BYTES', 16 * 1024);
/**
 * A client this far behind on reading its socket is dropped. A full view is
 * about 13 KB and an update far less, so a client that reads at all stays well
 * under this. The limit is per socket and the memory it pins is not: at the
 * old 4 MB, 2,000 stalled clients could hold 8 GB, far more than a small server
 * has. At 64 KB they hold about 128 MB (one message more each, at most).
 */
export const MAX_BUFFERED_BYTES = envLimit('MAX_BUFFERED_BYTES', 64 * 1024);
/**
 * Connections the kernel holds for the server until the server accepts them.
 * Node's own default is 511. When a process restarts, every one of its
 * players comes back within seconds. With thousands of them a queue of 511
 * stays full, and the kernel drops what does not fit: each connection it
 * drops is tried again a second later.
 *
 * The kernel allows no more than `net.core.somaxconn`, often 4,096, and
 * quietly uses that when this is higher.
 */
export const LISTEN_BACKLOG = envLimit('LISTEN_BACKLOG', 4096);
/**
 * Open WebSockets allowed at once. Each one costs a file descriptor here and
 * another in the proxy.
 */
export const MAX_CONNECTIONS = envLimit('MAX_CONNECTIONS', DEFAULT_MAX_CONNECTIONS);
const derived = limitsFor(MAX_CONNECTIONS);
/**
 * The connections above CREATE_LIMIT are a reserve for games already under
 * way, in two tiers:
 *
 *   below CREATE_LIMIT      anything goes
 *   up to JOIN_LIMIT        no new games; invite links can still fill lobbies
 *   up to MAX_CONNECTIONS   only players returning to a seat they hold
 *
 * so a burst of invitees can't use up the room a player needs to get back
 * into a game in progress after their connection drops. The gap from
 * CREATE_LIMIT to JOIN_LIMIT holds the three invitees each game let in from
 * the line brings; the twelfth above JOIN_LIMIT (300 of 3,600) is for
 * returning players. Each pause level follows MAX_CONNECTIONS unless it is
 * set itself, and each resume level follows its pause level.
 */
export const CREATE_LIMIT = envLimit('CREATE_LIMIT', derived.createLimit);
export const CREATE_RESUME = envLimit('CREATE_RESUME', resumeBelow(CREATE_LIMIT, MAX_CONNECTIONS));
export const JOIN_LIMIT = envLimit('JOIN_LIMIT', derived.joinLimit);
export const JOIN_RESUME = envLimit('JOIN_RESUME', resumeBelow(JOIN_LIMIT, MAX_CONNECTIONS));
if (!(CREATE_LIMIT <= JOIN_LIMIT && JOIN_LIMIT <= MAX_CONNECTIONS)) {
  throw new Error(
    `Limits must satisfy CREATE_LIMIT (${CREATE_LIMIT}) <= JOIN_LIMIT (${JOIN_LIMIT}) ` +
      `<= MAX_CONNECTIONS (${MAX_CONNECTIONS}).`,
  );
}
/** A socket that hasn't created or joined a game by now is closed. */
export const JOIN_TIMEOUT_MS = envLimit('JOIN_TIMEOUT_MS', 30_000);
/** A turned-away client that doesn't finish the closing handshake is cut off after this. */
export const TURN_AWAY_TIMEOUT_MS = envLimit('TURN_AWAY_TIMEOUT_MS', 5000);
/**
 * WebSockets that may be open at once without having been let in: from one
 * address (an IPv6 /48), and from every address together. A handshake with
 * no ticket, or with one the line hasn't let in, is accepted only so that
 * the browser can be told why it is closed (TRY_AGAIN_LATER). Such a socket
 * is none of the connections the other limits count, and a client that never
 * answers the close keeps it for TURN_AWAY_TIMEOUT_MS, so without these one
 * address could hold thousands open for as long as it kept asking.
 *
 * Past either number the handshake is refused with a plain HTTP status,
 * before there is a WebSocket. Our page takes that as it takes the close
 * code: it asks the line for a new ticket and tries again.
 *
 * Our page comes without a good ticket only when its ticket lapsed, or the
 * server restarted, between being let in and connecting, and its socket is
 * then gone as soon as the browser answers the close. So 10 from one address
 * is more than a classroom needs, and 200 in all, at some 10 to 20 KB and a
 * file descriptor each (and another in the proxy), cost a few megabytes.
 */
export const MAX_UNADMITTED_PER_ADDRESS = envLimit('MAX_UNADMITTED_PER_ADDRESS', 10);
export const MAX_UNADMITTED = envLimit('MAX_UNADMITTED', 200);

// ----------------------------------------------------------- per address ---

/**
 * Open WebSockets allowed from one address (an IPv6 /48), so one machine
 * can't take every slot. High enough for a classroom or a mobile carrier
 * putting many phones behind one address: about a dozen four-player games.
 */
export const MAX_CONNECTIONS_PER_ADDRESS = envLimit('MAX_CONNECTIONS_PER_ADDRESS', 50);
/**
 * Places in the waiting line allowed from one address. Being let in from the
 * line holds room for RESERVATION_MS with no connection behind it, so this is
 * well below MAX_CONNECTIONS_PER_ADDRESS: at 50, some 50 addresses could hold
 * every slot by asking for tickets alone. Enough for a classroom's worth of
 * people to wait at once; the rest are told to try again.
 */
export const MAX_TICKETS_PER_ADDRESS = envLimit('MAX_TICKETS_PER_ADDRESS', 20);
/**
 * Client addresses each per-address rate limit remembers. The least recently
 * used is forgotten and starts afresh, which takes far more addresses than one
 * network holds.
 */
export const MAX_RATE_LIMITED_ADDRESSES = envLimit('MAX_RATE_LIMITED_ADDRESSES', 10_000);

// ----------------------------------------------------------------- rates ---

/**
 * Requests to the line (/queue) one address may make, counted together with
 * the questions a game's link asks about its game (GET /status?game=). These
 * are plain HTTP, so the per-socket message limit doesn't cover them. They
 * scale with the per-address limits unless they are set themselves, so
 * raising those for a load test raises these too.
 *
 * Any request: an address's tickets each ask about their place every 12
 * seconds at the soonest, so a full share of 20 makes under 2 requests a
 * second, and a link to a game that has started asks about it every 6
 * seconds at the soonest. 10 a second with bursts of 100 leaves room for
 * everyone arriving at once and still stops a flood. It also keeps anyone
 * from testing made-up game IDs faster than that: an answer about a game
 * says whether it exists. A WebSocket that asks to join a game that doesn't
 * is closed, so testing them that way takes a ticket each.
 *
 * Taking a ticket: as many at once as the address may have connections, so
 * all of them can come back after a restart, then one every 3 seconds. A
 * ticket let in holds room for RESERVATION_MS, so without this an address
 * could take new ones as fast as the old lapsed and keep its whole share of
 * room held; with it, about a third. A failed seat check spends one too,
 * because it reads the game from the database.
 */
export const QUEUE_REQUESTS_PER_SECOND = envLimit('QUEUE_REQUESTS_PER_SECOND', MAX_TICKETS_PER_ADDRESS / 2);
export const QUEUE_REQUEST_BURST = envLimit('QUEUE_REQUEST_BURST', MAX_TICKETS_PER_ADDRESS * 5);
export const TICKETS_PER_MINUTE = envLimit('TICKETS_PER_MINUTE', MAX_TICKETS_PER_ADDRESS);
export const TICKET_BURST = envLimit('TICKET_BURST', MAX_CONNECTIONS_PER_ADDRESS);
/**
 * Messages a socket may send: a player sends one per click, so a steady 10 a
 * second with bursts of 40 is never reached by hand. One that goes faster is
 * closed; our client reconnects and takes its seat back like after any drop.
 */
export const MESSAGES_PER_SECOND = envLimit('MESSAGES_PER_SECOND', 10);
export const MESSAGE_BURST = envLimit('MESSAGE_BURST', 40);
/**
 * New games one address may start. Each is kept for two days (IDLE_TTL_SECONDS),
 * so without this one socket could fill the disk. A burst of 30 covers a
 * classroom starting at once; after that, one every 6 seconds.
 *
 * Kept up for two days, that alone would be some 29,000 games, about 280 MB,
 * so an address also gets only so many over a day: 200 to start with, and
 * one more every 7 minutes. That leaves it some 600 games stored, 6 MB.
 */
export const CREATES_PER_MINUTE = envLimit('CREATES_PER_MINUTE', 10);
export const CREATE_BURST_PER_ADDRESS = envLimit('CREATE_BURST_PER_ADDRESS', 30);
export const CREATES_PER_DAY = envLimit('CREATES_PER_DAY', 200);

// ------------------------------------------------------------------ line ---

/** Tickets allowed in line at once, all kinds together. */
export const LINE_MAX_LENGTH = envLimit('LINE_MAX_LENGTH', 10_000);
/** How long a ticket has to connect once it has been told it's in. */
export const RESERVATION_MS = envLimit('RESERVATION_MS', 20_000);
/**
 * A waiting ticket nobody has asked about for this long is dropped. Browsers
 * far from the front ask about every 60 seconds (up to 72 with jitter), and
 * slow timers in background tabs to once a minute, which can stretch a check
 * to two minutes: a ticket must survive that without being asked about. A
 * page that closes gives its ticket back, so this mostly matters for browsers
 * that vanish without a word.
 */
export const STALE_TICKET_MS = envLimit('STALE_TICKET_MS', 180_000);

// ------------------------------------------------------- HTTP and storage ---

/**
 * A request body (a return ticket's game, token or rejoin code) is far
 * smaller; a bigger one is refused.
 */
export const MAX_REQUEST_BODY_BYTES = envLimit('MAX_REQUEST_BODY_BYTES', 1024);
/**
 * Started games kept in memory: the parsed layout and the rest of the game
 * as last saved, as JSON (backend/sqlite-store.ts). About 18.5 KB each, 13 of
 * it the layout, so about 37 MB for the default 2,000. A game has 3 or 4
 * players, so one for every two sockets holds every game being played unless
 * many players are away from their games. With fewer, games are dropped and
 * read back over and over, and each save of one that was dropped writes its
 * whole row.
 */
export const MAX_CACHED_LAYOUTS = envLimit('MAX_CACHED_LAYOUTS', derived.cachedLayouts);
/** How long a database write waits for another to finish before it fails. */
export const DATABASE_BUSY_TIMEOUT_MS = envLimit('DATABASE_BUSY_TIMEOUT_MS', 5000);
/**
 * New games are paused while the database's disk has less than this left, in
 * MB (backend/disk.ts). What is left is for the games under way, which can't
 * save a move on a full disk.
 */
export const MIN_FREE_DISK_MB = envLimit('MIN_FREE_DISK_MB', 500);
