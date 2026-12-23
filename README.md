# Hexagame

An online game of Outposts, Towns, Paths, and trade for up to 4 players.
Create a game and share its link; no accounts are needed. One or two people
can fill the other seats with bots.

This is the source of the game at [www.hexagame.org](https://www.hexagame.org/):
the server, the page, and the rules they share.

## The game

Up to four players share an island of 19 hexagonal land tiles. You claim
corners of it with Outposts, link them with Paths, and grow Outposts into
Towns. Two dice decide which land pays out each turn, so most of the game is
trading for what the land didn't give you. The first player to reach 10
Points on their own turn wins.

There are five resources, each a stack of 19 cards, and a deck of 25 Progress
Cards. The server enforces every rule: the Raider, discards, theft, Trading
Posts, piece limits, Action Cards, Longest Pathway and Strongest Force.
Resource hands and unrevealed Progress Cards stay private to their player.
Every board is laid out at random.

## Run it

Requires Node.js 24 or newer. In development and in the tests, Node runs the
TypeScript sources directly.

```bash
npm install
npm run dev         # http://localhost:8787, restarts on backend changes
```

`npm run dev` builds the page once at startup. Run it again after changing
anything under `web/` or `shared/`.

To try a game alone, add two bots in the lobby and start. To play against
yourself, use the lobby's button that opens a tab for another player on this
device.

## Test it

```bash
npm test            # rules, server, waiting line and page
npm run typecheck
```

One more test plays a whole game in a real browser against the built server:
three players, each in a browser of their own, from the landing page to the
win. It needs Playwright's Chromium, which is downloaded once:

```bash
npx playwright install --only-shell chromium
npm run test:browser   # builds first; a failed run leaves pictures in test-results/
```

`npm test` plays its games of bots with one seed, the same every run.
`npm run fuzz` plays them with seeds nobody chose, on every core but one,
until you stop it. A seed that fails is printed with the command that plays
its games again.

## How it is built

One Node.js process serves the page and plays the games:

```
Browser ── HTTP ───────> ┌ backend/server.ts ┐
   │                     │  static site      │
   └── WebSocket /ws ──> │  game service     │ ──> SQLite file
                         └───────────────────┘
```

| Path                                         | What it is                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shared/game.ts`                             | The rules. Pure functions, used by the server and the page.                                                                                            |
| `shared/patch.ts`                            | The difference between two views, made by the server and applied by the page.                                                                          |
| `backend/server.ts`                          | The entry point: HTTP server, WebSocket server, cleanup timer.                                                                                         |
| `backend/service.ts`                         | Message handling: create, join, act, broadcast. Plays the bots' moves.                                                                                 |
| `backend/bot.ts`                             | How a bot chooses its next move, from its own seat's view.                                                                                             |
| `backend/sqlite-store.ts`                    | Storage, with Node's built-in `node:sqlite`.                                                                                                           |
| `backend/queue.ts`, `backend/connections.ts` | The waiting line, WebSocket admission and rate limits.                                                                                                 |
| `backend/limits.ts`                          | Every limit the server keeps, each with its default and the environment variable that sets it.                                                         |
| `backend/disk.ts`                            | Pauses new games while the disk is nearly full.                                                                                                        |
| `backend/process.ts`                         | Which of a machine's game processes this is, when it runs several.                                                                                     |
| `web/`                                       | The page: TypeScript, no framework, an SVG board.                                                                                                      |
| `web/src/main.ts`                            | Where the page starts. It keeps `web/src/state.ts` in step with the server and draws the page from it; its first lines say which file draws each part. |
| `test/`                                      | Tests of all of the above, run by Node's own test runner.                                                                                              |

A client sends small actions (`{"action":"roll"}`) and never game state. It
receives its whole view when it takes a seat, and after that only what
changed. The server holds each game in memory and in one SQLite row, and
saves a move as what it changed.

A game's ID is in its share link. Joining returns a secret seat token that
the browser keeps, so a reload or a dropped connection puts you back in your
seat. In a browser without the token (another device, or one whose storage
was cleared) the same link lists the players who are away, and a player
chooses themselves to return to their seat; the others at the table can also
send them a rejoin link. Either way the seat gets a new token, and the
browser the player left no longer holds it. So whoever has a game's link
can see who is away from it and take their seat, never that of a player who
is there. Games survive a server restart.

A button or a spot on the board shows that its move is on its way as soon as
it is pressed, and no other move goes out until the server has answered it.
If no answer comes in ten seconds, the page connects again, as after a drop:
the server takes nothing more from the old connection once the new one has
the seat. A move is never sent twice by the page itself: after a dropped or
stalled connection, the view the page gets back shows whether it was made.

## Run it for real

```bash
npm ci
npm run build       # the page into web/dist, the server into dist/server.js
npm start           # node dist/server.js
```

Each commit on `main` is also built here and published as a
[release](https://github.com/xhci/hexagame.org/releases): one archive of the
page, the built server and the packages it needs. Unpack it and run
`node dist/server.js`. Each release says how to check where its archive was
built.

The server speaks plain HTTP, so put a proxy that terminates TLS in front of
it. The WebSocket is at `/ws` on the same origin, and the proxy must pass
upgrade requests through and leave `Host` unchanged. `GET /healthz` answers
`ok`.

Three things are up to the proxy:

- Run it on the same machine as the server, and have it add the address it
  was called from to `X-Forwarded-For`. The server limits what each address
  may do, and believes that header only on connections from its own machine.
  With the proxy anywhere else, all players count as one address and share
  its 50 connections.
- Limit how many requests one address may make. The server has limits of its
  own for the line and for WebSockets, but none for the page's files: turning
  a request away costs it about as much as answering. Opening a game's link
  takes about eight requests, and up to 50 players may share an address, so 20
  a second with bursts of 400 gets in nobody's way.
- Leave query strings out of its logs. Requests to `/status` and `/queue`
  carry game IDs, and whoever has a game's ID can take the seat of a player
  who is away.

| Variable                                   | Default              | Meaning                                                                                                                                             |
| ------------------------------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                     | `8787`               | Port to listen on.                                                                                                                                  |
| `HOST`                                     | all interfaces       | Address to bind. Use `127.0.0.1` behind a proxy.                                                                                                    |
| `DATABASE_PATH`                            | `data/tilemonger.db` | The SQLite file. Its directory is created if missing.                                                                                               |
| `NODE_ENV`                                 | unset                | Set it to `production` on a real server, which then refuses to start with `DICE_SEED`.                                                              |
| `DICE_SEED`                                | unset                | For tests only: fixes the board, the deck and every roll.                                                                                           |
| `MAX_CONNECTIONS`                          | `3600`               | WebSockets allowed open at once. Further players wait in line. Set it to what your machine can hold.                                                |
| `PROCESS`, `PROCESSES`, `ACTIVE_PROCESSES` | one process          | For a machine that runs several game processes behind a proxy that sends each request to the process its game names. `backend/process.ts` says how. |
| `METRICS_NAMESPACE`                        | unset                | Reports how full the server is to Amazon CloudWatch under this namespace, once a minute. It needs an EC2 instance role allowed to.                  |

Every other limit can be set the same way. `backend/limits.ts` lists them.

Run exactly one server process for each database file. To back up a live
database use `sqlite3 tilemonger.db ".backup copy.db"`, not a copy of the
file.

The database holds every seat's token, so the server makes a new one readable
only by the user it runs as. One made by an earlier release keeps the
permissions it has: `chmod 600` it once. Take backups as that user or as root,
and keep them as private.

New games are paused, and the log says so, while the database's disk has less
than 500 MB left (`MIN_FREE_DISK_MB`), so that games under way can still be
saved.

## Contributing

Issues and pull requests are welcome. Prettier lays the code out and ESLint
looks for mistakes in it: `npm run format` before a commit, and `npm run lint`.
The tests in CI run both.

## Licence

ISC, in the wording OpenBSD uses. See [LICENSE](LICENSE).
