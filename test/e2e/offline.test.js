// End to end: the hub, the laptop, an iPhone and the second Mac, each with its own
// list, on this machine (docs/SYNC.md, section 23, phase 8).
//   - the hub: the Node server in this process, on port 7492, reached through a
//     stand-in for `tailscale serve` on 7493;
//   - the laptop: the Go todosd, driven by this branch's `todos` command;
//   - the iPhone: a device whose history is on disk, synced by the Node client
//     with an iph- id, as the phone's HubSync does in Swift;
//   - the second Mac: the Node todosd as a device, on port 7494.
// They sync, the hub becomes unreachable, all four change things (some the same
// things), they reconnect, and everything converges: the same state on every
// device, folded by Node from each one's disk and as each one's own API answers,
// with each conflict seen once and settled once.

import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { boot, store } from '../support/helpers.js';
import { DiskDevice, createRelay, hashOf } from '../support/sync.js';
import { mac, until } from '../support/macs.js';
import { buildHere, cli, laptop, skip } from './support.js';

const history = await import('../../src/history.js');
const { createSyncClient } = await import('../../src/sync-client.js');

let hub;
let relay;
let lap;
let mini;
let phone;
let phoneSync;
let bin;
const todos = (...args) => cli(bin.todos, lap.home, lap.sock, args);
const todosIn = (input, ...args) => cli(bin.todos, lap.home, lap.sock, args, { input });

before(async () => {
  if (skip) return;
  bin = buildHere();
  store.createTodo({ title: 'Renew passport', priority: 'high' }, 'me');
  store.createTodo({ title: 'Paint the fence' }, 'me');
  store.createTodo({ title: 'Book the dentist' }, 'me');
  store.createTodo({ title: 'Fix the bike' }, 'me');
  hub = await boot({ socket: true, port: 7492 });
  relay = await createRelay(7493, 7492);
  assert.equal((await hub.sock('POST', '/api/v1/habits', { body: { name: 'Stretch', schedule: { kind: 'daily', slots: [{ name: '' }] } } })).status, 201);

  lap = laptop(bin.todosd);
  await lap.start();
  mini = mac('mini', { port: 7494 });
  await mini.start();
  phone = DiskDevice.create('iphone', 'iph-7a7d', { zone: 'America/Los_Angeles' });
  phone.make('device.name', { name: 'iPhone' });
});
after(async () => {
  phoneSync?.stop();
  await lap?.stop();
  await mini?.stop();
  await relay?.close();
  hub?.close();
});

const hubTasks = () => history.current().todos.todos;
const byTitle = (list, title) => list.find((t) => t.title === title);
const viewOf = (list) => list.map(({ id, title, status, priority, notes, subtasks, conflicts }) => ({ id, title, status, priority, notes, subtasks: subtasks?.map((s) => s.title), conflicts: (conflicts ?? []).map((c) => c.value) }))
  .sort((a, b) => a.id - b.id);

// Every device, a sync each, twice: what one sends reaches the others.
async function syncAll() {
  for (let round = 0; round < 2; round += 1) {
    const l = await todos('sync', '--json');
    assert.equal(l.status, 0, l.err + l.out);
    const p = await phoneSync.sync();
    assert.equal(p.state, 'ok', JSON.stringify(p));
    const m = (await mini.req('POST', '/api/v1/sync')).body;
    assert.equal(m.state, 'ok', JSON.stringify(m));
  }
}

// The state each device folds to, worked out by Node from what is on its disk.
const hashes = () => ({
  hub: hashOf(history.current()),
  laptop: new DiskDevice(lap.data).hash(),
  iphone: phone.hash(),
  mini: new DiskDevice(mini.dataDir).hash(),
});

test('setting up: the laptop with the command, the iPhone and the second Mac, each with a token of its own', { skip }, async () => {
  const set = await todosIn(`${hub.remote.token}\n`, 'sync', 'setup', '--token-stdin', '--json', 'http://127.0.0.1:7493');
  assert.equal(set.status, 0, set.err + set.out);
  const token = await hub.tailnet('POST', '/api/v1/sync/devices', { headers: { authorization: `Bearer ${hub.remote.token}` }, body: { name: 'iPhone' } });
  phoneSync = createSyncClient({
    dataDir: phone.dir, address: relay.address, token: token.body.token, here: 'this iPhone',
    standing: () => ({ conflicts: Object.values(phone.state.meta.conflicts).filter((list) => list?.length).length }),
  });
  assert.equal((await mini.local('POST', '/host', { address: relay.address, token: hub.remote.token })).status, 200);
  await syncAll();

  const h = hashes();
  assert.deepEqual(new Set(Object.values(h)).size, 1, JSON.stringify(h));
  const ls = await todos('ls', '--json');
  assert.equal(ls.status, 0, ls.err);
  assert.deepEqual(ls.json.tasks.map((t) => t.title).sort(), hubTasks().map((t) => t.title).sort());
  assert.match((await todos('sync', 'status')).out, /synced/);
});

test('offline, every device goes on; back online they converge, and each conflict shows once', { skip }, async () => {
  const fence = byTitle(hubTasks(), 'Paint the fence');
  const passport = byTitle(hubTasks(), 'Renew passport');
  const dentist = byTitle(hubTasks(), 'Book the dentist');
  const bike = byTitle(hubTasks(), 'Fix the bike');
  relay.rule('/', 'down');

  // The laptop: a new task, which is ~n at once; the fence renamed; the bike edited.
  const add = await todos('add', 'Laptop: oil the chain', '--json');
  assert.equal(add.status, 0, add.err);
  const ref = add.json.task.ref;
  assert.match(ref, /^~\d+$/);
  assert.equal((await todos('sub', 'add', ref, 'Buy oil')).status, 0);
  assert.equal((await todos('edit', String(fence.id), '--title', 'Paint the fence white')).status, 0);
  assert.equal((await todos('habit', 'done', 'stretch')).status, 0);
  const offline = (await todos('sync', 'status', '--json')).json;
  assert.equal(offline.state, 'offline', JSON.stringify(offline));
  assert.ok(offline.toSend >= 4);
  assert.match((await todos('sync', 'status')).out, /unreachable · \d+ to send/);

  // The iPhone: another field of the fence, a comment, and its own check-in.
  assert.ok(phone.make('task.set', { task: fence.id, fields: { priority: 'high' }, comment: 'Before the party' }));
  assert.ok(phone.make('habit.checkin', { habit: 1, input: {} }));
  const phoneOffline = await phoneSync.sync();
  assert.equal(phoneOffline.state, 'offline');

  // The second Mac: deletes the bike (which the laptop edited) and adds a step to the passport.
  const bikeRev = (await mini.req('GET', `/api/v1/tasks/${bike.id}`)).body.task.rev;
  assert.equal((await mini.req('DELETE', `/api/v1/tasks/${bike.id}?rev=${bikeRev}`)).status, 204);
  assert.equal((await mini.req('POST', `/api/v1/tasks/${passport.id}/subtasks`, { title: 'Take photos' })).status, 201);
  // Later, the laptop, not knowing, edits the bike.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await todos('edit', String(bike.id), '--notes', 'Back wheel')).status, 0);

  // The hub: renames the fence too, later, and finishes the dentist.
  await new Promise((r) => setTimeout(r, 20));
  store.updateTodo(fence.id, { title: 'Paint the fence green' }, 'me', {});
  store.updateTodo(dentist.id, { status: 'done' }, 'me', {});

  relay.clear();
  await syncAll();

  // One state everywhere, as Node folds each device's disk.
  const h = hashes();
  assert.equal(new Set(Object.values(h)).size, 1, JSON.stringify(h, null, 2));

  // And as each device's own service answers.
  const want = viewOf((await hub.sock('GET', '/api/v1/tasks?status=all&limit=500')).body.tasks.map((t) => ({ ...t, conflicts: history.current().meta.conflicts[t.id] })));
  const fromLaptop = (await todos('ls', '--status', 'all', '--json')).json.tasks;
  const fromMini = (await mini.req('GET', '/api/v1/tasks?status=all&limit=500')).body.tasks;
  const full = async (list, get) => Promise.all(list.map(async (t) => ({ ...t, ...(await get(t.id)) })));
  const lapFull = await full(fromLaptop, async (id) => (await todos('show', String(id), '--json')).json.task);
  const miniFull = await full(fromMini, async (id) => (await mini.req('GET', `/api/v1/tasks/${id}`)).body.task);
  const hubFull = await full((await hub.sock('GET', '/api/v1/tasks?status=all&limit=500')).body.tasks, async (id) => (await hub.sock('GET', `/api/v1/tasks/${id}`)).body.task);
  assert.deepEqual(viewOf(lapFull), viewOf(hubFull));
  assert.deepEqual(viewOf(miniFull), viewOf(hubFull));
  assert.equal(want.length, hubFull.length);

  // The fence: the later title wins, the laptop's is its one copy, on every device;
  // the iPhone's priority and comment survive beside it.
  const f = hubFull.find((t) => t.id === fence.id);
  assert.equal(f.title, 'Paint the fence green');
  assert.equal(f.priority, 'high');
  assert.deepEqual(f.conflicts.map((c) => c.value), ['Paint the fence white']);
  assert.ok(f.activity.some((a) => a.kind === 'comment' && a.text === 'Before the party'));
  assert.equal(phone.state.meta.conflicts[fence.id].length, 1);
  assert.match((await todos('copies')).out, /Paint the fence green/);

  // The bike stays deleted; the laptop's edit is kept with it, and it can be brought back.
  assert.equal(byTitle(hubTasks(), 'Fix the bike'), undefined);
  const deleted = (await todos('deleted', '--json')).json;
  assert.ok(JSON.stringify(deleted).includes('Fix the bike'), JSON.stringify(deleted));
  assert.ok(history.current().meta.deleted[bike.id].after.length >= 1, 'the edit made after it is kept');

  // Both check-ins count; the dentist is done everywhere; the passport has its step.
  assert.equal(history.current().habits.events.filter((e) => e.habit === 1 && e.kind !== 'skip').length, 2);
  assert.equal(hubFull.find((t) => t.id === dentist.id).status, 'done');
  assert.deepEqual(hubFull.find((t) => t.id === passport.id).subtasks.map((s) => s.title), ['Take photos']);

  // ~n still names the laptop's task, now with the hub's number, and says what it was.
  const oiled = byTitle(hubTasks(), 'Laptop: oil the chain');
  assert.ok(oiled.id > 0);
  const shown = await todos('show', ref, '--json');
  assert.equal(shown.json.task.id, oiled.id);
  assert.equal(shown.json.task.was, ref);
  assert.match((await todos('show', ref)).out, new RegExp(`#${oiled.id} \\(was ${ref}\\)`));
  assert.deepEqual(oiled.subtasks.map((s) => s.title), ['Buy oil']);

  // Settled once, on the laptop: gone everywhere.
  assert.equal((await todos('copies', String(fence.id), 'keep', 'current')).status, 0);
  await syncAll();
  assert.equal(history.current().meta.conflicts[fence.id]?.length ?? 0, 0);
  assert.equal(phone.state.meta.conflicts[fence.id]?.length ?? 0, 0);
  assert.equal((await mini.req('GET', `/api/v1/tasks/${fence.id}`)).body.task.conflicts, undefined);
  const after = hashes();
  assert.equal(new Set(Object.values(after)).size, 1, JSON.stringify(after, null, 2));
  for (const [where, st] of [['laptop', (await todos('sync', 'status', '--json')).json], ['mini', (await mini.req('GET', '/api/v1/sync/status')).body], ['iphone', phoneSync.status()]]) {
    assert.equal(st.conflicts, 0, where);
    assert.equal(st.toSend, 0, where);
  }
});
