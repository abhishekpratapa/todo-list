// The sync status line (src/sync-status.js), checked against the cases every
// implementation shares (test/fixtures/sync-status-lines.json), and the device
// registry behind the hub's tokens (src/devices.js).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tmp } from './support/helpers.js';

const { statusLine } = await import('../src/sync-status.js');
const { createDevices, MAX_DEVICES } = await import('../src/devices.js');

const CASES = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'sync-status-lines.json'), 'utf8'));

test('the status line says the same words for every case', () => {
  const now = Date.parse(CASES.now);
  for (const c of CASES.cases) assert.equal(statusLine(c.status, { now, here: c.here }), c.line, JSON.stringify(c.status));
});

test('device tokens: made one at a time, at most 16, bound once, revoked by key or device, read again when the file changes', () => {
  const file = path.join(tmp, 'registry', 'devices.json');
  const devices = createDevices({ file });
  const made = Array.from({ length: MAX_DEVICES }, (_, i) => devices.add(`device ${i}`));
  assert.equal(new Set(made.map((m) => m.token)).size, MAX_DEVICES);
  assert.throws(() => devices.add('one too many'), (e) => e.code === 'too_many_devices');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const { token } of made) assert.equal(fs.readFileSync(file, 'utf8').includes(token), false);

  const [a, b] = made;
  assert.equal(devices.check(a.token).key, a.entry.key);
  assert.equal(devices.check(`${a.token}x`), null);
  assert.equal(devices.check('not a device token'), null);
  devices.bind(a.entry.key, 'lap-k3x9', 'laptop');
  assert.throws(() => devices.bind(b.entry.key, 'lap-k3x9'), (e) => e.code === 'device_taken');
  assert.equal(devices.byDevice('lap-k3x9').name, 'laptop');
  assert.equal(devices.revoke('lap-k3x9'), true, 'by its device id');
  assert.equal(devices.check(a.token), null);
  assert.equal(devices.revoke(b.entry.key), true, 'by its key');
  assert.equal(devices.revoke(b.entry.key), false);

  // Another process revokes one by changing the file: it holds at the next check.
  const other = createDevices({ file });
  const c = made[2];
  assert.ok(devices.check(c.token));
  other.revoke(c.entry.key);
  assert.equal(devices.check(c.token), null);
  assert.equal('hash' in devices.list()[0], false);
});
