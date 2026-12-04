// Dependencies, start dates, estimates, waiting and links in the API (revision 8):
// the fields on a task and what is worked out about it, adding and removing one
// dependency, the new filters and sort keys, what completing and deleting a task
// do to the tasks around it, and the Today view's new groups.

import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { boot, store } from './support/helpers.js';

const { API_REVISION } = await import('../src/api-v1.js');
const { addDays } = await import('../src/query.js');

let s;
let api; // (method, path, { body, headers }) as an API client on another device, with the token
before(async () => {
  s = await boot();
  api = (method, p, { headers = {}, ...rest } = {}) =>
    s.tailnet(method, `/api/v1${p}`, { ...rest, headers: { ...s.bearer(), origin: undefined, 'x-forwarded-for': `100.64.2.${device}`, 'x-todos-client': 'Test client', ...headers } });
});
after(() => s.close());

// Each test acts as a different device, so the per-client write limit never mixes them up.
let device = 0;
beforeEach(() => {
  device += 1;
});

const day = (n) => addDays(store.today(), n);
const make = async (body) => {
  const res = await api('POST', '/tasks', { body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.task;
};
const ids = (list) => list.map((t) => t.id);

test('revision 8', async () => {
  assert.ok(API_REVISION >= 8, 'dependencies, start dates, estimates, waiting and links came in revision 8');
  assert.equal((await api('GET', '/meta')).body.api.revision, API_REVISION);
});

test('a task carries the new fields and what is worked out from them', async () => {
  const first = await make({ title: 'API: first' });
  const task = await make({
    title: 'API: second', dependsOn: [first.id], startDate: 'today', due: '+2d', estimate: '1h30m', waitingOn: 'Courier', links: ['https://example.com/x', '/tmp/notes.txt'],
  });
  assert.deepEqual(
    [task.dependsOn, task.startDate, task.estimateMinutes, task.waitingOn, typeof task.waitingSince, task.links],
    [[first.id], day(0), 90, 'Courier', 'string', ['https://example.com/x', '/tmp/notes.txt']],
  );
  assert.deepEqual([task.blockedBy, task.dependents, task.scheduled, task.ready], [[first.id], [], false, false]);
  const read = (await api('GET', `/tasks/${first.id}`)).body.task;
  assert.deepEqual([read.dependents, read.ready], [[task.id], true]);
  // Lists carry them too.
  const listed = (await api('GET', '/tasks?q=api:%20second')).body.tasks[0];
  assert.deepEqual([listed.blockedBy, listed.ready, listed.estimateMinutes], [[first.id], false, 90]);
  // estimateMinutes is the stored field, and can be set directly.
  const patched = await api('PATCH', `/tasks/${task.id}`, { body: { estimateMinutes: 480, waitingOn: null }, headers: { 'if-match': '*' } });
  assert.deepEqual([patched.body.task.estimateMinutes, patched.body.task.waitingOn, patched.body.task.waitingSince], [480, null, null]);
  assert.equal((await api('PATCH', `/tasks/${task.id}`, { body: { blockedBy: [] }, headers: { 'if-match': '*' } })).body.error.code, 'unknown_field', 'what is worked out can\'t be set');
});

test('refusals: a loop, a task that isn\'t there, a start after the due date, a bad estimate or link', async () => {
  const a = await make({ title: 'API loop A' });
  const b = await make({ title: 'API loop B', dependsOn: [a.id] });
  const loop = await api('PATCH', `/tasks/${a.id}`, { body: { dependsOn: [b.id] }, headers: { 'if-match': '*' } });
  assert.equal(loop.status, 400);
  assert.deepEqual(loop.body.error, { code: 'invalid', message: `Can't make #${a.id} depend on #${b.id}: #${b.id} already depends on #${a.id} (#${b.id} → #${a.id}), so that would be a loop.` });
  for (const [body, message] of [
    [{ title: 'x', dependsOn: [987654] }, /there is no todo #987654/],
    [{ title: 'x', startDate: day(3), due: day(2) }, /is after the due date/],
    [{ title: 'x', estimate: 'a while' }, /Invalid estimate "a while"/],
    [{ title: 'x', estimateMinutes: 1.5 }, /whole number of minutes/],
    [{ title: 'x', links: ['not a link'] }, /isn't a link/],
  ]) {
    const res = await api('POST', '/tasks', { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.body.error.message, message);
  }
});

test('one dependency at a time: added without a revision, removed by id', async () => {
  const a = await make({ title: 'API dep A' });
  const b = await make({ title: 'API dep B' });
  const t = await make({ title: 'API dep target' });
  const added = await api('POST', `/tasks/${t.id}/dependencies`, { body: { id: a.id } });
  assert.equal(added.status, 201);
  assert.deepEqual(added.body.task.dependsOn, [a.id]);
  assert.equal(added.headers.etag, `"${added.body.task.rev}"`);
  assert.deepEqual((await api('POST', `/tasks/${t.id}/dependencies`, { body: { ids: [b.id, a.id] } })).body.task.dependsOn, [a.id, b.id]);
  assert.equal((await api('POST', `/tasks/${t.id}/dependencies`, { body: {} })).status, 400);
  assert.equal((await api('POST', `/tasks/${t.id}/dependencies`, { body: { id: a.id, colour: 'red' } })).body.error.code, 'unknown_field');
  const loop = await api('POST', `/tasks/${a.id}/dependencies`, { body: { id: t.id } });
  assert.equal(loop.status, 400);
  assert.match(loop.body.error.message, /would be a loop/);

  const removed = await api('DELETE', `/tasks/${t.id}/dependencies/${a.id}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.task.dependsOn, [b.id]);
  assert.equal((await api('DELETE', `/tasks/${t.id}/dependencies/${a.id}`)).status, 404, 'not a dependency any more');
  assert.equal((await api('DELETE', `/tasks/987654/dependencies/${a.id}`)).status, 404);
  const activity = store.getTodo(t.id).activity.map((x) => [x.text, x.via]);
  assert.deepEqual(activity.slice(-1), [[`no longer depends on #${a.id} "API dep A"`, 'Test client']]);
});

test('completing a task answers with the tasks it unblocked, in brief, saying whether each is ready', async () => {
  const base = await make({ title: 'API base' });
  const next = await make({ title: 'API next', dependsOn: [base.id] });
  const later = await make({ title: 'API later', dependsOn: [base.id], startDate: '+4d' });
  const done = await api('POST', `/tasks/${base.id}/complete`);
  assert.equal(done.status, 200);
  assert.deepEqual(done.body.unblocked.map((t) => [t.id, t.ready, 'activity' in t, typeof t.comments]), [[next.id, true, false, 'number'], [later.id, false, false, 'number']]);
  assert.equal(done.body.next, null);
  const again = await api('POST', `/tasks/${base.id}/complete`);
  assert.deepEqual(again.body.unblocked, []);
  // An edit that completes it says the same.
  const other = await make({ title: 'API other' });
  await make({ title: 'API waits for other', dependsOn: [other.id] });
  const edited = await api('PATCH', `/tasks/${other.id}`, { body: { status: 'done' }, headers: { 'if-match': '*' } });
  assert.deepEqual(edited.body.unblocked.map((t) => t.title), ['API waits for other']);
});

test('deleting a task takes it out of the others\' dependencies, credited to whoever deleted it', async () => {
  const gone = await make({ title: 'API gone' });
  const left = await make({ title: 'API left', dependsOn: [gone.id] });
  assert.equal((await api('DELETE', `/tasks/${gone.id}`, { headers: { 'if-match': '*', 'x-todos-claude-session': 'Claude Code · elsewhere' } })).status, 204);
  const after = (await api('GET', `/tasks/${left.id}`)).body.task;
  assert.deepEqual([after.dependsOn, after.ready], [[], true]);
  assert.deepEqual(store.getTodo(left.id).activity.at(-1), {
    at: store.getTodo(left.id).activity.at(-1).at, by: 'Claude Code · elsewhere', kind: 'event', text: `no longer depends on #${gone.id} "API gone", which was deleted`, via: 'Test client',
  });
});

test('the new filters and sort keys on GET /tasks', async () => {
  const tag = `apif${Date.now()}`;
  const a = await make({ title: 'F a', tags: [tag] });
  const b = await make({ title: 'F b', tags: [tag], dependsOn: [a.id] });
  const c = await make({ title: 'F c', tags: [tag], waitingOn: 'Someone' });
  const d = await make({ title: 'F d', tags: [tag], startDate: '+3d' });
  const e = await make({ title: 'F e', tags: [tag], startDate: 'today' });
  const list = async (q) => {
    const res = await api('GET', `/tasks?tag=${tag}&sort=id&${q}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return ids(res.body.tasks);
  };
  assert.deepEqual(await list('ready=true'), [a.id, e.id]);
  assert.deepEqual(await list('ready=false'), [b.id, c.id, d.id]);
  assert.deepEqual(await list('blockedByDeps=true'), [b.id]);
  assert.deepEqual(await list('waiting=true'), [c.id]);
  assert.deepEqual(await list('hasStart=true'), [d.id, e.id]);
  assert.deepEqual(await list('hasStart=false'), [a.id, b.id, c.id]);
  assert.deepEqual(await list(`start=after:${day(0)}`), [d.id]);
  assert.deepEqual(await list('start=today'), [e.id]);
  assert.deepEqual(ids((await api('GET', `/tasks?tag=${tag}&sort=start`)).body.tasks), [e.id, d.id, a.id, b.id, c.id]);
  assert.deepEqual(ids((await api('GET', `/tasks?tag=${tag}&waiting=true&sort=waiting`)).body.tasks), [c.id]);
  for (const bad of ['ready=yes', 'blockedByDeps=1', 'waiting=maybe', 'hasStart=no', 'start=overdue', 'start=before:soon']) {
    const res = await api('GET', `/tasks?${bad}`);
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.error.code, 'invalid', bad);
  }
  const { summary } = (await api('GET', '/tasks')).body;
  assert.deepEqual(summary, store.summarize(store.load().todos));
  assert.ok(['ready', 'blocked_by_deps', 'waiting'].every((k) => Number.isInteger(summary[k])));
});

test('GET /today: only what is ready; then what is waiting, longest first; and what is held back', async () => {
  const tag = `apit${Date.now()}`;
  const ready = await make({ title: 'T ready', tags: [tag], due: day(0) });
  const blocked = await make({ title: 'T blocked', tags: [tag], due: day(-1), dependsOn: [ready.id] });
  const marked = await make({ title: 'T marked', tags: [tag], due: day(0), status: 'blocked' });
  const longWait = await make({ title: 'T long wait', tags: [tag], waitingOn: 'Bank' });
  const shortWait = await make({ title: 'T short wait', tags: [tag], waitingOn: 'Shop', due: day(-1) });
  store.mutate((db) => {
    db.todos.find((t) => t.id === longWait.id).waitingSince = '2020-01-01T09:00:00.000Z';
  });
  const res = await api('GET', '/today');
  assert.equal(res.status, 200);
  const mine = (group) => res.body[group].filter((t) => t.tags.includes(tag)).map((t) => t.id);
  assert.deepEqual([mine('overdue'), mine('today')], [[], [ready.id]]);
  assert.deepEqual(mine('waiting'), [longWait.id, shortWait.id]);
  assert.deepEqual(mine('held'), [blocked.id, marked.id]);
  assert.equal(res.body.held.find((t) => t.id === blocked.id).ready, false);
  assert.deepEqual(res.body.counts, {
    overdue: res.body.overdue.length, today: res.body.today.length, total: res.body.overdue.length + res.body.today.length, waiting: res.body.waiting.length, held: res.body.held.length,
  });
  // The same as the list filtered the same way.
  const waiting = await api('GET', '/tasks?waiting=true&sort=waiting&limit=500');
  assert.deepEqual(ids(res.body.waiting), ids(waiting.body.tasks));
});
