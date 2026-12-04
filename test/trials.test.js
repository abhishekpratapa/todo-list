// The rules of aspirations in src/trials.js: matching what was said, and how a
// pre-habit's round is going. Pure functions, so each test builds the round and
// its attempts by hand and says what day it is. The store is tested in
// aspirations.test.js.

import assert from 'node:assert/strict';
import test from 'node:test';
import { addDays, zonedInstant } from '../src/streaks.js';
import {
  RULES, analyzeRound, bestMatch, clusterTimes, graduationCheck, partOfDay, planLine, roundEnd, saidDays, similarity, spread, stem, suggestRevision, titleOf, wordsOf,
} from '../src/trials.js';

const CHICAGO = 'America/Chicago';
const START = '2026-10-05'; // a Monday

const plan = (over = {}) => ({ ...structuredClone(RULES.plan), ...over, bar: { ...RULES.bar, ...(over.bar ?? {}) } });
const round = (p = plan(), extra = {}) => ({ n: 1, plan: p, start: START, end: roundEnd(START, p), outcome: null, ...extra });

// An attempt as the store records it. `time` is the clock time it happened; one
// before 03:00 happened on the next calendar date, and counts for `day`.
let nextId = 1;
function att(day, outcome = 'done', { time = '09:00', place, conditions, tags, n = 1 } = {}) {
  const date = time < RULES.dayStart ? addDays(day, 1) : day;
  return {
    id: nextId++, kind: 'attempt', round: n, outcome, day, at: new Date(zonedInstant(date, time, CHICAGO)).toISOString(), zone: CHICAGO,
    ...(place ? { place } : {}), ...(conditions ? { conditions } : {}), ...(tags ? { tags } : {}),
  };
}
const days = (n, from = START) => Array.from({ length: n }, (_, i) => addDays(from, i));

// ---------- matching ----------

test('stemming is light and consistent', () => {
  assert.equal(stem('typing'), stem('type'));
  assert.equal(stem('types'), stem('type'));
  assert.equal(stem('faster'), 'fast');
  assert.equal(stem('jogging'), stem('jog'));
  assert.equal(stem('walks'), stem('walking'));
  assert.equal(stem('meditation'), stem('meditate'));
  assert.equal(stem('stories'), 'story');
  assert.equal(stem('glass'), 'glass', 'a double s is not a plural');
});

test('the words of a wish leave out how it was put', () => {
  assert.deepEqual([...wordsOf("I'd like to add a typing habit")], ['typ']);
  assert.deepEqual([...wordsOf('I want to start reading more.')], ['read']);
  assert.deepEqual([...wordsOf('I should  meditate, every morning!')], ['meditat', 'morn']);
  assert.deepEqual([...wordsOf('I’d love to get into journaling')], ['journal'], 'curly apostrophes too');
  assert.equal(wordsOf("I'd like to start a habit").size, 0);
});

test('two wordings are one wish when their words overlap enough, or one holds the other', () => {
  const same = [
    ["I'd like to add a typing habit", 'type faster'],
    ['type faster', 'Typing faster!'],
    ['go running', 'run more'],
    ['journal every night', 'journaling at night'],
    ['read books before bed', 'read before bed'],
    ['meditate', 'I should meditate in the morning'],
  ];
  for (const [a, b] of same) assert.ok(similarity(a, b).match, `"${a}" and "${b}" should be one wish`);
  const different = [
    ['type faster', 'type up notes'],
    ["I'd like to add a typing habit", 'type up notes'], // one word in common is not enough
    ['read more books', 'read the news'],
    ['meditate in the morning', 'meditate before bed'],
    ['walk the dog', 'walk to work'],
    ['learn spanish', 'learn piano'],
    ['start a habit', 'start a habit'], // nothing to compare
  ];
  for (const [a, b] of different) assert.ok(!similarity(a, b).match, `"${a}" and "${b}" should stay apart`);
  assert.equal(similarity('type faster', 'type up notes').score, 0.25);
});

test('the best match wins, and on a tie one still in play beats one put away', () => {
  const cands = [
    { id: 1, stage: 'dropped', texts: ['Type faster'] },
    { id: 2, stage: 'wish', texts: ['Type up notes', 'type up my notes'] },
    { id: 3, stage: 'prehabit', texts: ['type faster'] },
    { id: 4, stage: 'wish', texts: ['Learn piano'] },
  ];
  assert.equal(bestMatch('typing faster', cands).id, 3, 'the pre-habit beats the dropped one with the same words');
  assert.equal(bestMatch('type up the notes', cands).id, 2);
  assert.equal(bestMatch('bake bread', cands), null);
  assert.equal(bestMatch('practise piano daily', cands), null, 'one shared word of three is not enough');
  assert.equal(bestMatch('piano', cands).id, 4, 'one word of two is');
  assert.equal(bestMatch('type up notes quickly', cands).id, 2, 'a wording of two or more words inside another is the same wish');
});

test('a title is what was said, less how it was put', () => {
  assert.equal(titleOf("I'd like to add a typing habit."), 'Add a typing habit');
  assert.equal(titleOf('i want to   type faster'), 'Type faster');
  assert.equal(titleOf('I should floss'), 'Floss');
  assert.equal(titleOf('Learn piano'), 'Learn piano');
});

test('said days are the different days within the window, from when it last became a wish', () => {
  const said = (...ds) => ds.map((day) => ({ day }));
  const today = '2026-10-05';
  assert.deepEqual(saidDays(said('2026-10-01', '2026-10-01', '2026-10-03'), today), ['2026-10-01', '2026-10-03'], 'twice in a day is one day');
  const edge = addDays(today, -(RULES.promote.window - 1));
  assert.deepEqual(saidDays(said(addDays(edge, -1), edge, today), today), [edge, today], `only the last ${RULES.promote.window} days count`);
  assert.deepEqual(saidDays(said('2026-10-01', '2026-10-04', '2026-10-05'), today, '2026-10-04'), ['2026-10-04', '2026-10-05'], 'not before it came back');
});

// ---------- rounds ----------

test('a day plan: done, missed, unlogged and open days, and the rate so far', () => {
  const r = round();
  const events = [att('2026-10-05'), att('2026-10-06', 'missed'), att('2026-10-08'), att('2026-10-10')];
  const a = analyzeRound(r, events, '2026-10-10');
  assert.equal(a.end, '2026-10-18');
  assert.equal(a.calendar, 'dxudud________');
  assert.deepEqual([a.asked, a.done, a.missed, a.unlogged, a.total, a.rate], [6, 3, 3, 2, 14, 0.5]);
  assert.deepEqual([a.day, a.left, a.complete, a.outcome], [6, 9, false, null]);
  assert.equal(a.canMeet, true, 'yesterday can still be logged, and 8 days are to come: 12 of 14');
  const bad = analyzeRound(r, [att('2026-10-05', 'missed'), att('2026-10-06', 'missed'), att('2026-10-07', 'missed'), att('2026-10-10')], '2026-10-10');
  assert.equal(bad.calendar.slice(0, 6), 'xxxuud');
  assert.equal(bad.canMeet, false, '10 of 14 at best, short of 80%');

  const today = analyzeRound(r, [att('2026-10-05')], '2026-10-06');
  assert.equal(today.calendar, 'do____________', 'today with nothing logged is open, and counts neither way');
  assert.deepEqual([today.asked, today.rate, today.canMeet], [1, 1, true]);
});

test('yesterday with nothing logged counts as missed, but can still be saved', () => {
  const r = round(plan({ length: 5, bar: { minAttempts: 5 } }));
  const events = [att('2026-10-05'), att('2026-10-06'), att('2026-10-07'), att('2026-10-08')];
  const a = analyzeRound(r, events, '2026-10-10');
  assert.equal(a.calendar, 'ddddu');
  assert.deepEqual([a.complete, a.outcome, a.rate, a.canMeet], [true, 'ended', 0.8, true]);
  const floored = analyzeRound(round(plan({ length: 5 })), events, '2026-10-10');
  assert.equal(floored.canMeet, true, `the floor of ${RULES.bar.minAttempts} days is capped at the 5 a 5-day round asks for, or it could never graduate`);
  assert.equal(floored.check.requirements.find((r) => r.id === 'attempts').text, 'At least 5 days counted: 5.');
  const sparse = analyzeRound(round(plan({ length: 5 })), events.slice(0, 2), '2026-10-10');
  assert.equal(sparse.canMeet, false, '2 done, and yesterday still to log: 3 of 5 at best, short of 80% whatever the floor');
});

test('the latest outcome logged for a day counts, and an undo takes one back', () => {
  const r = round();
  const first = att('2026-10-05', 'missed', { time: '09:00' });
  const later = att('2026-10-05', 'done', { time: '21:00' });
  assert.equal(analyzeRound(r, [later, first], '2026-10-05').calendar[0], 'd', 'by when it happened, not when it arrived');
  const undo = { id: nextId++, kind: 'undo', targets: [later.id] };
  assert.equal(analyzeRound(r, [first, later, undo], '2026-10-05').calendar[0], 'x');
});

test('a plan on chosen days asks only for those', () => {
  const r = round(plan({ schedule: { kind: 'days', days: ['mon', 'wed', 'fri'] } }));
  const a = analyzeRound(r, [att('2026-10-05'), att('2026-10-09')], '2026-10-12');
  assert.equal(a.calendar.slice(0, 8), 'd.u.d..o');
  assert.deepEqual([a.asked, a.done, a.total], [3, 2, 6]);
});

test('a plan counted in weeks asks for n days in each 7 from the round start', () => {
  const p = plan({ schedule: { kind: 'weekly', target: 3 }, length: 21, bar: { minAttempts: 9 } });
  const r = round(p);
  // Week 1: 2 done, so 1 short. Week 2 (under way): 1 done and 1 missed so far.
  const events = [att('2026-10-05'), att('2026-10-07'), att('2026-10-12'), att('2026-10-13', 'missed')];
  const a = analyzeRound(r, events, '2026-10-14');
  assert.deepEqual([a.asked, a.done, a.missed, a.total], [5, 3, 2, 9]);
  assert.equal(a.rate, 0.6);
  assert.equal(a.canMeet, true, 'week 1 gave 2, week 2 can still give 3 and week 3 another 3: 8 of 9');
});

test('a round cut short is read as of the day it stopped', () => {
  const r = round(plan(), { outcome: 'revised', closedOn: '2026-10-09', stopped: '2026-10-08' });
  const a = analyzeRound(r, [att('2026-10-05'), att('2026-10-06'), att('2026-10-07'), att('2026-10-08')], '2026-11-20');
  assert.equal(a.calendar, 'dddd');
  assert.deepEqual([a.rate, a.complete, a.outcome, a.day], [1, false, 'revised', 5]);
});

// ---------- what helped ----------

test('rates under each condition, tag, place and weekday, biggest difference first, with 3 days a side', () => {
  const r = round(plan({ conditions: ['slept well'] }));
  const slept = (on) => ({ conditions: { 'slept well': on } });
  const events = [
    att('2026-10-05', 'done', { ...slept(true), place: 'Stanford', tags: ['coffee'] }),
    att('2026-10-06', 'done', { ...slept(true), place: 'Stanford', tags: ['coffee'] }),
    att('2026-10-07', 'done', { ...slept(true), place: 'Stanford' }),
    att('2026-10-08', 'missed', { ...slept(false), place: 'home', tags: ['coffee'] }),
    att('2026-10-09', 'missed', { ...slept(false), place: 'home' }),
    att('2026-10-10', 'done', { ...slept(false), place: 'Stanford' }),
    att('2026-10-11', 'done', { place: 'home' }), // slept well not said: left out of that one
  ];
  const a = analyzeRound(r, events, '2026-10-11');
  const by = Object.fromEntries(a.conditions.map((c) => [`${c.kind}:${c.name}`, c]));
  assert.deepEqual(by['condition:slept well'].with, { done: 3, of: 3, rate: 1 });
  assert.deepEqual(by['condition:slept well'].without, { done: 1, of: 3, rate: 0.3333 });
  assert.equal(by['condition:slept well'].text, 'When “slept well”: 3 of 3. Otherwise: 1 of 3.');
  assert.equal(by['place:Stanford'].text, 'At Stanford: 4 of 4. Elsewhere: 1 of 3.');
  assert.ok(!by['place:home'], 'with two places, the second is the first said the other way round');
  assert.equal(by['tag:coffee'].text, 'Tagged coffee: 2 of 3. Otherwise: 3 of 4.');
  assert.ok(!a.conditions.some((c) => c.kind === 'weekday'), 'each weekday has once, short of 3 days');
  const diffs = a.conditions.map((c) => Math.abs(c.diff));
  assert.deepEqual(diffs, [...diffs].sort((x, y) => y - x));

  // Two days on one side are not enough to say anything.
  const few = analyzeRound(r, events.slice(0, 5), '2026-10-09');
  assert.ok(!few.conditions.some((c) => c.kind === 'condition'), '3 with, 2 without');
});

test('a weekday counts every day asked, logged or not', () => {
  const r = round(plan({ length: 28 }));
  // Mondays missed, everything else done, for three weeks.
  const events = days(21).filter((d) => new Date(`${d}T12:00:00Z`).getUTCDay() !== 1).map((d) => att(d));
  const a = analyzeRound(r, events, '2026-10-26');
  const monday = a.conditions.find((c) => c.kind === 'weekday' && c.name === 'mon');
  assert.equal(monday.text, 'On Mondays: 0 of 3. Other days: 18 of 18.');
  assert.equal(a.conditions[0], monday);
});

test('with empty days left out of the rate, they are left out of the weekday rates too', () => {
  const r = round(plan({ length: 28 }), { tuning: { 'count.unlogged': 'skipped' } });
  // Mondays left empty (not missed), everything else done.
  const events = days(28).filter((d) => new Date(`${d}T12:00:00Z`).getUTCDay() !== 1).map((d) => att(d));
  const a = analyzeRound(r, events, '2026-11-03');
  assert.equal(a.rate, 1);
  assert.equal(a.conditions.find((c) => c.kind === 'weekday' && c.name === 'mon'), undefined, 'no Monday was counted, so there is no Monday rate');
  assert.ok(a.conditions.every((c) => c.kind !== 'weekday' || c.without.done === c.without.of), 'and no other weekday is compared with Mondays "missed"');
});

test('place consistency: the share of successes at each place', () => {
  const events = [...days(8).map((d) => att(d, 'done', { place: 'Stanford' })), att('2026-10-13', 'done', { place: 'home' }), att('2026-10-14', 'missed', { place: 'home' })];
  const a = analyzeRound(round(), events, '2026-10-14');
  assert.deepEqual(a.places.top, { name: 'Stanford', count: 8, share: 0.8889 });
  assert.equal(a.places.total, 9);
});

// ---------- when it worked ----------

test('times of day gather into windows on the circle', () => {
  assert.deepEqual(clusterTimes([], 30, 3), []);
  const w = clusterTimes([0, 10, 20, 1430, 600], 30, 3);
  assert.equal(w.length, 2);
  assert.deepEqual(w[0].members.sort((a, b) => a - b), [0, 10, 20, 1430], 'round the top of the circle');
  assert.deepEqual(w[1].members, [600]);
  assert.equal(clusterTimes([0, 10, 20, 1430, 600], 30, 1).length, 1, 'no more windows than asked for');
  assert.deepEqual(clusterTimes([5, 5, 5], 30, 3).map((x) => x.members.length), [3], 'repeated times are each counted');
  assert.equal(spread([100, 100, 100]), 0);
  assert.equal(spread([]), null);
  assert.ok(spread([0, 720]) === null, 'opposite times have no mean');
  assert.ok(Math.abs(spread([1430, 10]) - 10) <= 1, 'spread across the top of the circle is small');
});

test('a set of times across midnight is one window', () => {
  const times = ['23:40', '23:50', '00:05', '00:15', '00:20', '23:55', '09:00'];
  const events = times.map((time, i) => att(addDays(START, i), 'done', { time }));
  const a = analyzeRound(round(plan({ bar: { anchor: 'time', maxWindows: 1 } })), events, addDays(START, 7));
  const [w] = a.times.windows;
  assert.deepEqual([w.centre, w.from, w.until, w.first, w.last, w.count], ['00:00', '23:30', '00:30', '23:40', '00:20', 6]);
  assert.equal(w.share, 0.8571);
  assert.ok(a.times.spread > 100, 'the stray 09:00 widens the spread');
  assert.deepEqual([a.times.anchor.met, a.times.anchor.windows], [true, 1]);
  const time = a.check.requirements.find((r) => r.id === 'time');
  assert.equal(time.text, 'Within ±30 minutes of one time for 70% of successes: 6 of 7 around 00:00.');
});

test('two anchors: one window is not enough, two are', () => {
  const times = ['09:00', '09:10', '08:50', '21:30', '21:20', '21:40', '09:05', '21:35', '14:00', '09:00'];
  const events = times.map((time, i) => att(addDays(START, i), 'done', { time }));
  const one = analyzeRound(round(plan({ bar: { anchor: 'time', maxWindows: 1 } })), events, addDays(START, 10));
  assert.equal(one.times.windows.length, 1);
  assert.equal(one.times.anchor.met, false);
  const two = analyzeRound(round(plan({ bar: { anchor: 'time', maxWindows: 3 } })), events, addDays(START, 10));
  assert.deepEqual(two.times.windows.map((w) => [w.centre, w.count]), [['09:00', 5], ['21:30', 4], ['14:00', 1]]);
  assert.deepEqual([two.times.anchor.met, two.times.anchor.windows, two.times.anchor.share], [true, 2, 0.9]);
  // The habit it would graduate into: a slot for each, reminded at each window's start.
  assert.deepEqual(two.suggestedHabit.schedule, {
    kind: 'daily',
    slots: [
      { name: 'Morning', remind: '08:30', from: '08:30', until: '09:30' },
      { name: 'Night', remind: '21:00', from: '21:00', until: '22:00' },
    ],
  });
});

test('a time logged on another day than the one it counts for says nothing about when', () => {
  const late = { ...att('2026-10-05', 'done', { time: '09:00' }), at: new Date(zonedInstant('2026-10-06', '08:00', CHICAGO)).toISOString() };
  const a = analyzeRound(round(), [late], '2026-10-06');
  assert.deepEqual([a.times.total, a.times.untimed, a.done], [0, 1, 1]);
});

test('parts of the day', () => {
  assert.deepEqual(['04:59', '05:00', '11:59', '12:00', '17:00', '21:00', '00:30'].map(partOfDay), ['Night', 'Morning', 'Morning', 'Afternoon', 'Evening', 'Night', 'Night']);
});

// ---------- graduating ----------

// Five times of day, none of them holding enough successes to be an anchor.
const SCATTERED = ['06:00', '09:00', '12:00', '15:00', '18:00'];
const full = (n, outcome = (i) => 'done', extra = () => ({})) => days(n).map((d, i) => att(d, outcome(i), extra(i)));

test('the checklist: complete, the rate, and each anchor asked for', () => {
  const events = full(14, (i) => (i % 7 === 3 ? 'missed' : 'done'), (i) => ({ place: i < 9 ? 'Stanford' : 'home', time: i % 2 ? '09:00' : '19:00' }));
  const during = analyzeRound(round(), events.slice(0, 6), '2026-10-10');
  assert.deepEqual(during.check.requirements.map((r) => [r.id, r.met]), [['complete', false], ['rate', true], ['attempts', false]]);
  assert.equal(during.check.requirements[0].text, 'The round is complete: day 6 of 14.');
  assert.equal(during.check.requirements[2].text, 'At least 10 days counted: 6 so far.', 'today was logged');
  assert.deepEqual([during.check.met, during.check.metNow, during.met], [false, false, false], 'a rate over 6 days is not enough to go on');
  const lowFloor = analyzeRound(round(plan({ bar: { minAttempts: 5 } })), events.slice(0, 6), '2026-10-10');
  assert.deepEqual([lowFloor.check.met, lowFloor.check.metNow], [false, true]);

  const after = '2026-10-19';
  const none = analyzeRound(round(), events, after);
  assert.equal(none.rate, 0.8571);
  assert.equal(none.check.met, true);
  assert.equal(none.check.requirements[1].text, 'A rate of 80%: 12 of 14, 86%.');
  assert.equal(none.suggestion, null, 'nothing to revise');

  assert.equal(none.check.requirements[2].text, 'At least 10 days counted: 14.');
  const place = analyzeRound(round(plan({ bar: { anchor: 'place' } })), events, after);
  assert.deepEqual(place.check.requirements[3], { id: 'place', met: false, place: 'Stanford', count: 8, of: 12, share: 0.6667, need: 0.7, text: 'One place for 70% of successes: 8 of 12 at Stanford.' }, '8 of 12 is 67%, short of 70%');
  assert.equal(place.check.met, false);

  const time = analyzeRound(round(plan({ bar: { anchor: 'time', maxWindows: 2 } })), events, after);
  assert.equal(time.check.met, true, 'two times of day hold every success');
  const both = analyzeRound(round(plan({ bar: { anchor: 'both', maxWindows: 2 } })), events, after);
  assert.deepEqual(both.check.requirements.map((r) => [r.id, r.met]), [['complete', true], ['rate', true], ['attempts', true], ['place', false], ['time', true]]);
  const either = analyzeRound(round(plan({ bar: { anchor: 'either', maxWindows: 2 } })), events, after);
  assert.deepEqual(either.check.requirements.map((r) => [r.id, r.met]), [['complete', true], ['rate', true], ['attempts', true], ['anchor', true]]);
  assert.equal(graduationCheck(either).met, true);
});

test('the suggested habit: a time anchor gives slots, none gives days a week, and the note has the place and the bar', () => {
  const morning = analyzeRound(round(), full(14, () => 'done', () => ({ time: '07:10', place: 'Stanford' })), '2026-10-19', 'Type faster');
  assert.deepEqual(morning.suggestedHabit, {
    name: 'Type faster',
    schedule: { kind: 'daily', slots: [{ name: 'Morning', remind: '06:40', from: '06:40', until: '07:40' }] },
    note: 'At Stanford. Round 1: 14 of 14, 100%; the bar was 80%.',
  });
  const scattered = analyzeRound(round(), full(14, () => 'done', (i) => ({ time: SCATTERED[i % 5] })), '2026-10-19', 'Type faster');
  assert.deepEqual(scattered.suggestedHabit.schedule, { kind: 'weekly', target: 7, remind: null });
  const days3 = round(plan({ schedule: { kind: 'days', days: ['mon', 'wed', 'fri'] } }));
  const some = analyzeRound(days3, days(14).filter((d) => ['2026-10-05', '2026-10-07', '2026-10-09', '2026-10-12', '2026-10-14', '2026-10-16'].includes(d)).map((d) => att(d, 'done', { time: '18:00' })), '2026-10-19');
  assert.deepEqual(some.suggestedHabit.schedule, { kind: 'days', days: ['mon', 'wed', 'fri'], slots: [{ name: 'Evening', remind: '17:30', from: '17:30', until: '18:30' }] });
});

test('a round that misses its bar suggests what to change, from the numbers', () => {
  const after = '2026-10-19';
  // Done at the gym, missed at home.
  const place = analyzeRound(round(), full(14, (i) => (i % 2 ? 'done' : 'missed'), (i) => ({ place: i % 2 ? 'gym' : 'home' })), after);
  assert.equal(place.suggestion.kind, 'place');
  assert.equal(place.suggestion.plan.place, 'gym');
  assert.equal(place.suggestion.text, 'It went best at gym: 7 of 7. Try it there.');

  // Done after coffee.
  const coffee = analyzeRound(round(), full(14, (i) => (i % 2 ? 'done' : 'missed'), (i) => ({ conditions: { 'after coffee': i % 2 === 1 } })), after);
  assert.equal(coffee.suggestion.kind, 'condition');
  assert.deepEqual(coffee.suggestion.plan.conditions, ['after coffee']);

  // Nothing logged with it, but the successes keep a time.
  const timed = analyzeRound(round(), full(14, (i) => (i % 2 ? 'done' : 'missed'), (i) => ({ time: i % 2 ? '07:00' : '13:00' })), after);
  assert.equal(timed.suggestion.kind, 'time');
  assert.equal(timed.suggestion.plan.time, '06:30');

  // Nothing stands out.
  const flat = analyzeRound(round(), full(14, (i) => (i % 2 ? 'done' : 'missed'), (i) => ({ time: SCATTERED[i % 5] })), after);
  assert.equal(flat.suggestion.kind, 'smaller');
  assert.deepEqual(flat.suggestion.plan.schedule, { kind: 'weekly', target: 4 });
  assert.equal(flat.suggestion.plan.length, 14);
  const once = suggestRevision({ ...flat, plan: plan({ schedule: { kind: 'weekly', target: 1 }, length: 28 }), conditions: [], times: { windows: [], total: 0 } });
  assert.equal(once.plan.length, 14, 'once a week is already small: fewer days');

  // A round still under way is only given a suggestion once it can't make it.
  const early = analyzeRound(round(), [att('2026-10-05', 'missed')], '2026-10-06');
  assert.equal(early.suggestion, null);
});

test('plans read in words', () => {
  assert.equal(planLine(plan()), 'every day for 14 days');
  assert.equal(planLine(plan({ schedule: { kind: 'weekly', target: 4 }, length: 21 })), '4 times a week for 3 weeks');
  assert.equal(planLine(plan({ schedule: { kind: 'days', days: ['mon', 'thu'] }, length: 28 })), 'on Mon and Thu for 28 days');
});
