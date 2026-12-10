// The dashboard's side of sync (docs/SYNC.md §6): a task's conflict copies,
// shown and settled in its panel, and Recently deleted, to restore from. The
// routes, with a real copy made by a second device; and the page's part
// (public/sync-views.js) with a stand-in for the browser.

import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { boot } from './support/helpers.js';

const history = await import('../src/history.js');
const { Device } = await import('../spec/conformance/generate.js');
const { createSyncViews } = await import('../public/sync-views.js');

let off; // the dashboard on the Mac, remote access off
let on; // remote access on: someone on another device who hasn't signed in
before(async () => {
  off = await boot({ enabled: false });
  on = await boot();
});
after(() => {
  off.close();
  on.close();
});

// So that the hub's change comes after the laptop's in time.
const later = () => new Promise((r) => setTimeout(r, 15));

// A laptop that has everything the hub has, and changes `fields` of task `id`
// from there; its change is then taken in by the hub, as a push would be.
let laptops = 0;
function fromLaptop(id, fields) {
  const lap = new Device(`lin-dsh${++laptops}`, 'laptop', 'UTC');
  for (const [d, { n }] of Object.entries(history.logs())) lap.hear(history.linesOf(d, 0, n).map((l) => JSON.parse(l)));
  lap.make(Date.now(), 'device.name', { name: 'laptop' });
  const ev = lap.make(Date.now(), 'task.set', { task: id, fields });
  assert.ok(ev, 'the laptop could make the change');
  return async () => history.takeIn(lap.id, 1, lap.log.map((e) => JSON.stringify(e)), lap.log);
}

test('a task with a conflict copy is marked, and the copy is shown and settled from the dashboard', async () => {
  const task = (await off.local('POST', '/api/todos', { body: { title: 'Paint the fence' } })).body;
  const push = fromLaptop(task.id, { title: 'Paint the fence blue' }); // made on the laptop, offline
  await later();
  assert.equal((await off.local('PATCH', `/api/todos/${task.id}`, { body: { title: 'Paint the fence white' } })).status, 200);
  await push();

  const listed = (await off.local('GET', '/api/todos')).body.todos.find((t) => t.id === task.id);
  assert.equal(listed.copies, 1, 'the card says it has a copy');
  assert.equal((await off.local('GET', '/api/todos')).body.todos.filter((t) => 'copies' in t).length, 1, 'a task without copies reads as it always has');

  const { conflicts } = (await off.local('GET', `/api/todos/${task.id}/conflicts`)).body;
  assert.equal(conflicts.length, 1);
  const copy = conflicts[0];
  assert.equal(copy.field, 'title');
  assert.equal(listed.title, 'Paint the fence white', 'the later change wins');
  assert.equal(copy.value, 'Paint the fence blue', 'the other is kept');
  assert.equal(copy.from, 'laptop', 'named by the device it came from');

  assert.equal((await off.local('POST', `/api/todos/${task.id}/conflicts`, { body: { copy: copy.id } })).status, 400, 'keep or drop must be said');
  assert.equal((await off.local('POST', `/api/todos/${task.id}/conflicts`, { body: { copy: 99, keep: true } })).status, 404);
  const used = await off.local('POST', `/api/todos/${task.id}/conflicts`, { body: { copy: copy.id, keep: true } });
  assert.equal(used.status, 200);
  assert.deepEqual(used.body.conflicts, []);
  const after = (await off.local('GET', '/api/todos')).body.todos.find((t) => t.id === task.id);
  assert.equal(after.title, copy.value, 'the copy is now the title');
  assert.equal(after.copies, undefined);
  assert.match(after.activity.at(-1).text, /kept the copy from/);
});

test('"keep current" drops a field\'s copies and leaves the value', async () => {
  const task = (await off.local('POST', '/api/todos', { body: { title: 'Call the plumber', notes: 'about the sink' } })).body;
  const push = fromLaptop(task.id, { notes: 'about the sink and the bath' });
  await later();
  await off.local('PATCH', `/api/todos/${task.id}`, { body: { notes: 'about the boiler' } });
  await push();
  const before = (await off.local('GET', '/api/todos')).body.todos.find((t) => t.id === task.id);
  assert.equal(before.copies, 1);
  assert.equal((await off.local('POST', `/api/todos/${task.id}/conflicts`, { body: { field: 'due', keep: 'current' } })).status, 400);
  const kept = await off.local('POST', `/api/todos/${task.id}/conflicts`, { body: { field: 'notes', keep: 'current' } });
  assert.deepEqual([kept.status, kept.body.conflicts], [200, []]);
  const now = (await off.local('GET', '/api/todos')).body.todos.find((t) => t.id === task.id);
  assert.equal(now.notes, before.notes);
  assert.equal(now.copies, undefined);
});

test('Recently deleted lists a deleted task, and restores it with its number', async () => {
  const task = (await off.local('POST', '/api/todos', { body: { title: 'Return the library books' } })).body;
  assert.equal((await off.local('DELETE', `/api/todos/${task.id}`)).status, 200);
  const { deleted } = (await off.local('GET', '/api/todos/deleted')).body;
  assert.equal(deleted[0].id, task.id, 'newest first');
  assert.equal(deleted[0].title, 'Return the library books');
  const back = await off.local('POST', `/api/todos/${task.id}/restore`);
  assert.equal(back.status, 200);
  assert.equal(back.body.id, task.id);
  assert.ok((await off.local('GET', '/api/todos')).body.todos.some((t) => t.id === task.id));
  assert.equal((await off.local('POST', `/api/todos/${task.id}/restore`)).status, 404, 'it is no longer deleted');
});

test('the routes are the dashboard\'s: someone not signed in is refused', async () => {
  assert.equal((await on.tailnet('GET', '/api/todos/deleted')).status, 401);
  assert.equal((await on.tailnet('GET', '/api/todos/1/conflicts')).status, 401);
  const page = (await off.local('GET', '/')).body;
  for (const id of ['d-copies', 'deleted', 'deleted-open']) assert.match(page, new RegExp(`id="${id}"`), id);
  assert.match((await off.local('GET', '/app.js')).body, /from '\/sync-views\.js'/);
});

// ---------- the page ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const el = () => ({ hidden: true, innerHTML: '' });

function page(answers) {
  const calls = [];
  const toasts = [];
  let changes = 0;
  const api = async (method, url, body) => {
    calls.push([method, url, body]);
    const a = answers[`${method} ${url}`];
    if (a instanceof Error) throw a;
    return structuredClone(a ?? {});
  };
  const views = createSyncViews({ api, toast: (m) => toasts.push(m), esc, ago: () => '2m ago', changed: async () => changes++ });
  return { views, calls, toasts, changes: () => changes };
}

test('the page marks a card, shows the copies escaped, and settles the one clicked', async () => {
  const copies = [
    { id: 1, field: 'title', value: '<b>Paint</b> it blue', from: 'laptop', at: '2026-12-01T10:00:00Z' },
    { id: 2, field: 'notes', value: 'old notes', from: 'iPhone', at: null },
  ];
  const { views, calls, changes } = page({ 'GET /api/todos/7/conflicts': { conflicts: copies } });
  assert.equal(views.chip({ id: 7 }), '');
  assert.match(views.chip({ id: 7, copies: 2 }), /2 copies/);
  assert.match(views.chip({ id: 7, copies: 1 }), /1 copy</);

  const box = el();
  const t = { id: 7, rev: 3, copies: 2, title: 'Paint it', notes: 'new notes' };
  await views.renderCopies(t, box);
  assert.equal(box.hidden, false);
  assert.match(box.innerHTML, /Kept from another device/);
  assert.match(box.innerHTML, /&lt;b&gt;Paint&lt;\/b&gt; it blue/, 'escaped');
  assert.doesNotMatch(box.innerHTML, /<b>Paint/);
  assert.match(box.innerHTML, /laptop · 2m ago/);
  assert.match(box.innerHTML, /data-copy-use="1"/);
  assert.match(box.innerHTML, /data-copy-current="notes"/);
  await views.renderCopies(t, box);
  assert.equal(calls.length, 1, 'not asked again for the same revision');

  await views.copiesClicked(7, { dataset: { copyUse: '1' } });
  await views.copiesClicked(7, { dataset: { copyDrop: '2' } });
  await views.copiesClicked(7, { dataset: { copyCurrent: 'notes' } });
  await views.copiesClicked(7, { dataset: {} });
  assert.deepEqual(calls.slice(1), [
    ['POST', '/api/todos/7/conflicts', { copy: 1, keep: true }],
    ['POST', '/api/todos/7/conflicts', { copy: 2, drop: true }],
    ['POST', '/api/todos/7/conflicts', { field: 'notes', keep: 'current' }],
  ]);
  assert.equal(changes(), 3, 'the list is read again after each');

  await views.renderCopies({ ...t, copies: undefined }, box);
  assert.equal(box.hidden, true, 'hidden once there are none');
});

test('the page lists Recently deleted and restores the one clicked', async () => {
  const { views, calls, toasts, changes } = page({
    'GET /api/todos/deleted': { deleted: [{ id: 12, title: 'Old <task>', deletedAt: '2026-12-01T10:00:00Z', via: 'iPhone', edits: 2 }, { id: -3, title: 'Offline one', deletedAt: '2026-11-30T10:00:00Z', edits: 0 }] },
    'POST /api/todos/12/restore': { id: 12, title: 'Old <task>' },
  });
  const list = el();
  await views.renderDeleted(list);
  assert.equal(list.hidden, false);
  assert.match(list.innerHTML, /#12/);
  assert.match(list.innerHTML, /#~3/, 'a provisional number reads as ~3');
  assert.match(list.innerHTML, /Old &lt;task&gt;/);
  assert.match(list.innerHTML, /iPhone · 2 changes made elsewhere after/);
  await views.deletedClicked(list, { dataset: { restore: '12' } });
  assert.deepEqual(calls[1], ['POST', '/api/todos/12/restore', undefined]);
  assert.equal(changes(), 1);
  assert.deepEqual(toasts, ['Restored #12 Old <task>']);
  await views.deletedClicked(list, { dataset: { deletedClose: '' } });
  assert.equal(list.hidden, true);

  const empty = page({ 'GET /api/todos/deleted': { deleted: [] } });
  await empty.views.renderDeleted(list);
  assert.match(list.innerHTML, /Nothing has been deleted/);
});
