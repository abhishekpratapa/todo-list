// End to end: the upgrade (docs/SYNC.md, section 9). A list made by `main`'s own
// code (tasks with numbers that have gaps, dependencies, checklists, comments, a
// repeat that moved on, deletions; habits with check-ins and a rest day; wishes
// said on several days, a pre-habit with attempts, a tuned setting), in the files
// as that version writes them. The new hub (todosd, on port 7495) starts on a copy
// of them, and `main`'s server (on 7496) on another, and they must answer every
// read the same: every task, habit and aspiration, with its number, revision and
// dates. The files are kept, byte for byte, in before-sync/, and new things take
// the numbers `main` would have given them.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { send, socketDir, tmp } from '../support/helpers.js';
import { mac, until } from '../support/macs.js';
import { fromMain, skip } from './support.js';

const FILES = ['todos.json', 'habits.json', 'aspirations.json'];
let made; // the files as main wrote them: { name: text }
let oldServer;
let oldSock;
let hub;

// Makes the list with main's own modules, as Todos 1.10.1 would have.
function makeWithMain(app, dataDir) {
  const src = (f) => JSON.stringify(path.join(app, 'src', f));
  const script = `
const store = await import(${src('store.js')});
const habits = await import(${src('habits.js')});
const asp = await import(${src('aspirations.js')});
const tuning = await import(${src('tuning.js')});
const day = 86_400_000;
const start = Date.now() - 20 * day;
const at = (n, fn) => store.withClock(start + n * day, fn);
const ids = [];
at(0, () => {
  for (const title of ['Renew passport', 'Paint the fence', 'Book the dentist', 'Call mom', 'Fix the bike', 'Plan the trip', 'Water the plants', 'Pay rent'])
    ids.push(store.createTodo({ title, priority: 'medium' }, 'me').id);
});
at(1, () => {
  store.updateTodo(ids[0], { notes: 'Photos first', due: '2026-12-20', tags: ['errand'], project: 'home', add_subtasks: ['Photos', 'Form'] }, 'me', {});
  store.updateTodo(ids[1], { dependsOn: [ids[0]], startDate: '2026-12-01', estimate: '1h30m', waitingOn: 'dry weather' }, 'me', {});
  store.updateTodo(ids[2], { comment: 'Ask about Tuesday', assignee: 'claude' }, 'Claude Code · repo', { via: 'Claude Code' });
  store.updateTodo(ids[6], { repeat: 'weekly', due: '2026-11-20' }, 'me', {});
});
at(2, () => {
  store.updateTodo(ids[6], { status: 'done' }, 'me', {});
  store.deleteTodo(ids[4], {});
  store.deleteTodo(ids[7], {});
  store.updateTodo(ids[3], { status: 'in_progress', links: ['https://example.com/plan'] }, 'me', {});
  store.createTodo({ title: 'After the deletions', subtasks: ['one', 'two'] }, 'me', { key: 'made-by-main-0001' });
});
const daily = { kind: 'daily', slots: [{ name: 'Morning' }, { name: 'Evening' }] };
let brush, gym;
at(3, () => {
  brush = habits.createHabit({ name: 'Brush teeth', icon: '🪥', schedule: daily }, 'me');
  gym = habits.createHabit({ name: 'Gym', schedule: { kind: 'weekly', target: 3 } }, 'me');
});
for (let n = 4; n < 12; n += 1) at(n, () => {
  habits.checkIn(brush.id, { slot: 'Morning' }, 'me', {});
  if (n % 2) habits.checkIn(brush.id, { slot: 'Evening' }, 'me', {});
  if (n % 3 === 0) habits.checkIn(gym.id, {}, 'me', {});
});
at(12, () => habits.skipDay(brush.id, {}, 'me', {}));
at(5, () => asp.express('I would like to read more', 'me', {}));
at(7, () => asp.express('read more', 'me', {}));
at(9, () => asp.express('I want to read more books', 'me', {}));
at(9, () => asp.express('learn the piano', 'me', {}));
at(10, () => asp.express('run in the morning', 'me', {}));
at(11, () => asp.express('run in the morning', 'me', {}));
at(13, () => {
  const all = asp.listAspirations({ stage: 'all' }).aspirations;
  const read = all.find((a) => /read/i.test(a.title));
  if (read.stage === 'wish') asp.promote(read.id, undefined, 'me', {});
});
for (let n = 14; n < 19; n += 1) at(n, () => {
  const read = asp.listAspirations({ stage: 'all' }).aspirations.find((a) => /read/i.test(a.title));
  asp.log(read.id, { outcome: n % 2 ? 'done' : 'missed', place: 'home' }, 'me', {});
});
at(19, () => tuning.setParam('promote.days', 4, { reason: 'fewer days' }));
console.log('made');
`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TODO_DATA_FILE: path.join(dataDir, 'todos.json'), TODOS_USER_DATA: path.join(dataDir, '..', 'user') },
    encoding: 'utf8', timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(r.stderr);
}

before(async () => {
  if (skip) return;
  const app = fromMain('main-app', ['src', 'public', 'package.json']);
  const first = path.join(tmp, 'made-by-main', 'data');
  fs.mkdirSync(first, { recursive: true });
  makeWithMain(app, first);
  made = Object.fromEntries(FILES.map((f) => [f, fs.readFileSync(path.join(first, f), 'utf8')]));

  // main's server, on a copy.
  const oldData = path.join(tmp, 'main-server', 'data');
  fs.mkdirSync(oldData, { recursive: true });
  for (const f of FILES) fs.writeFileSync(path.join(oldData, f), made[f]);
  oldSock = path.join(socketDir, 'main.sock');
  oldServer = spawn(process.execPath, [path.join(app, 'src', 'server.js')], {
    env: { ...process.env, TODO_DATA_FILE: path.join(oldData, 'todos.json'), TODO_PORT: '7496', TODOS_SOCKET: oldSock, TODOS_USER_DATA: path.join(tmp, 'main-server', 'user') },
    stdio: 'ignore',
  });
  await until(async () => (await send(oldSock, 'GET', '/api/v1/health', { headers: { host: 'todos' } }).catch(() => null))?.status === 200);

  // The new hub, on another.
  hub = mac('upgraded', { port: 7495, data: made });
  await hub.start();
});
after(async () => {
  oldServer?.kill();
  await hub?.stop();
});

const fromOld = async (p) => (await send(oldSock, 'GET', p, { headers: { host: 'todos' } }));

// The reads that cover everything kept, with every task, habit and aspiration on its own too.
async function reads(get) {
  const out = {};
  for (const p of ['/api/v1/tasks?status=all&limit=500', '/api/v1/habits?archived=true', '/api/v1/aspirations?stage=all', '/api/v1/aspirations/tuning/settings', '/api/v1/today']) {
    const r = await get(p);
    out[p] = { status: r.status, body: r.body };
  }
  for (const t of out['/api/v1/tasks?status=all&limit=500'].body.tasks) out[`/api/v1/tasks/${t.id}`] = (await get(`/api/v1/tasks/${t.id}`)).body;
  for (const h of out['/api/v1/habits?archived=true'].body.habits) {
    out[`/api/v1/habits/${h.id}`] = (await get(`/api/v1/habits/${h.id}`)).body;
    out[`/api/v1/habits/${h.id}/history`] = (await get(`/api/v1/habits/${h.id}/history`)).body;
  }
  for (const a of out['/api/v1/aspirations?stage=all'].body.aspirations) out[`/api/v1/aspirations/${a.id}`] = (await get(`/api/v1/aspirations/${a.id}`)).body;
  return out;
}

test('the new hub answers every read as main did, on the files main wrote', { skip }, async () => {
  const was = await reads(fromOld);
  const now = await reads((p) => hub.req('GET', p));
  assert.ok(was['/api/v1/tasks?status=all&limit=500'].body.tasks.length >= 8);
  assert.ok(was['/api/v1/habits?archived=true'].body.habits.length === 2);
  assert.ok(was['/api/v1/aspirations?stage=all'].body.aspirations.length >= 3);
  const stages = was['/api/v1/aspirations?stage=all'].body.aspirations.map((a) => a.stage);
  assert.ok(stages.includes('prehabit'), `a pre-habit among ${stages}`);
  for (const [p, body] of Object.entries(was)) assert.deepEqual(now[p], body, p);

  // The numbers, with their gaps, are main's.
  const ids = now['/api/v1/tasks?status=all&limit=500'].body.tasks.map((t) => t.id).sort((a, b) => a - b);
  assert.equal(ids.includes(5), false, 'a deleted task\'s number stays unused');
  assert.ok(ids.includes(10));
});

test('main\'s files are kept, byte for byte, beside the history, and left as they were', { skip }, async () => {
  for (const f of FILES) {
    assert.equal(fs.readFileSync(path.join(hub.dataDir, 'before-sync', f), 'utf8'), made[f], `before-sync/${f}`);
    assert.equal(fs.readFileSync(path.join(hub.dataDir, f), 'utf8'), made[f], `${f} itself`);
  }
  const device = JSON.parse(fs.readFileSync(path.join(hub.dataDir, 'sync', 'device.json'), 'utf8'));
  assert.equal(device.role, 'hub');
});

test('after a restart it reads the same from its history, and new things take the next numbers main would give', { skip }, async () => {
  const before = await reads((p) => hub.req('GET', p));
  await hub.stop();
  await hub.start();
  const again = await reads((p) => hub.req('GET', p));
  for (const [p, body] of Object.entries(before)) assert.deepEqual(again[p], body, p);

  const nextId = JSON.parse(made['todos.json']).nextId;
  const task = await hub.req('POST', '/api/v1/tasks', { title: 'The first after the update' });
  assert.equal(task.status, 201);
  assert.equal(task.body.task.id, nextId);
  const old = await send(oldSock, 'POST', '/api/v1/tasks', { headers: { host: 'todos' }, body: { title: 'The first after the update' } });
  assert.equal(old.body.task.id, nextId, 'the number main gives');
});
