import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { DiskGate, freeSpace } from '../backend/disk.ts';

test('the disk gate closes below its minimum, opens again a tenth above it, and says so each time', t => {
  const said = [t.mock.method(console, 'warn', () => {}), t.mock.method(console, 'log', () => {})];
  const times = () => said.map(method => method.mock.callCount());
  const MB = 2 ** 20;
  let free = 500 * MB;
  const gate = new DiskGate(500 * MB, () => free);
  const at = (megabytes: number) => {
    free = megabytes * MB;
    gate.check();
    return gate.open;
  };
  assert.equal(gate.open, true, 'open until the disk is looked at');
  assert.equal(at(500), true, 'just enough');
  assert.deepEqual(times(), [0, 0]);
  assert.equal(at(499), false, 'too little');
  assert.equal(at(549), false, 'still closed between the two');
  assert.deepEqual(times(), [1, 0], 'said once, not at every look');
  assert.match(String(said[0].mock.calls[0].arguments[0]), /499 MB/);
  assert.equal(at(550), true, 'a tenth above');
  assert.equal(at(500), true, 'stays open until the minimum again');
  assert.deepEqual(times(), [1, 1]);
});

test('free space is that of the disk a directory is on', () => {
  assert.ok(freeSpace(tmpdir()) >= 0);
  assert.throws(() => freeSpace('/no/such/directory'), /ENOENT/);
});
