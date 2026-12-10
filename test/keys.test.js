// A task's key (revision 11): a name another program gives a task so that it can
// find it again, as `day`'s mail watcher names a follow-up "mail-<thread>". Set on
// create and PATCH, found with GET /tasks?key=, one task to a key.

import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { boot, store } from './support/helpers.js';

const { API_REVISION } = await import('../src/api-v1.js');
const { filterTasks } = await import('../src/query.js');

let s;
let api;
before(async () => {
  s = await boot();
  api = (method, p, { headers = {}, ...rest } = {}) =>
    s.tailnet(method, `/api/v1${p}`, { ...rest, headers: { ...s.bearer(), origin: undefined, 'x-forwarded-for': `100.64.3.${device}`, 'x-todos-client': 'Test client', ...headers } });
});
after(() => s.close());

let device = 0;
beforeEach(() => {
  device += 1;
});

const make = async (body) => {
  const res = await api('POST', '/tasks', { body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.task;
};
const patch = (id, body) => api('PATCH', `/tasks/${id}`, { body, headers: { 'if-match': '*' } });
const byKey = async (key, status = 'all') => (await api('GET', `/tasks?status=${status}&key=${encodeURIComponent(key)}`)).body.tasks;

test('revision 11', async () => {
  assert.ok(API_REVISION >= 11, 'keys came in revision 11');
  assert.equal((await api('GET', '/meta')).body.api.revision, API_REVISION);
});

test('a task is made with a key, and found by it', async () => {
  const t = await make({ title: 'Reply to Raguram: Re: offer letter', key: '  mail-1799123456789012345 ', tags: ['followup', 'mail'] });
  assert.equal(t.key, 'mail-1799123456789012345', 'trimmed');
  const found = await byKey('mail-1799123456789012345');
  assert.deepEqual(found.map((x) => x.id), [t.id]);
  assert.equal(found[0].key, 'mail-1799123456789012345', 'lists carry it');
  assert.deepEqual(await byKey('mail-1'), [], 'exactly, not a prefix');
  assert.equal((await api('GET', `/tasks/${t.id}`)).body.task.key, t.key);
  // A task that never had one has no key at all, as before revision 11.
  const plain = await make({ title: 'No key here' });
  assert.equal('key' in plain, false);
});

test('a key may hold commas and spaces, and is matched whole', async () => {
  const t = await make({ title: 'Odd key', key: 'imessage-iMessage;-;+1 555, 0100' });
  assert.deepEqual((await byKey('imessage-iMessage;-;+1 555, 0100')).map((x) => x.id), [t.id]);
  assert.deepEqual(await byKey('imessage-iMessage;-;+1 555'), []);
});

test('one task to a key, done or not; a deleted task lets it go', async () => {
  const t = await make({ title: 'First holder', key: 'one-holder' });
  const twice = await api('POST', '/tasks', { body: { title: 'Second holder', key: 'one-holder' } });
  assert.equal(twice.status, 400);
  assert.match(twice.body.error.message, new RegExp(`#${t.id} "First holder" already has the key "one-holder"`));

  // Done, it still holds it: the watcher finds it done and may reopen it.
  assert.equal((await api('POST', `/tasks/${t.id}/complete`, { body: {} })).status, 200);
  assert.equal((await api('POST', '/tasks', { body: { title: 'Third', key: 'one-holder' } })).status, 400);
  assert.deepEqual((await byKey('one-holder', 'open')), [], 'status=open leaves it out');
  assert.deepEqual((await byKey('one-holder')).map((x) => x.id), [t.id]);

  // Giving an existing task the key is refused the same way.
  const other = await make({ title: 'Other' });
  const res = await patch(other.id, { key: 'one-holder' });
  assert.equal(res.status, 400);
  assert.equal((await api('GET', `/tasks/${other.id}`)).body.task.key, undefined, 'nothing changed');
  // Setting a task's own key again is no change, and no conflict with itself.
  assert.equal((await patch(t.id, { key: 'one-holder' })).status, 200);

  // Deleted, the key is free again.
  assert.equal((await api('DELETE', `/tasks/${t.id}`, { headers: { 'if-match': '*' } })).status, 204);
  const again = await make({ title: 'After the delete', key: 'one-holder' });
  assert.deepEqual((await byKey('one-holder')).map((x) => x.id), [again.id]);
});

test('a key is changed and cleared, and the activity says so', async () => {
  const t = await make({ title: 'Changing key', key: 'k-1' });
  let res = await patch(t.id, { key: 'k-2' });
  assert.equal(res.body.task.key, 'k-2');
  res = await patch(t.id, { key: '' });
  assert.equal(res.body.task.key, null, 'cleared');
  assert.deepEqual(await byKey('k-2'), []);
  const activity = store.getTodo(t.id).activity.map((a) => a.text);
  assert.ok(activity.includes('set the key to k-2'), activity.join(' | '));
  assert.ok(activity.includes('cleared the key'), activity.join(' | '));
});

test('a key that is too long, or more than one line, is refused', async () => {
  assert.equal((await api('POST', '/tasks', { body: { title: 'Long', key: 'k'.repeat(201) } })).status, 400);
  assert.equal((await api('POST', '/tasks', { body: { title: 'Lines', key: 'a\nb' } })).status, 400);
  assert.equal((await make({ title: 'Just fits', key: 'k'.repeat(200) })).key.length, 200);
});

test('a repeating task\'s next occurrence doesn\'t take the key', async () => {
  const t = await make({ title: 'Weekly with a key', key: 'weekly-key', due: 'today', repeat: 'weekly' });
  const done = await api('POST', `/tasks/${t.id}/complete`, { body: {} });
  assert.equal(done.status, 200);
  const next = done.body.next;
  assert.ok(next, 'a next occurrence');
  assert.equal('key' in next, false);
  assert.deepEqual((await byKey('weekly-key')).map((x) => x.id), [t.id]);
});

test('the key filter in the query rules', () => {
  const tasks = [{ id: 1, status: 'todo', key: 'a' }, { id: 2, status: 'todo' }, { id: 3, status: 'done', key: 'a' }];
  assert.deepEqual(filterTasks(tasks, { status: 'all', key: 'a' }, '2026-12-10').map((t) => t.id), [1, 3]);
  assert.deepEqual(filterTasks(tasks, { status: 'all', key: ' ' }, '2026-12-10').map((t) => t.id), [1, 2, 3], 'a blank key filters nothing');
});

test('the store refuses a second holder directly too', () => {
  const t = store.createTodo({ title: 'Store holder', key: 'store-key' }, 'me');
  assert.throws(() => store.createTodo({ title: 'Store second', key: 'store-key' }, 'me'), /already has the key/);
  assert.equal(store.getTodo(t.id).key, 'store-key');
});
