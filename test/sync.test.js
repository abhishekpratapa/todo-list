// Sync on the hub (docs/SYNC.md, sections 11 to 15): devices with tokens of
// their own say hello, push what the hub lacks of their logs, and pull what they
// lack of the others. Covered here, against a real hub on port 7484 reached
// through a stand-in for `tailscale serve` on 7485:
//   - pairing: device tokens made, kept only as hashes, bound at the first hello, revoked at once;
//   - a first sync, with the backups on both sides, and numbers for what a device made offline;
//   - syncs broken off at every step, and repeated, which the next sync finishes, adding nothing twice;
//   - the limits on what a device may send, and versions that don't match;
//   - copies and restored devices, noticed before anything is exchanged, and repair;
//   - clocks a day ahead;
//   - three devices editing and syncing at random through a relay that loses answers, converging.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { OWNER, PHONE_IP, TAILNET, boot, store, tmp } from './support/helpers.js';
import { DiskDevice, createRelay, hashOf } from './support/sync.js';

const history = await import('../src/history.js');
const { createSyncClient, backoff } = await import('../src/sync-client.js');
const { LIMITS } = await import('../src/sync-hub.js');
const { createLocalApi } = await import('../src/local-api.js');
const { statusLine } = await import('../src/sync-status.js');
const { LAYOUT } = await import('../src/fold.js');

const HUB_PORT = 7484;
const RELAY_PORT = 7485;

let s;
let relay;
before(async () => {
  store.createTodo({ title: 'Renew passport', priority: 'high' }, 'me');
  store.createTodo({ title: 'Paint the fence' }, 'me');
  s = await boot({ socket: true, port: HUB_PORT, local: (remote) => createLocalApi({ remote, changed() {}, syncStatus: () => null }).route });
  relay = await createRelay(RELAY_PORT, HUB_PORT);
});
after(async () => {
  await relay.close();
  s.close();
});

// Through the relay, as a device on the tailnet would reach the hub.
const viaTailnet = (method, p, token, body) => s.tailnet(method, p, { headers: { authorization: `Bearer ${token}` }, body });
const newToken = async (name) => {
  const res = await viaTailnet('POST', '/api/v1/sync/devices', s.remote.token, name ? { name } : undefined);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.token;
};
const client = (device, token, options = {}) => createSyncClient({ dataDir: device.dir, address: relay.address, token, here: 'this laptop', ...options });
const hubHash = () => hashOf(history.current());
const titles = () => history.current().todos.todos.map((t) => t.title).sort();

test('a device token is made with the shared token, shown once, and kept only as its hash', async () => {
  const token = await newToken('laptop');
  assert.match(token, /^tdv1_[\w-]{43}$/);
  const file = path.join(tmp, fs.readdirSync(tmp).find((f) => /^devices-\d+\.json$/.test(f)));
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.includes(token), false, 'the token itself is not kept');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(text).devices.at(-1).device, null, 'bound to no device until it says hello');

  // Not over the socket, not without a token, and not with a made-up one.
  assert.equal((await s.sock('POST', '/api/v1/sync/devices', { body: {} })).status, 404);
  assert.equal((await s.tailnet('POST', '/api/v1/sync/devices', { body: {} })).status, 401);
  assert.equal((await viaTailnet('POST', '/api/v1/sync/devices', 'tdv1_made-up-made-up-made-up-made-up-made-up00', {})).status, 401);

  // A device token reaches the API as the shared one does.
  const list = await viaTailnet('GET', '/api/v1/tasks', token);
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 2);
  // But only a device token may sync.
  const shared = await viaTailnet('POST', '/api/v1/sync/hello', s.remote.token, { device: 'lap-zz11', layout: LAYOUT, now: new Date().toISOString(), logs: {} });
  assert.equal(shared.status, 403);
  assert.equal(shared.body.error.code, 'device_token_needed');
  // Sync is only over the port: the socket has no hello.
  assert.equal((await s.sock('POST', '/api/v1/sync/hello', { body: {} })).status, 404);
});

test('a first sync: both sides back up, the hub numbers what the device made offline, and they agree', async () => {
  const lap = DiskDevice.create('laptop', 'lap-k3x9');
  lap.make('device.name', { name: 'laptop' });
  const a = lap.make('task.create', { fields: { title: 'Buy paint' } });
  const b = lap.make('task.create', { fields: { title: 'Call the plumber' }, subtasks: ['Find the number', 'Ask about Tuesday'] });
  assert.deepEqual([a.p.prov, b.p.prov], [1, 2], 'numbered provisionally, offline');
  assert.deepEqual(lap.state.todos.todos.map((t) => t.id).slice(-2), [-1, -2]);

  const token = await newToken();
  const sync = client(lap, token);
  const st = await sync.sync();
  assert.equal(st.state, 'ok', JSON.stringify(st));
  assert.equal(st.toSend, 0);

  // The hub has the device's events and gave them numbers, in a hub.number of its own.
  const ids = history.current().todos.todos.filter((t) => t.title === 'Buy paint' || t.title === 'Call the plumber').map((t) => t.id);
  assert.deepEqual(ids, [3, 4]);
  assert.deepEqual(history.logs()['lap-k3x9'].n, 3);
  // And the device, after pulling the hub's log, calls them by those numbers too.
  assert.deepEqual(lap.state.todos.todos.map((t) => t.id), [1, 2, 3, 4]);
  assert.equal(lap.state.meta.aliases['lap-k3x9:task:-1'], 3);
  assert.equal(lap.hash(), hubHash(), 'the device and the hub fold to the same list');

  // Backups before the first exchange: the hub's of its data folder, the device's of its own.
  const hubBackups = fs.readdirSync(path.join(path.dirname(process.env.TODO_DATA_FILE), 'backups'));
  assert.equal(hubBackups.filter((d) => d.endsWith('-sync-lap-k3x9')).length, 1);
  const kept = path.join(path.dirname(process.env.TODO_DATA_FILE), 'backups', hubBackups.find((d) => d.endsWith('-sync-lap-k3x9')));
  assert.ok(fs.existsSync(path.join(kept, 'todos.json')));
  assert.ok(fs.existsSync(path.join(kept, 'sync', 'device.json')));
  assert.equal(fs.existsSync(path.join(kept, 'backups')), false);
  const devBackups = fs.readdirSync(path.join(lap.dir, 'backups'));
  assert.equal(devBackups.length, 1);
  assert.match(devBackups[0], /-first-sync$/);
  assert.equal(fs.existsSync(path.join(lap.dir, 'backups', devBackups[0], 'sync', 'token')), false);

  // A second sync is not a first one: no more backups, nothing to send, nothing to take.
  lap.make('task.set', { task: 3, fields: { priority: 'high' } });
  const again = await sync.sync();
  assert.equal(again.state, 'ok');
  assert.equal(again.pushed, 0);
  assert.equal(fs.readdirSync(path.join(path.dirname(process.env.TODO_DATA_FILE), 'backups')).length, hubBackups.length);
  assert.equal(fs.readdirSync(path.join(lap.dir, 'backups')).length, 1);
  assert.equal(history.current().todos.todos.find((t) => t.id === 3).priority, 'high');

  // The hub's own changes come the other way, with who made them.
  store.updateTodo(4, { status: 'in_progress' }, 'me');
  await sync.sync();
  assert.equal(lap.state.todos.todos.find((t) => t.id === 4).status, 'in_progress');
  assert.equal(lap.hash(), hubHash());

  // The hub's status names the device and when it last synced.
  const status = (await s.sock('GET', '/api/v1/sync/status')).body;
  assert.equal(status.role, 'hub');
  assert.deepEqual(status.devices.filter((d) => d.device).map((d) => [d.device, d.name]), [['lap-k3x9', 'laptop']]);
  assert.match(status.line, /^⇅ hub · laptop just now/);
  assert.equal((await s.sock('GET', '/api/v1/info')).body.role, 'hub');
});

test('a sync broken off at any step is finished by the next one, and nothing is taken twice', async () => {
  const phone = DiskDevice.create('phone', 'iph-77ad', { zone: 'Europe/London' });
  phone.make('device.name', { name: 'iPhone' });
  const sync = client(phone, await newToken(), { here: 'this iPhone' });
  assert.equal((await sync.sync()).state, 'ok');

  // The push reaches the hub, and its answer is lost: the device thinks it is offline.
  phone.make('task.create', { fields: { title: 'Water the plants' } });
  phone.make('task.create', { fields: { title: 'Book the dentist' } });
  relay.rule('/api/v1/sync/push', 'once');
  const lost = await sync.sync();
  assert.equal(lost.state, 'offline');
  assert.equal(lost.toSend, 2);
  assert.equal(lost.line, '⇅ Mac unreachable · 2 to send');
  assert.equal(history.logs()['iph-77ad'].n, 3, 'the hub took them all the same');
  // The next hello says so, and the device sends nothing again.
  relay.seen();
  const next = await sync.sync();
  assert.equal(next.state, 'ok');
  assert.deepEqual(relay.seen().filter((r) => r.includes('push')), []);
  assert.equal(titles().filter((t) => t === 'Water the plants').length, 1);

  // A pull broken off: the next pull asks from where the copy ends.
  store.createTodo({ title: 'Made on the Mac meanwhile' }, 'me');
  relay.rule('/api/v1/sync/pull', 'once');
  assert.equal((await sync.sync()).state, 'offline');
  assert.equal(phone.state.todos.todos.some((t) => t.title === 'Made on the Mac meanwhile'), false);
  assert.equal((await sync.sync()).state, 'ok');
  assert.equal(phone.hash(), hubHash());

  // The hub down altogether: quiet, and the backoff grows.
  relay.rule('/api/v1/sync/', 'down');
  phone.make('task.set', { task: 5, fields: { notes: 'The ferns too' } });
  const off1 = await sync.sync();
  const off2 = await sync.sync();
  assert.equal(off2.state, 'offline');
  assert.equal(Date.parse(off2.nextTry) - Date.parse(off2.lastTry) >= 59_000, true, 'the second failure waits twice as long');
  assert.ok(off1.nextTry < off2.nextTry);
  relay.clear();
  assert.equal((await sync.sync()).state, 'ok');
  assert.equal(history.current().todos.todos.find((t) => t.title === 'Water the plants').notes, 'The ferns too');

  // A push sent twice, by hand, adds nothing the second time; one that differs is refused.
  const token = await newToken();
  const tab = DiskDevice.create('tablet', 'tab-q2w3');
  const ev = tab.make('device.name', { name: 'tablet' });
  await client(tab, token).hello();
  const line = JSON.stringify(ev);
  const once = await viaTailnet('POST', '/api/v1/sync/push', token, { device: 'tab-q2w3', from: 1, events: [line] });
  const twice = await viaTailnet('POST', '/api/v1/sync/push', token, { device: 'tab-q2w3', from: 1, events: [line] });
  assert.deepEqual([once.status, twice.status], [200, 200]);
  assert.deepEqual([once.body.n, twice.body.n], [1, 1]);
  const other = await viaTailnet('POST', '/api/v1/sync/push', token, { device: 'tab-q2w3', from: 1, events: [JSON.stringify({ ...ev, p: { name: 'pad' } })] });
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, 'diverged');
  const gap = await viaTailnet('POST', '/api/v1/sync/push', token, { device: 'tab-q2w3', from: 3, events: [JSON.stringify({ ...ev, s: 3 })] });
  assert.equal(gap.status, 409);
  assert.equal(gap.body.error.code, 'gap');
  assert.equal(gap.body.error.n, 1);
});

test('a device may send only its own log, events of known kinds, within the limits', async () => {
  const token = await newToken();
  const dev = DiskDevice.create('limits', 'lim-a1b2');
  const first = dev.make('device.name', { name: 'limits' });
  await client(dev, token).hello();
  const push = (from, events) => viaTailnet('POST', '/api/v1/sync/push', token, { device: 'lim-a1b2', from, events: events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))) });
  const base = { v: LAYOUT, d: 'lim-a1b2', t: Date.now(), c: 0, at: new Date().toISOString(), z: 'UTC' };
  const task = (s, extra = {}) => ({ ...base, s, c: s, k: 'task.create', p: { fields: { title: `t${s}` }, prov: s }, ...extra });

  // A bad event stops the push there: what came before it is taken, nothing after.
  const res = await push(1, [first, task(2), { ...task(3), k: 'task.frobnicate' }, task(4)]);
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'bad_event');
  assert.equal(res.body.error.s, 3);
  assert.match(res.body.error.message, /there is no kind "task.frobnicate"/);
  assert.equal(res.body.error.n, 2);
  assert.equal(history.logs()['lim-a1b2'].n, 2);

  const refused = async (events, why, code = 'bad_event', status = 422) => {
    const r = await push(3, events);
    assert.equal(r.status, status, `${why}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, code, why);
    assert.match(r.body.error.message, why);
    assert.equal(history.logs()['lim-a1b2'].n, 2);
  };
  await refused([{ ...task(3), d: 'lap-k3x9' }], /it is lap-k3x9's, not lim-a1b2's/);
  await refused([{ ...task(3), k: 'hub.number', p: { for: {} } }], /only the hub writes "hub.number"/);
  await refused([{ ...task(3), k: 'import.task', p: { task: {} } }], /only the hub writes "import.task"/);
  await refused([{ ...task(3), p: { fields: {}, num: { task: 9 } } }], /only the hub gives numbers/);
  await refused([{ ...task(3), p: { fields: {}, colour: 'red' } }], /has no field p.colour/);
  await refused([{ ...task(3), v: LAYOUT + 1 }], /newer than the Mac's/);
  await refused([{ ...task(3), s: 4 }], /its sequence number is 4, not 3/);
  await refused([{ ...task(3), t: base.t - 10_000 }], /its clock is not after the event before it/);
  await refused([{ ...task(3), t: Date.now() + 2 * 86_400_000 }], /more than a day ahead/, 'clock_ahead');
  await refused([{ ...task(3), p: { fields: { title: 'x'.repeat(70_000) }, prov: 3 } }], /longer than 64 KB/);
  await refused(['{"half": '], /it is not JSON/);
  await refused([JSON.stringify(task(3), null, 2)], /not one line/);
  // As many as 500 at a time.
  await refused(Array.from({ length: 501 }, (_, i) => task(3 + i)), /At most 500/, 'too_many', 413);
  // As many as so many a day.
  const perDay = LIMITS.perDay;
  LIMITS.perDay = 3;
  try {
    await refused([task(3), task(4)], /at most 3 a day/, 'too_many_events', 429);
  } finally {
    LIMITS.perDay = perDay;
  }
  // Only its own: the token's device, whatever the body says.
  const someoneElse = await viaTailnet('POST', '/api/v1/sync/push', token, { device: 'lap-k3x9', from: 4, events: [JSON.stringify({ ...task(4), d: 'lap-k3x9' })] });
  assert.equal(someoneElse.status, 403);
  assert.equal(someoneElse.body.error.code, 'wrong_device');
  // A body over 4 MB is refused before it is all read: the hub answers 413 and
  // hangs up, which the sender may only see as the connection closing.
  const big = await viaTailnet('POST', '/api/v1/sync/push', token, { device: 'lim-a1b2', from: 3, events: ['x'.repeat(4_100_000)] })
    .catch((e) => ({ status: ['EPIPE', 'ECONNRESET'].includes(e.code) ? 'hung up' : e.code }));
  assert.ok(big.status === 413 || big.status === 'hung up', String(big.status));
  assert.equal(history.logs()['lim-a1b2'].n, 2);

  // What is good is taken.
  const good = await push(3, [task(3)]);
  assert.equal(good.status, 200);
  assert.equal(good.body.n, 3);
  assert.deepEqual(Object.values(good.body.numbered), [{ task: history.current().todos.nextId - 1 }]);
});

test('a token speaks for one device; a revoked one is refused at once; layouts must match', async () => {
  const token = await newToken();
  const a = DiskDevice.create('one', 'one-a1a1');
  a.make('device.name', { name: 'one' });
  assert.equal((await client(a, token).sync()).state, 'ok');
  // The same token from another device id: refused, and nothing taken.
  const b = DiskDevice.create('two', 'two-b2b2');
  b.make('device.name', { name: 'two' });
  const wrong = await client(b, token).sync();
  assert.equal(wrong.state, 'stopped');
  assert.equal(wrong.problem.code, 'wrong_device');
  assert.equal(history.logs()['two-b2b2'], undefined);

  // Layouts: the device's newer, or the hub's. Sync stops, saying which side to update.
  const hello = (layout) => viaTailnet('POST', '/api/v1/sync/hello', token, { device: 'one-a1a1', layout, now: new Date().toISOString(), logs: {} });
  const newer = (await hello(LAYOUT + 1)).body.problem;
  assert.equal(newer.code, 'layout_device_newer');
  assert.match(newer.message, /update Todos on the Mac/);
  assert.equal((await hello(LAYOUT - 1)).body.problem.code, 'layout_hub_newer');
  const line = statusLine({ state: 'stopped', role: 'device', problem: { message: 'the Mac has a newer Todos', action: 'update Todos on this laptop' } });
  assert.equal(line, '⇅ stopped: the Mac has a newer Todos: update Todos on this laptop');

  // A device token may ask for another (repair does); that one goes when it does.
  const child = (await viaTailnet('POST', '/api/v1/sync/devices', token, { name: 'made by one' })).body.token;
  assert.match(child, /^tdv1_/);
  // Live updates open with the token, to see that revoking ends them.
  const stream = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, path: '/api/v1/events', agent: false, setHost: false, headers: {
      host: TAILNET, 'x-forwarded-host': TAILNET, 'x-forwarded-proto': 'https', 'x-forwarded-for': PHONE_IP, 'tailscale-user-login': OWNER, authorization: `Bearer ${token}`,
    } }, resolve);
    req.on('error', reject);
    req.end();
  });
  assert.equal(stream.statusCode, 200);
  const ended = new Promise((resolve) => { stream.on('end', resolve); stream.on('close', resolve); stream.resume(); });

  // Revoked through the app's own route on the socket: the next request is refused.
  const listed = (await s.sock('GET', '/api/v1/local/devices')).body.devices;
  const entry = listed.find((d) => d.device === 'one-a1a1');
  assert.equal('hash' in entry, false);
  assert.equal((await s.sock('DELETE', `/api/v1/local/devices/${entry.key}`)).status, 200);
  const after = await client(a, token).sync();
  assert.equal(after.state, 'stopped');
  assert.equal(after.problem.code, 'token_refused');
  assert.equal((await viaTailnet('GET', '/api/v1/tasks', token)).status, 401);
  assert.equal((await viaTailnet('GET', '/api/v1/tasks', child)).status, 401, 'the token it made is revoked with it');
  // And its live updates were ended.
  assert.equal(await Promise.race([ended.then(() => 'ended'), new Promise((r) => setTimeout(() => r('still open'), 5000))]), 'ended');
  stream.destroy();
  // And the app can make one, shown once.
  const made = await s.sock('POST', '/api/v1/local/devices', { body: {} });
  assert.equal(made.status, 201);
  assert.match(made.body.token, /^tdv1_/);
});

test('a device restored from a backup is noticed before anything is exchanged, and repair takes back what it lost', async () => {
  const dev = DiskDevice.create('restored', 'rst-c3c3');
  dev.make('device.name', { name: 'restored laptop' });
  dev.make('task.create', { fields: { title: 'Before the backup' } });
  const sync = client(dev, await newToken());
  assert.equal((await sync.sync()).state, 'ok');
  const backup = dev.copyTo('restored-backup');
  dev.make('task.create', { fields: { title: 'After the backup' } });
  assert.equal((await sync.sync()).state, 'ok');

  // The laptop is put back as it was in the backup: the hub has more of its log than it does.
  fs.rmSync(dev.dir, { recursive: true });
  fs.cpSync(backup.dir, dev.dir, { recursive: true });
  const before = history.logs()['rst-c3c3'].n;
  const stopped = await sync.sync();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.problem.code, 'restored');
  assert.equal(stopped.line, '⇅ stopped: this laptop\'s history and the Mac\'s differ (a copy or a restored backup): todos sync repair');
  assert.equal(history.logs()['rst-c3c3'].n, before, 'nothing was exchanged');
  // A change made meanwhile must not become a second history under one id.
  dev.make('task.set', { task: history.current().todos.todos.find((t) => t.title === 'Before the backup').id, fields: { priority: 'low' } });
  const still = await sync.sync();
  assert.equal(still.problem.code, 'diverged');

  // Repair says what it would do, and does it only with yes.
  const plan = await sync.repair();
  assert.equal(plan.done, false);
  assert.match(plan.plan[0], /a device of its own/);
  const done = await sync.repair({ yes: true });
  assert.equal(done.done, true, JSON.stringify(done));
  assert.ok(fs.existsSync(done.backup) && path.basename(done.backup).endsWith('-repair'));
  assert.equal(done.status.state, 'ok', JSON.stringify(done.status));
  assert.notEqual(dev.id, 'rst-c3c3', 'a new device id');
  assert.equal(dev.info.copiedFrom, 'rst-c3c3');
  // Nothing lost on either side: the hub's "After the backup", and the change made on the restored copy.
  const t = history.current().todos.todos;
  assert.equal(t.filter((x) => x.title === 'After the backup').length, 1);
  assert.equal(t.find((x) => x.title === 'Before the backup').priority, 'low');
  assert.equal(dev.hash(), hubHash());
});

test('a backup restored with nothing new made since is given back what it lost', async () => {
  const dev = DiskDevice.create('restored2', 'rst-d4d4');
  dev.make('device.name', { name: 'restored phone' });
  const sync = client(dev, await newToken());
  await sync.sync();
  const backup = dev.copyTo('restored2-backup');
  dev.make('task.create', { fields: { title: 'Only on the hub now' } });
  await sync.sync();
  fs.rmSync(dev.dir, { recursive: true });
  fs.cpSync(backup.dir, dev.dir, { recursive: true });
  assert.equal((await sync.sync()).problem.code, 'restored');
  const plan = await sync.repair();
  assert.match(plan.plan[0], /Take back from the Mac/);
  const done = await sync.repair({ yes: true });
  assert.equal(done.status.state, 'ok');
  assert.equal(dev.id, 'rst-d4d4', 'still the same device');
  assert.equal(dev.logs()['rst-d4d4'].length, history.logs()['rst-d4d4'].n);
  assert.equal(dev.hash(), hubHash());
});

test('a folder copied to a second machine: both go on, one syncs, and the other is repaired into a device of its own', async () => {
  const one = DiskDevice.create('copied', 'cpy-e5e5');
  one.make('device.name', { name: 'laptop' });
  const token = await newToken();
  const first = client(one, token);
  await first.sync();
  // The copy, made offline, then both make tasks and edits.
  const two = one.copyTo('copied-twin');
  one.make('task.create', { fields: { title: 'Made on the original' } });
  const made = two.make('task.create', { fields: { title: 'Made on the copy' } });
  two.make('task.set', { task: -made.p.prov, fields: { notes: 'with a note' } });
  two.make('task.create', { fields: { title: 'Depends on it', dependsOn: [-made.p.prov] } });
  assert.equal((await first.sync()).state, 'ok');

  const second = client(two, token);
  const stopped = await second.sync();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.problem.code, 'diverged');
  const done = await second.repair({ yes: true });
  assert.equal(done.status.state, 'ok', JSON.stringify(done.status));
  assert.notEqual(two.id, 'cpy-e5e5');

  // Everything from both is on the hub, once, with its references intact.
  await first.sync();
  const all = history.current().todos.todos;
  const copyTask = all.find((t) => t.title === 'Made on the copy');
  assert.equal(copyTask.notes, 'with a note');
  assert.deepEqual(all.find((t) => t.title === 'Depends on it').dependsOn, [copyTask.id]);
  assert.equal(all.filter((t) => t.title === 'Made on the original').length, 1);
  assert.deepEqual(Object.values(history.current().meta.outcomes).filter((o) => o.outcome === 'inert'), []);
  assert.equal(one.hash(), hubHash());
  assert.equal(two.hash(), hubHash());
  // Each now has a token of its own: the copy's new token is bound to its new id.
  const listed = (await s.sock('GET', '/api/v1/local/devices')).body.devices;
  assert.ok(listed.some((d) => d.device === two.id));
});

test('a copied folder given a token of its own is refused as a second device under one id, and repaired the same way', async () => {
  const one = DiskDevice.create('given', 'giv-g7g7');
  one.make('device.name', { name: 'laptop' });
  const first = client(one, await newToken());
  one.make('task.create', { fields: { title: 'Made before the copy' } });
  await first.sync();
  const two = one.copyTo('given-twin');
  fs.rmSync(path.join(two.dir, 'sync', 'hub.json'), { force: true });
  const made = two.make('task.create', { fields: { title: 'Made on the copy, with its own token' } });
  const second = client(two, await newToken());
  const refused = await second.sync();
  assert.equal(refused.problem.code, 'device_taken');
  assert.equal(history.logs()['giv-g7g7'].n, 2, 'nothing was taken from the copy');
  const done = await second.repair({ yes: true });
  assert.equal(done.status.state, 'ok', JSON.stringify(done.status));
  assert.notEqual(two.id, 'giv-g7g7');
  assert.ok(history.current().todos.todos.some((t) => t.title === made.p.fields.title));
  await first.sync();
  assert.equal(one.hash(), hubHash());
  assert.equal(two.hash(), hubHash());
});

test('a clock a day ahead: refused until set right; what it wrote meanwhile is re-dated by repair', async () => {
  const dev = DiskDevice.create('ahead', 'ahd-f6f6');
  dev.make('device.name', { name: 'laptop' });
  let skew = 3 * 86_400_000;
  const token = await newToken();
  const sync = client(dev, token, { now: () => Date.now() + skew });
  dev.make('task.create', { fields: { title: 'Written while the clock was wrong' } }, { now: Date.now() + skew });
  const ahead = await sync.sync();
  assert.equal(ahead.state, 'stopped');
  assert.equal(ahead.problem.code, 'clock_ahead');
  assert.match(ahead.line, /this laptop's clock is 3 days ahead: set it right, then todos sync/);
  assert.equal(history.logs()['ahd-f6f6'], undefined, 'nothing was taken');

  // The clock is set right, but what it wrote is still dated ahead: the push stops at the first of those.
  skew = 0;
  const stillAhead = await sync.sync();
  assert.equal(stillAhead.problem.code, 'clock_ahead');
  const plan = await sync.repair();
  assert.match(plan.plan[0], /Date the event not yet sent as of now/, 'its name went; the task, dated ahead, was refused');
  const done = await sync.repair({ yes: true });
  assert.equal(done.status.state, 'ok', JSON.stringify(done.status));
  assert.equal(dev.id, 'ahd-f6f6');
  assert.ok(dev.logs()['ahd-f6f6'].every((e) => e.t <= Date.now()));
  assert.ok(history.current().todos.todos.some((t) => t.title === 'Written while the clock was wrong'));
  assert.equal(dev.hash(), hubHash());

  // A clock a few minutes out is synced, and named.
  const fewMinutes = client(dev, token, { now: () => Date.now() - 5 * 60_000 });
  const named = await fewMinutes.sync();
  assert.equal(named.state, 'ok');
  assert.match(named.line, /this laptop's clock is 5m slow$/);
});

test('repair after a push whose answer was lost dates again only what the Mac doesn\'t have', async () => {
  const dev = DiskDevice.create('lost', 'lst-g7g7');
  dev.make('device.name', { name: 'laptop' });
  let skew = 0;
  const token = await newToken();
  const sync = client(dev, token, { now: () => Date.now() + skew });
  assert.equal((await sync.sync()).state, 'ok');
  dev.make('task.create', { fields: { title: 'Reached the Mac' } });
  relay.rule('/api/v1/sync/push', 'once'); // it reaches the Mac; the answer doesn't come back
  assert.notEqual((await sync.sync()).state, 'ok');
  assert.equal(history.logs()['lst-g7g7'].n, 2, 'the Mac has it');
  // The clock jumps ahead; a change is made; sync stops. The clock is set right, and repair runs.
  skew = 2 * 86_400_000;
  dev.make('task.create', { fields: { title: 'Dated ahead after the lost answer' } }, { now: Date.now() + skew });
  assert.equal((await sync.sync()).problem.code, 'clock_ahead');
  skew = 0;
  const plan = await sync.repair();
  assert.match(plan.plan[0], /Date the event not yet sent/, 'one event, not the one the Mac has');
  const done = await sync.repair({ yes: true });
  assert.equal(done.status.state, 'ok', JSON.stringify(done.status));
  assert.equal(dev.id, 'lst-g7g7', 'still the same device');
  assert.deepEqual(titles().filter((t) => /^Reached the Mac$|^Dated ahead after/.test(t)), ['Dated ahead after the lost answer', 'Reached the Mac']);
  assert.equal(dev.hash(), hubHash());
});

test('waits 30 s after a failure, twice as long each time, up to 30 minutes', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoff(n) / 1000), [30, 60, 120, 240, 480, 960, 1800, 1800]);
});

test('three devices editing and syncing at random, through a relay that loses answers, all reach the same list', async () => {
  const { random } = await import('../spec/conformance/generate.js');
  // The earlier tests' devices are revoked, as the owner would, to make room under the 16.
  for (const d of (await s.sock('GET', '/api/v1/local/devices')).body.devices) await s.sock('DELETE', `/api/v1/local/devices/${d.key}`);
  const seed = Number(process.env.SYNC_SEED) || 1 + Math.floor(Math.random() * 1e6);
  const r = random(seed);
  const devices = [
    DiskDevice.create(`r-lap-${seed}`, `rlap-${seed.toString(36)}`),
    DiskDevice.create(`r-iph-${seed}`, `riph-${seed.toString(36)}`, { zone: 'Europe/London' }),
  ];
  const clients = [];
  for (const d of devices) {
    d.make('device.name', { name: d.info.name });
    clients.push(client(d, await newToken()));
  }
  const words = ['paint', 'fence', 'call', 'mom', 'renew', 'passport', 'water', 'plants'];
  const title = () => `${r.pick(words)} ${r.pick(words)}`;
  // A task this device can see, by the number it calls it (provisional ones too).
  const pick = (state) => (state.todos.todos.length ? r.pick(state.todos.todos).id : null);
  let lost = 0;
  for (let step = 0; step < 80; step += 1) {
    const who = r.int(3);
    if (who === 2) {
      // The hub, through its own store, as the app or a Claude session would.
      const todos = store.load().todos.filter((t) => !t.deleted);
      const roll = r.int(4);
      if (roll === 0 || !todos.length) store.createTodo({ title: title() }, 'me');
      else if (roll === 1) store.updateTodo(r.pick(todos).id, { title: title() }, 'me');
      else if (roll === 2) store.updateTodo(r.pick(todos).id, { comment: title() }, 'me');
      else store.updateTodo(r.pick(todos).id, { status: r.pick(['todo', 'in_progress', 'done']) }, 'me');
      continue;
    }
    const d = devices[who];
    if (r.chance(0.3)) {
      // A sync, sometimes broken off on the way back, sometimes with the hub away.
      const trouble = r.int(6);
      if (trouble === 0) relay.rule('/api/v1/sync/push', 'once');
      if (trouble === 1) relay.rule('/api/v1/sync/pull', 'once');
      if (trouble === 2) relay.rule('/api/v1/sync/', 'down');
      // Sometimes both devices at the same moment.
      const [st] = await Promise.all([clients[who].sync(), ...(r.chance(0.3) ? [clients[1 - who].sync()] : [])]);
      relay.clear();
      if (st.state === 'offline') lost += 1;
      else assert.equal(st.state, 'ok', `seed ${seed}: ${JSON.stringify(st.problem)}`);
      continue;
    }
    const state = d.state;
    const n = pick(state);
    const roll = r.int(5);
    if (roll === 0 || n === null) d.make('task.create', { fields: { title: title(), ...(n !== null && r.chance(0.3) ? { dependsOn: [n] } : {}) } });
    else if (roll === 1) d.make('task.set', { task: n, fields: { title: title() } });
    else if (roll === 2) d.make('task.set', { task: n, fields: { notes: title() } });
    else if (roll === 3) d.make('task.set', { task: n, fields: {}, comment: title() });
    else d.make('task.set', { task: n, fields: { priority: r.pick(['low', 'medium', 'high']) } });
  }
  // Everyone syncs, twice round, and all agree: with each other, with the hub, and
  // with a fold of every log from scratch.
  for (let round = 0; round < 2; round += 1) for (const c of clients) assert.equal((await c.sync()).state, 'ok', `seed ${seed}`);
  const hub = hubHash();
  for (const d of devices) assert.equal(d.hash(), hub, `seed ${seed}: ${d.id} disagrees with the hub`);
  const { Folder } = await import('../src/fold.js');
  const whole = new Folder();
  whole.load(Object.values(devices[0].logs()).flat());
  assert.equal(hashOf(whole.state), hub, `seed ${seed}: a fold from scratch disagrees`);
  // Nothing made on a device is lost: every task it made has a real number on the hub.
  assert.deepEqual(history.current().meta.unnumbered, {});
  assert.ok(history.current().todos.todos.every((t) => t.id > 0));
  // And no log on the hub holds an event twice.
  for (const [id, { n }] of Object.entries(history.logs())) {
    const seqs = history.linesOf(id, 0, n).map((l) => JSON.parse(l).s);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1), id);
  }
  assert.ok(lost >= 0);
});

test('sync is refused over Tailscale Funnel, and to another Tailscale account', async () => {
  // Both are refused before the token is even looked at.
  const token = 'tdv1_any-token-at-all-any-token-at-all-any-tok';
  const body = { device: 'fun-n1n1', layout: LAYOUT, now: new Date().toISOString(), logs: {} };
  const funnel = await s.tailnet('POST', '/api/v1/sync/hello', { headers: { authorization: `Bearer ${token}`, 'tailscale-funnel-request': '?1' }, body });
  assert.equal(funnel.status, 403);
  const stranger = await s.tailnet('POST', '/api/v1/sync/hello', { headers: { authorization: `Bearer ${token}`, 'tailscale-user-login': 'someone@else.com' }, body });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.error.code, 'forbidden_user');
  // And the client won't send a token over plain HTTP but to a Tailscale address.
  const { checkAddress } = await import('../src/sync-client.js');
  assert.throws(() => checkAddress('http://studio.example.com'), /plain HTTP only at a Tailscale address/);
  assert.equal(checkAddress('http://100.101.102.103').hostname, '100.101.102.103');
  assert.equal(checkAddress('https://studio.tail1234.ts.net').protocol, 'https:');
});
