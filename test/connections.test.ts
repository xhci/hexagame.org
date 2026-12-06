import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { AdmissionQueue } from '../backend/queue.ts';
import {
  AddressCounts,
  AddressRateLimit,
  LoadGate,
  RateLimit,
  JOIN_TIMEOUT,
  TRY_AGAIN_LATER,
  addressKey,
  clientAddress,
  requestUrl,
  requireSeat,
  sameOrigin,
  sendOrDrop,
  upgradeHandler,
} from '../backend/connections.ts';

/**
 * A real HTTP server that lets WebSockets in at /ws the way backend/server.ts
 * does, counting admitted connections the same way.
 */
async function serve(maxConnections: number, maxPerAddress = 1000) {
  const http = createServer((_, response) => response.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  const admitted = new Set<WebSocket>();
  const addresses = new AddressCounts();
  let now = 0;
  const queue = new AdmissionQueue({
    limit: () => maxConnections,
    connections: () => admitted.size,
    connectionsFrom: address => addresses.get(address),
    maxPerAddress,
    now: () => now,
  });
  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    const address = clientAddress(request);
    admitted.add(socket);
    addresses.add(address);
    socket.on('close', () => {
      admitted.delete(socket);
      addresses.remove(address);
    });
  });
  http.on(
    'upgrade',
    upgradeHandler(
      wss,
      '/ws',
      request => queue.redeem(requestUrl(request.url)?.searchParams.get('ticket') ?? '') !== null,
    ),
  );
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const { port } = http.address() as AddressInfo;
  const bareUrl = `ws://127.0.0.1:${port}/ws`;
  const reserve = (address = '127.0.0.1') => {
    now += 600;
    return queue.enter('create', address);
  };
  const ticketUrl = (address = '127.0.0.1') => {
    const status = reserve(address);
    assert.ok(typeof status === 'object' && 'go' in status, 'room is reserved before connecting');
    return `${bareUrl}?ticket=${status.ticket}`;
  };
  // Most transport tests need a single admitted socket.
  const url = ticketUrl();
  return { http, wss, url, bareUrl, ticketUrl, reserve, queue, admitted };
}

async function stop(http: Server, wss: WebSocketServer): Promise<void> {
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  http.closeAllConnections();
  await new Promise(resolve => http.close(resolve));
}

/** Opens a WebSocket; resolves with it, or with the HTTP status if the upgrade is refused. */
function dial(url: string, forwardedFor?: string): Promise<WebSocket | number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, forwardedFor ? { headers: { 'x-forwarded-for': forwardedFor } } : undefined);
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_, response) => {
      resolve(response.statusCode ?? 0);
      response.resume();
      socket.terminate();
    });
    socket.once('error', reject);
  });
}

/**
 * Resolves with the close code if the server closes `socket` within a moment,
 * or null if it stays open.
 */
async function closedWith(socket: WebSocket): Promise<number | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 200);
    socket.once('close', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('missing, invalid, and spent tickets are refused even while there is room', async () => {
  const { http, wss, url, bareUrl, admitted } = await serve(3);
  try {
    for (const target of [bareUrl, `${bareUrl}?ticket=bad`]) {
      const refused = await dial(target);
      assert.ok(refused instanceof WebSocket, 'the browser can read the close code');
      assert.equal(await closedWith(refused), TRY_AGAIN_LATER);
      assert.equal(admitted.size, 0);
    }
    const first = await dial(url);
    assert.ok(first instanceof WebSocket);
    assert.equal(await closedWith(first), null);
    const reused = await dial(url);
    assert.ok(reused instanceof WebSocket);
    assert.equal(await closedWith(reused), TRY_AGAIN_LATER);
    assert.equal(admitted.size, 1);
    assert.equal(await dial(bareUrl.replace('/ws', '/other')), 400);
  } finally {
    await stop(http, wss);
  }
});

test('a bad frame from a turned-away client does not take the server down', async () => {
  const { http, wss, url, ticketUrl, admitted } = await serve(1);
  const { port } = http.address() as AddressInfo;
  let raw: ReturnType<typeof connect> | undefined;
  try {
    const first = await dial(url);
    assert.ok(first instanceof WebSocket);
    // The handshake and an unmasked text frame in one write, so the server
    // reads the frame (and rejects it with an 'error' on the socket) right
    // after turning the socket away.
    raw = connect(port, '127.0.0.1');
    await once(raw, 'connect');
    raw.write(
      Buffer.concat([
        Buffer.from(
          'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        ),
        Buffer.from([0x81, 0x01, 0x61]),
      ]),
    );
    raw.resume();
    await once(raw, 'close');
    const [serverSide] = admitted;
    first.close();
    await once(serverSide, 'close');
    const next = await dial(ticketUrl());
    assert.ok(next instanceof WebSocket, 'the server is still up');
    assert.equal(await closedWith(next), null);
    next.close();
  } finally {
    raw?.destroy();
    await stop(http, wss);
  }
});

test('a refused upgrade whose client has already gone does not take the server down', async () => {
  const wss = new WebSocketServer({ noServer: true });
  const handler = upgradeHandler(wss, '/ws', () => false);
  // Node takes its own 'error' listener off a socket before handing it to
  // 'upgrade', so a failed write here is an uncaught exception unless the
  // refusal listens for it. The client resetting the connection fails the write.
  const refusals: [string, Record<string, string>][] = [
    ['/other', {}],
    ['/ws', { host: 'game.example', origin: 'https://evil.example' }],
  ];
  try {
    for (const [url, headers] of refusals) {
      const socket = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        },
      });
      handler({ url, headers } as unknown as IncomingMessage, socket, Buffer.alloc(0));
      // Not `once` from node:events: it rejects when the emitter has an 'error'.
      await new Promise(resolve => socket.on('close', resolve));
      assert.ok(socket.destroyed);
    }
  } finally {
    wss.close();
  }
});

test('a waiting ticket cannot connect until a slot is free', async () => {
  const { http, wss, url, bareUrl, reserve, queue, admitted } = await serve(1);
  try {
    const first = await dial(url);
    assert.ok(first instanceof WebSocket);
    const waiting = reserve('another-address');
    assert.ok(typeof waiting === 'object' && 'position' in waiting);
    const turnedAway = await dial(`${bareUrl}?ticket=${waiting.ticket}`);
    assert.ok(turnedAway instanceof WebSocket);
    assert.equal(await closedWith(turnedAway), TRY_AGAIN_LATER);
    const [serverSide] = admitted;
    first.close();
    await once(serverSide, 'close');
    // A later ticket request advances the fixture clock and settles the queue.
    const later = reserve('third-address');
    assert.ok(typeof later === 'object' && 'position' in later);
    assert.ok('go' in queue.check(waiting.ticket)!);
    const next = await dial(`${bareUrl}?ticket=${waiting.ticket}`);
    assert.ok(next instanceof WebSocket);
    assert.equal(await closedWith(next), null);
    assert.equal(admitted.size, 1);
  } finally {
    await stop(http, wss);
  }
});

test('a ticket is not spent on an upgrade whose handshake fails', async () => {
  const { http, wss, url } = await serve(1);
  const { port } = http.address() as AddressInfo;
  try {
    // No Sec-WebSocket-Key: ws refuses the handshake without spending room.
    const raw = connect(port, '127.0.0.1');
    await once(raw, 'connect');
    const target = new URL(url);
    raw.write(
      [
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    );
    const [reply] = await once(raw, 'data');
    assert.match(String(reply), /^HTTP\/1\.1 400/);
    raw.destroy();
    const ticketed = await dial(url);
    assert.ok(ticketed instanceof WebSocket);
    assert.equal(await closedWith(ticketed), null, 'the original ticket still works');
  } finally {
    await stop(http, wss);
  }
});

test('a turned-away client that never finishes closing does not hold a slot', async () => {
  const { http, wss, url, ticketUrl, admitted } = await serve(1);
  const { port } = http.address() as AddressInfo;
  let raw: ReturnType<typeof connect> | undefined;
  try {
    const first = await dial(url);
    assert.ok(first instanceof WebSocket);
    // A client that completes the handshake and then never reads again, so
    // it never answers the server's close.
    raw = connect(port, '127.0.0.1');
    await once(raw, 'connect');
    raw.write(
      'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await once(raw, 'data');
    raw.pause();
    assert.equal(wss.clients.size, 2, 'the stalled socket is still open');

    const [serverSide] = admitted;
    first.close();
    await once(serverSide, 'close');
    const next = await dial(ticketUrl());
    assert.ok(next instanceof WebSocket);
    assert.equal(await closedWith(next), null, 'the free slot is given out although the stalled socket lingers');
    next.close();
  } finally {
    raw?.destroy();
    await stop(http, wss);
  }
});

test('address limits include reservations and connections, and others still get in', async () => {
  const { http, wss, url, ticketUrl, reserve, admitted } = await serve(10, 2);
  try {
    const first = await dial(url);
    assert.ok(first instanceof WebSocket);
    const secondUrl = ticketUrl();
    assert.equal(reserve(), 'too-many-from-address', 'the outstanding reservation counts');
    const second = await dial(secondUrl);
    assert.ok(second instanceof WebSocket);
    assert.equal(reserve(), 'too-many-from-address', 'redeeming does not free an address slot');
    const other = await dial(ticketUrl('203.0.113.2'), '203.0.113.2');
    assert.ok(other instanceof WebSocket);
    assert.equal(await closedWith(other), null);
    assert.equal(admitted.size, 3);
    const [serverSide] = admitted;
    first.close();
    await once(serverSide, 'close');
    assert.ok((await dial(ticketUrl())) instanceof WebSocket, 'a freed slot can be reserved again');
  } finally {
    await stop(http, wss);
  }
});

test('a socket that never takes a seat is closed; one that does is kept', async () => {
  const { http, wss, url, ticketUrl } = await serve(10);
  try {
    const seated = new Set<WebSocket>();
    wss.on('connection', (socket: WebSocket) => requireSeat(socket, () => seated.has(socket), 100));
    const accepted = once(wss, 'connection');
    const idle = await dial(url);
    assert.ok(idle instanceof WebSocket);
    await accepted;

    const acceptedPlayer = once(wss, 'connection');
    const player = await dial(ticketUrl());
    assert.ok(player instanceof WebSocket);
    const [serverSide] = (await acceptedPlayer) as [WebSocket];
    seated.add(serverSide);

    const [code] = await once(idle, 'close');
    assert.equal(code, JOIN_TIMEOUT);
    assert.equal(await closedWith(player), null);
    player.close();
  } finally {
    await stop(http, wss);
  }
});

test('client addresses: forwarded only from loopback, last entry, IPv6 by /48', () => {
  const request = (remoteAddress: string, forwarded?: string) =>
    ({
      socket: { remoteAddress },
      headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
    }) as unknown as IncomingMessage;
  assert.equal(clientAddress(request('127.0.0.1', '203.0.113.5')), '203.0.113.5');
  assert.equal(clientAddress(request('::1', '1.1.1.1, 203.0.113.5')), '203.0.113.5');
  assert.equal(clientAddress(request('::ffff:127.0.0.1', '203.0.113.5')), '203.0.113.5');
  assert.equal(clientAddress(request('127.0.0.1')), '127.0.0.1', 'no header: the peer itself');
  assert.equal(
    clientAddress(request('198.51.100.7', '203.0.113.5')),
    '198.51.100.7',
    'a non-proxy peer cannot claim an address',
  );

  assert.equal(addressKey('::ffff:198.51.100.7'), '198.51.100.7');
  assert.equal(addressKey('2001:db8:85a3:12:8a2e:370:7334:1'), '2001:db8:85a3::/48');
  assert.equal(addressKey('2001:db8:85a3:12::1'), '2001:db8:85a3::/48', 'same /48 as above');
  assert.equal(addressKey('2001:db8:85a3:ffff::1'), '2001:db8:85a3::/48', 'another /64 in the same /48');
  assert.equal(addressKey('2001:db8:85a4::1'), '2001:db8:85a4::/48', 'the next /48 is another address');
  assert.equal(addressKey('2001:db8::1'), '2001:db8:0::/48');
  assert.equal(addressKey('fe80::1%eth0'), 'fe80:0:0::/48');
  assert.equal(addressKey('2001:0DB8:0000:0001::'), '2001:db8:0::/48');
});

test('a load gate closes at its limit and opens again only below the lower level', () => {
  const gate = new LoadGate(4, 3);
  assert.equal(gate.open, true);
  gate.update(3);
  assert.equal(gate.open, true);
  gate.update(4);
  assert.equal(gate.open, false, 'paused at the limit');
  gate.update(3);
  assert.equal(gate.open, false, 'still paused between the two levels');
  gate.update(4);
  gate.update(2);
  assert.equal(gate.open, true, 'resumed below the lower level');
  gate.update(3);
  assert.equal(gate.open, true, 'stays open until the limit again');
  assert.throws(() => new LoadGate(4, 4), /below/);
});

test('a client that stops reading is dropped once its unsent bytes pass the limit', async () => {
  const { http, wss, url } = await serve(10);
  try {
    const limit = 16 * 1024;
    const accepted = once(wss, 'connection');
    const client = await dial(url);
    assert.ok(client instanceof WebSocket);
    // The client stops reading; what the server sends piles up, first in the
    // kernel's buffers and then in the server socket's own.
    client.pause();
    const [serverSide] = (await accepted) as [WebSocket];
    const chunk = 'x'.repeat(8 * 1024);
    let sent = 0;
    let dropped = false;
    while (!dropped && sent < 100_000) {
      // Each round lets the socket flush what the kernel will take.
      await new Promise(resolve => setImmediate(resolve));
      const before = serverSide.bufferedAmount;
      if (sendOrDrop(serverSide, chunk, limit)) {
        sent++;
        continue;
      }
      assert.ok(before > limit, 'dropped only once over the limit');
      dropped = true;
    }
    assert.ok(dropped, `still connected after ${sent} messages`);
    assert.ok(serverSide.readyState === WebSocket.CLOSING || serverSide.readyState === WebSocket.CLOSED);
    // Terminated, not closed politely: the client sees an abnormal close.
    const closed = once(client, 'close');
    client.resume();
    const [code] = await closed;
    assert.equal(code, 1006);
  } finally {
    await stop(http, wss);
  }
});

test('a client that keeps reading is not dropped', async () => {
  const { http, wss, url } = await serve(10);
  try {
    const accepted = once(wss, 'connection');
    const client = await dial(url);
    assert.ok(client instanceof WebSocket);
    const [serverSide] = (await accepted) as [WebSocket];
    let received = 0;
    client.on('message', () => received++);
    const chunk = 'x'.repeat(8 * 1024);
    for (let i = 0; i < 200; i++) {
      assert.ok(sendOrDrop(serverSide, chunk, 16 * 1024), `dropped at message ${i}`);
      // A reader keeps up when the sender waits for it, as game traffic does.
      while (serverSide.bufferedAmount > 0) await new Promise(resolve => setTimeout(resolve, 1));
    }
    while (received < 200) await new Promise(resolve => setTimeout(resolve, 1));
    assert.equal(serverSide.readyState, WebSocket.OPEN);
    client.close();
  } finally {
    await stop(http, wss);
  }
});

test('a rate limit allows a burst, then only what refills', () => {
  let now = 0;
  const limit = new RateLimit(2, 3, () => now);
  assert.deepEqual([limit.take(), limit.take(), limit.take(), limit.take()], [true, true, true, false]);
  now = 0.4;
  assert.equal(limit.take(), false, 'less than one token back');
  now = 0.5;
  assert.equal(limit.take(), true);
  assert.equal(limit.take(), false);
  now = 100;
  assert.deepEqual(
    [limit.take(), limit.take(), limit.take(), limit.take()],
    [true, true, true, false],
    'never more than the burst',
  );
});

test('a request target that is not a URL is refused, not thrown on', async () => {
  assert.equal(requestUrl('//'), null);
  assert.equal(requestUrl('/queue/abc?kind=join')?.pathname, '/queue/abc');
  assert.equal(requestUrl('/ws?ticket=abc')?.searchParams.get('ticket'), 'abc');
  assert.equal(requestUrl(undefined)?.pathname, '/');

  // Node's parser hands such a target to the listener as is.
  const http = createServer((request, response) => response.writeHead(requestUrl(request.url) ? 200 : 400).end());
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const socket = connect((http.address() as AddressInfo).port, '127.0.0.1');
  socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  let answer = '';
  socket.on('data', chunk => (answer += chunk));
  await once(socket, 'close');
  http.close();
  assert.match(answer, /^HTTP\/1\.1 400 /);
});

test('a request is from our own pages if its Origin names the host it was sent to, or it has none', () => {
  const from = (origin: string | undefined, host = 'www.example.com') =>
    sameOrigin({ headers: { host, ...(origin === undefined ? {} : { origin }) } } as IncomingMessage);
  assert.equal(from(undefined), true, 'not a browser page');
  assert.equal(from('https://www.example.com'), true);
  assert.equal(from('https://WWW.Example.com', 'WWW.example.com'), true, 'host names are not case-sensitive');
  assert.equal(from('http://localhost:8787', 'localhost:8787'), true);
  assert.equal(from('https://evil.example'), false);
  assert.equal(from('https://www.example.com.evil.example'), false);
  assert.equal(from('https://example.com'), false, 'another host of the same site is still another origin');
  assert.equal(from('http://localhost:9999', 'localhost:8787'), false, 'another port');
  assert.equal(from('null'), false, 'a sandboxed frame or a local file');
  assert.equal(from(''), false);
});

test("a WebSocket opened by another site's page is refused before it is counted", async () => {
  const { http, wss, url, bareUrl, ticketUrl, admitted } = await serve(10);
  const open = (origin: string) =>
    new Promise<WebSocket | number>((resolve, reject) => {
      const socket = new WebSocket(url, { origin });
      socket.once('open', () => resolve(socket));
      socket.once('unexpected-response', (_, response) => {
        resolve(response.statusCode ?? 0);
        response.resume();
        socket.terminate();
      });
      socket.once('error', reject);
    });
  try {
    assert.equal(await open('https://evil.example'), 403);
    assert.equal(admitted.size, 0);
    assert.ok(
      (await open(new URL(bareUrl.replace('ws:', 'http:')).origin)) instanceof WebSocket,
      'our own page gets in',
    );
    assert.ok((await dial(ticketUrl())) instanceof WebSocket, 'so does a client that is not a browser');
    assert.equal(admitted.size, 2);
  } finally {
    await stop(http, wss);
  }
});

test('each address has its own rate limit, and only so many addresses are remembered', () => {
  let now = 0;
  const limits = new AddressRateLimit(1, 2, 2, () => now);
  assert.deepEqual([limits.take('a'), limits.take('a'), limits.take('a')], [true, true, false], 'a burst of two');
  assert.equal(limits.take('b'), true, 'another address is not affected');
  now = 1;
  assert.deepEqual([limits.take('a'), limits.take('a')], [true, false], 'one a second after that');

  // A third address pushes out the least recently used, which starts afresh.
  limits.take('c');
  assert.deepEqual([limits.take('b'), limits.take('b'), limits.take('b')], [true, true, false]);
});

test('asking whether an address has a token spends nothing', () => {
  let now = 0;
  const limits = new AddressRateLimit(1, 1, 10, () => now);
  assert.equal(limits.has('a'), true);
  assert.equal(limits.has('a'), true, 'asking twice is still yes');
  assert.equal(limits.take('a'), true);
  assert.equal(limits.has('a'), false, 'spent');
  now = 1;
  assert.equal(limits.has('a'), true, 'refilled');
});
