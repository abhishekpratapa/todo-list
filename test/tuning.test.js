// The settings in src/tuning.js, and the rules that read them in aspirations.js
// and trials.js: the registry and its bounds, changes with their history, reset
// and undo, rounds keeping the values they started with, the queue of wishes
// waiting their turn, wishes fading, the cue anchor and the rule for days with
// nothing logged. Everything happens in a temporary data folder.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { store } from './support/helpers.js';

const asp = await import('../src/aspirations.js');
const tuning = await import('../src/tuning.js');
const habits = await import('../src/habits.js');
const { addDays, zonedInstant } = await import('../src/streaks.js');
const { analyzeRound, roundEnd, RULES } = await import('../src/trials.js');
const { ASPIRATIONS_FILE } = asp;
const { DEFAULTS, PARAMS } = tuning;

const CHICAGO = 'America/Chicago';
const at = (stamp) => zonedInstant(stamp.slice(0, 10), stamp.slice(11), CHICAGO);
const on = (stamp, fn) => store.withClock(at(stamp), fn);
const version = () => asp.aspirationsVersion();

function fresh() {
  fs.rmSync(ASPIRATIONS_FILE, { force: true });
  fs.rmSync(habits.HABITS_FILE, { force: true });
  on('2026-01-01 12:00', () => habits.setZone(CHICAGO));
}

const say = (stamp, text, options = {}) => on(stamp, () => asp.express(text, 'me', options));
const set = (stamp, key, value, options = {}) => on(stamp, () => tuning.setParam(key, value, { reason: 'testing', ...options }));
const see = (id, stamp) => on(stamp, () => asp.getAspiration(id));
// A wish said on three days running, from `day`.
function thrice(day, text) {
  let r;
  for (let i = 0; i < 3; i++) r = say(`${addDays(day, i)} 09:00`, text);
  return r;
}

// ---------- the registry ----------

test('every setting has a key, a default inside its bounds, a unit or choices, and says what it controls', () => {
  const keys = new Set();
  for (const p of PARAMS) {
    assert.ok(!keys.has(p.key), `${p.key} once`);
    keys.add(p.key);
    assert.ok(p.label && p.what && p.what.endsWith('.'), `${p.key} says what it controls`);
    assert.ok(['feedback', 'learned', 'hand'].includes(p.tune), p.key);
    assert.ok(['round', 'promotion', 'now'].includes(p.applies), p.key);
    assert.equal(tuning.checkValue(p.key, p.default), p.default, `${p.key}'s default is a value it can take`);
    if (p.kind === 'int' || p.kind === 'number') assert.ok(p.min <= p.default && p.default <= p.max && p.step > 0, p.key);
    if (p.kind === 'choice') assert.ok(p.choices.includes(p.default), p.key);
  }
  // The starting values of the prompt, kept.
  assert.deepEqual(
    ['promote.days', 'promote.window', 'queue.max', 'round.length', 'round.perWeek', 'bar.minRate', 'bar.anchor', 'bar.anchorShare', 'bar.windowMinutes', 'bar.maxWindows', 'questions.perDay', 'tuning.auto', 'count.unlogged'].map((k) => DEFAULTS[k]),
    [3, 60, 2, 14, 7, 0.8, 'none', 0.7, 30, 3, 1, false, 'missed'],
  );
  // What the audit made fixed constants is not a setting.
  for (const fixed of ['floor', 'dayStart', 'placeRadius']) assert.ok(!keys.has(fixed) && RULES[fixed] !== undefined, `${fixed} is a constant`);
});

test('values are checked against their kind, bounds and step', () => {
  const bad = (key, value, message) => assert.throws(() => tuning.checkValue(key, value), message);
  bad('round.length', 10, /steps of 7/);
  bad('round.length', 49, /from 7 to 42/);
  bad('round.length', '14', /must be a number/);
  bad('promote.days', 2.5, /whole number/);
  bad('bar.minRate', 0.99, /from 0.5 to 0.95/);
  bad('bar.minRate', 0.83, /steps of 0.05/);
  bad('count.unlogged', 'ignored', /one of: missed, skipped/);
  bad('tuning.auto', 'yes', /true or false/);
  bad('no.such', 1, /Unknown setting "no.such"/);
  assert.equal(tuning.checkValue('bar.minRate', 0.75), 0.75);
  assert.equal(tuning.checkValue('count.unlogged', 'Skipped'), 'skipped');
  assert.equal(tuning.stepFrom('round.length', 42, 1), null, 'never past a bound');
  assert.equal(tuning.stepFrom('bar.minRate', 0.8, -1), 0.75);
  assert.equal(tuning.stepFrom('count.unlogged', 'missed', 1), 'skipped');
  assert.equal(tuning.formatValue('round.perWeek', 7), 'every day');
  assert.equal(tuning.formatValue('bar.minRate', 0.85), '85%');
  assert.equal(tuning.formatValue('round.length', 21), '21 days');
});

// ---------- changing them ----------

test('a change is kept with who made it and why; the same value writes nothing; reset and undo are changes too', () => {
  fresh();
  const r = set('2026-10-01 09:00', 'round.length', 21, { source: 'owner', via: 'MacBook' });
  assert.deepEqual([r.change.key, r.change.from, r.change.to, r.change.source, r.change.reason, r.change.via], ['round.length', 14, 21, 'owner', 'testing', 'MacBook']);
  assert.equal(r.settings['round.length'], 21);
  assert.equal(on('2026-10-01 09:00', () => tuning.getSettings())['round.length'], 21);

  const v = version();
  assert.equal(set('2026-10-01 09:01', 'round.length', 21).change, null);
  assert.equal(version(), v, 'setting the value it has writes nothing');
  assert.throws(() => set('2026-10-01 09:01', 'round.length', 22), /steps of 7/);
  assert.throws(() => set('2026-10-01 09:01', 'round.length', 28, { source: 'robot' }), /Invalid source/);
  assert.equal(version(), v, 'nor does a refusal');

  set('2026-10-01 09:02', 'bar.minRate', 0.7, { source: 'claude', key: 'tune-1' });
  set('2026-10-01 09:03', 'bar.minRate', 0.7, { source: 'claude', key: 'tune-1' });
  const undone = on('2026-10-01 09:04', () => tuning.undoChange(r.change.id));
  assert.deepEqual([undone.change.from, undone.change.to, undone.change.undoes], [21, 14, r.change.id]);
  assert.throws(() => on('2026-10-01 09:05', () => tuning.undoChange(999)), /No settings change #999/);
  assert.equal(on('2026-10-01 09:05', () => tuning.undoChange(r.change.id)).change, null, 'an undo is undone once');

  on('2026-10-01 09:06', () => tuning.resetParam('bar.minRate'));
  set('2026-10-01 09:07', 'queue.max', 3);
  set('2026-10-01 09:07', 'wish.fade', 0);
  const all = on('2026-10-01 09:08', () => tuning.resetAll());
  assert.deepEqual(all.changes.map((c) => c.key).sort(), ['queue.max', 'wish.fade']);
  assert.deepEqual(all.settings, { ...DEFAULTS });

  const db = asp.loadAspirations();
  assert.deepEqual(db.tuning.values, {}, 'only values that differ from the default are stored');
  assert.deepEqual(db.tuning.history.map((h) => [h.key, h.to, h.source]), [
    ['round.length', 21, 'owner'], ['bar.minRate', 0.7, 'claude'], ['round.length', 14, 'owner'], ['bar.minRate', 0.8, 'owner'],
    ['queue.max', 3, 'owner'], ['wish.fade', 0, 'owner'], ['queue.max', 2, 'owner'], ['wish.fade', 60, 'owner'],
  ], 'every change is in the history, once');
  const view = tuning.settingsView(db).find((s) => s.key === 'round.length');
  assert.deepEqual([view.value, view.isDefault, view.shown, view.history.length], [14, true, '14 days', 2]);
});

test('a new pre-habit takes its plan from the settings; a round keeps the values it started with', () => {
  fresh();
  set('2026-10-01 08:00', 'round.length', 21);
  set('2026-10-01 08:00', 'bar.minRate', 0.7);
  const a = thrice('2026-10-01', 'type faster').aspiration;
  assert.equal(a.stage, 'prehabit');
  assert.deepEqual([a.plan.length, a.plan.bar.minRate, a.round.end], [21, 0.7, addDays('2026-10-03', 20)]);
  assert.equal(a.round.tuning['bar.minRate'], 0.7, 'the round records what it started with');

  set('2026-10-05 08:00', 'bar.minRate', 0.9);
  set('2026-10-05 08:00', 'count.unlogged', 'skipped');
  const still = see(a.id, '2026-10-05 09:00');
  assert.deepEqual([still.round.plan.bar.minRate, still.round.tuning['count.unlogged']], [0.7, 'missed'], 'the round under way is not changed');
  assert.equal(still.round.missed, 2, 'and still counts its empty days as missed');

  set('2026-10-05 08:00', 'round.perWeek', 4);
  const b = thrice('2026-10-05', 'learn piano').aspiration;
  assert.deepEqual(b.plan.schedule, { kind: 'weekly', target: 4 }, 'fewer than 7 a week is a plan counted in weeks');
  assert.deepEqual([b.plan.length, b.plan.bar.minRate, b.round.tuning['count.unlogged']], [21, 0.9, 'skipped'], 'a new promotion takes the values in force');
});

test('a revision takes a setting changed since, unless the owner chose that part of the bar', () => {
  fresh();
  const p = thrice('2026-10-01', 'stretch').aspiration;
  on('2026-10-03 08:05', () => asp.updateAspiration(p.id, { bar: { anchorShare: 0.6 } }));
  set('2026-10-04 08:00', 'bar.minRate', 0.75);
  set('2026-10-04 08:00', 'bar.anchorShare', 0.8);
  const r = on('2026-10-05 08:00', () => asp.revise(p.id, { length: 7 }, 'shorter', 'me'));
  assert.equal(r.plan.bar.minRate, 0.75, 'left at the default, it takes the new default');
  assert.equal(r.plan.bar.anchorShare, 0.6, 'chosen by the owner, it stays');
  assert.equal(r.round.tuning['bar.minRate'], 0.75);
});

test('a dropped pre-habit promoted again takes a bar setting changed since, as a revision does', () => {
  fresh();
  const p = thrice('2026-10-01', 'juggle').aspiration;
  on('2026-10-04 08:00', () => asp.drop(p.id, 'not now', 'me'));
  set('2026-10-05 08:00', 'bar.minRate', 0.7);
  const again = thrice('2026-10-06', 'juggle').aspiration;
  assert.equal(again.id, p.id);
  assert.deepEqual([again.stage, again.round.n, again.round.plan.bar.minRate, again.round.tuning['bar.minRate']], ['prehabit', 2, 0.7, 0.7]);
  const byHand = thrice('2026-10-01', 'sketch').aspiration;
  on('2026-10-10 08:00', () => asp.drop(byHand.id, 'not now', 'me'));
  set('2026-10-10 08:01', 'bar.minRate', 0.75);
  assert.equal(on('2026-10-10 08:02', () => asp.promote(byHand.id, null, 'me')).round.plan.bar.minRate, 0.75, 'by hand too');
});

test('the rule for days with nothing logged: counted as missed, or left out of the rate', () => {
  const plan = { ...structuredClone(RULES.plan), bar: { ...RULES.bar } };
  const start = '2026-10-05';
  const att = (day, outcome = 'done') => ({ id: Number(day.slice(8)), kind: 'attempt', round: 1, outcome, day, at: `${day}T15:00:00.000Z`, zone: CHICAGO });
  const events = ['2026-10-05', '2026-10-06', '2026-10-08', '2026-10-10'].map((d) => att(d)).concat(att('2026-10-11', 'missed'));
  const missed = analyzeRound({ n: 1, plan, start, end: roundEnd(start, plan) }, events, '2026-10-12');
  const skipped = analyzeRound({ n: 1, plan, start, end: roundEnd(start, plan), tuning: { 'count.unlogged': 'skipped' } }, events, '2026-10-12');
  assert.deepEqual([missed.asked, missed.missed, missed.unlogged, missed.rate], [7, 3, 2, 0.5714]);
  assert.deepEqual([skipped.asked, skipped.missed, skipped.unlogged, skipped.rate], [5, 1, 2, 0.8], 'two forgotten days no longer pull it down');
  assert.equal(missed.canMeet, false, '4 + 7 to come is 11 of 14, short of 80%');
  assert.equal(skipped.canMeet, true, '4 + 7 to come of 4 + 1 + 7 is 92%');
});

// ---------- the queue ----------

test('a wish promoted while too many pre-habits run waits its turn, and starts when one finishes', () => {
  fresh();
  const one = thrice('2026-10-01', 'type faster').aspiration;
  const two = thrice('2026-10-01', 'learn piano').aspiration;
  const third = thrice('2026-10-01', 'go running');
  assert.deepEqual([third.promoted, third.queued, third.aspiration.stage, third.aspiration.queued], [false, true, 'wish', '2026-10-03']);
  assert.equal(third.message, '“Go running” has now been said on 3 different days. It is next in line to be tested, once a pre-habit running now finishes.');
  assert.match(say('2026-10-04 09:00', 'go running').message, /waiting its turn/);
  assert.equal(on('2026-10-04 09:00', () => asp.previewExpress('go running')).promotes, false);
  const wishes = on('2026-10-04 09:00', () => asp.listAspirations({ stage: 'wish' }));
  assert.equal(wishes.aspirations[0].id, third.aspiration.id, 'a queued wish is listed first');

  on('2026-10-06 09:00', () => asp.drop(one.id, 'not now', 'me'));
  const started = see(third.aspiration.id, '2026-10-06 09:00');
  assert.deepEqual([started.stage, started.queued, started.round.start], ['prehabit', null, '2026-10-06'], 'it starts the day room is made');
  assert.equal(started.history.at(-1).fromQueue, true);
  void two;

  // More room lets the next one start at once.
  thrice('2026-10-07', 'floss');
  const waiting = on('2026-10-09 09:00', () => asp.listAspirations({ stage: 'wish' })).aspirations[0];
  assert.equal(waiting.queued, '2026-10-09');
  set('2026-10-09 10:00', 'queue.max', 3);
  assert.equal(see(waiting.id, '2026-10-09 10:00').stage, 'prehabit');

  // Promoting by hand is the owner's choice, and doesn't wait.
  thrice('2026-10-10', 'cold showers');
  const hand = on('2026-10-12 10:00', () => asp.listAspirations({ stage: 'wish' })).aspirations[0];
  assert.ok(hand.queued);
  assert.equal(on('2026-10-12 10:01', () => asp.promote(hand.id, null, 'me')).stage, 'prehabit');
});

// ---------- fading ----------

test('a wish not said again within the fade time fades from the list, is kept, and comes back when said', () => {
  fresh();
  const old = say('2026-06-01 09:00', 'learn the cello').aspiration;
  say('2026-09-20 09:00', 'bake bread');
  const list = on('2026-10-01 09:00', () => asp.listAspirations({ stage: 'wish' }));
  assert.deepEqual([list.aspirations.map((a) => a.title), list.wishes, list.faded], [['Bake bread'], 1, 1]);
  const all = on('2026-10-01 09:00', () => asp.listAspirations({ stage: 'wish', faded: true }));
  assert.equal(all.aspirations.length, 2);
  assert.equal(all.aspirations.find((a) => a.id === old.id).faded, true);
  set('2026-10-01 09:00', 'wish.fade', 0);
  assert.equal(on('2026-10-01 09:00', () => asp.listAspirations({ stage: 'wish' })).aspirations.length, 2, '0 is never');
  set('2026-10-01 09:00', 'wish.fade', 60);
  const back = say('2026-10-02 09:00', 'learn cello');
  assert.deepEqual([back.aspiration.id, back.aspiration.faded, back.days], [old.id, false, 1]);
});

// ---------- the cue, and the smallest version ----------

test('a cue is a kind of anchor: a condition most successes followed', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'type faster');
  assert.throws(() => on('2026-10-05 08:01', () => asp.promote(aspiration.id, { bar: { anchor: 'cue' } }, 'me')), /cue anchor needs a cue/);
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, { cue: 'After Coffee', minimum: '2 minutes of typing', bar: { anchor: 'cue', minAttempts: 5 }, length: 7 }, 'me'));
  assert.deepEqual([p.plan.cue, p.plan.conditions, p.plan.minimum], ['after coffee', ['after coffee'], '2 minutes of typing']);
  for (let i = 0; i < 7; i++) {
    const day = addDays('2026-10-05', i);
    on(`${day} 09:00`, () => asp.log(p.id, { outcome: 'done', conditions: { 'after coffee': i !== 3 } }, 'me'));
  }
  const done = see(p.id, '2026-10-12 09:00');
  const cue = done.round.check.requirements.find((r) => r.id === 'cue');
  assert.deepEqual([cue.met, cue.count, cue.of, cue.text], [true, 6, 7, 'After “after coffee” for 70% of successes: 6 of 7.']);
  assert.match(done.rounds[0].suggestedHabit.note, /After “after coffee”\. At least: 2 minutes of typing\./);
});
