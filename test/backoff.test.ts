import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RECONNECT_BASE_MS, RECONNECT_CAP_MS, backoff } from '../web/src/backoff.ts';

test('reconnect delays stay between zero and a ceiling that doubles up to the cap', () => {
  // The largest random number shows the ceiling itself.
  const top = backoff(RECONNECT_BASE_MS, RECONNECT_CAP_MS, () => 0.999999);
  const ceilings = Array.from({ length: 10 }, () => top.next());
  assert.deepEqual(ceilings, [999, 1999, 3999, 7999, 15999, 29999, 29999, 29999, 29999, 29999]);
  const delays = backoff();
  for (let i = 0; i < 1000; i++) {
    const delay = delays.next();
    assert.ok(Number.isInteger(delay) && delay >= 0 && delay < RECONNECT_CAP_MS, `delay ${delay}`);
  }
});

test('reconnect delays are jittered', () => {
  const delays = backoff();
  for (let i = 0; i < 10; i++) delays.next(); // up at the cap
  const seen = new Set(Array.from({ length: 50 }, () => delays.next()));
  assert.ok(seen.size > 40, `only ${seen.size} different delays in 50`);
  // Two clients that drop together do not retry together.
  const a = backoff();
  const b = backoff();
  const together = Array.from({ length: 20 }, () => a.next() === b.next()).filter(Boolean).length;
  assert.ok(together < 5);
});

test('reconnect delays start over after a successful connection', () => {
  const delays = backoff(RECONNECT_BASE_MS, RECONNECT_CAP_MS, () => 0.999999);
  for (let i = 0; i < 8; i++) delays.next();
  assert.equal(delays.next(), RECONNECT_CAP_MS - 1);
  delays.reset();
  assert.equal(delays.next(), RECONNECT_BASE_MS - 1);
  assert.equal(delays.next(), 2 * RECONNECT_BASE_MS - 1);
});
