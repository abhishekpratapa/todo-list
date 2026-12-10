// The second Mac as a device of its own (docs/SYNC.md, section 20): its todosd
// keeps its own log and syncs with the hub, so everything it does works offline.
// A real hub on port 7486, reached through a stand-in for `tailscale serve` on
// 7487; the second Macs are todosd processes of their own on 7488 and 7489.
// Covered:
//   - setting up: its own list set aside and backed up, the hub's list brought,
//     its own open tasks offered once and copied as new tasks the hub numbers;
//   - offline: a task added is ~n, edits and conflicts, then everything converges
//     with each conflict seen once, and ~n leads to the hub's number;
//   - another process on it (a Claude session's MCP server) changing the list,
//     which todosd sends on its own;
//   - the command's /sync routes, as on the Go service;
//   - a Mac that was using another Mac's list becomes a device of it by itself;
//   - an older session writing todos.json on a device: taken in as this device's events.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { boot, store } from './support/helpers.js';
import { createRelay } from './support/sync.js';
import { mac, until } from './support/macs.js';

const history = await import('../src/history.js');

const HUB_PORT = 7486;
const RELAY_PORT = 7487;

let hub;
let relay;
let mini;
before(async () => {
  store.createTodo({ title: 'Renew passport', priority: 'high' }, 'me');
  store.createTodo({ title: 'Paint the fence' }, 'me');
  hub = await boot({ socket: true, port: HUB_PORT });
  relay = await createRelay(RELAY_PORT, HUB_PORT);
  mini = mac('mini', { port: 7488 });
  // What the second Mac kept on its own before: two open tasks and a done one.
  mini.run(`store.createTodo({ title: 'Mini: water plants', subtasks: ['front', 'back'] }, 'me');
const t = store.createTodo({ title: 'Mini: sort photos' }, 'me');
store.updateTodo(t.id, { check_subtasks: [] }, 'me', {});
const d = store.createTodo({ title: 'Mini: done already' }, 'me');
store.updateTodo(d.id, { status: 'done' }, 'me', {});
const w = store.load().todos.find((x) => x.title === 'Mini: water plants');
store.updateTodo(w.id, { check_subtasks: [w.subtasks[0].id] }, 'me', {});`);
  await mini.start();
});
after(async () => {
  await mini?.stop();
  await relay?.close();
  hub?.close();
});

const hubTasks = () => history.current().todos.todos;
const titlesOf = (list) => list.map((t) => `${t.id} ${t.title}`).sort();

test('setting up: its own list is set aside, the hub\'s arrives, and its open tasks are offered once', async () => {
  const before = (await mini.req('GET', '/api/v1/tasks?status=all')).body.tasks.map((t) => t.title);
  assert.deepEqual(before.sort(), ['Mini: done already', 'Mini: sort photos', 'Mini: water plants']);

  const set = await mini.local('POST', '/host', { address: relay.address, token: hub.remote.token });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.sync.role, 'device');
  assert.equal(set.body.sync.state, 'ok');
  assert.equal(set.body.host, null, 'not passing requests on: it has a list of its own');
  assert.match(set.body.sync.line, /synced/);

  // Its own list was kept whole before anything changed, and the token kept is a device token.
  const backups = fs.readdirSync(path.join(mini.dataDir, 'backups'));
  const own = backups.find((b) => b.endsWith('-own-list'));
  assert.ok(own, backups.join(', '));
  assert.ok(fs.existsSync(path.join(mini.dataDir, 'backups', own, 'todos.json')));
  assert.ok(backups.some((b) => b.endsWith('-first-sync')));
  assert.match(fs.readFileSync(path.join(mini.dataDir, 'sync', 'token'), 'utf8'), /^tdv1_/);
  assert.equal(fs.statSync(path.join(mini.dataDir, 'sync', 'token')).mode & 0o777, 0o600);

  // The hub's list, with the hub's numbers.
  const info = (await mini.req('GET', '/api/v1/info')).body;
  assert.equal(info.role, 'device');
  const list = (await mini.req('GET', '/api/v1/tasks')).body.tasks;
  assert.deepEqual(titlesOf(list), titlesOf(hubTasks()));
  assert.deepEqual(list.map((t) => t.ref), list.map((t) => String(t.id)));

  // Offered once: the two open tasks, not the done one.
  assert.equal((await mini.local('POST', '/host/offer')).body.count, 2);
  assert.equal((await mini.local('POST', '/host/offer')).body.count, 0, 'once');
  const copied = await mini.local('POST', '/host/copy');
  assert.deepEqual(copied.body, { copied: 2, failed: [], total: 2 });
  // They reach the hub by themselves, numbered there, with the ticked step ticked.
  const water = await until(() => hubTasks().find((t) => t.title === 'Mini: water plants'));
  assert.ok(water.id > 0);
  assert.deepEqual(water.subtasks.map((s) => s.done), [true, false]);
  await until(async () => (await mini.req('GET', `/api/v1/tasks/${water.id}`)).status === 200);
  assert.equal((await mini.req('GET', `/api/v1/tasks/${water.id}`)).body.task.was?.startsWith('~'), true, 'it says what it was called here');
});

test('offline it goes on working; back online, both sides agree and each conflict shows once', async () => {
  relay.rule('/', 'down');
  const fence = hubTasks().find((t) => t.title === 'Paint the fence');

  // A task added while the hub can't be reached is ~n at once.
  const made = await mini.req('POST', '/api/v1/tasks', { title: 'Mini offline: call the bank' });
  assert.equal(made.status, 201);
  assert.ok(made.body.task.id < 0);
  assert.equal(made.body.task.ref, `~${-made.body.task.id}`);
  const ref = made.body.task.ref;
  // And works by that name.
  const sub = await mini.req('POST', `/api/v1/tasks/${ref}/subtasks`, { title: 'Find the account number' });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));

  // Both rename the same task, from the same title: the later wins, the other is a copy.
  const rev = (await mini.req('GET', `/api/v1/tasks/${fence.id}`)).body.task.rev;
  assert.equal((await mini.req('PATCH', `/api/v1/tasks/${fence.id}`, { title: 'Paint the fence white', rev })).status, 200);
  await new Promise((r) => setTimeout(r, 20));
  store.updateTodo(fence.id, { title: 'Paint the fence green' }, 'me', {});
  // Different fields of another task: both survive.
  const passport = hubTasks().find((t) => t.title === 'Renew passport');
  const prev = (await mini.req('GET', `/api/v1/tasks/${passport.id}`)).body.task.rev;
  assert.equal((await mini.req('PATCH', `/api/v1/tasks/${passport.id}`, { notes: 'Photos first', rev: prev })).status, 200);
  store.updateTodo(passport.id, { priority: 'low' }, 'me', {});

  const offline = (await mini.req('POST', '/api/v1/sync')).body;
  assert.equal(offline.state, 'offline');
  assert.match(offline.line, /unreachable/);
  assert.ok(offline.toSend >= 4);

  relay.clear();
  const back = (await mini.req('POST', '/api/v1/sync')).body;
  assert.equal(back.state, 'ok', JSON.stringify(back));
  assert.equal(back.toSend, 0);

  // The same list on both, with the hub's numbers.
  const bank = hubTasks().find((t) => t.title === 'Mini offline: call the bank');
  assert.ok(bank.id > 0);
  assert.equal(bank.subtasks.length, 1);
  const named = (await mini.req('GET', `/api/v1/tasks/${ref}`)).body.task;
  assert.equal(named.id, bank.id, '~n leads to the hub\'s number');
  assert.equal(named.was, ref);
  const mine = (await mini.req('GET', '/api/v1/tasks?status=all&limit=500')).body.tasks;
  assert.deepEqual(titlesOf(mine), titlesOf(hubTasks()));

  const fenceThere = (await mini.req('GET', `/api/v1/tasks/${fence.id}`)).body.task;
  const fenceHere = (await hub.sock('GET', `/api/v1/tasks/${fence.id}`)).body.task;
  assert.equal(fenceThere.title, 'Paint the fence green');
  assert.equal(fenceHere.title, 'Paint the fence green');
  assert.deepEqual(fenceThere.conflicts.map((c) => c.value), ['Paint the fence white'], 'one copy');
  assert.deepEqual(fenceHere.conflicts, fenceThere.conflicts, 'the same copy on both');
  const p = (await mini.req('GET', `/api/v1/tasks/${passport.id}`)).body.task;
  assert.equal(p.notes, 'Photos first');
  assert.equal(p.priority, 'low');

  // Settled on the second Mac, it is settled on the hub too.
  assert.equal((await mini.req('POST', `/api/v1/tasks/${fence.id}/conflicts`, { field: 'title', keep: 'current' })).status, 200);
  await until(async () => (await mini.req('GET', '/api/v1/sync/status')).body.toSend === 0);
  await until(() => !(history.current().meta.conflicts[fence.id]?.length));
  assert.equal(history.current().meta.conflicts[fence.id]?.length ?? 0, 0);
  const status = (await mini.req('GET', '/api/v1/sync/status')).body;
  assert.equal(status.role, 'device');
  assert.equal(status.conflicts, 0);
});

test('a change made by another process on it (a Claude session) is sent by todosd on its own', async () => {
  mini.run(`store.createTodo({ title: 'From a Claude session on the Mini' }, 'Claude Code · repo', { via: 'Claude Code' });`);
  const t = await until(() => hubTasks().find((x) => x.title === 'From a Claude session on the Mini'));
  assert.ok(t && t.id > 0, 'numbered by the hub');
  assert.equal(t.createdBy, 'Claude Code · repo');
});

test('the command\'s sync routes, as on the Go service; the hub\'s own routes are not a device\'s', async () => {
  const repair = await mini.req('GET', '/api/v1/sync/repair');
  assert.equal(repair.status, 200);
  assert.deepEqual(repair.body.plan, ['Nothing to repair.']);
  // Sync with a hub is over the port; a device's own sync routes are on its socket only.
  assert.equal((await send7488('POST', '/api/v1/sync')).status, 404);
  // Only the hub takes in other devices' events.
  const hello = await hub.sock('POST', '/api/v1/sync/off');
  assert.equal(hello.status, 400);
  assert.equal(hello.body.error.code, 'not_device');
});

const send7488 = async (method, p) => (await import('./support/helpers.js')).send(7488, method, p, { headers: { host: '127.0.0.1:7488' } });

test('a Mac that was using another Mac\'s list becomes a device of it by itself, and keeps working', async () => {
  const air = mac('air', {
    port: 7489,
    settings: { host: { url: relay.address, name: 'test-mac' }, hostOffered: [relay.address] },
    files: { 'host-access-token': `${hub.remote.token}\n` },
  });
  await air.start();
  try {
    const app = await until(async () => {
      const a = (await air.local('GET', '/app')).body;
      return a.sync?.role === 'device' && a.host === null && a.sync.state === 'ok' && a;
    });
    assert.ok(app, air.output);
    assert.equal(fs.existsSync(path.join(air.userData, 'host-access-token')), false, 'the shared token is no longer kept');
    const list = (await air.req('GET', '/api/v1/tasks?status=all&limit=500')).body.tasks;
    assert.deepEqual(titlesOf(list), titlesOf(hubTasks()));
    // Nothing offered: that was done when it started using the list.
    assert.equal((await air.local('POST', '/host/offer')).body.count, 0);

    // An older Claude session on it writes todos.json directly: a new task and an
    // edit, which become this device's events, and reach the hub.
    const file = path.join(air.dataDir, 'todos.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const now = new Date().toISOString();
    db.todos.push({ ...db.todos[0], id: db.nextId, title: 'Written by an older session', notes: '', subtasks: [], activity: [], dependsOn: [], createdAt: now, updatedAt: now, rev: 1, status: 'todo', createdBy: 'claude' });
    db.nextId += 1;
    fs.writeFileSync(file, JSON.stringify(db, null, 2));
    // Read by the next request; todosd sends it.
    await until(async () => (await air.req('GET', '/api/v1/tasks')).body.tasks.some((t) => t.title === 'Written by an older session'));
    const taken = await until(() => hubTasks().find((t) => t.title === 'Written by an older session'));
    assert.ok(taken && taken.id > 0, air.output);

    // What only the hub may take in (habits put whole, a new zone) is refused
    // safely: the file as written is kept and named, and the file is the list again.
    const habitsFile = path.join(air.dataDir, 'habits.json');
    const habits = JSON.parse(fs.readFileSync(habitsFile, 'utf8'));
    fs.writeFileSync(habitsFile, JSON.stringify({ ...habits, zone: 'Asia/Tokyo' }, null, 2));
    const unread = await until(async () => {
      await air.req('GET', '/api/v1/habits');
      const list = (await air.local('GET', '/app')).body.unread;
      return list.length && list;
    });
    assert.equal(unread.length, 1, JSON.stringify(unread));
    assert.match(unread[0].message, /older Claude session .*habits\.json/);
    assert.ok(fs.readFileSync(unread[0].kept, 'utf8').includes('Asia/Tokyo'), 'kept as it was written');
    assert.equal(JSON.parse(fs.readFileSync(habitsFile, 'utf8')).zone, habits.zone, 'written again from the list');
  } finally {
    await air.stop();
  }
});
