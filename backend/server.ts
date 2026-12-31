// The whole application in one Node process: serves the built client from
// web/dist, runs the game over a WebSocket at /ws, and keeps games in SQLite.
//
//   npm run build && npm start        then open http://localhost:8787
//
// "npm run build" also turns this file into dist/server.js, which is what
// "npm start" and production run. Node can run this file as it is ("npm run
// dev" does), but holds about 36 MB more for as long as it runs.
//
// Environment:
//   PORT           port to listen on (default 8787)
//   HOST           address to bind (default: all interfaces)
//   DATABASE_PATH  SQLite file (default data/tilemonger.db)
//   PROCESS        which of the machine's game processes this is, from 0
//                  (default 0). Process n listens on PORT + n and keeps its
//                  games in DATABASE_PATH with -n before the extension
//                  (backend/process.ts).
//   PROCESSES      how many game processes the machine runs (default: just
//                  this one and those numbered below it)
//   ACTIVE_PROCESSES  how many of them take new games (default: all). One
//                  numbered at or above it is emptying, and opens no lobby
//                  from Play again.
//   METRICS_NAMESPACE  report to CloudWatch under this namespace, once a
//                  minute (default: don't). Set on the live instance only.
//
//   DICE_SEED      for tests only: fixes the board and every roll, and is
//                  refused with NODE_ENV=production (backend/dice.ts)
//
// The limits on connections, the line and requests, and the environment
// variables that override them, are in limits.ts.

import { randomUUID } from 'node:crypto';
import { type IncomingMessage, createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { type WebSocket, WebSocketServer } from 'ws';
import { type LineKind, TOO_MANY_MESSAGES } from '../shared/admission.ts';
import {
  AddressCounts,
  AddressRateLimit,
  LoadGate,
  RateLimit,
  UnadmittedSockets,
  clientAddress,
  closeFirmly,
  requestUrl,
  requireSeat,
  sendOrDrop,
  upgradeHandler,
} from './connections.ts';
import { diceFor } from './dice.ts';
import { DiskGate, freeSpace } from './disk.ts';
import { createHttpHandler } from './http.ts';
import {
  CREATE_BURST_PER_ADDRESS,
  CREATE_LIMIT,
  CREATE_RESUME,
  CREATES_PER_DAY,
  CREATES_PER_MINUTE,
  JOIN_LIMIT,
  JOIN_RESUME,
  JOIN_TIMEOUT_MS,
  LISTEN_BACKLOG,
  MAX_BUFFERED_BYTES,
  MAX_CACHED_LAYOUTS,
  MAX_CONNECTIONS,
  MAX_CONNECTIONS_PER_ADDRESS,
  MAX_MESSAGE_BYTES,
  MAX_TICKETS_PER_ADDRESS,
  MAX_UNADMITTED,
  MAX_UNADMITTED_PER_ADDRESS,
  MESSAGE_BURST,
  MESSAGES_PER_SECOND,
  MIN_FREE_DISK_MB,
  QUEUE_REQUEST_BURST,
  QUEUE_REQUESTS_PER_SECOND,
  TICKET_BURST,
  TICKETS_PER_MINUTE,
} from './limits.ts';
import { forProcess, reportEvery } from './metrics.ts';
import { databasePathFor, elsewhere, markOf, portFor, readProcesses } from './process.ts';
import { AdmissionQueue } from './queue.ts';
import { GameService } from './service.ts';
import { SqliteStore } from './sqlite-store.ts';
import { loadSite, siteRelease } from './static-site.ts';

const processes = readProcesses(process.env);
const PORT = portFor(Number(process.env.PORT ?? 8787), processes);
const HOST = process.env.HOST || undefined;
const ROOT = join(import.meta.dirname, '..');
const DATABASE_PATH = databasePathFor(process.env.DATABASE_PATH ?? join(ROOT, 'data', 'tilemonger.db'), processes);
const SITE = join(ROOT, 'web', 'dist');
// Before anything is opened: a production server stops here if its dice are fixed.
const dice = diceFor(process.env);

const HEARTBEAT_MS = 30_000;
/** Connections are pinged in this many groups, spread evenly over HEARTBEAT_MS. */
const HEARTBEAT_GROUPS = 30;
const SWEEP_MS = 60_000;
/** How often the server tells CloudWatch how full it is (backend/metrics.ts). */
const REPORT_MS = 60_000;
/** How often trade offers that have run out of time are closed. */
const OFFER_SWEEP_MS = 500;
/** How often bots whose move is due make it: often beside the pause before each move. */
const BOT_SWEEP_MS = 250;
/**
 * How often saved changes that are old enough are deleted, after the rows of
 * games that went quiet are brought up to date (backend/sqlite-store.ts).
 * Often, so that each run has little to do.
 */
const FOLD_MS = 5_000;
/** How often disk space left by deleted games is given back. */
const RECLAIM_MS = 60 * 60_000;
/** Database pages (4 KB each) given back per run at most: 10 MB, a few milliseconds' work. */
const RECLAIM_PAGES = 2560;

const now = () => Math.floor(Date.now() / 1000);

const assets = loadSite(SITE);

// ------------------------------------------------------------------ game ---

const store = new SqliteStore(DATABASE_PATH);
store.deleteExpired(now());

/** Gives back free pages and logs the count, so the log shows that it ran. */
function reclaim(): void {
  console.log(`Reclaimed ${store.reclaimSpace(RECLAIM_PAGES)} database pages`);
}

reclaim();

/** Admitted connections only: sockets turned away at the cap never get here. */
const sockets = new Map<string, WebSocket>();
/** The client address (see clientAddress) of each admitted connection. */
const connectionAddresses = new Map<string, string>();
/** How many new games each address may still start: for now, and over a day. */
const createBudgets = new AddressRateLimit(CREATES_PER_MINUTE / 60, CREATE_BURST_PER_ADDRESS);
const dailyCreateBudgets = new AddressRateLimit(CREATES_PER_DAY / (24 * 60 * 60), CREATES_PER_DAY);
/**
 * How many requests to the line each address may still make, and how many of
 * those may take a ticket.
 */
const queueRequests = new AddressRateLimit(QUEUE_REQUESTS_PER_SECOND, QUEUE_REQUEST_BURST);
const ticketRequests = new AddressRateLimit(TICKETS_PER_MINUTE / 60, TICKET_BURST);
const creating = new LoadGate(CREATE_LIMIT, CREATE_RESUME);
const joining = new LoadGate(JOIN_LIMIT, JOIN_RESUME);
const disk = new DiskGate(MIN_FREE_DISK_MB * 2 ** 20, () => freeSpace(dirname(DATABASE_PATH)));

/** Whether new games are open to everyone: few enough connections, enough disk, and nobody in line for one. */
const createsOpen = () => creating.open && disk.open && queue.hasPriority('create');

function countConnections(): void {
  creating.update(sockets.size);
  joining.update(sockets.size);
}

const service = new GameService(
  store,
  (id, payload) => {
    const socket = sockets.get(id);
    if (!socket || socket.readyState !== socket.OPEN) return;
    sendOrDrop(socket, JSON.stringify(payload), MAX_BUFFERED_BYTES);
  },
  {
    hasCreateBudget: id => {
      const address = connectionAddresses.get(id);
      return address !== undefined && createBudgets.has(address) && dailyCreateBudgets.has(address);
    },
    spendCreateBudget: id => {
      const address = connectionAddresses.get(id);
      if (address === undefined) return;
      createBudgets.take(address);
      dailyCreateBudgets.take(address);
    },
    // The disk may have filled since the line let it in.
    canCreate: id => disk.open && usePass(id, 'create'),
    // Play again: the connection is already open, so it needs no room of its
    // own, only that new games aren't paused and nobody is in line for one.
    canCreateFromGame: createsOpen,
    canTakeNewSeat: id => usePass(id, 'join'),
    processes,
    close: (id, code, reason) => {
      const socket = sockets.get(id);
      if (socket) closeFirmly(socket, code, reason);
    },
  },
  Date.now,
  dice.rng,
);

/** Runs a service call; a bug in one game must not take the server down. */
function guard(run: () => void): void {
  try {
    run();
  } catch (error) {
    console.error(error);
  }
}

let stopping = false;
const alive = new WeakSet<WebSocket>();
const heartbeatGroups = Array.from({ length: HEARTBEAT_GROUPS }, () => new Set<WebSocket>());
let nextGroup = 0;
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
const addresses = new AddressCounts();
const queue = new AdmissionQueue({
  // While a kind is paused, the line lets it in only below its resume level,
  // the same level at which it opens again to everyone. Without the disk for
  // new games it lets none in, however few connections there are.
  limit: kind => {
    if (kind === 'create') return !disk.open ? 0 : creating.open ? CREATE_LIMIT : CREATE_RESUME;
    if (kind === 'join') return joining.open ? JOIN_LIMIT : JOIN_RESUME;
    return MAX_CONNECTIONS;
  },
  connections: () => sockets.size,
  connectionsFrom: address => addresses.get(address),
  maxPerAddress: MAX_CONNECTIONS_PER_ADDRESS,
  maxTicketsPerAddress: MAX_TICKETS_PER_ADDRESS,
  mark: markOf(processes),
});

const http = createServer(
  createHttpHandler({
    assets,
    queue,
    queueRequests,
    ticketRequests,
    hasGame: gameId => service.hasGame(gameId, now()),
    holdsSeat: (gameId, token) => service.holdsSeat(gameId, token, now()),
    canRejoin: (gameId, rejoin) => service.canRejoin(gameId, rejoin, now()),
    elsewhere: gameId => elsewhere(processes, gameId),
    status: () => ({
      creating: createsOpen(),
      joining: joining.open && queue.hasPriority('join'),
    }),
    awaySeats: gameId => service.awaySeats(gameId, now()),
    release: siteRelease(assets),
    onError: error => console.error(error),
  }),
);

/** What a ticket spent at connect time was for, until the connection gets its id. */
const ticketKinds = new WeakMap<IncomingMessage, LineKind>();
/** Connections that came in on a ticket for a create or join, until they use it. */
const passes = new Map<string, LineKind>();

/** True once, if this connection came through the line to do `kind`. */
function usePass(id: string, kind: LineKind): boolean {
  if (passes.get(id) !== kind) return false;
  passes.delete(id);
  return true;
}

/** The ticket an upgrade request carries, or an empty one, which the line doesn't know. */
const ticketOf = (request: IncomingMessage) => requestUrl(request.url)?.searchParams.get('ticket') ?? '';

// Every connection spends a ticket; the queue owns all capacity decisions.
// A socket without one is told so and closed, and only so many of those are
// open at once.
http.on(
  'upgrade',
  upgradeHandler(
    wss,
    '/ws',
    {
      admitted: request => queue.admitted(ticketOf(request)),
      redeem: request => {
        const kind = queue.redeem(ticketOf(request));
        if (kind) ticketKinds.set(request, kind);
        return kind !== null;
      },
    },
    new UnadmittedSockets(MAX_UNADMITTED_PER_ADDRESS, MAX_UNADMITTED),
  ),
);

wss.on('connection', (socket, request) => {
  const id = randomUUID();
  const address = clientAddress(request);
  const ticketKind = ticketKinds.get(request);
  if (ticketKind) passes.set(id, ticketKind);
  sockets.set(id, socket);
  connectionAddresses.set(id, address);
  addresses.add(address);
  countConnections();
  requireSeat(socket, () => service.isSeated(id), JOIN_TIMEOUT_MS);
  alive.add(socket);
  const group = heartbeatGroups[nextGroup];
  nextGroup = (nextGroup + 1) % HEARTBEAT_GROUPS;
  group.add(socket);
  socket.on('pong', () => alive.add(socket));
  socket.on('error', () => socket.terminate());
  const messages = new RateLimit(MESSAGES_PER_SECOND, MESSAGE_BURST);
  socket.on('message', (data, isBinary) => {
    // Counted before anything else, so junk costs the sender too.
    if (!messages.take()) {
      if (socket.readyState === socket.OPEN) socket.close(TOO_MANY_MESSAGES, 'Too many messages');
      return;
    }
    // Nothing more is taken from a socket the server is closing, or a client
    // could go on asking on one that was closed for what it asked.
    if (isBinary || socket.readyState !== socket.OPEN) return;
    guard(() => service.handleMessage(id, data.toString(), now()));
  });
  socket.on('close', () => {
    sockets.delete(id);
    connectionAddresses.delete(id);
    passes.delete(id);
    addresses.remove(address);
    countConnections();
    group.delete(socket);
    // On shutdown the database is closing; after a restart the service treats
    // connections it doesn't know as away.
    if (!stopping) guard(() => service.handleDisconnect(id, now()));
  });
});

// Pings keep idle connections open through proxies and find the ones whose
// other end vanished without closing. Each connection is pinged once every
// HEARTBEAT_MS, but one group at a time: pinging thousands of connections in
// one go, and then handling all their pongs at once, would hold up play.
let dueGroup = 0;
const heartbeat = setInterval(() => {
  for (const socket of heartbeatGroups[dueGroup]) {
    if (!alive.has(socket)) {
      socket.terminate();
      continue;
    }
    alive.delete(socket);
    socket.ping();
  }
  dueGroup = (dueGroup + 1) % HEARTBEAT_GROUPS;
}, HEARTBEAT_MS / HEARTBEAT_GROUPS);

guard(() => disk.check());
const sweep = setInterval(() => {
  guard(() => service.gamesDeleted(store.deleteExpired(now())));
  guard(() => disk.check());
  // Lets go of the sockets at games nobody has changed for a while.
  guard(() => service.closeIdle(now()));
}, SWEEP_MS);
const offers = setInterval(() => guard(() => service.expireOffers(now())), OFFER_SWEEP_MS);
const bots = setInterval(() => guard(() => service.playBots(now())), BOT_SWEEP_MS);
const folding = setInterval(() => guard(() => store.foldChanges(now())), FOLD_MS);
const reclaimTimer = setInterval(() => guard(reclaim), RECLAIM_MS);

// How full this process is, for the alarms that email whoever runs the game:
// its sockets, the same as a share of its limit, and the people waiting in
// its line. Each is reported for the machine and again under this process's
// number (backend/metrics.ts).
const stopReporting = process.env.METRICS_NAMESPACE
  ? reportEvery(REPORT_MS, {
      namespace: process.env.METRICS_NAMESPACE,
      read: () =>
        forProcess(
          [
            { name: 'Connections', value: sockets.size, unit: 'Count' },
            {
              name: 'ConnectionsPercent',
              value: Math.round((1000 * sockets.size) / MAX_CONNECTIONS) / 10,
              unit: 'Percent',
            },
            { name: 'Waiting', value: queue.waiting(), unit: 'Count' },
          ],
          processes.own,
        ),
    })
  : undefined;

// The queue of connections waiting to be accepted is longer than Node's own:
// after a restart every player comes back at once (LISTEN_BACKLOG).
http.listen({ port: PORT, host: HOST, backlog: LISTEN_BACKLOG }, () => {
  console.log(
    `Hexagame: http://${HOST ?? 'localhost'}:${PORT} (database: ${DATABASE_PATH}, ` +
      `page release: ${siteRelease(assets) ?? 'none'}, process ${processes.own} of ${processes.count})`,
  );
  if (dice.seed !== null) {
    console.warn(`DICE_SEED is ${dice.seed}: the board and every roll can be worked out. For tests only.`);
  }
  // So the log shows the limits this process started with.
  const heap = process.execArgv.find(argument => argument.startsWith('--max-old-space-size='))?.split('=')[1];
  console.log(
    `Limits: ${MAX_CONNECTIONS} WebSockets; new games pause at ${CREATE_LIMIT} and new seats at ${JOIN_LIMIT}; ` +
      `${MAX_CACHED_LAYOUTS} board layouts kept; Node's memory cap ${heap ? `${heap} MB` : 'not set'}`,
  );
});

// ------------------------------------------------------------- shutdown ---

function shutdown(): void {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  clearInterval(sweep);
  clearInterval(offers);
  clearInterval(bots);
  clearInterval(folding);
  clearInterval(reclaimTimer);
  stopReporting?.();
  // Clients reconnect on their own once the server is back.
  for (const socket of wss.clients) socket.close(1001, 'Server restarting');
  wss.close();
  http.close(() => {
    store.close();
    process.exit(0);
  });
  http.closeAllConnections();
  // Don't wait forever on a socket that won't close.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
