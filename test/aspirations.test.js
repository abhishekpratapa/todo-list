// The aspirations store in src/aspirations.js: saying a wish, promotion, plans,
// rounds, attempts and graduating into a real habit, with the clock pinned so
// each test says exactly what day it is. The rules underneath are tested in
// trials.test.js. Everything happens in a temporary data folder.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { store } from './support/helpers.js';

const asp = await import('../src/aspirations.js');
const habits = await import('../src/habits.js');
const { addDays, zonedInstant } = await import('../src/streaks.js');
const { ASPIRATIONS_FILE, AspirationConflictError, AspirationError, RULES } = asp;
const { HABITS_FILE } = habits;

const CHICAGO = 'America/Chicago';
const at = (stamp, zone = CHICAGO) => zonedInstant(stamp.slice(0, 10), stamp.slice(11), zone);
const on = (stamp, fn) => store.withClock(at(stamp), fn);
const iso = (stamp) => new Date(at(stamp)).toISOString();
const refused = (code) => (e) => e instanceof AspirationError && e.code === code;
const version = () => asp.aspirationsVersion();

// A clean slate, with the user in Chicago since before anything happens.
function fresh() {
  fs.rmSync(ASPIRATIONS_FILE, { force: true });
  fs.rmSync(HABITS_FILE, { force: true });
  on('2026-01-01 12:00', () => habits.setZone(CHICAGO));
}

const say = (stamp, text, options = {}) => on(stamp, () => asp.express(text, 'me', options));
const see = (id, stamp) => on(stamp, () => asp.getAspiration(id));
const logged = (id, stamp, input = {}, options = {}) => on(stamp, () => asp.log(id, { outcome: 'done', ...input }, 'me', options));

// A pre-habit promoted by hand on `day`, with `plan` over the default.
function prehabit(day = '2026-10-05', plan = undefined, title = 'type faster') {
  const { aspiration } = say(`${day} 08:00`, title);
  return on(`${day} 08:01`, () => asp.promote(aspiration.id, plan, 'me'));
}

// ---------- expressing ----------

test('a wish is written down, said again is counted, and becomes a pre-habit on the third day', () => {
  fresh();
  const first = say('2026-10-01 12:00', "I'd like to add a typing habit", { via: 'MacBook' });
  assert.deepEqual([first.created, first.matched, first.promoted, first.days], [true, false, false, 1]);
  assert.equal(first.aspiration.title, 'Add a typing habit');
  assert.equal(first.aspiration.stage, 'wish');
  assert.equal(first.message, `A new wish: “Add a typing habit”. Said once; 2 more days and it becomes a pre-habit.`);

  const again = say('2026-10-01 20:00', 'type faster');
  assert.deepEqual([again.created, again.matched, again.days], [false, true, 1], 'twice in a day is one day');
  assert.deepEqual(again.aspiration.phrasings, ["I'd like to add a typing habit", 'type faster']);

  const preview = on('2026-10-02 09:00', () => asp.previewExpress('typing faster'));
  assert.deepEqual([preview.match.id, preview.days, preview.promotes], [first.aspiration.id, 1, false]);
  assert.equal(preview.line, 'A wish: “Add a typing habit”. Said once before; once more and it becomes a pre-habit.');

  const second = say('2026-10-02 09:00', 'Type faster!');
  assert.equal(second.days, 2);
  assert.deepEqual(second.aspiration.phrasings.length, 2, 'the same words with other capitals and a ! are not a new phrasing');
  assert.equal(second.message, '“Add a typing habit” is a wish, said on 2 different days; one more day and it becomes a pre-habit.');
  assert.equal(on('2026-10-03 09:00', () => asp.previewExpress('type faster')).promotes, true);

  const third = say('2026-10-03 09:00', 'type faster');
  assert.deepEqual([third.promoted, third.days, third.aspiration.stage], [true, 3, 'prehabit']);
  assert.equal(third.message, '“Add a typing habit” has now been said on 3 different days, so it is a pre-habit: every day for 14 days, starting today.');
  const round = third.aspiration.round;
  assert.deepEqual([round.n, round.start, round.end, round.total], [1, '2026-10-03', '2026-10-16', 14], 'round 1 starts the day it is promoted');
  assert.deepEqual(third.aspiration.plan.bar, RULES.bar);

  const fourth = say('2026-10-04 09:00', 'type faster');
  assert.equal(fourth.promoted, false);
  assert.equal(fourth.message, '“Add a typing habit” is already a pre-habit (Round 1 · day 2 of 14 · 0%). Noted.', 'its first day went by unlogged');

  const other = say('2026-10-04 09:00', 'type up my notes');
  assert.equal(other.created, true, '"type up notes" is another wish');

  const all = asp.loadAspirations();
  assert.ok(all.events.filter((e) => e.kind === 'express').every((e) => e.by === 'me' && e.day && e.at), 'by, day and when on every expression');
  assert.equal(all.events[0].via, 'MacBook');
  assert.ok(!fs.existsSync(HABITS_FILE) || !habits.loadHabits().habits.length, 'no habit is made');
});

test('only days within the window count towards promotion', () => {
  fresh();
  const { aspiration } = say('2026-08-01 12:00', 'learn piano');
  say('2026-08-20 12:00', 'learn piano');
  const late = say('2026-10-05 12:00', 'learn piano');
  assert.deepEqual([late.days, late.promoted], [2, false], `1 August is more than ${RULES.promote.window} days before 5 October`);
  assert.deepEqual(late.aspiration.said.dates, ['2026-08-01', '2026-08-20', '2026-10-05'], 'every day is kept');
  assert.equal(say('2026-10-06 12:00', 'learn piano', { id: aspiration.id }).promoted, true);
});

test('saying it with an id counts towards that one, whatever the words', () => {
  fresh();
  const { aspiration } = say('2026-10-01 12:00', 'meditate');
  const r = say('2026-10-02 12:00', 'sit quietly for ten minutes', { id: aspiration.id });
  assert.deepEqual([r.matched, r.created, r.days], [true, false, 2]);
  assert.ok(r.aspiration.phrasings.includes('sit quietly for ten minutes'));
  assert.throws(() => say('2026-10-02 12:00', 'x', { id: 99 }), /No aspiration with id #99/);
  assert.throws(() => say('2026-10-02 12:00', "I'd like to start a habit"), /doesn’t say what you’d like to do/);
  assert.throws(() => say('2026-10-02 12:00', ''), /Say what you’d like to do/);
});

test('an expression sent twice with the same key is counted once, and answers the same', () => {
  fresh();
  const first = say('2026-10-01 12:00', 'floss', { key: 'key-wish-1' });
  const v = version();
  const again = say('2026-10-01 12:05', 'floss', { key: 'key-wish-1' });
  assert.equal(version(), v, 'nothing written');
  assert.deepEqual([again.created, again.aspiration.id, again.aspiration.said.times], [true, first.aspiration.id, 1]);
});

test('an expression said earlier on a phone counts for the day it was said', () => {
  fresh();
  const r = on('2026-10-05 12:00', () => asp.express('stretch', 'me', { via: 'iPhone', at: iso('2026-10-03 23:00'), zone: CHICAGO }));
  assert.deepEqual(r.aspiration.said.dates, ['2026-10-03']);
});

test('a dropped aspiration said again is a wish again, its history kept, counting from then', () => {
  fresh();
  const p = prehabit('2026-10-05');
  logged(p.id, '2026-10-05 09:00');
  const dropped = on('2026-10-06 09:00', () => asp.drop(p.id, 'not now', 'me'));
  assert.equal(dropped.stage, 'dropped');
  assert.equal(on('2026-10-06 09:00', () => asp.listAspirations()).aspirations.length, 0, 'out of sight');
  const v = version();
  on('2026-10-06 09:01', () => asp.drop(p.id, 'again', 'me'));
  assert.equal(version(), v, 'dropping it twice writes nothing');

  const back = say('2026-10-07 09:00', 'typing faster');
  assert.deepEqual([back.revived, back.created, back.aspiration.stage, back.days], [true, false, 'wish', 1]);
  assert.equal(back.message, '“Type faster” is a wish again, with its history kept. Said once since; 2 more days and it becomes a pre-habit.');
  const full = see(p.id, '2026-10-07 09:00');
  assert.deepEqual(full.rounds.map((r) => [r.n, r.outcome]), [[1, 'dropped']]);
  assert.equal(full.attempts.length, 1);
  assert.deepEqual(full.history.map((e) => e.kind), ['promote', 'drop', 'revive']);
  say('2026-10-08 09:00', 'type faster');
  const again = say('2026-10-09 09:00', 'type faster');
  assert.equal(again.promoted, true);
  assert.deepEqual(again.aspiration.round.n, 2, 'the next round, numbered after the old one');
});

// ---------- plans ----------

test('a pre-habit by hand, with a plan; plans are checked', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'go running');
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, {
    schedule: { kind: 'weekly', target: 4 }, weeks: 3, time: '7:15', place: ' Stanford ', conditions: ['Slept well', 'after coffee', 'slept well'],
    bar: { minRate: 0.7, anchor: 'either', windowMinutes: 45 },
  }, 'me', { via: 'MacBook' }));
  assert.equal(p.stage, 'prehabit');
  assert.deepEqual(p.plan, {
    schedule: { kind: 'weekly', target: 4 }, length: 21, time: '07:15', place: 'Stanford', conditions: ['slept well', 'after coffee'], cue: null, minimum: null,
    bar: { minRate: 0.7, minAttempts: 10, anchor: 'either', anchorShare: 0.7, windowMinutes: 45, maxWindows: 3 },
  });
  assert.equal(p.planLine, '4 times a week for 3 weeks');
  assert.equal(p.round.end, '2026-10-25');
  assert.throws(() => on('2026-10-05 08:02', () => asp.promote(p.id, null, 'me')), refused('already'));

  const { aspiration: b } = say('2026-10-05 08:00', 'learn spanish');
  const bad = (plan, message) => assert.throws(() => on('2026-10-05 08:05', () => asp.promote(b.id, plan, 'me')), message);
  bad({ schedule: { kind: 'hourly' } }, /Invalid schedule kind "hourly"/);
  bad({ schedule: { kind: 'weekly', target: 9 } }, /"target" must be a whole number from 1 to 7/);
  bad({ schedule: { kind: 'days', days: ['funday'] } }, /Invalid day "funday"/);
  bad({ schedule: { kind: 'weekly', target: 3 }, length: 10 }, /runs whole weeks/);
  bad({ length: 2 }, /"length" must be a whole number from 3 to 120/);
  bad({ length: 14, weeks: 2 }, /not both/);
  bad({ time: '25:00' }, /Invalid time "25:00"/);
  bad({ bar: { minRate: 1.5 } }, /"minRate" must be a number above 0 and at most 1/);
  bad({ bar: { anchor: 'moon' } }, /Invalid anchor "moon"/);
  bad({ bar: { maxWindows: 9 } }, /"maxWindows" must be a whole number from 1 to 6/);
  bad({ bar: { colour: 'red' } }, /Unknown bar field: colour/);
  bad({ repeat: 'daily' }, /Unknown plan field: repeat/);
  bad({ conditions: 'slept well' }, /must be a list of names/);
  assert.equal(see(b.id, '2026-10-05 09:00').stage, 'wish', 'nothing was changed by the refusals');
});

// ---------- rounds ----------

test('revising closes the round and starts the next today; the old rounds and attempts stay', () => {
  fresh();
  const p = prehabit('2026-10-05');
  for (const d of ['2026-10-05', '2026-10-06', '2026-10-07']) logged(p.id, `${d} 09:00`, { outcome: d === '2026-10-06' ? 'missed' : 'done' });
  assert.throws(() => on('2026-10-08 09:00', () => asp.revise(p.id, { length: 7 }, 'shorter', 'me', { ifRev: 1 })), AspirationConflictError);
  const r = on('2026-10-08 09:00', () => asp.revise(p.id, { schedule: { kind: 'days', days: ['mon', 'wed', 'fri'] }, time: '21:00' }, 'evenings are easier', 'me', { ifRev: p.rev, key: 'key-revise-1' }));
  assert.equal(r.rev, p.rev + 1);
  assert.deepEqual([r.round.n, r.round.start, r.round.end], [2, '2026-10-08', '2026-10-21']);
  assert.deepEqual(r.plan.schedule, { kind: 'days', days: ['mon', 'wed', 'fri'] });
  assert.equal(r.plan.time, '21:00');
  assert.equal(r.plan.length, 14, 'what the revision leaves out stays');
  const v = version();
  on('2026-10-08 09:05', () => asp.revise(p.id, { time: '21:00' }, 'evenings are easier', 'me', { ifRev: p.rev, key: 'key-revise-1' }));
  assert.equal(version(), v, 'the same key revises once');

  const full = see(p.id, '2026-10-08 10:00');
  const [one, two] = full.rounds;
  assert.deepEqual([one.outcome, one.why, one.stopped, one.calendar, one.rate], ['revised', 'evenings are easier', '2026-10-07', 'dxd', 0.6667]);
  assert.deepEqual([two.outcome, two.calendar.slice(0, 5)], [null, '._.._'], 'Monday, Wednesday and Friday only');
  assert.equal(full.attempts.length, 3);
  assert.throws(() => logged(p.id, '2026-10-08 10:00', { date: 'yesterday' }), refused('outside_round'), 'yesterday belongs to round 1, which is closed');
});

// ---------- attempts ----------

test('attempts: today or yesterday, inside the round, on days the plan asks for; the latest counts', () => {
  fresh();
  const p = prehabit('2026-10-05', { schedule: { kind: 'days', days: ['mon', 'tue', 'wed', 'thu', 'fri'] } });
  const first = logged(p.id, '2026-10-05 09:00', { place: 'Stanford', conditions: { 'Slept well': true }, tags: ['#Coffee', 'coffee'], note: ' first go ' }, { via: 'iPhone' });
  assert.deepEqual(
    (({ id, aspiration, kind, round, outcome, day, place, conditions, tags, note, by, via }) => ({ id, aspiration, kind, round, outcome, day, place, conditions, tags, note, by, via }))(first.attempt),
    { id: first.attempt.id, aspiration: p.id, kind: 'attempt', round: 1, outcome: 'done', day: '2026-10-05', place: 'Stanford', conditions: { 'slept well': true }, tags: ['coffee'], note: 'first go', by: 'me', via: 'iPhone' },
  );
  assert.deepEqual(first.aspiration.today, { day: '2026-10-05', asked: true, outcome: 'done', attempt: first.attempt.id });

  // Tuesday's, logged late on Wednesday, with when it really happened.
  const late = logged(p.id, '2026-10-07 08:00', { date: 'yesterday' });
  assert.deepEqual([late.attempt.day, late.attempt.backfilled], ['2026-10-06', true]);
  on('2026-10-07 08:00', () => asp.undo(p.id, { attempts: [late.attempt.id] }, 'me'));
  // Sent by a phone that was offline: judged as of when it happened.
  const sent = logged(p.id, '2026-10-07 08:00', { at: iso('2026-10-06 21:10'), zone: CHICAGO }, { via: 'iPhone' });
  assert.deepEqual([sent.attempt.day, sent.attempt.backfilled], ['2026-10-06', undefined]);
  assert.throws(() => logged(p.id, '2026-10-07 08:00', { date: '2026-10-05' }), refused('too_late'));
  assert.throws(() => logged(p.id, '2026-10-07 08:00', { date: '2026-10-08' }), refused('too_early'));
  assert.throws(() => logged(p.id, '2026-10-10 10:00'), refused('not_asked'), 'Saturday is not in the plan');
  assert.throws(() => logged(p.id, '2026-10-19 10:00'), refused('outside_round'), 'after the round');
  assert.throws(() => logged(p.id, '2026-10-07 08:00', { outcome: 'maybe' }), /Invalid outcome "maybe"/);
  assert.throws(() => logged(p.id, '2026-10-07 08:00', { conditions: { tired: 'yes' } }), /must be true or false/);
  assert.throws(() => logged(p.id, '2026-10-07 08:00', { mood: 'good' }), /Unknown attempt field: mood/);

  // Missed at 08:00, then done after all at 20:00: done counts.
  logged(p.id, '2026-10-07 08:00', { outcome: 'missed', tags: ['tired'] });
  const done = logged(p.id, '2026-10-07 20:00');
  assert.equal(done.aspiration.today.outcome, 'done');
  // Thursday nothing; Friday done. Thursday counts as missed once it has ended.
  const fri = logged(p.id, '2026-10-09 09:00');
  assert.deepEqual([fri.aspiration.round.calendar.slice(0, 5), fri.aspiration.round.rate], ['dddud', 0.8]);
  assert.deepEqual(fri.aspiration.yesterday, { day: '2026-10-08', asked: true, outcome: null });
});

test('undo takes an attempt back by id, by key, or by day', () => {
  fresh();
  const p = prehabit('2026-10-05');
  const a = logged(p.id, '2026-10-05 09:00', {}, { key: 'key-try-aaaa' });
  const b = logged(p.id, '2026-10-05 09:05', { outcome: 'missed' }, { key: 'key-try-bbbb' });
  let r = on('2026-10-05 09:06', () => asp.undo(p.id, { keys: ['key-try-bbbb'] }, 'me'));
  assert.deepEqual([r.undone, r.aspiration.today.outcome], [[b.attempt.id], 'done'], 'the earlier one stands again');
  r = on('2026-10-05 09:07', () => asp.undo(p.id, { attempts: [a.attempt.id] }, 'me', { key: 'key-undo-1' }));
  assert.equal(r.aspiration.today.outcome, null);
  const v = version();
  on('2026-10-05 09:08', () => asp.undo(p.id, { attempts: [a.attempt.id] }, 'me'));
  on('2026-10-05 09:08', () => asp.undo(p.id, { keys: ['key-never-sent'] }, 'me'));
  assert.equal(version(), v, 'nothing left to take back writes nothing');

  logged(p.id, '2026-10-06 09:00');
  logged(p.id, '2026-10-06 10:00', { outcome: 'missed' });
  r = on('2026-10-07 08:00', () => asp.undo(p.id, { date: 'yesterday' }, 'me'));
  assert.equal(r.undone.length, 2);
  assert.equal(see(p.id, '2026-10-07 08:00').attempts.filter((x) => x.undone).length, 4, 'undone, not removed');
});

test('an attempt sent twice with the same key is logged once', () => {
  fresh();
  const p = prehabit('2026-10-05');
  const first = logged(p.id, '2026-10-05 09:00', {}, { key: 'key-sent-twice' });
  const v = version();
  const again = logged(p.id, '2026-10-05 09:01', { outcome: 'missed' }, { key: 'key-sent-twice' });
  assert.equal(version(), v);
  assert.equal(again.attempt.id, first.attempt.id);
  assert.equal(again.aspiration.today.outcome, 'done');
});

test('a day the plan asked for that ended with nothing logged counts as missed', () => {
  fresh();
  const p = prehabit('2026-10-05');
  logged(p.id, '2026-10-05 09:00');
  const later = see(p.id, '2026-10-09 09:00');
  assert.equal(later.round.calendar.slice(0, 5), 'duuuo');
  assert.deepEqual([later.round.asked, later.round.done, later.round.missed, later.round.unlogged, later.round.rate], [4, 1, 3, 3, 0.25]);
});

// ---------- graduating ----------

// A round of 14 days, done 12 times between 07:00 and 07:20 at Stanford.
function goodRound(plan) {
  const p = prehabit('2026-10-05', plan);
  for (let i = 0; i < 14; i++) {
    const day = addDays('2026-10-05', i);
    logged(p.id, `${day} 07:${String((i % 3) * 10).padStart(2, '0')}`, i === 4 || i === 9 ? { outcome: 'missed', tags: ['tired'] } : { place: 'Stanford', conditions: { 'slept well': true } });
  }
  return p;
}

test('graduating makes a real habit from the round, and links it', () => {
  fresh();
  const p = goodRound({ bar: { anchor: 'both' } });
  assert.throws(() => on('2026-10-18 12:00', () => asp.graduate(p.id, {}, 'me')), (e) => refused('bar_not_met')(e) && e.check.requirements[0].id === 'complete' && !e.check.requirements[0].met, 'the round is not over yet');
  assert.ok(!fs.existsSync(HABITS_FILE) || !habits.loadHabits().habits.length, 'and no habit was made');

  const ready = see(p.id, '2026-10-19 12:00');
  assert.equal(ready.round.check.met, true);
  assert.deepEqual(ready.round.check.requirements.map((r) => [r.id, r.met]), [['complete', true], ['rate', true], ['attempts', true], ['place', true], ['time', true]]);
  const suggested = ready.rounds[0].suggestedHabit;
  assert.deepEqual(suggested.schedule, { kind: 'daily', slots: [{ name: 'Morning', remind: '06:40', from: '06:40', until: '07:40' }] });
  assert.equal(suggested.note, 'At Stanford. Round 1: 12 of 14, 86%; the bar was 80%.');

  const todosBefore = fs.existsSync(store.DATA_FILE) ? fs.readFileSync(store.DATA_FILE, 'utf8') : null;
  const g = on('2026-10-19 12:00', () => asp.graduate(p.id, { name: 'Typing', icon: '⌨️' }, 'me', { via: 'MacBook', key: 'key-grad-1', ifRev: ready.rev }));
  assert.equal(g.aspiration.stage, 'habit');
  assert.equal(g.aspiration.habitId, g.habit.id);
  const made = on('2026-10-19 12:00', () => habits.getHabit(g.habit.id));
  assert.deepEqual([made.name, made.icon, made.schedule.slots[0].remind], ['Typing', '⌨️', '06:40']);
  assert.equal(habits.loadHabits().habits[0].createdVia, 'MacBook');
  assert.equal(fs.existsSync(store.DATA_FILE) ? fs.readFileSync(store.DATA_FILE, 'utf8') : null, todosBefore, 'the todo file is untouched');
  const full = see(p.id, '2026-10-19 12:00');
  assert.deepEqual([full.rounds[0].outcome, full.rounds[0].why], ['graduated', suggested.note]);
  assert.equal(full.history.at(-1).kind, 'graduate');

  const v = version();
  const again = on('2026-10-19 12:01', () => asp.graduate(p.id, {}, 'me', { key: 'key-grad-1' }));
  assert.deepEqual([again.habit.id, again.habit.name], [g.habit.id, 'Typing']);
  assert.equal(version(), v, 'the same key graduates once');
  assert.equal(habits.loadHabits().habits.length, 1);
  assert.throws(() => on('2026-10-19 12:02', () => asp.graduate(p.id, {}, 'me')), refused('not_prehabit'));
  assert.equal(say('2026-10-20 09:00', 'type faster').message, '“Type faster” is already a habit. Noted.');
});

test('graduating anyway, and nothing changes when the habit cannot be made', () => {
  fresh();
  const p = prehabit('2026-10-05');
  logged(p.id, '2026-10-05 09:00', { outcome: 'missed' });
  const v = version();
  assert.throws(() => on('2026-10-06 12:00', () => asp.graduate(p.id, { name: '   ' }, 'me', { force: true })), /A habit needs a name/);
  assert.equal(version(), v, 'the aspiration is as it was');
  assert.equal(see(p.id, '2026-10-06 12:00').stage, 'prehabit');
  assert.throws(() => on('2026-10-06 12:00', () => asp.graduate(p.id, { slots: [] }, 'me', { force: true })), /Unknown habit field: slots/);

  const g = on('2026-10-06 12:00', () => asp.graduate(p.id, {}, 'me', { force: true }));
  assert.equal(g.aspiration.stage, 'habit');
  assert.deepEqual(g.habit.schedule, { kind: 'weekly', target: 7, remind: null }, 'no time worked: every day, whichever time');
  const last = see(p.id, '2026-10-06 12:00').history.at(-1);
  assert.deepEqual(last.forced, ['complete', 'rate', 'attempts']);
});

// ---------- the rest ----------

test('listing: pre-habits and habits unless asked, wishes only when asked for, and always their count', () => {
  fresh();
  say('2026-10-01 09:00', 'learn piano');
  say('2026-10-01 09:00', 'bake bread');
  say('2026-10-02 09:00', 'bake bread');
  const p = prehabit('2026-10-05');
  const list = on('2026-10-05 09:00', () => asp.listAspirations());
  assert.deepEqual(list.aspirations.map((a) => a.id), [p.id]);
  assert.equal(list.wishes, 2);
  assert.equal(list.zone, CHICAGO, 'the zone the devices last reported for habits');
  const wishes = on('2026-10-05 09:00', () => asp.listAspirations({ stage: 'wish' })).aspirations;
  assert.deepEqual(wishes.map((a) => [a.title, a.said.days]), [['Bake bread', 2], ['Learn piano', 1]], 'most said first');
  assert.equal(on('2026-10-05 09:00', () => asp.listAspirations({ stage: 'all' })).aspirations.length, 3);
  assert.equal(on('2026-10-05 09:00', () => asp.listAspirations({ stage: 'wish,prehabit' })).aspirations.length, 3);
  assert.throws(() => asp.listAspirations({ stage: 'dream' }), /Invalid stage "dream"/);
});

test('editing the title, the note and the bar; deleting', () => {
  fresh();
  const p = prehabit('2026-10-05');
  const e = on('2026-10-05 10:00', () => asp.updateAspiration(p.id, { title: ' Typing ', note: 'for work', bar: { minRate: 0.7 } }, { ifRev: p.rev, key: 'key-edit-1' }));
  assert.deepEqual([e.title, e.note, e.bar.minRate, e.round.plan.bar.minRate, e.rev], ['Typing', 'for work', 0.7, 0.7, p.rev + 1]);
  const v = version();
  on('2026-10-05 10:01', () => asp.updateAspiration(p.id, { title: 'Typing' }));
  assert.equal(version(), v, 'no change, nothing written');
  assert.throws(() => on('2026-10-05 10:02', () => asp.updateAspiration(p.id, { title: 'x' }, { ifRev: p.rev })), AspirationConflictError);
  assert.throws(() => on('2026-10-05 10:02', () => asp.deleteAspiration(p.id, { ifRev: 1 })), AspirationConflictError);
  logged(p.id, '2026-10-05 11:00');
  assert.deepEqual(on('2026-10-05 12:00', () => asp.deleteAspiration(p.id)), { id: p.id, title: 'Typing' });
  assert.equal(asp.loadAspirations().events.filter((x) => x.aspiration === p.id).length, 0, 'its history goes too');
  assert.throws(() => asp.getAspiration(p.id), /No aspiration/);
});

test('the file: its own, with a schema, one event a line, written only on change', () => {
  fresh();
  assert.equal(version(), 0, 'no file yet reads as empty');
  say('2026-10-01 09:00', 'learn piano');
  const raw = fs.readFileSync(ASPIRATIONS_FILE, 'utf8');
  const db = JSON.parse(raw);
  assert.deepEqual([db.schema, db.version, db.nextId], [1, 1, 2]);
  assert.match(raw, /"events": \[\n    \{"id":1,"aspiration":1,"kind":"express"/);
  fs.writeFileSync(ASPIRATIONS_FILE, JSON.stringify({ ...db, schema: 99 }));
  assert.throws(() => asp.listAspirations(), /written by a newer version of Todos/);
  fs.writeFileSync(ASPIRATIONS_FILE, '{ not json');
  assert.throws(() => asp.listAspirations(), /not valid JSON/);
  assert.equal(asp.aspirationsState(), null);
});

test('a zone named with an attempt is kept here, and the habits file is not written', () => {
  fresh();
  const p = prehabit('2026-10-05');
  const habitsBefore = fs.readFileSync(HABITS_FILE, 'utf8');
  on('2026-10-05 20:00', () => asp.log(p.id, { outcome: 'done', zone: 'Asia/Tokyo' }, 'me'));
  assert.equal(fs.readFileSync(HABITS_FILE, 'utf8'), habitsBefore);
  assert.equal(asp.loadAspirations().zone.name, 'Asia/Tokyo');
  assert.equal(on('2026-10-05 20:01', () => asp.listAspirations()).zone, 'Asia/Tokyo', 'the latest news wins');
});

test('watching the file', async () => {
  fresh();
  let calls = 0;
  const stop = asp.watchAspirations(() => { calls += 1; });
  await new Promise((r) => setTimeout(r, 50));
  say('2026-10-01 09:00', 'learn piano');
  await new Promise((r) => setTimeout(r, 300));
  stop();
  assert.ok(calls >= 1);
});
