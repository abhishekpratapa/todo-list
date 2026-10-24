// Dependencies, start dates, estimates, waiting and links, in the store: what is
// accepted and refused, what a change does to the todos around it, and the data
// file's move to schema 2. Which tasks count as ready is in the shared cases
// (test/fixtures/query-cases.json, run by query.test.js); here it is checked
// through the store, on tasks made the way every client makes them.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { store } from './support/helpers.js';

const { addDays } = await import('../src/query.js');
const { DATA_FILE, BACKUP_FILE, TodoError, createTodo, updateTodo, deleteTodo, getTodo, listTodos, load, summarize, dailySummary } = store;

const day = (n) => addDays(store.today(), n);
const add = (title, fields = {}) => createTodo({ title, ...fields }, 'me');
const listed = (filters) => listTodos({ status: 'all', sort: 'id', ...filters }).todos.map((t) => t.id);
const lastEvent = (id) => getTodo(id).activity.filter((a) => a.kind === 'event').at(-1).text;

// ---------- the move to schema 2 (first, while the file is still as an older version left it) ----------

test('an older data file is kept as it was, beside the new one, the first time it is written', () => {
  const at = '2026-10-01T10:00:00.000Z';
  const old = {
    version: 3,
    nextId: 3,
    updatedAt: at,
    todos: [1, 2].map((id) => ({
      id, title: `Old ${id}`, notes: '', status: 'todo', priority: 'medium', due: null, project: null, tags: [], assignee: 'me',
      subtasks: [], repeat: null, remindAt: null, remindedAt: null, rev: 1, createdBy: 'me', createdAt: at, updatedAt: at, completedAt: null,
      activity: [{ at, by: 'me', kind: 'event', text: 'created this task' }],
    })),
  };
  const text = JSON.stringify(old, null, 2);
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, text);

  // Reading changes nothing, and the old todos read with the new fields empty.
  const read = load();
  assert.equal(read.schema, undefined);
  assert.deepEqual(read.todos.map(({ dependsOn, startDate, estimateMinutes, waitingOn, waitingSince, links }) => ({ dependsOn, startDate, estimateMinutes, waitingOn, waitingSince, links })),
    [1, 2].map(() => ({ dependsOn: [], startDate: null, estimateMinutes: null, waitingOn: null, waitingSince: null, links: [] })));
  assert.equal(fs.existsSync(BACKUP_FILE), false);
  assert.equal(fs.readFileSync(DATA_FILE, 'utf8'), text);
  assert.deepEqual(listed({}), [1, 2], 'and they list as before');

  // The first write keeps the file as it was, byte for byte, and writes the new shape.
  updateTodo(1, { priority: 'high' }, 'me');
  assert.equal(fs.readFileSync(BACKUP_FILE, 'utf8'), text);
  const now = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  assert.equal(now.schema, 2);
  assert.deepEqual(now.todos[1].dependsOn, []);
  assert.equal(now.todos[1].estimateMinutes, null);
  assert.equal(now.todos[0].priority, 'high');

  // Later writes leave the copy alone.
  updateTodo(2, { priority: 'low' }, 'me');
  assert.equal(fs.readFileSync(BACKUP_FILE, 'utf8'), text);
  assert.ok(BACKUP_FILE.endsWith('todos.backup-before-dependencies.json'));
});

test('a todo written by an older copy of the app, without the new fields, still reads with them empty', () => {
  const t = add('Plain');
  const db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  for (const key of ['dependsOn', 'startDate', 'estimateMinutes', 'waitingOn', 'waitingSince', 'links']) delete db.todos.find((x) => x.id === t.id)[key];
  fs.writeFileSync(DATA_FILE, JSON.stringify(db));
  const back = getTodo(t.id);
  assert.deepEqual([back.dependsOn, back.startDate, back.estimateMinutes, back.waitingOn, back.waitingSince, back.links], [[], null, null, null, null, []]);
});

test('an id left behind by an older copy of the app, which deleted the todo without tidying up, holds nothing up and goes at the next write', () => {
  const gone = add('Deleted elsewhere');
  const waits = add('Waits on it', { depends_on: [gone.id] });
  const db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  db.todos = db.todos.filter((x) => x.id !== gone.id); // as 1.8.0's deleteTodo did
  fs.writeFileSync(DATA_FILE, JSON.stringify(db));
  assert.deepEqual(getTodo(waits.id).dependsOn, []);
  assert.ok(listed({ ready: true }).includes(waits.id));
  updateTodo(waits.id, { priority: 'high' }, 'me');
  assert.deepEqual(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).todos.find((x) => x.id === waits.id).dependsOn, []);
});

// ---------- dependencies ----------

test('dependencies: set on creation or later, by id, "#id" or text; each must be a todo', () => {
  const a = add('A');
  const b = add('B');
  const c = add('C', { depends_on: [a.id, `#${b.id}`, a.id] });
  assert.deepEqual(c.dependsOn, [a.id, b.id], 'in the order given, once each');
  assert.deepEqual(updateTodo(c.id, { dependsOn: `${b.id}` }, 'me').todo.dependsOn, [b.id], 'the API\'s name for it works too, and so does text');
  assert.match(lastEvent(c.id), new RegExp(`no longer depends on #${a.id} "A"`));

  assert.throws(() => add('D', { depends_on: [99999] }), (e) => e instanceof TodoError && e.message === 'Can\'t depend on #99999: there is no todo #99999.');
  assert.throws(() => updateTodo(c.id, { depends_on: ['soon'] }, 'me'), /Invalid depends_on "soon"\. Expected todo ids, like 12 or #12\./);
  assert.throws(() => updateTodo(c.id, { depends_on: [1.5] }, 'me'), /Invalid depends_on "1\.5"/);
});

test('a dependency that would make a loop is refused, directly or through others, and nothing is written', () => {
  const a = add('Loop A');
  const b = add('Loop B', { depends_on: [a.id] });
  const c = add('Loop C', { depends_on: [b.id] });
  const before = fs.readFileSync(DATA_FILE, 'utf8');

  assert.throws(() => updateTodo(a.id, { add_depends_on: [a.id] }, 'me'), { message: `#${a.id} can't depend on itself.` });
  assert.throws(() => updateTodo(a.id, { add_depends_on: [b.id] }, 'me'),
    { message: `Can't make #${a.id} depend on #${b.id}: #${b.id} already depends on #${a.id} (#${b.id} → #${a.id}), so that would be a loop.` });
  assert.throws(() => updateTodo(a.id, { depends_on: [c.id] }, 'me'),
    { message: `Can't make #${a.id} depend on #${c.id}: #${c.id} already depends on #${a.id} (#${c.id} → #${b.id} → #${a.id}), so that would be a loop.` });
  assert.equal(fs.readFileSync(DATA_FILE, 'utf8'), before, 'nothing was written');

  // Two ways to the same todo are fine: that isn't a loop.
  const d = add('Loop D', { depends_on: [a.id, b.id] });
  assert.deepEqual(updateTodo(c.id, { add_depends_on: [d.id] }, 'me').todo.dependsOn, [b.id, d.id]);
});

test('add_depends_on and remove_depends_on change one dependency without resending the list', () => {
  const a = add('Add A');
  const b = add('Add B');
  const t = add('Adds', { depends_on: [a.id] });
  assert.deepEqual(updateTodo(t.id, { add_depends_on: [b.id] }, 'me').todo.dependsOn, [a.id, b.id]);
  assert.match(lastEvent(t.id), new RegExp(`^now depends on #${b.id} "Add B"$`));
  assert.deepEqual(updateTodo(t.id, { add_depends_on: [b.id] }, 'me').todo.dependsOn, [a.id, b.id], 'adding one already there changes nothing');
  assert.deepEqual(updateTodo(t.id, { remove_depends_on: [a.id] }, 'me').todo.dependsOn, [b.id]);
  assert.throws(() => updateTodo(t.id, { remove_depends_on: [a.id] }, 'me'), { message: `#${t.id} doesn't depend on #${a.id}, so there is nothing to remove.` });
  // null and [] both clear the list.
  assert.deepEqual(updateTodo(t.id, { depends_on: null }, 'me').todo.dependsOn, []);
  updateTodo(t.id, { add_depends_on: [a.id] }, 'me');
  assert.deepEqual(updateTodo(t.id, { depends_on: [] }, 'me').todo.dependsOn, []);
});

test('deleting a todo others depend on takes it out of their dependencies, and says so in their activity', () => {
  const base = add('Foundation');
  const other = add('Other');
  const w1 = add('Walls', { depends_on: [base.id, other.id] });
  const w2 = add('Roof', { depends_on: [base.id] });
  const revs = [getTodo(w1.id).rev, getTodo(w2.id).rev];
  deleteTodo(base.id, { by: 'Claude Code · house', via: 'Test' });
  assert.deepEqual(getTodo(w1.id).dependsOn, [other.id]);
  assert.deepEqual(getTodo(w2.id).dependsOn, []);
  assert.deepEqual([getTodo(w1.id).rev, getTodo(w2.id).rev], revs.map((r) => r + 1));
  const note = getTodo(w2.id).activity.at(-1);
  assert.equal(note.text, `no longer depends on #${base.id} "Foundation", which was deleted`);
  assert.equal(note.by, 'Claude Code · house');
  assert.equal(note.via, 'Test');
  assert.ok(listed({ ready: true }).includes(w2.id), 'and with nothing left to wait for, it is ready');
});

test('completing a todo says which of the todos waiting for it now depend on nothing unfinished', () => {
  const a = add('First');
  const b = add('Second');
  const both = add('Needs both', { depends_on: [a.id, b.id] });
  const onlyA = add('Needs first', { depends_on: [a.id] });
  const later = add('Needs first, starts later', { depends_on: [a.id], start_date: day(3) });
  const finished = add('Needs first, finished anyway', { depends_on: [a.id], status: 'done' });
  const { unblocked } = updateTodo(a.id, { status: 'done' }, 'me');
  assert.deepEqual(unblocked.map((t) => t.id), [onlyA.id, later.id], 'not the one still waiting for another, nor a finished one');
  assert.deepEqual(updateTodo(a.id, { status: 'done' }, 'me').unblocked, [], 'completing it again unblocks nothing');
  assert.deepEqual(updateTodo(b.id, { priority: 'high' }, 'me').unblocked, [], 'only completing does');
  assert.deepEqual(updateTodo(b.id, { status: 'done' }, 'me').unblocked.map((t) => t.id), [both.id]);
  assert.ok(finished);
});

// ---------- ready ----------

test('ready: every dependency done, started, not waiting, not marked blocked', () => {
  const tag = `ready-${Date.now()}`;
  const mine = (filters) => listTodos({ tag, sort: 'id', ...filters }).todos.map((t) => t.title);
  const dep = add('Dependency', { tags: [tag] });
  add('Waits for it', { tags: [tag], depends_on: [dep.id] });
  add('Starts tomorrow', { tags: [tag], start_date: 'tomorrow' });
  add('Started today', { tags: [tag], start_date: 'today' });
  add('Waiting on mail', { tags: [tag], waiting_on: 'A letter' });
  add('Marked blocked', { tags: [tag], status: 'blocked' });
  add('In progress', { tags: [tag], status: 'in_progress' });
  assert.deepEqual(mine({ ready: true }), ['Dependency', 'Started today', 'In progress']);
  assert.deepEqual(mine({ ready: false }), ['Waits for it', 'Starts tomorrow', 'Waiting on mail', 'Marked blocked']);
  assert.deepEqual(mine({ blocked_by_deps: true }), ['Waits for it']);
  assert.deepEqual(mine({ waiting: true }), ['Waiting on mail']);
  assert.deepEqual(mine({ has_start: true }), ['Starts tomorrow', 'Started today']);
  assert.deepEqual(mine({ start: 'after:' + store.today() }), ['Starts tomorrow']);

  updateTodo(dep.id, { status: 'done' }, 'me');
  assert.deepEqual(mine({ ready: true }), ['Waits for it', 'Started today', 'In progress'], 'once its dependency is done');

  // What is worked out comes with each listed todo.
  const t = listTodos({ tag, status: 'all', query: 'waits' }).todos[0];
  assert.deepEqual([t.blockedBy, t.ready, t.scheduled], [[], true, false]);
  assert.deepEqual(listTodos({ tag, status: 'all', query: 'dependency' }).todos[0].dependents, [t.id]);
});

test('the summary counts what is ready, blocked by dependencies and waiting, among open todos', () => {
  const s = summarize(load().todos);
  const open = load().todos.filter((t) => t.status !== 'done');
  assert.equal(s.ready, listTodos({ ready: true }).total);
  assert.equal(s.blocked_by_deps, listTodos({ blocked_by_deps: true }).total);
  assert.equal(s.waiting, open.filter((t) => t.waitingOn).length);
  assert.ok(s.ready > 0 && s.blocked_by_deps > 0 && s.waiting > 0);
});

test('the Today view, the overdue count and the 9 AM summary leave out what isn\'t ready', () => {
  const late = add('Late and ready', { due: day(-1) });
  const lateBlocked = add('Late, but waits', { due: day(-1), depends_on: [late.id] });
  const lateWaiting = add('Late, but waiting', { due: day(-1), waiting_on: 'Bank' });
  const view = store.dueGroups(load().todos);
  assert.ok(view.overdue.some((t) => t.id === late.id));
  assert.ok(!view.overdue.some((t) => t.id === lateBlocked.id || t.id === lateWaiting.id));
  const daily = dailySummary(load().todos);
  assert.ok(daily.tasks.some((t) => t.id === late.id));
  assert.ok(!daily.tasks.some((t) => t.id === lateBlocked.id || t.id === lateWaiting.id));
});

// ---------- start dates ----------

test('a start date takes the due date\'s forms, and can\'t be after the due date', () => {
  const t = add('Has a start', { start_date: 'tomorrow', due: '+3d' });
  assert.equal(t.startDate, day(1));
  assert.equal(updateTodo(t.id, { startDate: day(2) }, 'me').todo.startDate, day(2), 'the API\'s name for it works too');
  assert.match(lastEvent(t.id), new RegExp(`^set the start date to ${day(2)}$`));
  assert.throws(() => add('Backwards', { start_date: day(5), due: day(4) }),
    { message: `The start date (${day(5)}) is after the due date (${day(4)}). A todo can't start after it is due: change one of them.` });
  // Either one changing can break it.
  assert.throws(() => updateTodo(t.id, { start_date: day(4) }, 'me'), /is after the due date/);
  assert.throws(() => updateTodo(t.id, { due: day(1) }, 'me'), /is after the due date/);
  assert.equal(updateTodo(t.id, { due: day(2) }, 'me').todo.due, day(2), 'starting on the day it is due is fine');
  assert.throws(() => updateTodo(t.id, { start_date: 'whenever' }, 'me'), /Unrecognized start date "whenever"/);
  assert.equal(updateTodo(t.id, { start_date: null }, 'me').todo.startDate, null);
  assert.equal(lastEvent(t.id), 'cleared the start date');
});

// ---------- estimates ----------

test('an estimate is read from text, kept in minutes and written back in the same form', () => {
  const t = add('Estimated', { estimate: '1h30m' });
  assert.equal(t.estimateMinutes, 90);
  assert.equal(updateTodo(t.id, { estimate: '0.5d' }, 'me').todo.estimateMinutes, 240);
  assert.equal(lastEvent(t.id), 'set the estimate to 4h');
  assert.equal(updateTodo(t.id, { estimate: 45 }, 'me').todo.estimateMinutes, 45, 'a number is minutes');
  assert.equal(updateTodo(t.id, { estimateMinutes: 600 }, 'me').todo.estimateMinutes, 600, 'and so is estimateMinutes');
  assert.equal(lastEvent(t.id), 'set the estimate to 1d2h');
  assert.throws(() => updateTodo(t.id, { estimateMinutes: '600' }, 'me'), /estimateMinutes must be a whole number of minutes/);
  assert.throws(() => updateTodo(t.id, { estimate: '90' }, 'me'), (e) => e instanceof TodoError && /Invalid estimate "90"/.test(e.message));
  assert.throws(() => updateTodo(t.id, { estimate: '0m' }, 'me'), /less than a minute/);
  assert.equal(updateTodo(t.id, { estimate: null }, 'me').todo.estimateMinutes, null);
  assert.equal(lastEvent(t.id), 'cleared the estimate');
});

// ---------- waiting ----------

test('waiting on something stamps when it started; rewording keeps the stamp; clearing clears both', () => {
  const t = add('Cancel subscription', { waiting_on: 'Netflix deletion confirmation' });
  assert.equal(t.waitingOn, 'Netflix deletion confirmation');
  assert.ok(Date.now() - Date.parse(t.waitingSince) < 60_000);
  const since = t.waitingSince;
  const reworded = updateTodo(t.id, { waiting_on: 'Netflix\'s confirmation email' }, 'me').todo;
  assert.equal(reworded.waitingSince, since);
  assert.equal(lastEvent(t.id), 'now waiting on Netflix\'s confirmation email');
  const cleared = updateTodo(t.id, { waiting_on: null }, 'me').todo;
  assert.deepEqual([cleared.waitingOn, cleared.waitingSince], [null, null]);
  assert.equal(lastEvent(t.id), 'stopped waiting on Netflix\'s confirmation email');
  const again = updateTodo(t.id, { waitingOn: '  Raguram\'s reply  ' }, 'me').todo;
  assert.equal(again.waitingOn, 'Raguram\'s reply');
  assert.ok(again.waitingSince >= since);
  assert.equal(lastEvent(t.id), 'waiting on Raguram\'s reply');
  assert.equal(updateTodo(t.id, { waiting_on: '   ' }, 'me').todo.waitingSince, null, 'blank text clears it too');
});

// ---------- links ----------

test('links: URLs and paths to files, each once; anything else is refused', () => {
  const links = ['https://example.com/doc?id=1', 'http://localhost:3000', 'mailto:someone@example.com', 'file:///Users/me/a.pdf', '/Users/me/My Notes/plan.md', '~/Downloads/receipt.pdf'];
  const t = add('Linked', { links: [...links, links[0], '  '] });
  assert.deepEqual(t.links, links);
  updateTodo(t.id, { links: [links[1], 'https://example.org'] }, 'me');
  assert.equal(lastEvent(t.id), `added link https://example.org · removed links ${[links[0], ...links.slice(2)].join(', ')}`);
  for (const bad of ['example.com', 'javascript:alert(1)', 'https://exa mple.com', 'Downloads/receipt.pdf', 'https://']) {
    assert.throws(() => updateTodo(t.id, { links: [bad] }, 'me'), (e) => e instanceof TodoError && e.message.includes('isn\'t a link'), bad);
  }
  assert.throws(() => updateTodo(t.id, { links: Array.from({ length: 51 }, (_, i) => `https://example.com/${i}`) }, 'me'), /at most 50 links/);
  assert.deepEqual(updateTodo(t.id, { links: 'https://one.example' }, 'me').todo.links, ['https://one.example'], 'one link on its own is a list of one');
  assert.deepEqual(updateTodo(t.id, { links: null }, 'me').todo.links, []);
  updateTodo(t.id, { links: ['https://one.example'] }, 'me');
  assert.deepEqual(updateTodo(t.id, { links: [] }, 'me').todo.links, []);
});

// ---------- repeating todos ----------

test('the next occurrence of a repeating todo keeps the estimate and links, moves its start date, and waits on nothing', () => {
  const dep = add('Something first');
  const t = add('Weekly report', { repeat: 'weekly', due: day(2), start_date: day(1), estimate: '2h', links: ['https://example.com/report'], depends_on: [dep.id], waiting_on: 'Numbers from finance' });
  const { next } = updateTodo(t.id, { status: 'done' }, 'me');
  assert.equal(next.due, day(9));
  assert.equal(next.startDate, day(8));
  assert.equal(next.estimateMinutes, 120);
  assert.deepEqual(next.links, ['https://example.com/report']);
  assert.deepEqual([next.dependsOn, next.waitingOn, next.waitingSince], [[], null, null]);
});

// ---------- old calls ----------

test('a todo made or changed without any of the new fields is just as before', () => {
  const t = createTodo({ title: 'Classic', due: 'tomorrow', priority: 'high', tags: ['x'] }, 'me');
  assert.deepEqual([t.dependsOn, t.startDate, t.estimateMinutes, t.waitingOn, t.waitingSince, t.links], [[], null, null, null, null, []]);
  const { todo, next, unblocked } = updateTodo(t.id, { title: 'Classic, renamed' }, 'me');
  assert.deepEqual([todo.title, next, unblocked], ['Classic, renamed', null, []]);
  assert.equal(lastEvent(t.id), 'renamed to "Classic, renamed"');
});
