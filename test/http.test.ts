import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { createHttpHandler, type HttpDependencies } from '../backend/http.ts';
import { loadSite, siteRelease } from '../backend/static-site.ts';
import { GAME_GONE, SEAT_GONE } from '../shared/game.ts';

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'hexagame-http-'));
  const content = Buffer.from('<html>Hexagame</html>');
  writeFileSync(join(directory, 'index.html'), content);
  writeFileSync(join(directory, 'index.html.gz'), gzipSync(content));
  writeFileSync(join(directory, 'index.html.br'), brotliCompressSync(content));
  for (const icon of [
    'favicon.svg',
    'favicon.ico',
    'apple-touch-icon.png',
    'og-image.png',
    'robots.txt',
    'sitemap.xml',
  ]) {
    for (const suffix of ['', '.gz', '.br']) writeFileSync(join(directory, icon + suffix), icon);
  }
  // A process's mark, then 32 hex digits.
  const ticket = 'a' + 'a'.repeat(32);
  const entered: unknown[][] = [];
  const deleted: string[] = [];
  const errors: unknown[] = [];
  let allowRequests = true,
    ticketsTaken = 0;
  const dependencies: HttpDependencies = {
    assets: loadSite(directory),
    queue: {
      enter: (...args) => {
        entered.push(args);
        return { ticket, position: 1, checkAgainMs: 15_000 };
      },
      check: id => (id === ticket ? { ticket, go: true, reservedForMs: 20_000 } : null),
      leave: id => {
        deleted.push(id);
      },
    },
    queueRequests: { take: () => allowRequests },
    ticketRequests: {
      has: () => true,
      take: () => {
        ticketsTaken++;
        return true;
      },
    },
    hasGame: gameId => gameId === 'game',
    holdsSeat: (gameId, token) => gameId === 'game' && token === 'secret',
    canRejoin: (gameId, rejoin) => gameId === 'game' && rejoin === 'code',
    status: () => ({ creating: false, joining: true }),
    awaySeats: gameId => (gameId === 'game' ? { started: true, away: [{ name: 'Bo', color: 1 }] } : null),
    onError: error => {
      errors.push(error);
    },
  };
  const server = createServer(createHttpHandler(dependencies));
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const send = (path: string, method = 'GET', headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: address.port, path, method, headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end(body);
    });
  return {
    send,
    content,
    ticket,
    entered,
    deleted,
    dependencies,
    errors,
    pauseRequests: () => {
      allowRequests = false;
    },
    ticketsTaken: () => ticketsTaken,
  };
}

test('static routes preserve compression, conditional caching, HEAD, and security headers', async t => {
  const f = await fixture(t);
  const plain = await f.send('/');
  assert.equal(plain.status, 200);
  assert.deepEqual(plain.body, f.content);
  assert.equal(plain.headers['cache-control'], 'no-cache');
  assert.ok(plain.headers['content-security-policy']);
  for (const [encoding, compress] of [
    ['gzip', gzipSync],
    ['br', brotliCompressSync],
  ] as const) {
    const encoded = await f.send('/index.html', 'GET', { 'accept-encoding': encoding });
    assert.equal(encoded.headers['content-encoding'], encoding);
    assert.deepEqual(encoded.body, compress(f.content));
  }
  const cached = await f.send('/', 'GET', { 'if-none-match': plain.headers.etag! });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);
  const head = await f.send('/', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), f.content.length);
  // Every response carries nosniff, so an icon without its type would not show.
  for (const [path, type] of [
    ['/favicon.svg', 'image/svg+xml'],
    ['/favicon.ico', 'image/x-icon'],
    ['/apple-touch-icon.png', 'image/png'],
    // Crawlers and link previews read these by their type too.
    ['/og-image.png', 'image/png'],
    ['/robots.txt', 'text/plain; charset=utf-8'],
    ['/sitemap.xml', 'application/xml; charset=utf-8'],
  ]) {
    const icon = await f.send(path);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers['content-type'], type);
    assert.equal(icon.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal((await f.send('/missing')).status, 404);
  assert.equal((await f.send('/', 'POST')).status, 405);
  assert.equal((await f.send('/healthz')).body.toString(), 'ok');
  assert.deepEqual(JSON.parse((await f.send('/status')).body.toString()), { creating: false, joining: true });
  assert.equal((await f.send('/status', 'HEAD')).body.length, 0);
});

test('queue routes validate returns, poll and release tickets, and enforce origin and rate limits', async t => {
  const f = await fixture(t);
  assert.equal((await f.send('/queue?kind=invalid', 'POST')).status, 400);
  const noGame = await f.send('/queue?kind=return', 'POST', {}, '{}');
  assert.equal(noGame.status, 410, 'a seat that is gone');
  assert.equal(JSON.parse(noGame.body.toString()).error, GAME_GONE, 'with its game');
  assert.equal(f.ticketsTaken(), 1, 'a failed seat check spends from the ticket budget');
  const entered = await f.send(
    '/queue?kind=return',
    'POST',
    { 'content-type': 'application/json' },
    JSON.stringify({ gameId: 'game', token: 'secret' }),
  );
  assert.equal(entered.status, 200);
  assert.deepEqual(f.entered[0], ['return', '127.0.0.1', 'game:secret']);
  const rejoined = await f.send(
    '/queue?kind=return',
    'POST',
    { 'content-type': 'application/json' },
    JSON.stringify({ gameId: 'game', rejoin: 'code' }),
  );
  assert.equal(rejoined.status, 200, 'a rejoin link waits in line as a return');
  assert.deepEqual(f.entered[1], ['return', '127.0.0.1', 'game:rejoin:code']);
  const spent = await f.send('/queue?kind=return', 'POST', {}, JSON.stringify({ gameId: 'game', rejoin: 'spent' }));
  assert.equal(spent.status, 410);
  assert.match(JSON.parse(spent.body.toString()).error, /rejoin link no longer works/);
  assert.equal(f.ticketsTaken(), 4, 'a spent code spends from the budget like a failed seat check');
  // Each refusal says what is gone: the page offers a way back only into a game that is there.
  const refusals = [
    [{ gameId: 'game', token: 'stale' }, SEAT_GONE],
    [{ gameId: 'expired', token: 'secret' }, GAME_GONE],
    [{ gameId: 'expired', rejoin: 'code' }, GAME_GONE],
  ] as const;
  for (const [body, error] of refusals) {
    const refused = await f.send('/queue?kind=return', 'POST', {}, JSON.stringify(body));
    assert.equal(refused.status, 410);
    assert.equal(JSON.parse(refused.body.toString()).error, error);
  }
  assert.equal(f.ticketsTaken(), 7);
  f.entered.length = 0;
  assert.equal(JSON.parse(entered.body.toString()).ticket, f.ticket);
  const admitted = await f.send(`/queue/${f.ticket}`);
  assert.equal(JSON.parse(admitted.body.toString()).go, true);
  assert.equal((await f.send(`/queue/a${'b'.repeat(32)}`)).status, 404);
  assert.equal((await f.send(`/queue/${f.ticket}`, 'DELETE')).status, 204);
  assert.deepEqual(f.deleted, [f.ticket]);
  assert.equal(f.ticketsTaken(), 7, 'so does a ticket given out');
  f.dependencies.queue.enter = () => 'too-many-from-address';
  assert.equal((await f.send('/queue?kind=create', 'POST')).status, 429);
  assert.equal(f.ticketsTaken(), 7, 'a refusal from the line does not');
  assert.equal((await f.send('/queue?kind=create', 'POST', { origin: 'https://another.example' })).status, 403);
  f.pauseRequests();
  assert.equal((await f.send('/queue?kind=create', 'POST')).status, 429);
  assert.deepEqual(f.errors, []);
});

test('a return whose game, token or code is not a string holds no seat, and is not a failure', async t => {
  const f = await fixture(t);
  // What JSON can carry that `String` throws on, or would make into the text of a seat that is held.
  for (const body of [
    { gameId: { toString: 1 }, token: 'secret' },
    { gameId: 'game', token: { toString: 1 } },
    { gameId: 'game', rejoin: { toString: 1 } },
    { gameId: ['game'], token: ['secret'] },
    { gameId: ['game'], rejoin: ['code'] },
  ]) {
    const refused = await f.send('/queue?kind=return', 'POST', {}, JSON.stringify(body));
    assert.equal(refused.status, 410, JSON.stringify(body));
  }
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.entered, []);
});

test('a question about a game counts against the address’s requests to the line, whatever the answer', async t => {
  const f = await fixture(t);
  const body = (response: { body: Buffer }) => JSON.parse(response.body.toString());
  let taken = 0;
  let allowed = true;
  f.dependencies.queueRequests = { take: () => (taken++, allowed) };
  let looked = 0;
  const away = f.dependencies.awaySeats;
  f.dependencies.awaySeats = gameId => (looked++, away(gameId));

  // What is paused is asked about freely. So is anything by HEAD, which gets no answer to read.
  assert.equal((await f.send('/status')).status, 200);
  assert.equal((await f.send('/status?game=game', 'HEAD')).status, 200);
  assert.deepEqual([taken, looked], [0, 0]);

  // A game's link asks one each time, about a game there is or isn't: the cost tells nothing.
  assert.equal('game' in body(await f.send('/status?game=game')), true);
  assert.equal('game' in body(await f.send('/status?game=nope')), false);
  assert.deepEqual([taken, looked], [2, 2]);

  // Past the limit the question is turned away, before the game is read, and what is paused
  // is still answered for the asking.
  allowed = false;
  const refused = await f.send('/status?game=nope');
  assert.equal(refused.status, 429);
  assert.match(body(refused).error, /Too many requests from your network/);
  assert.equal(refused.headers['cache-control'], 'no-store');
  assert.equal(looked, 2);
  assert.deepEqual(body(await f.send('/status')), { creating: false, joining: true });

  // A game another process holds isn't read here, so it costs nothing here either.
  f.dependencies.elsewhere = gameId => gameId === 'theirs';
  const theirs = await f.send('/status?game=theirs');
  assert.equal(theirs.status, 200);
  assert.deepEqual(body(theirs), { creating: false, joining: true }, 'nor is it called gone: it may be there');
  assert.deepEqual([taken, looked], [3, 2]);
});

test('HTTP failures are contained for both synchronous routes and awaited queue requests', async t => {
  const f = await fixture(t);
  f.dependencies.status = () => {
    throw new Error('status failed');
  };
  assert.equal((await f.send('/status')).status, 500);
  f.dependencies.holdsSeat = () => {
    throw new Error('store failed');
  };
  assert.equal((await f.send('/queue?kind=return', 'POST', {}, '{"gameId":"game","token":"secret"}')).status, 500);
  assert.equal(f.errors.length, 2);
  assert.equal((await f.send('/healthz')).status, 200);
});

test('the answer to taking a ticket says which release the server serves, and nothing else does', async t => {
  const f = await fixture(t);
  const take = async () => JSON.parse((await f.send('/queue?kind=create', 'POST')).body.toString());
  assert.equal('release' in (await take()), false, 'a site that names no release');
  f.dependencies.release = 'bbb222';
  assert.deepEqual(await take(), { ticket: f.ticket, position: 1, checkAgainMs: 15_000, release: 'bbb222' });
  assert.equal('release' in JSON.parse((await f.send(`/queue/${f.ticket}`)).body.toString()), false);
  assert.equal('release' in JSON.parse((await f.send('/status')).body.toString()), false);
  assert.equal('release' in JSON.parse((await f.send('/queue?kind=invalid', 'POST')).body.toString()), false);
});

test('the server reads its release from the index.html it serves', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hexagame-release-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = (html: string) => {
    for (const [suffix, pack] of [
      ['', (b: Buffer) => b],
      ['.gz', gzipSync],
      ['.br', brotliCompressSync],
    ] as const) {
      writeFileSync(join(directory, `index.html${suffix}`), pack(Buffer.from(html)));
    }
  };
  write('<html><head><meta name="hexagame-release" content="0123456789ab" /></head></html>');
  assert.equal(siteRelease(loadSite(directory)), '0123456789ab');
  write('<html>Hexagame</html>');
  assert.equal(siteRelease(loadSite(directory)), undefined);
});

test('a request that names its game is answered by this server, which has every game', async t => {
  const f = await fixture(t);
  const body = (response: { body: Buffer }) => JSON.parse(response.body.toString());
  // A game it doesn't have is gone, since no other process could have it: its link says so.
  assert.deepEqual(body(await f.send('/status?game=k7m2p9xwtz')), { ...body(await f.send('/status')), gone: true });
  // Of a game it has, it also says whether it has started and who is away, for its link to offer their seats.
  assert.deepEqual(body(await f.send('/status?game=game')), {
    creating: false,
    joining: true,
    game: { started: true, away: [{ name: 'Bo', color: 1 }] },
  });
  const joined = await f.send('/queue?kind=join&game=k7m2p9xwtz', 'POST');
  assert.equal(joined.status, 200);
  assert.deepEqual(f.entered.at(-1), ['join', '127.0.0.1', undefined]);
  const seat = JSON.stringify({ gameId: 'game', token: 'secret' });
  // The body says which seat. The address is not read, even when it names another game.
  const returned = await f.send(
    '/queue?kind=return&game=another',
    'POST',
    { 'content-type': 'application/json' },
    seat,
  );
  assert.equal(returned.status, 200);
  assert.deepEqual(f.entered.at(-1), ['return', '127.0.0.1', 'game:secret']);
  assert.equal(
    (await f.send('/queue?kind=return&game=game', 'POST', {}, '{}')).status,
    410,
    'naming a game is not holding a seat in it',
  );
  assert.equal((await f.send('/queue?game=k7m2p9xwtz', 'POST')).status, 400, 'a kind is still needed');
});

test('a ticket from any process has the form of one, and one from before tickets were marked is unknown', async t => {
  const f = await fixture(t);
  const status = async (ticket: string, method = 'GET') => (await f.send(`/queue/${ticket}`, method)).status;
  assert.equal(await status(f.ticket), 200);
  // Another process's mark: the right form, but not a ticket this line gave out.
  assert.equal(await status('c' + 'a'.repeat(32)), 404);
  // A page that took its ticket before a release takes another on a 404, whatever the
  // reason for it.
  assert.equal(await status('a'.repeat(32)), 404);
  assert.equal(await status('a'.repeat(32), 'DELETE'), 404);
  assert.deepEqual(f.deleted, [], 'nothing that is not a ticket reaches the line');
  for (const junk of ['A' + 'a'.repeat(32), 'l' + 'a'.repeat(32), 'a' + 'g'.repeat(32), 'a' + 'a'.repeat(33)]) {
    assert.equal(await status(junk), 404, junk);
  }
});

test("a request about another process's game is told to try again or to reload, and never that the game is gone", async t => {
  const f = await fixture(t);
  // As the second of two processes: games marked `a` are the other's.
  f.dependencies.elsewhere = gameId => gameId.startsWith('a') && gameId.length === 11;
  f.dependencies.holdsSeat = () => false;
  f.dependencies.canRejoin = () => false;
  const theirs = 'ak7m2p9xwtz',
    ours = 'bk7m2p9xwtz';
  const post = async (path: string, body?: object) => {
    const response = await f.send(
      path,
      'POST',
      body ? { 'content-type': 'application/json' } : {},
      body && JSON.stringify(body),
    );
    return { status: response.status, error: JSON.parse(response.body.toString()).error as string | undefined };
  };

  // A page that names its game was sent here because the game's own process isn't answering:
  // an outage, to be waited out.
  for (const answer of [
    await post(`/queue?kind=join&game=${theirs}`),
    await post(`/queue?kind=return&game=${theirs}`, { gameId: theirs, token: 'secret' }),
    await post(`/queue?kind=return&game=${theirs}`, { gameId: theirs, rejoin: 'code' }),
    // The address and the body disagree: neither game may be called gone.
    await post(`/queue?kind=return&game=${ours}`, { gameId: theirs, token: 'secret' }),
    await post(`/queue?kind=return&game=${theirs}`, { gameId: ours, token: 'secret' }),
  ]) {
    assert.equal(answer.status, 502);
    assert.match(answer.error!, /restarting/);
  }
  // A page from before requests named their game was sent to any process: only loading the
  // page again helps.
  for (const body of [
    { gameId: theirs, token: 'secret' },
    { gameId: theirs, rejoin: 'code' },
  ]) {
    assert.deepEqual(await post('/queue?kind=return', body), {
      status: 409,
      error: 'This page is out of date. Reload it to carry on.',
    });
  }
  assert.deepEqual(f.entered, [], 'no ticket is given for a game that is not here');
  assert.equal(f.ticketsTaken(), 0, "and none of it counts against the address's tickets");

  // Its own games are answered as ever: a seat that isn't held is gone, and a join gets a ticket.
  assert.equal((await post(`/queue?kind=return&game=${ours}`, { gameId: ours, token: 'secret' })).status, 410);
  assert.equal((await post(`/queue?kind=join&game=${ours}`)).status, 200);
  // A join that names no game can't be told apart, and a new game is for no game yet.
  assert.equal((await post('/queue?kind=join')).status, 200);
  assert.equal((await post(`/queue?kind=create&game=${theirs}`)).status, 200);
  // /status is advice about this process, whoever asks, and says nothing of a game that isn't its own.
  f.dependencies.awaySeats = () => ({ started: true, away: [] });
  const advice = await f.send(`/status?game=${theirs}`);
  assert.equal(advice.status, 200);
  assert.equal('game' in JSON.parse(advice.body.toString()), false);
  assert.equal('game' in JSON.parse((await f.send(`/status?game=${ours}`)).body.toString()), true);
});
