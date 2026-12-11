import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentSecurityPolicy, pageHeaders, sandboxPolicy } from '../backend/headers.ts';

const directives = (policy: string) =>
  Object.fromEntries(policy.split('; ').map(d => [d.split(' ')[0], d.split(' ').slice(1)]));

test('the policy runs only our own script and lets no site frame the game', () => {
  const policy = directives(contentSecurityPolicy('www.example.com'));
  assert.deepEqual(policy['default-src'], ["'none'"]);
  assert.deepEqual(policy['script-src'], ["'self'"], "no 'unsafe-inline', no 'unsafe-eval', no other site");
  assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
  assert.deepEqual(policy['base-uri'], ["'none'"]);
});

test('connections are allowed to this server only, its WebSocket named for older browsers', () => {
  assert.deepEqual(directives(contentSecurityPolicy('www.example.com'))['connect-src'], [
    "'self'",
    'ws://www.example.com',
    'wss://www.example.com',
  ]);
  assert.deepEqual(directives(contentSecurityPolicy('localhost:8787'))['connect-src'], [
    "'self'",
    'ws://localhost:8787',
    'wss://localhost:8787',
  ]);
});

test('a Host header that is not a plain host name never reaches the policy', () => {
  for (const host of [
    undefined,
    '',
    'a.example; script-src *',
    'a.example *',
    "a.example 'unsafe-inline'",
    'a.example,b.example',
    'a.example/x',
    '*',
  ]) {
    assert.deepEqual(directives(contentSecurityPolicy(host))['connect-src'], ["'self'"], String(host));
  }
});

test('every page forbids framing and type sniffing and sends no referrer', () => {
  const headers = pageHeaders('www.example.com');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['content-security-policy'], contentSecurityPolicy('www.example.com'));
});

test('a sandboxed page may compile code, but in an origin of its own that reaches nothing', () => {
  const policy = directives(sandboxPolicy());
  // Without allow-same-origin, it can't read the game's storage, where the seat tokens are.
  assert.deepEqual(policy['sandbox'], ['allow-scripts', 'allow-popups', 'allow-popups-to-escape-sandbox']);
  assert.deepEqual(policy['script-src'], ["'self'", "'unsafe-eval'"], "still no 'unsafe-inline', no other site");
  assert.deepEqual(policy['default-src'], ["'none'"]);
  assert.equal(policy['connect-src'], undefined, 'it fetches nothing, not even from this server');
  assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
  const headers = pageHeaders('www.example.com', true);
  assert.equal(headers['content-security-policy'], sandboxPolicy());
  assert.equal(headers['x-frame-options'], 'DENY');
});
