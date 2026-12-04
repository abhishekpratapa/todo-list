// What the Mac announces about pre-habits (src/aspiration-notices.js): a wish
// becoming one, a round ending, a reminder at the intended time, and the 9 AM
// line. Worked out from the list as the store gives it, with the clock pinned.
// Times are the Mac's own clock, so this runs in the test machine's zone.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { store } from './support/helpers.js';

const asp = await import('../src/aspirations.js');
const habits = await import('../src/habits.js');
const tuning = await import('../src/tuning.js');
const { dailySummary, dueNotices, noticeKey } = await import('../src/aspiration-notices.js');

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
// A moment on this machine's clock, in June (no clock change nearby).
const local = (day, time = '10:00') => new Date(`2026-06-${String(day).padStart(2, '0')}T${time}:00`).getTime();
const on = (day, time, fn) => store.withClock(local(day, time), fn);
const list = (day, time) => on(day, time, () => asp.listAspirations().aspirations);
const notices = (day, time, shown = [], options) => dueNotices(list(day, time), local(day, time), shown, options);

function fresh() {
  fs.rmSync(asp.ASPIRATIONS_FILE, { force: true });
  fs.rmSync(habits.HABITS_FILE, { force: true });
  habits.setZone(ZONE);
}

test('a wish said on its third day is announced as a pre-habit, once, and only while it is news', () => {
  fresh();
  on(1, '10:00', () => asp.express('type faster', 'me'));
  on(2, '10:00', () => asp.express('type faster', 'me'));
  assert.deepEqual(notices(2, '10:05'), [], 'a wish is never announced');
  const { aspiration } = on(3, '10:00', () => asp.express('type faster', 'me'));
  const [n, ...rest] = notices(3, '10:01');
  assert.equal(rest.length, 0);
  assert.deepEqual([n.key, n.kind, n.aspiration, n.title], [noticeKey.promoted(aspiration.id, 1), 'promoted', aspiration.id, 'Type faster is now a pre-habit']);
  assert.match(n.body, /^A trial: every day for 14 days\./);
  assert.deepEqual(notices(3, '10:02', [n.key]), [], 'shown once');
  assert.deepEqual(notices(6, '10:00').filter((x) => x.kind === 'promoted'), [], 'days later it is old news: the panel says it');
});

test('a reminder comes at the intended time, less the lead, until it is logged, and not with reminders off', () => {
  fresh();
  const reminders = (...args) => notices(...args).filter((n) => n.kind === 'remind'); // the promotion is announced too
  const a = on(1, '07:00', () => asp.promote(asp.express('stretch', 'me').aspiration.id, { time: '09:00', minimum: 'one stretch' }, 'me'));
  assert.deepEqual(reminders(1, '08:59'), [], 'not before its time');
  const [n] = reminders(1, '09:00');
  assert.deepEqual([n.key, n.kind, n.title], [noticeKey.remind(a.id, '2026-06-01'), 'remind', 'Stretch']);
  assert.equal(n.body, 'Pre-habit · Round 1 · day 1 of 14 · At least: one stretch');
  assert.deepEqual(reminders(1, '11:30'), [], 'two hours on, it has passed');
  assert.deepEqual(reminders(1, '09:30', [], { reminders: false }), []);

  on(1, '09:10', () => asp.log(a.id, { outcome: 'done' }, 'me'));
  assert.deepEqual(reminders(1, '09:20'), [], 'logged: nothing to remind of');

  // The settings: a lead of 15 minutes, and reminders off altogether.
  on(2, '07:00', () => tuning.setParam('reminder.lead', 15, { reason: 'test' }));
  assert.equal(list(2, '08:00')[0].remind, '08:45');
  assert.equal(reminders(2, '08:45')[0].kind, 'remind');
  on(2, '07:00', () => tuning.setParam('reminder.on', false, { reason: 'test' }));
  assert.equal(list(2, '08:00')[0].remind, null);
  assert.deepEqual(reminders(2, '08:50'), []);
});

test('a round that ends is announced: met its bar, or ended below it ("Revise or drop?")', () => {
  fresh();
  const good = on(1, '07:00', () => asp.promote(asp.express('meditate', 'me').aspiration.id, { length: 3, bar: { minAttempts: 3 } }, 'me'));
  const poor = on(1, '07:00', () => asp.promote(asp.express('learn the cello', 'me').aspiration.id, { length: 3 }, 'me'));
  for (const day of [1, 2, 3]) on(day, '08:00', () => asp.log(good.id, { outcome: 'done' }, 'me'));
  on(1, '08:00', () => asp.log(poor.id, { outcome: 'done' }, 'me'));
  assert.deepEqual(notices(3, '20:00').filter((n) => n.kind !== 'promoted'), [], 'not while the round runs');

  const ended = notices(4, '10:00').filter((n) => n.kind !== 'promoted');
  const met = ended.find((n) => n.aspiration === good.id);
  assert.deepEqual([met.key, met.kind, met.title, met.body], [noticeKey.ended(good.id, 1), 'met', 'Meditate: round 1 met its bar', '3 of 3, 100%. Ready to graduate into a habit.']);
  const below = ended.find((n) => n.aspiration === poor.id);
  assert.deepEqual([below.kind, below.title, below.body], ['ended', 'Learn the cello', 'The round ended at 33%. Revise or drop?']);
  assert.deepEqual(notices(9, '10:00').filter((n) => n.kind !== 'promoted'), [], 'a round that ended long ago is not announced');

  // Revising starts round 2: no "is now a pre-habit" for it, and round 1 is decided.
  on(4, '11:00', () => asp.revise(poor.id, { length: 7 }, 'smaller', 'me'));
  assert.deepEqual(notices(4, '11:01').filter((n) => n.aspiration === poor.id), []);
  assert.equal(list(4, '11:01').find((a) => a.id === poor.id).round.began, 'revise');
});

test('the 9 AM line names the pre-habits today asks for and that are not logged yet', () => {
  fresh();
  assert.equal(dailySummary([]), null);
  const a = on(1, '07:00', () => asp.promote(asp.express('type faster', 'me').aspiration.id, {}, 'me'));
  on(1, '07:00', () => asp.promote(asp.express('stretch', 'me').aspiration.id, { schedule: { kind: 'days', days: ['sat'] } }, 'me'));
  on(1, '07:00', () => asp.express('read more poetry', 'me'));
  assert.deepEqual(dailySummary(list(1, '09:00')), { title: '1 pre-habit today', body: 'Pre-habits: Type faster' }, 'June 1, 2026 is a Monday: stretching is not asked for, and a wish is never named');
  on(1, '09:00', () => asp.log(a.id, { outcome: 'missed' }, 'me'));
  assert.equal(dailySummary(list(1, '09:01')), null);
});
