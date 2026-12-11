import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { createHttpHandler, type HttpDependencies } from '../backend/http.ts';
import { loadSite, siteRelease } from '../backend/static-site.ts';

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
  // The API's reference, in a folder: its page, and a description.
  mkdirSync(join(directory, 'api'));
  const apiPage = Buffer.from('<html>API</html>');
  const apiYaml = Buffer.from('asyncapi: 3.1.0\n');
  for (const [name, bytes] of [
    ['api/index.html', apiPage],
    ['api/asyncapi.yaml', apiYaml],
  ] as const) {
    writeFileSync(join(directory, name), bytes);
    writeFileSync(join(directory, `${name}.gz`), gzipSync(bytes));
    writeFileSync(join(directory, `${name}.br`), brotliCompressSync(bytes));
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
    holdsSeat: (gameId, token) => gameId === 'game' && token === 'secret',
    canRejoin: (gameId, rejoin) => gameId === 'game' && rejoin === 'code',
    status: () => ({ creating: false, joining: true }),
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
    directory,
    content,
    apiPage,
    apiYaml,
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
  assert.equal((await f.send('/queue?kind=return', 'POST', {}, '{}')).status, 410, 'a seat that is gone');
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
  f.entered.length = 0;
  assert.equal(JSON.parse(entered.body.toString()).ticket, f.ticket);
  const admitted = await f.send(`/queue/${f.ticket}`);
  assert.equal(JSON.parse(admitted.body.toString()).go, true);
  assert.equal((await f.send(`/queue/a${'b'.repeat(32)}`)).status, 404);
  assert.equal((await f.send(`/queue/${f.ticket}`, 'DELETE')).status, 204);
  assert.deepEqual(f.deleted, [f.ticket]);
  assert.equal(f.ticketsTaken(), 4, 'so does a ticket given out');
  f.dependencies.queue.enter = () => 'too-many-from-address';
  assert.equal((await f.send('/queue?kind=create', 'POST')).status, 429);
  assert.equal(f.ticketsTaken(), 4, 'a refusal from the line does not');
  assert.equal((await f.send('/queue?kind=create', 'POST', { origin: 'https://another.example' })).status, 403);
  f.pauseRequests();
  assert.equal((await f.send('/queue?kind=create', 'POST')).status, 429);
  assert.deepEqual(f.errors, []);
});

test('the API reference is served from its folder, its page in a sandbox, and its files from disk', async t => {
  const f = await fixture(t);
  const policy = (response: { headers: IncomingHttpHeaders }) => String(response.headers['content-security-policy']);
  for (const path of ['/api', '/api/', '/api/index.html']) {
    const page = await f.send(path);
    assert.equal(page.status, 200, path);
    assert.deepEqual(page.body, f.apiPage, path);
    assert.match(policy(page), /sandbox allow-scripts/, path);
  }
  assert.doesNotMatch(policy(await f.send('/')), /sandbox|unsafe-eval/, "the game's own pages are as they were");

  const yaml = await f.send('/api/asyncapi.yaml', 'GET', { 'accept-encoding': 'br' });
  assert.equal(yaml.headers['content-type'], 'application/yaml; charset=utf-8');
  assert.equal(yaml.headers['content-encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(yaml.body), f.apiYaml);
  assert.doesNotMatch(policy(yaml), /sandbox/, 'only the page is sandboxed');
  const head = await f.send('/api/asyncapi.yaml', 'HEAD');
  assert.equal(head.headers['content-length'], String(f.apiYaml.length));
  assert.equal(head.body.length, 0);
  assert.equal((await f.send('/api/asyncapi.yaml', 'GET', { 'if-none-match': yaml.headers.etag! })).status, 304);

  // Read from disk each time it is asked for, so a build under a running
  // server is served whole, at its new length, and a file that has gone fails
  // that request, and nothing else.
  const longer = Buffer.from('asyncapi: 3.1.0\ninfo:\n  title: Hexagame API\n');
  writeFileSync(join(f.directory, 'api/asyncapi.yaml'), longer);
  const rebuilt = await f.send('/api/asyncapi.yaml');
  assert.deepEqual(rebuilt.body, longer);
  assert.equal(rebuilt.headers['content-length'], String(longer.length));
  assert.equal((await f.send('/api/asyncapi.yaml', 'HEAD')).headers['content-length'], String(longer.length));
  rmSync(join(f.directory, 'api/asyncapi.yaml'));
  assert.equal((await f.send('/api/asyncapi.yaml')).status, 500);
  assert.equal(f.errors.length, 1);
  assert.equal((await f.send('/api/')).status, 200);
  assert.equal((await f.send('/api/nothing.yaml')).status, 404);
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

test("a request that names its game is answered as one that doesn't: this server has every game", async t => {
  const f = await fixture(t);
  const body = (response: { body: Buffer }) => JSON.parse(response.body.toString());
  assert.deepEqual(body(await f.send('/status?game=k7m2p9xwtz')), body(await f.send('/status')));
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
  // /status is advice about this process, whoever asks.
  assert.equal((await f.send(`/status?game=${theirs}`)).status, 200);
});
