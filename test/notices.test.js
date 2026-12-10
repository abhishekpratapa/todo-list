// What todosd offers the app to show (src/notices.js): reminders, the summary,
// another Mac's reminders and Claude's updates, each once, queued on disk until
// the app says it has shown them. The list is given directly, as todosd would
// hand it over; the habit and pre-habit rules themselves are tested in their own
// files.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tmp } from './support/helpers.js';

const { createNotices } = await import('../src/notices.js');
const { DEFAULTS } = await import('../src/service-settings.js');

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const task = (id, extra = {}) => ({ id, title: `Task ${id}`, status: 'todo', due: null, remindAt: null, remindedAt: null, activity: [], ...extra });
let n = 0;

// A fresh set of notices over `todos`, with its own queue file and settings.
function setUp({ todos = [], host = false, settings = {}, at } = {}) {
  const file = path.join(tmp, `notices-${(n += 1)}.json`);
  const state = { ...structuredClone(DEFAULTS), dailySummary: false, ...settings };
  const marked = [];
  let saves = 0;
  const list = { host, fetched: true, todos, habits: { habits: [], zone: 'UTC' }, aspirations: [] };
  const offered = [];
  const make = () => createNotices({
    file,
    settings: state,
    save: () => { saves += 1; },
    current: () => list,
    markReminded: (ids) => {
      marked.push(...ids);
      for (const t of list.todos) if (ids.includes(t.id)) t.remindedAt = new Date().toISOString();
    },
    now: at ? () => at : Date.now,
  });
  const notices = make();
  notices.onNotice((x) => offered.push(x));
  return { notices, list, state, marked, offered, file, make, saves: () => saves };
}

test('a due reminder is marked delivered first, then offered once, with the window told too', () => {
  const s = setUp({ todos: [task(1, { remindAt: ago(1), due: '2020-01-01' }), task(2, { remindAt: ago(-60) }), task(3, { remindAt: ago(5), status: 'done' })] });
  s.notices.check();
  assert.deepEqual(s.marked, [1], 'only the open one that has come due');
  assert.equal(s.offered.length, 1);
  const [r] = s.offered;
  assert.deepEqual([r.kind, r.title, r.body, r.show, r.bounce], ['reminder', 'Task 1', 'Reminder · overdue', true, true]);
  assert.deepEqual(r.open, { task: 1 });
  assert.deepEqual(r.page, { task: 1, title: 'Task 1' });
  s.notices.check();
  assert.equal(s.offered.length, 1, 'not again');
});

test('with Reminder Notifications off, a reminder is still marked and still shown in the window, but pops nothing up', () => {
  const s = setUp({ todos: [task(1, { remindAt: ago(1) })], settings: { reminderNotifications: false } });
  s.notices.check();
  assert.deepEqual(s.marked, [1]);
  assert.deepEqual([s.offered[0].show, s.offered[0].bounce, s.offered[0].page.task], [false, false, 1]);

  const many = setUp({ todos: [1, 2, 3, 4].map((id) => task(id, { remindAt: ago(1) })), settings: { reminderNotifications: false } });
  many.notices.check();
  assert.deepEqual(many.marked, [1, 2, 3, 4]);
  assert.equal(many.offered.length, 0, 'four at once are one notification, and that is off');
});

test('four or more reminders at once are one notice', () => {
  const s = setUp({ todos: [1, 2, 3, 4].map((id) => task(id, { remindAt: ago(1) })) });
  s.notices.check();
  assert.equal(s.offered.length, 1);
  assert.deepEqual([s.offered[0].kind, s.offered[0].title, s.offered[0].body], ['reminders', '4 reminders', 'Task 1, Task 2, Task 3, Task 4']);
  assert.deepEqual(s.offered[0].open, { window: true });
});

test('the queue is kept until the app says it showed each notice, across a restart', () => {
  const s = setUp({ todos: [task(1, { remindAt: ago(1) }), task(2, { remindAt: ago(1) })] });
  s.notices.check();
  const [a, b] = s.notices.pending();
  assert.equal(s.notices.shown(a.id), true);
  assert.equal(s.notices.shown(a.id), false, 'once');
  const again = s.make(); // todosd started again
  assert.deepEqual(again.pending().map((x) => x.id), [b.id], 'what the app hadn\'t shown is still there');
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
});

test('a notice the app never came to show is dropped after a day', () => {
  const s = setUp({ todos: [task(1, { remindAt: ago(1) })] });
  s.notices.check();
  const kept = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  kept[0].at = ago(25 * 60);
  fs.writeFileSync(s.file, JSON.stringify(kept));
  assert.deepEqual(s.make().pending(), []);
});

test('the summary comes once a day, from 9 AM', () => {
  const morning = new Date();
  morning.setHours(8, 59, 0, 0);
  const todos = [task(1, { due: '2020-01-01' })];
  const early = setUp({ todos, settings: { dailySummary: true }, at: morning.getTime() });
  early.notices.check();
  assert.equal(early.offered.length, 0, 'not before nine');

  const nine = setUp({ todos, settings: { dailySummary: true }, at: morning.getTime() + 60_000 });
  nine.notices.check();
  nine.notices.check();
  assert.equal(nine.offered.length, 1, 'once');
  assert.equal(nine.offered[0].kind, 'summary');
  assert.match(nine.offered[0].title, /overdue/);
  assert.ok(nine.state.lastSummaryDate);
});

test('on another Mac\'s list, a reminder is shown here once, within twelve hours, and left for that Mac to mark', () => {
  const todos = [task(7, { remindAt: ago(2) }), task(8, { remindAt: ago(13 * 60) })];
  const s = setUp({ todos, host: true });
  s.notices.check();
  assert.deepEqual(s.marked, [], 'nothing is marked here');
  assert.deepEqual(s.offered.map((x) => x.open.task), [7], 'the one long past was shown wherever the list was then');
  assert.deepEqual(s.state.hostReminded, [`7@${todos[0].remindAt}`]);
  s.notices.check();
  assert.equal(s.offered.length, 1);

  const unfetched = setUp({ todos, host: true });
  unfetched.list.fetched = false;
  unfetched.notices.check();
  assert.equal(unfetched.offered.length, 0, 'nothing until the list has been fetched');
});

test('Claude\'s updates: a comment, a finish or a block from a session, not your own changes, and not while you look', () => {
  const s = setUp();
  const before = [task(1, { title: 'Write tests' }), task(2, { title: 'Ship' }), task(3, { title: 'Mine' })];
  s.notices.claudeUpdates(before);
  assert.equal(s.offered.length, 0, 'the first look only counts');
  const after = [
    { ...before[0], activity: [{ by: 'Claude Code · repo', kind: 'comment', text: 'Half done.' }] },
    { ...before[1], status: 'done', activity: [{ by: 'Claude Code', kind: 'event', text: 'Status: In progress → Done' }] },
    { ...before[2], activity: [{ by: 'me', kind: 'comment', text: 'note to self' }] },
    task(4, { activity: [{ by: 'Claude Code', kind: 'comment', text: 'new' }] }),
  ];
  s.notices.claudeUpdates(after);
  assert.deepEqual(s.offered.map((x) => x.title), ['Claude Code commented: Write tests', 'Claude Code finished: Ship']);
  assert.ok(s.offered.every((x) => x.kind === 'claude' && x.unlessFocused));

  const off = setUp({ settings: { claudeNotifications: false } });
  off.notices.claudeUpdates(before);
  off.notices.claudeUpdates(after);
  assert.equal(off.offered.length, 0, 'off is off');
});
