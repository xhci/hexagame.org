import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueueClient, QueueRequestError, REQUEST_TIMEOUT_MS, type QueuePosition } from '../web/src/queue.ts';
import { AdmissionQueue } from '../backend/queue.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const response = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

const waiting = (ticket: string, position = 1) => ({ ticket, position, checkAgainMs: 15_000 });
const go = (ticket: string) => ({ ticket, go: true, reservedForMs: 20_000 });

function fixture(autoRelease = true) {
  const requests: { url: string; init?: RequestInit; result: ReturnType<typeof deferred<Response>> }[] = [];
  const timers = new Map<() => void, number>();
  const admitted: QueuePosition<string>[] = [];
  const errors: unknown[] = [];
  const queue = new QueueClient<string>({
    changed() {},
    admitted: position => admitted.push(position),
    failed: (_, error) => errors.push(error),
    fetch: async (url, init) => {
      const result = deferred<Response>();
      requests.push({ url: String(url), init, result });
      if (autoRelease && init?.method === 'DELETE') result.resolve(response(null, 204));
      return result.promise;
    },
    random: () => 0.5,
    schedule: (run, ms) => {
      timers.set(run, ms);
      return () => {
        timers.delete(run);
      };
    },
  });
  return { queue, requests, timers, admitted, errors };
}

for (const staleStatus of [waiting('old'), go('old')]) {
  test(`canceled POST cannot replace a newer ticket (${'go' in staleStatus ? 'admitted' : 'waiting'})`, async () => {
    const f = fixture();
    const old = f.queue.enter('create', 'old submission');
    f.queue.leave();
    const next = f.queue.enter('create', 'new submission');
    f.requests[1].result.resolve(response(waiting('new', 2)));
    await next;
    f.requests[0].result.resolve(response(staleStatus));
    await old;
    assert.equal(f.queue.state?.ticket, 'new');
    assert.equal(f.queue.state?.message, 'new submission');
    assert.equal(f.queue.state?.position, 2);
    assert.equal(f.admitted.length, 0);
    assert.ok(f.requests.some(r => r.url === '/queue/old' && r.init?.method === 'DELETE'));
    assert.equal(f.timers.size, 1);
  });
}

test('a rejected canceled POST cannot clear a new attempt or report an error', async () => {
  const f = fixture();
  const old = f.queue.enter('return', 'old', { gameId: 'game', token: 'secret' });
  f.queue.leave();
  const next = f.queue.enter('join', 'new');
  f.requests[0].result.reject(new Error('network failed'));
  await old;
  assert.equal(f.queue.state?.message, 'new');
  assert.deepEqual(f.errors, []);
  f.requests[1].result.resolve(response(go('new')));
  await next;
  assert.equal(f.admitted[0].message, 'new');
});

for (const status of [200, 404, 503]) {
  test(`an old poll cannot admit, restart, or reschedule a new attempt (HTTP ${status})`, async () => {
    const f = fixture();
    const entered = f.queue.enter('create', 'old');
    f.requests[0].result.resolve(response(waiting('old')));
    await entered;
    const check = f.queue.check();
    f.queue.leave();
    const next = f.queue.enter('join', 'new');
    const newRequest = f.requests.at(-1)!;
    f.requests[1].result.resolve(response(go('old'), status));
    await check;
    assert.equal(f.queue.state?.message, 'new');
    assert.equal(f.admitted.length, 0);
    assert.equal(f.timers.size, 0);
    // The old poll's finally must not reset the new attempt's checking flag.
    newRequest.result.resolve(response(waiting('new')));
    await next;
    const currentCheck = f.queue.check();
    const pollCount = f.requests.length;
    await f.queue.check();
    assert.equal(f.requests.length, pollCount);
    f.requests.at(-1)!.result.resolve(response(go('new')));
    await currentCheck;
    assert.equal(f.admitted[0].ticket, 'new');
    assert.equal(f.timers.size, 0);
  });
}

test('cancellation while a poll body is decoding ignores its admission', async () => {
  const f = fixture();
  const entered = f.queue.enter('create', 'old');
  f.requests[0].result.resolve(response(waiting('old')));
  await entered;
  const body = deferred<unknown>();
  const decoding = deferred<void>();
  const check = f.queue.check();
  f.requests[1].result.resolve({
    ok: true,
    status: 200,
    json: () => {
      decoding.resolve();
      return body.promise;
    },
  } as Response);
  await decoding.promise;
  f.queue.leave();
  const next = f.queue.enter('create', 'new');
  const request = f.requests.at(-1)!;
  body.resolve(go('old'));
  await check;
  assert.equal(f.admitted.length, 0);
  request.result.resolve(response(waiting('new')));
  await next;
  assert.equal(f.queue.state?.ticket, 'new');
});

test('an expired ticket is retaken with its return credentials and intent', async () => {
  const f = fixture();
  const seat = { gameId: 'game', token: 'secret' };
  const entered = f.queue.enter('return', 'resume', seat);
  f.requests[0].result.resolve(response(waiting('old')));
  await entered;
  const check = f.queue.check();
  f.requests[1].result.resolve(response({}, 404));
  await new Promise(resolve => setImmediate(resolve));
  const retake = f.requests.at(-1)!;
  assert.equal(retake.url, '/queue?kind=return&game=game');
  assert.deepEqual(JSON.parse(retake.init!.body as string), seat);
  retake.result.resolve(response(go('new')));
  await check;
  assert.equal(f.admitted[0].message, 'resume');
  assert.equal(f.admitted[0].ticket, 'new');
});

test('leaving cancels scheduled checks and releases a ticket on page exit', async () => {
  const f = fixture();
  const entered = f.queue.enter('join', 'join');
  f.requests[0].result.resolve(response({ ticket: 'ticket', position: 20, checkAgainMs: 60_000 }));
  await entered;
  assert.deepEqual([...f.timers.values()], [60_000]);
  const staleTimer = [...f.timers.keys()][0];
  f.queue.leave(true);
  const count = f.requests.length;
  staleTimer();
  assert.equal(f.requests.length, count);
  assert.equal(f.timers.size, 0);
  assert.equal(f.queue.state, null);
  assert.equal(f.requests.at(-1)?.init?.keepalive, true);
});

for (const known of [false, true]) {
  for (const room of [false, true]) {
    test(`replacement return waits for cleanup (${known ? 'known' : 'pending'} ticket, ${room ? 'admitted' : 'waiting'})`, async () => {
      let capacity = !known && room ? 10 : 0;
      const server = new AdmissionQueue({
        limit: () => capacity,
        connections: () => 0,
        connectionsFrom: () => 0,
        maxPerAddress: 10,
      });
      const requests: { method: string; finish: () => void; keepalive?: boolean }[] = [];
      const admitted: QueuePosition<string>[] = [];
      const client = new QueueClient<string>({
        changed() {},
        admitted: position => admitted.push(position),
        failed: (_, error) => assert.fail(String(error)),
        schedule: () => () => {},
        fetch: async (url, init) => {
          const result = deferred<Response>();
          if (init?.method === 'POST') {
            const seat = JSON.parse(String(init.body));
            const status = server.enter('return', 'address', `${seat.gameId}:${seat.token}`);
            requests.push({ method: 'POST', finish: () => result.resolve(response(status)) });
          } else if (init?.method === 'DELETE') {
            requests.push({
              method: 'DELETE',
              keepalive: init.keepalive,
              finish: () => {
                server.leave(String(url).split('/').at(-1)!);
                result.resolve(response(null, 204));
              },
            });
          } else assert.fail('Unexpected request');
          return result.promise;
        },
      });
      const seat = { gameId: 'game', token: 'secret' };
      const old = client.enter('return', 'old', seat);
      if (known) {
        requests[0].finish();
        await old;
      }
      capacity = room ? 10 : 0;
      client.leave(true);
      const next = client.enter('return', 'new', seat);
      assert.equal(requests.filter(r => r.method === 'POST').length, 1);
      if (!known) requests[0].finish();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(
        requests.map(r => r.method),
        ['POST', 'DELETE'],
      );
      assert.equal(requests[1].keepalive, true);
      requests[1].finish();
      await old;
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(
        requests.map(r => r.method),
        ['POST', 'DELETE', 'POST'],
      );
      requests[2].finish();
      await next;
      const current = room ? admitted[0] : client.state;
      assert.equal(current?.message, 'new');
      assert.ok(server.check(current!.ticket), 'cleanup must not delete the replacement ticket');
      assert.equal(server.length(), 1);
      assert.equal(admitted.length, room ? 1 : 0);
      if (room) assert.equal(server.redeem(current!.ticket), 'return');
    });
  }
}

test('failed return requests unblock replacements and skip canceled queued attempts', async () => {
  const f = fixture();
  const seat = { gameId: 'game', token: 'secret' };
  const old = f.queue.enter('return', 'old', seat);
  const skipped = f.queue.enter('return', 'skipped', seat);
  const next = f.queue.enter('return', 'new', seat);
  assert.equal(f.requests.length, 1);
  f.requests[0].result.reject(new Error('network failed'));
  await old;
  await skipped;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 2);
  f.requests[1].result.resolve(response(go('new')));
  await next;
  assert.deepEqual(f.errors, []);
  assert.equal(f.admitted.length, 1);
  assert.equal(f.admitted[0].message, 'new');
});

test('failed return cleanup does not block a replacement', async () => {
  const f = fixture(false);
  const seat = { gameId: 'game', token: 'secret' };
  const old = f.queue.enter('return', 'old', seat);
  f.requests[0].result.resolve(response(waiting('old')));
  await old;
  const next = f.queue.enter('return', 'new', seat);
  assert.equal(f.requests[1].init?.method, 'DELETE');
  assert.equal(f.requests.length, 2);
  f.requests[1].result.reject(new Error('network failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 3);
  f.requests[2].result.resolve(response(go('new')));
  await next;
  assert.deepEqual(f.errors, []);
  assert.equal(f.admitted[0].message, 'new');
});

test("a ticket taken by a page that is reloading for the server's release is given back, and nothing is done with it", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const said: unknown[] = [],
    admitted: unknown[] = [];
  let reloading = true,
    inLine = false;
  const queue = new QueueClient<string>({
    changed() {},
    admitted: position => admitted.push(position),
    failed() {},
    release: (release, position) => {
      said.push([release, position.ticket, position.message]);
      return reloading;
    },
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      if (init?.method === 'DELETE') return response(null);
      const status = inLine && init?.method === 'POST' ? waiting('t1') : go('t1');
      return response({ ...status, release: 'bbb222' });
    },
    schedule: () => () => {},
  });
  await queue.enter('create', 'submission');
  assert.deepEqual(said, [['bbb222', 't1', 'submission']], 'asked once, with the ticket already known');
  assert.equal(admitted.length, 0);
  assert.equal(queue.state, null);
  assert.deepEqual(
    requests.map(r => [r.url, r.init?.method, r.init?.keepalive]),
    [
      ['/queue?kind=create', 'POST', undefined],
      ['/queue/t1', 'DELETE', true],
    ],
  );

  // A page that stays is admitted as usual.
  reloading = false;
  await queue.enter('create', 'again');
  assert.equal(admitted.length, 1);
  assert.equal(said.length, 2);

  // It is asked when a ticket is taken, and not again when a check on that ticket lets it in.
  inLine = true;
  await queue.enter('create', 'once more');
  assert.equal(said.length, 3);
  assert.equal(admitted.length, 1);
  await queue.check();
  assert.equal(admitted.length, 2);
  assert.equal(said.length, 3);
});

test('a ticket is asked for at an address that names the game it is for', async () => {
  const f = fixture();
  const urls = () => f.requests.filter(r => r.init?.method === 'POST').map(r => r.url);
  // A return is asked for only once the ticket before it has been given back,
  // so wait for the request to be made.
  const taken = async (enter: Promise<void>) => {
    const made = urls().length;
    for (let i = 0; i < 50 && urls().length === made; i++) await new Promise(resolve => setImmediate(resolve));
    f.requests
      .filter(r => r.init?.method === 'POST')
      .at(-1)!
      .result.resolve(response(waiting(`t${made}`)));
    await enter;
  };
  await taken(f.queue.enter('create', 'a new game'));
  await taken(f.queue.enter('join', 'an invite', undefined, 'k7m2p9xwtz'));
  await taken(f.queue.enter('return', 'a seat', { gameId: 'k7m2p9xwtz', token: 'secret' }, 'k7m2p9xwtz'));
  await taken(f.queue.enter('return', 'a seat, its game not said again', { gameId: 'k7m2p9xwtz', rejoin: 'code' }));
  await taken(f.queue.enter('join', 'an odd ID', undefined, 'a&b=c d/?#'));
  assert.deepEqual(urls(), [
    '/queue?kind=create',
    '/queue?kind=join&game=k7m2p9xwtz',
    '/queue?kind=return&game=k7m2p9xwtz',
    '/queue?kind=return&game=k7m2p9xwtz',
    '/queue?kind=join&game=a%26b%3Dc%20d%2F%3F%23',
  ]);
});

// --------------------------------------------------------------- time limits ---

/**
 * A line whose requests end only when the test says so, as on a connection
 * that has stalled. `runOut` is a request's time limit passing. That fails a
 * request the page ends when its time is up, as the browser would. One the
 * page leaves going is unanswered until `answer` is called.
 */
function stalled() {
  interface Request {
    url: string;
    method: string;
    keepalive: boolean;
    /** The time the request was given, if it was given a limit. */
    limit?: number;
    /** Whether the request is ended when that time is up. */
    ended: boolean;
    runOut: () => void;
    answer: (response: Response) => void;
  }
  const requests: Request[] = [];
  const timers: number[] = [];
  const admitted: QueuePosition<string>[] = [];
  const errors: unknown[] = [];
  const answers: Response[] = [];
  let made: { ms: number; controller: AbortController } | undefined;
  const queue = new QueueClient<string>({
    changed() {},
    admitted: position => admitted.push(position),
    failed: (_, error) => errors.push(error),
    random: () => 0.5,
    schedule: (_, ms) => {
      timers.push(ms);
      return () => {};
    },
    timeLimit: ms => {
      made = { ms, controller: new AbortController() };
      return made.controller.signal;
    },
    fetch: (url, init) => {
      // The limit made just before a request is that request's.
      const limit = made;
      made = undefined;
      const ready = answers.shift();
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The request took too long.', 'TimeoutError')),
        );
        requests.push({
          url: String(url),
          method: init?.method ?? 'GET',
          keepalive: !!init?.keepalive,
          limit: limit?.ms,
          ended: !!init?.signal,
          runOut: () => limit?.controller.abort(new DOMException('The request took too long.', 'TimeoutError')),
          answer: resolve,
        });
        if (ready) resolve(ready);
      });
    },
  });
  /** The next requests are answered at once with these, in order. Any after them stall. */
  const answer = (...next: Response[]) => answers.push(...next);
  return { queue, requests, timers, admitted, errors, answer };
}

const settled = () => new Promise(resolve => setImmediate(resolve));

test('every request to the line has ten seconds, but for the one that gives a ticket back as the page goes', async () => {
  const f = stalled();
  f.answer(response(waiting('t1')), response(waiting('t1')));
  await f.queue.enter('join', 'an invite', undefined, 'game');
  await f.queue.check();
  f.queue.leave();
  f.answer(response(waiting('t2')));
  await f.queue.enter('return', 'a seat', { gameId: 'game', token: 'secret' });
  f.queue.leave(true);
  await settled();
  assert.deepEqual(
    f.requests.map(r => [r.method, r.url, r.limit, r.ended ? 'ended' : 'left to finish']),
    [
      // A create or a join may have made a ticket by then, which has to be given back.
      ['POST', '/queue?kind=join&game=game', REQUEST_TIMEOUT_MS, 'left to finish'],
      ['GET', '/queue/t1', REQUEST_TIMEOUT_MS, 'ended'],
      ['DELETE', '/queue/t1', REQUEST_TIMEOUT_MS, 'ended'],
      ['POST', '/queue?kind=return&game=game', REQUEST_TIMEOUT_MS, 'ended'],
      // Nothing waits on this one, and it has to outlive the page.
      ['DELETE', '/queue/t2', undefined, 'left to finish'],
    ],
  );
  assert.equal(REQUEST_TIMEOUT_MS, 10_000);
  assert.equal(f.requests.at(-1)!.keepalive, true);
});

test('a create or a join that runs out of time fails for the caller to try again, and a ticket it brings late is given back', async () => {
  for (const kind of ['create', 'join'] as const) {
    const f = stalled();
    const place = () => f.queue.state;
    void f.queue.enter(kind, 'first try', undefined, kind === 'join' ? 'game' : undefined);
    await settled();
    assert.equal(f.errors.length, 0, 'still waiting');
    f.requests[0].runOut();
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0] instanceof QueueRequestError, false, 'not a refusal, which would end the attempt');
    assert.equal(place(), null);

    // The caller's next try has its ticket when the first request is answered after all.
    f.answer(response(waiting('second')));
    await f.queue.enter(kind, 'second try', undefined, kind === 'join' ? 'game' : undefined);
    f.requests[0].answer(response(waiting('first')));
    await settled();
    assert.deepEqual(
      f.requests.slice(2).map(r => [r.method, r.url]),
      [['DELETE', '/queue/first']],
      'the ticket nobody holds is given back',
    );
    assert.equal(place()?.ticket, 'second');
    assert.equal(place()?.message, 'second try');
    assert.equal(f.errors.length, 1);
    assert.equal(f.admitted.length, 0);
  }
});

test('a late answer that is a refusal, or a time limit that passes after the answer, changes nothing', async () => {
  const f = stalled();
  void f.queue.enter('create', 'first try');
  await settled();
  f.requests[0].runOut();
  f.requests[0].answer(response({ error: 'The line is full.' }, 503));
  await settled();
  assert.equal(f.requests.length, 1, 'there is no ticket to give back');
  assert.equal(f.errors.length, 1);

  f.answer(response(waiting('t1')));
  await f.queue.enter('create', 'second try');
  f.requests[1].runOut();
  assert.equal(f.queue.state?.ticket, 't1', 'the place in line is kept');
  assert.equal(f.errors.length, 1);
});

test('each request that runs out of time gives the next twice as long, up to eight times, until one is answered', async () => {
  const f = stalled();
  const limits = () => f.requests.map(r => r.limit);
  for (let i = 0; i < 5; i++) {
    void f.queue.enter('create', `try ${i}`);
    await settled();
    f.requests.at(-1)!.runOut();
  }
  assert.deepEqual(limits(), [10_000, 20_000, 40_000, 80_000, 80_000]);

  // An answer in time, even a place far back in the line, says the server is heard again.
  f.answer(response({ ticket: 't1', position: 30, checkAgainMs: 60_000 }));
  await f.queue.enter('create', 'heard');
  const check = f.queue.check();
  await settled();
  assert.deepEqual(limits().slice(5), [80_000, 10_000]);

  // A check that runs out of time counts too, and so does a return's request.
  f.requests.at(-1)!.runOut();
  await check;
  f.queue.leave();
  const back = f.queue.enter('return', 'a seat', { gameId: 'game', token: 'secret' });
  await settled();
  f.requests.at(-1)!.runOut();
  await back;
  void f.queue.enter('create', 'again');
  await settled();
  assert.deepEqual(
    f.requests.slice(7).map(r => [r.method, r.limit]),
    [
      ['DELETE', 10_000],
      ['POST', 20_000],
      ['POST', 40_000],
    ],
    'giving a ticket back always has ten seconds: nothing needs its answer',
  );
});

test('a check on a place in line that runs out of time is made again in fifteen seconds, and the place is kept', async () => {
  const f = stalled();
  f.answer(response({ ticket: 't1', position: 30, checkAgainMs: 60_000 }));
  await f.queue.enter('join', 'an invite', undefined, 'game');
  assert.deepEqual(f.timers, [60_000]);
  const check = f.queue.check();
  await settled();
  f.requests[1].runOut();
  await check;
  assert.deepEqual(f.timers, [60_000, 15_000]);
  assert.equal(f.queue.state?.ticket, 't1');
  assert.deepEqual(f.errors, []);

  f.answer(response(go('t1')));
  await f.queue.check();
  assert.equal(f.admitted[0].ticket, 't1');
});

test('a return is not held up for good by a ticket that can’t be given back', async () => {
  const f = stalled();
  const seat = { gameId: 'game', token: 'secret' };
  f.answer(response(waiting('old')));
  await f.queue.enter('return', 'old', seat);
  const next = f.queue.enter('return', 'new', seat);
  await settled();
  assert.deepEqual(
    f.requests.map(r => r.method),
    ['POST', 'DELETE'],
    'the next ticket waits for the old one to be given back',
  );
  f.requests[1].runOut();
  await settled();
  assert.deepEqual(
    f.requests.map(r => r.method),
    ['POST', 'DELETE', 'POST'],
  );
  f.requests[2].runOut();
  await next;
  assert.equal(f.errors.length, 1, 'and if that stalls too, the caller hears');
});
