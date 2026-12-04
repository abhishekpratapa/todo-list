// The feedback loop in src/feedback.js: questions raised at their moments and
// scheduled (one a day, a rest after two dismissals, "Stop asking this", pause),
// answers that also fix the data (a split, an empty day), proposals from the
// answers, from what happened, and from both, the cool-down after a decline, and
// changes applied automatically with an undo. Everything happens in a temporary
// data folder, with the clock pinned.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { store } from './support/helpers.js';

const asp = await import('../src/aspirations.js');
const tuning = await import('../src/tuning.js');
const fb = await import('../src/feedback.js');
const habits = await import('../src/habits.js');
const { addDays, zonedInstant } = await import('../src/streaks.js');
const { RULES, roundEnd } = await import('../src/trials.js');
const { ASPIRATIONS_FILE } = asp;

const CHICAGO = 'America/Chicago';
const at = (stamp) => zonedInstant(stamp.slice(0, 10), stamp.slice(11), CHICAGO);
const on = (stamp, fn) => store.withClock(at(stamp), fn);

function fresh() {
  fs.rmSync(ASPIRATIONS_FILE, { force: true });
  fs.rmSync(habits.HABITS_FILE, { force: true });
  on('2026-01-01 12:00', () => habits.setZone(CHICAGO));
}

const say = (stamp, text, options = {}) => on(stamp, () => asp.express(text, 'me', options));
const due = (stamp) => on(stamp, () => fb.questionsDue());
const ids = (stamp) => due(stamp).due.map((q) => q.id);
const answer = (stamp, id, choice, options) => on(stamp, () => fb.answer(id, choice, 'me', options));
const all = (stamp) => on(stamp, () => {
  const db = asp.loadAspirations();
  return fb.openQuestions(db, fb.contextIn(db));
});
function thrice(day, text) {
  let r;
  for (let i = 0; i < 3; i++) r = say(`${addDays(day, i)} 09:00`, text);
  return r.aspiration;
}
const logDays = (id, from, outcomes) => outcomes.forEach((o, i) => {
  if (o) on(`${addDays(from, i)} 09:00`, () => asp.log(id, { outcome: o }, 'me'));
});

// ---------- the moments ----------

test('a promotion asks whether it was the right time, for a week', () => {
  fresh();
  const p = thrice('2026-10-01', 'type faster');
  const [q] = due('2026-10-03 10:00').due;
  assert.deepEqual([q.ask, q.text, q.param, q.values], ['promote', 'Right time to start testing “Type faster”?', 'promote.days', { setting: 3 }]);
  assert.deepEqual(q.choices.map((c) => c.label), ['Too soon', 'About right', 'Should have been sooner']);
  assert.equal(all('2026-10-11 10:00').filter((x) => x.ask === 'promote').length, 0, 'its moment passes');
  void p;
});

test('a queued wish is asked about as next in line only while it waits', () => {
  fresh();
  const one = thrice('2026-10-01', 'type faster');
  thrice('2026-10-01', 'learn piano');
  const third = thrice('2026-10-01', 'go running');
  const ask = (stamp) => all(stamp).find((x) => x.ask === 'promote' && x.aspiration === third.id);
  assert.equal(ask('2026-10-03 10:00').text, '“Go running” is next in line to be tested. Right time to start testing it?');
  on('2026-10-04 09:00', () => asp.drop(one.id, 'not now', 'me'));
  assert.equal(ask('2026-10-04 10:00').text, 'Right time to start testing “Go running”?', 'once it has started, it is no longer in line');
});

test('a merge asks whether it is the same wish; "No, split them" really splits them', () => {
  fresh();
  const first = say('2026-10-01 09:00', "I'd like to add a typing habit").aspiration;
  say('2026-10-02 09:00', 'type faster');
  say('2026-10-03 09:00', 'type faster');
  const merge = all('2026-10-03 10:00').find((x) => x.ask === 'merge');
  assert.equal(merge.text, 'Counted “type faster” as the same wish as “Add a typing habit”. Right?');
  const r = answer('2026-10-03 10:00', merge.id, 'split');
  const wish = r.effect.split;
  assert.deepEqual([wish.title, wish.stage, wish.said.days, wish.phrasings], ['Type faster', 'wish', 2, ['type faster']]);
  const old = on('2026-10-03 10:00', () => asp.getAspiration(first.id));
  assert.deepEqual([old.phrasings, old.said.days, old.stage], [["I'd like to add a typing habit"], 1, 'prehabit'], 'what was counted wrongly is taken out (the promotion stands)');
  assert.ok(old.history.some((e) => e.kind === 'split'));
  assert.equal(say('2026-10-04 09:00', 'type faster').aspiration.id, wish.id, 'said again, it counts towards its own wish');
  assert.equal(r.answer.vote, 1);
  assert.throws(() => answer('2026-10-03 10:01', merge.id, 'yes'), /No open question/);
});

test('a day left empty asks what happened, and the answer logs it', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'stretch');
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, null, 'me'));
  logDays(p.id, '2026-10-05', ['done']);
  const q = all('2026-10-07 10:00').find((x) => x.ask === 'empty');
  assert.deepEqual([q.id, q.day, q.text], [`empty:${p.id}:1:2026-10-06`, '2026-10-06', 'Yesterday, “Stretch”: did it, didn’t, or forgot to log?']);
  assert.deepEqual(q.values, { setting: 'missed', round: 'missed' });
  assert.throws(() => answer('2026-10-07 10:00', q.id, 'maybe'), /Answer one of: done, missed, unsure/);
  const r = answer('2026-10-07 10:00', q.id, 'done');
  assert.deepEqual([r.effect.attempt.day, r.effect.attempt.outcome, r.effect.attempt.backfilled], ['2026-10-06', 'done', true]);
  assert.equal(on('2026-10-07 10:00', () => asp.getAspiration(p.id)).round.calendar.slice(0, 3), 'ddo');
});

test('the last day of a round left empty is asked about the day after, while it can still be logged', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'stretch');
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, { length: 7 }, 'me'));
  logDays(p.id, '2026-10-05', ['done', 'done', 'done', 'done', 'done', 'done']);
  const q = all('2026-10-12 10:00').find((x) => x.ask === 'empty');
  assert.equal(q?.id, `empty:${p.id}:1:2026-10-11`);
  answer('2026-10-12 10:00', q.id, 'done');
  assert.equal(on('2026-10-12 10:01', () => asp.getAspiration(p.id)).round.calendar, 'ddddddd');
  assert.equal(all('2026-10-13 10:00').filter((x) => x.ask === 'empty').length, 0, 'two days on, it can no longer be logged, so it is not asked');
});

test('halfway, at the end, below the bar, and when graduating is offered', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'floss');
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, { length: 10, bar: { minAttempts: 5 } }, 'me'));
  logDays(p.id, '2026-10-05', ['done', 'done', 'done', 'done', 'done', 'done', 'missed', 'done', 'missed', 'missed']);
  const half = all('2026-10-09 10:00').find((x) => x.ask === 'half');
  assert.equal(half.text, 'How is the plan for “Floss”: every day for 10 days?');
  const end = all('2026-10-15 10:00');
  assert.deepEqual(end.map((x) => x.ask).sort(), ['length', 'missed'], 'over: the length, and the bar it missed; nothing about halfway');
  assert.equal(end.find((x) => x.ask === 'missed').text, '“Floss” ended at 70%, under its 80%. Was the bar too high, or the plan wrong?');
  assert.equal(end.find((x) => x.ask === 'length').text, 'Was 10 days the right length for “Floss”?');

  const g = on('2026-10-15 10:01', () => asp.revise(p.id, { length: 7, bar: { minRate: 0.7 } }, 'a lower bar', 'me'));
  logDays(g.id, '2026-10-15', ['done', 'done', 'done', 'done', 'done', 'done', 'done']);
  assert.ok(all('2026-10-22 10:00').some((x) => x.ask === 'feel' && x.text === 'Does “Floss” feel like a habit yet?'));
});

test('thirty days after graduating, "Still doing it?" only when the habit’s numbers are unclear', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'walk');
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, null, 'me'));
  const g = on('2026-10-06 08:00', () => asp.graduate(p.id, {}, 'me', { force: true }));
  for (let i = 0; i < 31; i++) if (i % 2 === 0) on(`${addDays('2026-10-06', i)} 12:00`, () => habits.checkIn(g.habit.id, {}, 'me'));
  const ctx = on('2026-11-06 10:00', () => fb.contextIn(asp.loadAspirations()));
  const s = ctx.survival[0];
  assert.ok(s.d30 >= 0.4 && s.d30 < 0.75, `about half kept up: ${s.d30}`);
  assert.equal(s.d60, null, 'not yet 60 days');
  const still = all('2026-11-06 10:00').find((x) => x.ask === 'still');
  assert.equal(still.text, 'Still doing “Walk”?');
  assert.equal(all('2026-12-01 10:00').find((x) => x.ask === 'still'), undefined, 'a fortnight later it is no longer asked');
});

// ---------- the schedule ----------

test('one question a day; Not now rests it for the day, twice for a week; Stop asking and Pause', () => {
  fresh();
  const a = thrice('2026-10-01', 'type faster');
  const b = thrice('2026-10-01', 'learn piano');
  // Logged every day, so no day is left empty to ask about.
  for (const day of ['2026-10-03', '2026-10-04']) for (const x of [a, b]) on(`${day} 09:30`, () => asp.log(x.id, { outcome: 'done' }, 'me'));
  const first = ids('2026-10-03 10:00');
  assert.equal(first.length, 1, 'at most one a day');
  assert.equal(due('2026-10-03 10:00').waiting, 1);

  const d1 = on('2026-10-03 10:00', () => fb.dismiss(first[0], 'me'));
  assert.equal(d1.next, null, 'a dismissal counts as the day’s question');
  assert.deepEqual(ids('2026-10-04 10:00'), first, 'it is back the next day');
  on('2026-10-04 10:00', () => fb.dismiss(first[0], 'me'));
  const later = ids('2026-10-05 10:00');
  assert.equal(later.length, 1);
  assert.notEqual(later[0], first[0], 'dismissed twice, it waits a week; the other one comes up');

  set('2026-10-05 09:00', 'questions.perDay', 2);
  on('2026-10-05 10:00', () => fb.stopAsking('promote', 'me'));
  assert.deepEqual(ids('2026-10-05 10:00'), [], 'no more of that kind');
  assert.ok(on('2026-10-05 10:00', () => fb.tuningView()).questions.kinds.find((k) => k.ask === 'promote').stopped);
  on('2026-10-05 10:00', () => fb.resumeAsking('promote', 'me'));
  assert.deepEqual(ids('2026-10-05 10:00'), later, 'resumed from the settings; the rested one still rests');

  set('2026-10-05 10:00', 'questions.paused', true);
  assert.deepEqual([ids('2026-10-05 10:00'), due('2026-10-05 10:00').paused], [[], true]);
  set('2026-10-05 10:00', 'questions.paused', false);
  assert.throws(() => on('2026-10-05 10:00', () => fb.stopAsking('everything', 'me')), /No question "everything"/);

  const r = answer('2026-10-05 10:00', later[0], 'right', { key: 'answer-1' });
  const v = asp.aspirationsVersion();
  answer('2026-10-05 10:01', later[0], 'right', { key: 'answer-1' });
  assert.equal(asp.aspirationsVersion(), v, 'the same key answers once');
  assert.throws(() => answer('2026-10-05 10:01', later[0], 'soonish'), /answered already/);
  assert.deepEqual([r.answer.choice, r.answer.vote, r.answer.values, r.answer.by], ['right', 0, { setting: 3 }, 'me']);
  assert.ok(asp.loadAspirations().feedback.every((f) => f.by && f.at && f.day), 'by, when and the day on every answer');
});

// ---------- proposals ----------

// A file built by hand: answers, rounds and promotions as they would be, to test
// proposals(), which is pure.
const T = '2026-10-20';
const answerEvent = (n, ask, choice, day = '2026-10-10') => {
  const c = fb.QUESTIONS[ask].choices.find((x) => x.id === choice);
  return { id: 1000 + n, kind: 'answer', question: `${ask}:${n}`, ask, choice, param: fb.QUESTIONS[ask].param, vote: c.vote, values: {}, day, at: `${day}T15:00:00.000Z`, by: 'me' };
};
const dbWith = (extra = {}) => ({ schema: 1, version: 1, nextId: 1, nextEventId: 1, zone: { name: CHICAGO, at: '2026-01-01T00:00:00Z' }, aspirations: [], events: [], feedback: [], ...extra });
const ctx = (survival = []) => ({ today: T, survival });

test('from answers: 3 of the last 4 one way proposes one step, with its evidence', () => {
  const db = dbWith({ feedback: [answerEvent(1, 'length', 'short'), answerEvent(2, 'length', 'right'), answerEvent(3, 'feel', 'notyet'), answerEvent(4, 'length', 'short'), answerEvent(5, 'length', 'short')] });
  const [p] = fb.proposals(db, ctx());
  assert.deepEqual([p.id, p.from, p.to, p.keep], ['round.length:up', 14, 21, 'Keep 14 days']);
  assert.equal(p.evidence, 'Make rounds 21 days instead of 14: 3 of your last 4 answers said so (“Not yet”, “Too short”).');
  const two = dbWith({ feedback: [answerEvent(1, 'length', 'short'), answerEvent(2, 'length', 'long'), answerEvent(3, 'length', 'short'), answerEvent(4, 'length', 'short')] });
  assert.equal(fb.proposals(two, ctx()).length, 1);
  const mixed = dbWith({ feedback: [answerEvent(1, 'length', 'short'), answerEvent(2, 'length', 'long'), answerEvent(3, 'length', 'short'), answerEvent(4, 'length', 'long')] });
  assert.deepEqual(fb.proposals(mixed, ctx()), [], 'answers that pull both ways propose nothing');
  const atBound = dbWith({ tuning: { values: { 'round.length': 42 }, history: [], nextChange: 1 }, feedback: two.feedback });
  assert.deepEqual(fb.proposals(atBound, ctx()), [], 'never past a bound');
  const before = dbWith({ tuning: { values: {}, history: [{ id: 1, key: 'round.length', from: 21, to: 14, at: '2026-10-15T00:00:00.000Z' }], nextChange: 2 }, feedback: two.feedback });
  assert.deepEqual(fb.proposals(before, ctx()), [], 'only answers since the setting last changed count');
  const same = dbWith({ feedback: [answerEvent(1, 'missed', 'high'), answerEvent(2, 'missed', 'high'), answerEvent(3, 'missed', 'high')] });
  assert.equal(fb.proposals(same, ctx())[0].evidence, 'Set the graduation bar at 75% instead of 80%: you said “The bar was too high” 3 of the last 3 times.');
});

test('from behaviour: early drops, slow promotions by hand, narrow misses, corrections and collapses', () => {
  const round = (n, start, extra = {}) => ({ n, plan: { ...structuredClone(RULES.plan), bar: { ...RULES.bar } }, start, end: roundEnd(start, RULES.plan), outcome: null, closedOn: null, stopped: null, why: null, ...extra });
  const dropped = (id, start) => ({ id, title: `Wish ${id}`, phrasings: [], stage: 'dropped', rounds: [round(1, start, { outcome: 'dropped', closedOn: addDays(start, 3), stopped: addDays(start, 3) })] });
  const db = dbWith({
    aspirations: [dropped(1, '2026-09-01'), dropped(2, '2026-09-05'), dropped(3, '2026-09-09')],
    events: [1, 2, 3].map((id) => ({ id, aspiration: id, kind: 'promote', from: 'wish', to: 'prehabit', round: 1, auto: true, at: `2026-09-0${id}T12:00:00.000Z` })),
  });
  const [early] = fb.proposals(db, ctx());
  assert.equal(early.evidence, 'Start testing a wish once it has been said on 4 days instead of 3: 3 of your last 3 pre-habits were dropped in their first week.');

  const slow = dbWith({
    aspirations: [1, 2, 3].map((id) => ({ id, title: `W${id}`, phrasings: [], stage: 'prehabit', rounds: [round(1, '2026-10-15')] })),
    events: [1, 2, 3].map((id) => ({ id, aspiration: id, kind: 'promote', from: 'wish', to: 'prehabit', round: 1, said: { days: 2, times: 5, needed: 3 }, at: '2026-10-15T12:00:00.000Z' })),
  });
  assert.equal(fb.proposals(slow, ctx())[0].id, 'promote.days:down');

  const collapsed = (n, d30) => ({ aspiration: n, habit: n, graduated: '2026-08-01', d30, d60: d30 });
  const answered = dbWith({ feedback: [answerEvent(1, 'length', 'short'), answerEvent(2, 'length', 'right'), answerEvent(3, 'length', 'short'), answerEvent(4, 'length', 'right')], aspirations: [1, 2, 3].map((id) => ({ id, title: `H${id}`, phrasings: [], stage: 'habit', habitId: id, rounds: [] })) });
  const both = fb.proposals(answered, ctx([collapsed(1, 0.3), collapsed(2, 0.4), collapsed(3, 0.9)]));
  assert.equal(both[0].evidence, 'Make rounds 21 days instead of 14: you said “Too short” 2 of the last 4 times, and 2 of your 3 graduated habits fell below 50% within 60 days.', 'two answers and two cases agree');
  assert.deepEqual(fb.proposals(answered, ctx([collapsed(1, 0.3), collapsed(2, 0.9), collapsed(3, 0.9)])), [], 'one case is not enough');

  // Three rounds ended at 11 of 14, 79%: each just under the 80% bar.
  let next = 100;
  const attempts = (id, start) => Array.from({ length: 14 }, (_, i) => ({ id: next++, aspiration: id, kind: 'attempt', round: 1, outcome: i < 11 ? 'done' : 'missed', day: addDays(start, i), at: `${addDays(start, i)}T15:00:00.000Z`, zone: CHICAGO }));
  const narrow = dbWith({
    aspirations: [1, 2, 3].map((id) => ({ id, title: `N${id}`, phrasings: [], stage: 'prehabit', rounds: [round(1, `2026-09-0${id}`, { outcome: 'revised', closedOn: '2026-10-01' })] })),
    events: [1, 2, 3].flatMap((id) => attempts(id, `2026-09-0${id}`)),
  });
  assert.equal(fb.proposals(narrow, ctx())[0].evidence, 'Set the graduation bar at 75% instead of 80%: 3 rounds missed the bar by less than 10 points.');

  const corrected = dbWith({ aspirations: [{ id: 1, title: 'W', phrasings: [], stage: 'wish', rounds: [] }], events: [1, 2, 3].map((id) => ({ id, aspiration: 1, kind: 'express', text: 'x', day: '2026-10-10', at: '2026-10-10T12:00:00.000Z', corrected: { score: 0.33 } })) });
  assert.equal(fb.proposals(corrected, ctx())[0].change, 'Match wishes more loosely: 45% of words alike instead of 50%');
});

test('declining rests a proposal for a fortnight; accepting applies it with its evidence, and it can be undone', () => {
  fresh();
  fs.mkdirSync(require_dir(ASPIRATIONS_FILE), { recursive: true });
  fs.writeFileSync(ASPIRATIONS_FILE, JSON.stringify(dbWith({ feedback: [answerEvent(1, 'half', 'much'), answerEvent(2, 'half', 'much'), answerEvent(3, 'half', 'much')] })));
  const view = on(`${T} 10:00`, () => fb.tuningView());
  const p = view.settings.find((s) => s.key === 'round.perWeek').proposal;
  assert.deepEqual([p.id, p.shownTo, p.keep], ['round.perWeek:down', '6 days a week', 'Keep every day']);
  on(`${T} 10:00`, () => fb.declineProposal(p.id, 'me'));
  assert.deepEqual(on(`${T} 10:01`, () => fb.tuningView()).proposals, [], 'declined');
  assert.deepEqual(on(`${addDays(T, 13)} 10:00`, () => fb.tuningView()).proposals, [], 'still resting after 13 days');
  assert.equal(on(`${addDays(T, 14)} 10:00`, () => fb.tuningView()).proposals.length, 1, 'proposed again after a fortnight');

  const accepted = on(`${addDays(T, 14)} 10:00`, () => fb.acceptProposal(p.id, 'me'));
  assert.deepEqual([accepted.change.to, accepted.change.source, accepted.change.reason], [6, 'feedback', p.evidence]);
  assert.deepEqual(on(`${addDays(T, 14)} 10:01`, () => fb.tuningView()).proposals, [], 'the evidence was spent');
  on(`${addDays(T, 14)} 10:02`, () => tuning.undoChange(accepted.change.id));
  assert.equal(on(`${addDays(T, 14)} 10:02`, () => tuning.getSettings())['round.perWeek'], 7);
  assert.deepEqual(on(`${addDays(T, 14)} 10:03`, () => fb.tuningView()).proposals, [], 'nor does undoing bring the old answers back');
  assert.throws(() => on(`${addDays(T, 14)} 10:03`, () => fb.acceptProposal('round.perWeek:down', 'me')), /No proposal/);
});

test('with "Apply small changes automatically" on, an answer that completes the evidence applies it, with a notice and an undo', () => {
  fresh();
  const { aspiration } = say('2026-10-05 08:00', 'read');
  const p = on('2026-10-05 08:01', () => asp.promote(aspiration.id, { length: 7 }, 'me'));
  const db = asp.loadAspirations();
  db.feedback = [answerEvent(1, 'length', 'short', '2026-10-01'), answerEvent(2, 'length', 'short', '2026-10-02')];
  fs.writeFileSync(ASPIRATIONS_FILE, JSON.stringify(db));
  set('2026-10-05 09:00', 'tuning.auto', true);
  // After the auto switch, so the earlier answers count from before it, which is fine: it changes another setting.
  const q = all('2026-10-12 10:00').find((x) => x.ask === 'length');
  const r = answer('2026-10-12 10:00', q.id, 'short');
  assert.equal(r.applied.length, 1);
  assert.deepEqual([r.applied[0].key, r.applied[0].to, r.applied[0].auto, r.applied[0].source], ['round.length', 21, true, 'feedback']);
  const view = on('2026-10-12 10:01', () => fb.tuningView());
  assert.deepEqual(view.notices.map((n) => n.id), [r.applied[0].id]);
  assert.equal(on('2026-10-12 10:01', () => asp.getAspiration(p.id)).rounds[0].plan.length, 7, 'the round already run is as it was');
  on('2026-10-12 10:02', () => tuning.undoChange(r.applied[0].id));
  assert.deepEqual(on('2026-10-12 10:03', () => fb.tuningView()).notices, [], 'undone, the notice goes');
});

test('a proposal from behaviour alone is applied by the daily tick only with "Apply small changes automatically" on', () => {
  fresh();
  // Three rounds ended at 11 of 14, each just under the 80% bar: no answers at all.
  const round = (start) => ({ n: 1, plan: { ...structuredClone(RULES.plan), bar: { ...RULES.bar } }, start, end: roundEnd(start, RULES.plan), outcome: 'revised', closedOn: '2026-10-01', stopped: null, why: null });
  let next = 100;
  const attempts = (id, start) => Array.from({ length: 14 }, (_, i) => ({ id: next++, aspiration: id, kind: 'attempt', round: 1, outcome: i < 11 ? 'done' : 'missed', day: addDays(start, i), at: `${addDays(start, i)}T15:00:00.000Z`, zone: CHICAGO }));
  fs.writeFileSync(ASPIRATIONS_FILE, JSON.stringify(dbWith({
    nextEventId: 1000,
    aspirations: [1, 2, 3].map((id) => ({ id, title: `N${id}`, phrasings: [], stage: 'prehabit', rounds: [round(`2026-09-0${id}`)], keys: [], rev: 1 })),
    events: [1, 2, 3].flatMap((id) => attempts(id, `2026-09-0${id}`)),
  })));
  assert.deepEqual(on('2026-10-20 09:00', () => fb.applyProposals('me')).changes, [], 'off by default: proposed, not applied');
  assert.equal(on('2026-10-20 09:00', () => fb.tuningView()).proposals[0]?.id, 'bar.minRate:down');
  set('2026-10-20 09:01', 'tuning.auto', true);
  const { changes } = on('2026-10-20 09:02', () => fb.applyProposals('me'));
  assert.deepEqual(changes.map((c) => [c.key, c.to, c.auto]), [['bar.minRate', 0.75, true]]);
});

function require_dir(file) {
  return file.slice(0, file.lastIndexOf('/'));
}
function set(stamp, key, value) {
  return on(stamp, () => tuning.setParam(key, value, { reason: 'testing' }));
}
