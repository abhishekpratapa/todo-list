// The history on disk (src/history.js): made from a data folder of the last
// release, with every number kept; the files written from it; what an older
// Claude session writes to them, taken in; files that can't be read; and
// checkpoints. The older code is the last release before sync (Todos 1.10.1),
// run in its own process against the same folder, as an older MCP server would be.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.TODO_SYNC_CHECKPOINT_EVERY = '25'; // read when history.js first loads, which helpers.js does
const { forget, tmp } = await import('./support/helpers.js');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const store = await import('../src/store.js');
const habits = await import('../src/habits.js');
const aspirations = await import('../src/aspirations.js');
const tuning = await import('../src/tuning.js');
const feedback = await import('../src/feedback.js');
const history = await import('../src/history.js');
const projection = await import('../src/projection.js');
const { Folder, LAYOUT, canonical } = await import('../src/fold.js');
const { checkEvent } = await import('./support/kinds.js');

const DATA = path.dirname(process.env.TODO_DATA_FILE);
const FILES = { todos: store.DATA_FILE, habits: habits.HABITS_FILE, aspirations: aspirations.ASPIRATIONS_FILE };
const SYNC = path.join(DATA, 'sync');
const BEFORE = path.join(DATA, 'before-sync');
const read = (f) => fs.readFileSync(f, 'utf8');

// The last release's code before sync: Todos 1.10.1. Pinned to its commit, not
// to the main branch, because once sync is merged main is this code itself, and
// there would be nothing older to migrate from. TODOS_OLD_RELEASE names another.
const OLD = path.join(tmp, 'old');
const OLD_RELEASE = process.env.TODOS_OLD_RELEASE || 'b38f1d1';
const hasMain = (() => {
  try {
    execFileSync('git', ['rev-parse', '-q', '--verify', `${OLD_RELEASE}^{commit}`], { cwd: REPO, stdio: 'ignore' });
    fs.mkdirSync(OLD, { recursive: true });
    execFileSync('sh', ['-c', `git archive ${OLD_RELEASE} src package.json | tar -x -C "${OLD}"`], { cwd: REPO });
    return true;
  } catch {
    return false;
  }
})();

// Runs `body` (module code, with store, habits, aspirations, tuning in scope) in
// a process of the older code, against this test's data folder.
function older(body) {
  const script = path.join(OLD, `run-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(script, `
    const store = await import('./src/store.js');
    const habits = await import('./src/habits.js');
    const aspirations = await import('./src/aspirations.js');
    const tuning = await import('./src/tuning.js');
    const day = (s, fn) => store.withClock(Date.parse(s), fn);
    ${body}
  `);
  try {
    return execFileSync(process.execPath, [script], { cwd: OLD, env: { ...process.env, TODO_DATA_FILE: process.env.TODO_DATA_FILE }, encoding: 'utf8' });
  } finally {
    fs.rmSync(script, { force: true });
  }
}

// A data folder as the last release leaves it, made by its own code.
const RELEASE_DAYS = `
  day('2026-11-02T16:00:00Z', () => {
    store.createTodo({ title: 'Renew passport', priority: 'high', due: '2026-11-20', tags: ['errands'], project: 'Home' }, 'me');
    store.createTodo({ title: 'Write report', subtasks: ['Gather numbers', 'Draft'], assignee: 'claude', estimateMinutes: 90 }, 'claude', { via: 'Claude Code' });
    store.createTodo({ title: 'Water plants', repeat: 'weekly', due: '2026-11-02', remindAt: '2026-11-02T17:00:00.000Z' }, 'me', { via: 'iPhone' });
  });
  day('2026-11-03T16:00:00Z', () => {
    store.updateTodo(2, { status: 'in_progress', check_subtasks: [1], add_depends_on: [1], comment: 'Started' }, 'claude', { via: 'Claude Code', key: 'k-1' });
    store.updateTodo(3, { status: 'done' }, 'me');
    store.createTodo({ title: 'Call the bank', waitingOn: "Raguram's reply", links: ['https://example.com/a'] }, 'me');
    store.deleteTodo(4);
    store.markReminded([5]);
  });
  day('2026-11-04T16:00:00Z', () => {
    const h = habits.createHabit({ name: 'Floss', schedule: { kind: 'daily', slots: [{ name: 'Morning' }, { name: 'Evening', remind: '21:00' }] } }, 'me');
    habits.createHabit({ name: 'Gym', schedule: { kind: 'weekly', target: 3 } }, 'me');
    habits.checkIn(h.id, { slot: 'Morning' }, 'me', { via: 'iPhone', key: 'c-1' });
    habits.checkIn(h.id, { day: 'yesterday' }, 'me');
  });
  day('2026-11-05T16:00:00Z', () => {
    habits.skipDay(1, { reason: 'dentist' }, 'me');
    habits.checkIn(2, {}, 'me');
    habits.undo(2, { day: 'today' }, 'me');
    habits.updateHabit(2, { paused: true });
    aspirations.express('type faster', 'me');
  });
  day('2026-11-06T16:00:00Z', () => aspirations.express('I want to type faster', 'me', { via: 'iPhone' }));
  day('2026-11-07T16:00:00Z', () => {
    aspirations.express('typing faster', 'claude', { via: 'Claude Code' });
    aspirations.express('learn piano', 'me');
    aspirations.log(1, { outcome: 'done' }, 'me');
    tuning.setParam('round.length', 21, { reason: 'longer rounds' });
  });
`;

function fresh() {
  history.forget();
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
}

const logEvents = () => fs.readdirSync(path.join(SYNC, 'logs'))
  .filter((f) => f.endsWith('.jsonl'))
  .flatMap((f) => read(path.join(SYNC, 'logs', f)).split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('a data folder from the last release becomes the history, every number kept, the files untouched', { skip: !hasMain && 'the last release (Todos 1.10.1) is not in this clone' }, () => {
  fresh();
  older(RELEASE_DAYS);
  const before = Object.fromEntries(Object.entries(FILES).map(([n, f]) => [n, { text: read(f), mtime: fs.statSync(f).mtimeMs }]));
  const backup = read(`${store.DATA_FILE}.before-habits`);

  // The first read makes the history.
  const tasks = store.listTodos({ status: 'all' }).todos;
  assert.equal(history.device().role, 'hub');
  assert.match(history.device().id, /^[a-z]{3}-[a-z2-9]{4}$/);

  // The files are as they were, byte for byte, and copied to before-sync/.
  for (const [name, f] of Object.entries(FILES)) {
    assert.equal(read(f), before[name].text, `${name}.json is untouched`);
    assert.equal(fs.statSync(f).mtimeMs, before[name].mtime, `${name}.json wasn't written`);
    assert.equal(read(path.join(BEFORE, path.basename(f))), before[name].text, `before-sync/ has ${name}.json`);
  }
  assert.equal(read(path.join(BEFORE, path.basename(`${store.DATA_FILE}.before-habits`))), backup);

  // Every task, habit and aspiration, with its numbers, revisions and dates, as the file had it.
  const file = (n) => projection.normalize(n, JSON.parse(before[n].text));
  const todos = file('todos');
  assert.deepEqual(tasks.map((t) => t.id).sort(), todos.todos.map((t) => t.id).sort());
  for (const t of todos.todos) {
    const now = store.getTodo(t.id);
    for (const k of Object.keys(t)) assert.deepEqual(now[k], t[k], `#${t.id}.${k}`);
  }
  const state = history.current();
  for (const n of ['todos', 'habits', 'aspirations']) {
    assert.equal(canonical(JSON.parse(projection.render(n, state))), canonical(file(n)), `${n} written back is the file`);
    for (const k of ['version', 'nextId', 'updatedAt', 'nextEventId']) assert.deepEqual(state[n][k], file(n)[k], `${n}.${k}`);
  }
  assert.deepEqual(habits.listHabits().habits.map((h) => [h.id, h.name, h.rev]), file('habits').habits.map((h) => [h.id, h.name, h.rev]));
  assert.deepEqual(aspirations.listAspirations({ stage: 'all' }).aspirations.map((a) => [a.id, a.stage]), file('aspirations').aspirations.map((a) => [a.id, a.stage]));

  // The history holds the device's name and one event per thing.
  const events = logEvents();
  assert.equal(events[0].k, 'device.name');
  assert.equal(events.filter((e) => e.k === 'import.task').length, todos.todos.length);
  for (const ev of events) checkEvent(ev);

  // A change now is an event, and writes the files from the fold.
  const made = store.createTodo({ title: 'After the history' }, 'me');
  assert.equal(made.id, todos.nextId, 'the next number is the one the file had next');
  assert.equal(JSON.parse(read(store.DATA_FILE)).todos.at(-1).title, 'After the history');
  assert.equal(read(path.join(BEFORE, 'todos.json')), before.todos.text, 'before-sync/ is never written over');
});

test('making the history refuses, and changes nothing, when before-sync/ is already there', () => {
  fresh();
  fs.writeFileSync(store.DATA_FILE, JSON.stringify({ version: 3, nextId: 2, updatedAt: null, todos: [] }));
  fs.mkdirSync(BEFORE);
  fs.writeFileSync(path.join(BEFORE, 'todos.json'), 'an earlier copy');
  assert.throws(() => store.listTodos(), /before-sync is already there/);
  assert.equal(read(path.join(BEFORE, 'todos.json')), 'an earlier copy');
  assert.ok(!fs.existsSync(path.join(SYNC, 'device.json')));
  assert.deepEqual(fs.existsSync(path.join(SYNC, 'logs')) ? fs.readdirSync(path.join(SYNC, 'logs')) : [], []);
});

test('the check: files the history would not write back the same are refused, and nothing is left behind', () => {
  fresh();
  // Two todos numbered 3: the history can't keep both as #3.
  const t = (id, title) => ({ id, title, notes: '', status: 'todo', priority: 'medium', due: null, project: null, tags: [], assignee: 'me', createdBy: 'me', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', completedAt: null, activity: [] });
  const text = JSON.stringify({ version: 3, nextId: 4, updatedAt: null, todos: [t(3, 'one'), t(3, 'two')] });
  fs.writeFileSync(store.DATA_FILE, text);
  assert.throws(() => store.listTodos(), /didn't give back the same list .*Nothing was changed/);
  assert.equal(read(store.DATA_FILE), text);
  assert.ok(!fs.existsSync(BEFORE), 'before-sync/ is taken away again');
  assert.ok(!fs.existsSync(path.join(SYNC, 'device.json')));
  assert.ok(!fs.existsSync(path.join(SYNC, 'logs')), 'no logs');
});

test('what an older Claude session writes to the files is taken in, from a device of its own', { skip: !hasMain && 'the last release (Todos 1.10.1) is not in this clone' }, () => {
  fresh();
  store.createTodo({ title: 'Paint the fence' }, 'me');
  store.createTodo({ title: 'Buy paint' }, 'me');
  habits.createHabit({ name: 'Floss', schedule: { kind: 'daily', slots: [{ name: 'Morning' }] } }, 'me');

  // An older MCP server, between our changes.
  older(`
    store.updateTodo(1, { title: 'Paint the whole fence', status: 'in_progress', comment: 'on it' }, 'claude', { via: 'Claude Code' });
    store.createTodo({ title: 'Clean brushes' }, 'claude');
    store.deleteTodo(2);
    habits.checkIn(1, {}, 'claude');
    aspirations.express('read more', 'claude');
  `);
  const one = store.getTodo(1);
  assert.equal(one.title, 'Paint the whole fence');
  assert.equal(one.status, 'in_progress');
  assert.equal(one.activity.at(-1).text, 'on it', 'its activity entries, word for word');
  assert.equal(store.getTodo(3).title, 'Clean brushes');
  assert.throws(() => store.getTodo(2), /No todo with id #2/);
  assert.equal(store.deletedTodos()[0].id, 2, 'deleted by it, and kept to be restored');
  assert.equal(habits.listHabits().habits[0].today.done, 1);
  assert.equal(aspirations.listAspirations({ stage: 'wish' }).aspirations[0].title, 'Read more');

  // Our next change follows on from it, and doesn't undo it.
  const next = store.createTodo({ title: 'Ours' }, 'me');
  assert.equal(next.id, 4);
  assert.equal(store.getTodo(1).title, 'Paint the whole fence');

  // Its writes are events of the files device, named as an older session.
  const events = logEvents();
  const files = `${history.device().id}-files`;
  const theirs = events.filter((e) => e.d === files);
  assert.equal(theirs[0].k, 'device.name');
  assert.equal(theirs[0].p.name, 'Claude session (older Todos)');
  assert.ok(theirs.some((e) => e.k === 'task.set' && e.p.files));
  assert.ok(theirs.some((e) => e.k === 'import.task'));
  assert.ok(theirs.some((e) => e.k === 'task.delete'));
  for (const ev of events) checkEvent(ev);

  // And the older code reads back what we wrote.
  const seen = JSON.parse(older(`console.log(JSON.stringify(store.listTodos({ status: 'all' }).todos.map((t) => [t.id, t.title])))`));
  assert.deepEqual(seen, [[1, 'Paint the whole fence'], [3, 'Clean brushes'], [4, 'Ours']]);
});

// The older code in its own process, without waiting for it: { done }.
function olderLater(body) {
  const script = path.join(OLD, `run-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(script, `const store = await import('./src/store.js');\n${body}`);
  const child = spawn(process.execPath, [script], { cwd: OLD, env: { ...process.env }, stdio: 'ignore' });
  return { done: new Promise((resolve) => child.on('exit', (code) => { fs.rmSync(script, { force: true }); resolve(code); })) };
}

// A device's task, pushed to the hub: one event of its own log.
let phones = 0;
function phonePush(title) {
  const d = `iph-hst${++phones}`;
  const now = Date.now();
  const ev = { v: LAYOUT, d, s: 1, t: now, c: 0, at: new Date(now).toISOString(), z: 'UTC', k: 'task.create', p: { fields: { title }, prov: 1 } };
  return history.takeIn(d, 1, [JSON.stringify(ev)], [ev]);
}

test('an older session renaming a task makes no conflict copy of its own', { skip: !hasMain && 'the last release (Todos 1.10.1) is not in this clone' }, () => {
  fresh();
  const t = store.createTodo({ title: 'First' }, 'me');
  store.updateTodo(t.id, { title: 'Second' }, 'me');
  older(`store.updateTodo(${t.id}, { title: 'Third', notes: 'from Claude' }, 'claude')`);
  assert.equal(store.getTodo(t.id).title, 'Third');
  assert.deepEqual(store.conflictsOf(t.id), [], 'it changed the title it saw: an ordinary edit');
  const set = logEvents().find((e) => e.k === 'task.set' && e.p.files);
  assert.equal(typeof set.p.base.title, 'string', 'based on the change that set it, by its uid');
});

test('a push the hub takes in while an older session writes doesn\'t write over it, or give its number away', { skip: !hasMain && 'the last release (Todos 1.10.1) is not in this clone' }, async () => {
  fresh();
  store.createTodo({ title: 'Hub task' }, 'me');
  const lock = `${store.DATA_FILE}.lock`;
  // The older session holds the file's lock a while, as it reads, changes and writes.
  const old = olderLater(`store.mutate((db) => {
    const until = Date.now() + 800; while (Date.now() < until);
    db.todos.push({ ...db.todos[0], id: db.nextId++, title: 'Made by an older session', activity: [] });
  });`);
  for (const until = Date.now() + 5000; !fs.existsSync(lock) && Date.now() < until;) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(lock), 'the older session holds the lock');
  const { numbered } = phonePush('From the phone');
  assert.equal(await old.done, 0);
  const titles = Object.fromEntries(store.listTodos({ status: 'all' }).todos.map((t) => [t.title, t.id]));
  assert.equal(titles['Made by an older session'], 2, 'kept, with the number it gave');
  assert.equal(titles['From the phone'], 3, 'the phone\'s task takes the next one');
  assert.deepEqual(Object.values(numbered)[0], { task: 3 });
  const onDisk = JSON.parse(read(store.DATA_FILE)).todos.map((t) => t.title).sort();
  assert.deepEqual(onDisk, ['From the phone', 'Hub task', 'Made by an older session']);
});

test('the next occurrence a device\'s completion makes only on the hub is numbered at once, and keeps its number', () => {
  fresh();
  const gym = store.createTodo({ title: 'Gym', due: '2026-12-01' }, 'me');
  // The laptop, offline, marks it done, not knowing it was set to repeat meanwhile.
  const lap = 'lin-hst0';
  store.updateTodo(gym.id, { repeat: 'daily' }, 'me');
  const now = Date.now() + 1000; // after the repeat, in the order
  const done = { v: LAYOUT, d: lap, s: 1, t: now, c: 0, at: new Date(now).toISOString(), z: 'UTC', k: 'task.set', p: { task: gym.id, fields: { status: 'done' } } };
  const { numbered } = history.takeIn(lap, 1, [JSON.stringify(done)], [done]);
  const next = store.listTodos({ status: 'all' }).todos.find((t) => t.title === 'Gym' && t.status === 'todo');
  assert.deepEqual(numbered[`${lap}:1`], { task: next.id }, 'numbered by the hub with the push');
  // A task another device made earlier still, taken in later, doesn't move it.
  const early = { v: LAYOUT, d: 'iph-hst0', s: 1, t: now - 60000, c: 0, at: new Date(now - 60000).toISOString(), z: 'UTC', k: 'task.create', p: { fields: { title: 'Call mom' }, prov: 1 } };
  history.takeIn('iph-hst0', 1, [JSON.stringify(early)], [early]);
  assert.equal(store.getTodo(next.id).title, 'Gym');
  assert.equal(store.getTodo(next.id).status, 'todo');
});

test('a file put right after the history went on without it is written again, so an older session doesn\'t undo what it lacked', { skip: !hasMain && 'the last release (Todos 1.10.1) is not in this clone' }, () => {
  fresh();
  store.createTodo({ title: 'Hub task' }, 'me');
  const good = read(store.DATA_FILE);
  fs.writeFileSync(store.DATA_FILE, good.replace('{', '{,')); // a stray keystroke
  assert.equal(history.unread().length, 1);
  phonePush('From the phone'); // taken in meanwhile, while the file can't be written
  fs.writeFileSync(store.DATA_FILE, good); // put back as it was
  assert.deepEqual(store.listTodos({ status: 'all' }).todos.map((t) => t.title), ['Hub task', 'From the phone']);
  assert.match(read(store.DATA_FILE), /From the phone/, 'written again from the history');
  older(`store.updateTodo(1, { priority: 'high' }, 'claude')`);
  assert.deepEqual(store.listTodos({ status: 'all' }).todos.map((t) => t.title), ['Hub task', 'From the phone']);
  assert.deepEqual(store.deletedTodos(), []);
  assert.equal(store.getTodo(1).priority, 'high');
});

test('a file that can\'t be read is kept aside and refused, as before, until it is put right', () => {
  fresh();
  habits.createHabit({ name: 'Floss', schedule: { kind: 'daily', slots: [{ name: 'Morning' }] } }, 'me');
  const good = read(habits.HABITS_FILE);
  fs.writeFileSync(habits.HABITS_FILE, '{ not json');
  assert.throws(() => habits.listHabits(), /Habit data file is not valid JSON/);
  assert.throws(() => habits.createHabit({ name: 'Walk', schedule: { kind: 'daily', slots: [{ name: 'Morning' }] } }, 'me'), /not valid JSON/);
  assert.equal(read(habits.HABITS_FILE), '{ not json', 'not written over');
  const kept = fs.readdirSync(path.join(SYNC, 'unread'));
  assert.equal(kept.length, 1);
  assert.equal(read(path.join(SYNC, 'unread', kept[0])), '{ not json');
  assert.equal(history.unread()[0].file, habits.HABITS_FILE);
  store.createTodo({ title: 'Tasks still work' }, 'me');

  fs.writeFileSync(habits.HABITS_FILE, good);
  assert.equal(habits.listHabits().habits[0].name, 'Floss');
  assert.deepEqual(history.unread(), []);

  // A file taken away is only a view: it is written again, and nothing is lost.
  fs.rmSync(habits.HABITS_FILE);
  assert.equal(habits.listHabits().habits[0].name, 'Floss');
  assert.ok(fs.existsSync(habits.HABITS_FILE));
});

test('a log cut by repair and written again to the same length is read again by a reader that held it', async () => {
  const { Log } = await import('../src/log.js');
  const dir = path.join(tmp, 'cut-log');
  fs.mkdirSync(dir, { recursive: true });
  const ev = (s, t) => ({ v: LAYOUT, d: 'lin-cut1', s, t, c: 0, at: new Date(t).toISOString(), z: 'UTC', k: 'device.name', p: { name: 'x' } });
  const writer = new Log(dir, 'lin-cut1');
  writer.readMore();
  writer.append([ev(1, 1_900_000_000_000), ev(2, 1_900_000_000_001)]);
  const reader = new Log(dir, 'lin-cut1');
  assert.equal(reader.readMore().length, 2);
  writer.cut(1);
  writer.append([ev(2, 1_800_000_000_001)]); // dated again: the same length
  assert.equal(reader.readMore(), null, 'it is told to read the log again');
  const again = new Log(dir, 'lin-cut1');
  assert.deepEqual(again.readMore().map((e) => e.t), [1_900_000_000_000, 1_800_000_000_001]);
  assert.equal(fs.statSync(path.join(dir, 'lin-cut1.jsonl')).mode & 0o777, 0o600);
});

test('checkpoints: reading from one gives what folding every event gives', () => {
  fresh();
  const every = Number(process.env.TODO_SYNC_CHECKPOINT_EVERY);
  const made = [];
  for (let i = 1; i <= every * 3 + 5; i += 1) {
    if (i % 7 === 0) store.updateTodo(made.at(-1), { status: 'done' }, 'me');
    else made.push(store.createTodo({ title: `Task ${i}`, ...(i % 5 === 0 ? { repeat: 'daily', due: '2026-12-01' } : {}) }, 'me').id);
  }
  const cps = fs.readdirSync(path.join(SYNC, 'fold')).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  assert.ok(cps.length >= 3, `checkpoints written: ${cps}`);
  const expected = canonical(history.current());

  const scratch = new Folder();
  scratch.load(logEvents());
  assert.equal(canonical(scratch.state), expected, 'folding from scratch');

  history.forget();
  assert.equal(canonical(history.current()), expected, 'reading again, from the newest checkpoint');
  assert.ok(history.summary().checkpoint >= every * 3);

  // One that doesn't fit the logs is passed over.
  const newest = path.join(SYNC, 'fold', cps.at(-1));
  const cp = JSON.parse(read(newest));
  cp.state.todos.todos[0].title = 'Not what the logs say';
  cp.hashes[Object.keys(cp.hashes)[0]] = '0'.repeat(64);
  fs.writeFileSync(newest, JSON.stringify(cp));
  history.forget();
  assert.equal(canonical(history.current()), expected, 'a checkpoint that does not fit is passed over');
});

test('every kind of change the API makes is an event that fits kinds.json', () => {
  fresh();
  const day = (s, fn) => store.withClock(Date.parse(s), fn);
  day('2026-12-01T16:00:00Z', () => {
    store.createTodo({ title: 'One', subtasks: ['a'], comment: 'hi', remindAt: '2026-12-01T17:00:00.000Z' }, 'me', { key: 'x1' });
    store.createTodo({ title: 'Two', repeat: 'weekly', due: '2026-12-01' }, 'claude', { via: 'Claude Code' });
    store.updateTodo(1, { title: 'One!', notes: 'n', add_depends_on: [2], add_subtasks: ['b'], check_subtasks: [1], comment: 'c' }, 'me');
    store.updateTodo(2, { status: 'done' }, 'me');
    store.markReminded([1]);
    store.deleteTodo(3);
    store.restoreTodo(3);
    const h = habits.createHabit({ name: 'Floss', schedule: { kind: 'daily', slots: [{ name: 'Morning' }, { name: 'Evening' }] } }, 'me');
    habits.updateHabit(h.id, { name: 'Floss well' });
    habits.checkIn(h.id, { slot: 'Morning' }, 'me');
    habits.skipDay(h.id, { reason: 'r' }, 'me');
    habits.undo(h.id, { skip: true, day: 'today' }, 'me');
    habits.setZone('Europe/London');
    habits.createHabit({ name: 'Gone', schedule: { kind: 'weekly', target: 2 } }, 'me');
    habits.deleteHabit(2);
  });
  for (const [i, d] of ['2026-12-01', '2026-12-02', '2026-12-03'].entries()) day(`${d}T16:00:00Z`, () => aspirations.express(['type faster', 'typing faster', 'I want to type faster'][i], 'me'));
  day('2026-12-03T17:00:00Z', () => {
    aspirations.log(1, { outcome: 'done' }, 'me');
    aspirations.undo(1, { day: 'today' }, 'me');
    aspirations.log(1, { outcome: 'done', note: 'easy' }, 'me');
    aspirations.revise(1, { length: 21 }, 'longer', 'me');
    aspirations.updateAspiration(1, { note: 'keep at it' });
    aspirations.graduate(1, { name: 'Type' }, 'me', { force: true });
    aspirations.express('learn piano', 'me');
    aspirations.promote(2, null, 'me');
    aspirations.drop(2, 'not now', 'me');
    aspirations.express('cook more', 'me');
    aspirations.deleteAspiration(3);
    tuning.setParam('round.length', 21, { reason: 'longer' });
    tuning.undoChange(1);
    tuning.setParam('round.length', 7);
    tuning.resetAll();
    feedback.stopAsking('merge');
    feedback.resumeAsking('merge');
  });
  const kinds = new Set();
  for (const ev of logEvents()) {
    checkEvent(ev);
    kinds.add(ev.k);
  }
  for (const k of ['task.create', 'task.set', 'task.reminded', 'task.delete', 'task.restore', 'habit.create', 'habit.set', 'habit.checkin', 'habit.skip',
    'habit.undo', 'zone.set', 'habit.delete', 'asp.express', 'asp.attempt', 'asp.undo', 'asp.revise', 'asp.set', 'asp.graduate', 'asp.promote',
    'asp.drop', 'asp.delete', 'setting.set', 'setting.undo', 'setting.reset', 'feedback.ask']) {
    assert.ok(kinds.has(k), `the API wrote a ${k}`);
  }
  // The history folds to what the API answered.
  const scratch = new Folder();
  scratch.load(logEvents());
  assert.equal(canonical(scratch.state), canonical(history.current()));
});

test.after(() => forget());
