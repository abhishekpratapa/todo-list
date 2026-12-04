// Aspirations on the dashboard: the routes its page uses (/api/aspirations) and
// who may use them. They make the same calls /api/v1/aspirations makes, so the
// rules are tested in aspirations.test.js and trials.test.js, and the answers'
// shapes in aspirations-api.test.js; here, that each route does its one thing
// and answers with what the page needs next.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after, before } from 'node:test';
import { boot } from './support/helpers.js';

const aspirations = await import('../src/aspirations.js');
const habits = await import('../src/habits.js');
const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

let off; // remote access off: the dashboard on the Mac, with no sign-in
let on; // remote access on: the app's own window, and a browser on another device
before(async () => {
  off = await boot({ enabled: false });
  on = await boot();
});
after(() => {
  off.close();
  on.close();
});

function fresh() {
  fs.rmSync(aspirations.ASPIRATIONS_FILE, { force: true });
  fs.rmSync(habits.HABITS_FILE, { force: true });
  habits.setZone('America/Chicago');
}
// A pre-habit with its round starting today, said on three days.
function prehabit(text = 'type faster') {
  aspirations.express(text, 'me', { at: ago(2) });
  aspirations.express(text, 'me', { at: ago(1) });
  return aspirations.express(text, 'me').aspiration;
}

test('the list: pre-habits, the count of wishes, and the question to show now', async () => {
  fresh();
  const asp = prehabit();
  aspirations.express('learn the cello', 'me');
  const res = await off.local('GET', '/api/aspirations');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['aspirations', 'faded', 'questions', 'version', 'wishes', 'zone']);
  assert.deepEqual([res.body.aspirations.map((a) => a.id), res.body.wishes], [[asp.id], 1], 'the wish is counted, not shown');
  assert.deepEqual(res.body.questions.due.map((q) => q.ask), ['promote']);
  const wishes = (await off.local('GET', '/api/aspirations?stage=wish')).body.aspirations;
  assert.deepEqual(wishes.map((w) => w.title), ['Learn the cello']);
  assert.equal((await off.local('GET', `/api/aspirations/${asp.id}`)).body.rounds.length, 1, 'one in full');
});

test('saying a wish, and what saying it would do', async () => {
  fresh();
  const preview = (await off.local('POST', '/api/aspirations/preview', { body: { text: 'add a typing habit' } })).body;
  assert.deepEqual([preview.match, preview.promotes], [null, false]);
  let res = await off.local('POST', '/api/aspirations', { body: { text: 'add a typing habit' } });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.created, res.body.aspiration.title, res.body.list.wishes], [true, 'Add a typing habit', 1]);
  assert.match(res.body.message, /^A new wish/);
  res = await off.local('POST', '/api/aspirations/preview', { body: { text: 'I want to add a typing habit' } });
  assert.equal(res.body.match.title, 'Add a typing habit');
  assert.equal((await off.local('POST', '/api/aspirations', { body: { text: '' } })).status, 400);
});

test('attempts, undo, revise, graduate, drop and delete each answer with the list as it now stands', async () => {
  fresh();
  const asp = prehabit();
  let res = await off.local('POST', `/api/aspirations/${asp.id}/attempts`, { body: { outcome: 'done', place: 'home' } });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.attempt.place, res.body.attempt.by, res.body.attempt.via, res.body.aspiration.attempts.length, res.body.list.aspirations[0].today.outcome], ['home', 'me', undefined, 1, 'done'], 'made on the Mac itself, so it names no device');
  res = await off.local('POST', `/api/aspirations/${asp.id}/undo`, { body: { date: 'today' } });
  assert.equal(res.body.list.aspirations[0].today.outcome, null);
  res = await off.local('POST', `/api/aspirations/${asp.id}/attempts`, { body: { outcome: 'sometimes' } });
  assert.equal(res.status, 400);

  res = await off.local('POST', `/api/aspirations/${asp.id}/revise`, { body: { plan: { length: 7 }, why: 'shorter' } });
  assert.deepEqual([res.body.aspiration.rounds.length, res.body.list.aspirations[0].round.plan.length], [2, 7]);

  res = await off.local('POST', `/api/aspirations/${asp.id}/graduate`, { body: {} });
  assert.deepEqual([res.status, res.body.code], [400, 'bar_not_met']);
  assert.ok(res.body.check.requirements.some((r) => r.id === 'complete' && !r.met), 'with the checklist, to say what isn\'t met');
  res = await off.local('POST', `/api/aspirations/${asp.id}/graduate`, { body: { force: true, habit: { name: 'Typing' } } });
  assert.deepEqual([res.status, res.body.habit.name, res.body.aspiration.stage], [200, 'Typing', 'habit']);
  assert.equal(habits.listHabits().habits[0].name, 'Typing');

  const wish = aspirations.express('learn the cello', 'me').aspiration;
  res = await off.local('POST', `/api/aspirations/${wish.id}/promote`, { body: { plan: { schedule: { kind: 'weekly', target: 3 }, weeks: 2 } } });
  assert.deepEqual([res.body.aspiration.stage, res.body.aspiration.planLine], ['prehabit', '3 times a week for 2 weeks']);
  res = await off.local('POST', `/api/aspirations/${wish.id}/drop`, { body: { why: 'no time' } });
  assert.equal(res.body.aspiration.stage, 'dropped');
  res = await off.local('PATCH', `/api/aspirations/${wish.id}`, { body: { note: 'one day', rev: 1 } });
  assert.deepEqual([res.status, res.body.code], [409, 'conflict']);
  res = await off.local('PATCH', `/api/aspirations/${wish.id}`, { body: { note: 'one day' } });
  assert.equal(res.body.note, 'one day');
  res = await off.local('DELETE', `/api/aspirations/${wish.id}?rev=${res.body.rev}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.aspirations.some((a) => a.id === wish.id), false);
  assert.equal((await off.local('GET', `/api/aspirations/${wish.id}`)).status, 404);
  assert.equal((await off.local('POST', '/api/aspirations/99/attempts', { body: { outcome: 'done' } })).status, 404);
  assert.equal((await off.local('GET', '/api/aspirations/everything')).status, 404);
});

test('the Tuning screen and the questions', async () => {
  fresh();
  prehabit();
  let view = (await off.local('POST', '/api/aspirations/tuning/settings', { body: { key: 'round.length', value: 21, reason: 'too short' } })).body;
  const length = view.settings.find((x) => x.key === 'round.length');
  assert.deepEqual([length.value, length.history.at(-1).source, length.history.at(-1).reason], [21, 'owner', 'too short']);
  view = (await off.local('POST', '/api/aspirations/tuning/undo', { body: { change: length.history.at(-1).id } })).body;
  assert.equal(view.settings.find((x) => x.key === 'round.length').value, 14);
  assert.equal((await off.local('POST', '/api/aspirations/tuning/settings', { body: { key: 'round.length', value: 0 } })).status, 400);
  view = (await off.local('POST', '/api/aspirations/tuning/settings', { body: { key: 'questions.paused', value: true } })).body;
  assert.equal(view.questions.paused, true, '"Pause all questions"');
  assert.equal((await off.local('GET', '/api/aspirations/feedback')).body.due.length, 0);
  view = (await off.local('POST', '/api/aspirations/tuning/reset', { body: {} })).body;
  assert.equal(view.questions.paused, false);

  const [q] = (await off.local('GET', '/api/aspirations/feedback')).body.due;
  let res = await off.local('POST', '/api/aspirations/feedback', { body: { question: q.id, choice: 'notnow' } });
  assert.deepEqual([res.status, res.body.questions.due.length], [200, 0], 'Esc: not now, and not again today');
  res = await off.local('POST', '/api/aspirations/feedback', { body: { question: q.id, choice: 'stop' } });
  assert.equal(res.status, 200);
  view = (await off.local('POST', '/api/aspirations/feedback/asks', { body: { ask: 'promote', asking: true } })).body;
  assert.equal(view.questions.kinds.find((k) => k.ask === 'promote').stopped, false, 'undone from the settings screen');
  res = await off.local('POST', '/api/aspirations/feedback', { body: { question: 'promote:99:1', choice: 'right' } });
  assert.deepEqual([res.status, res.body.code], [400, 'not_open']);
});

test('with remote access on: the app and a signed-in browser may, anyone else may not', async () => {
  fresh();
  const asp = prehabit();
  assert.equal((await on.tailnet('GET', '/api/aspirations')).status, 401);
  assert.equal((await on.local('GET', '/api/aspirations')).status, 401, 'nor on the Mac without the app\'s own cookie');
  assert.equal((await on.local('GET', '/api/aspirations', { headers: { cookie: on.appCookie() } })).status, 200);
  const cookie = await on.signIn();
  const res = await on.tailnet('POST', `/api/aspirations/${asp.id}/attempts`, { body: { outcome: 'done' }, headers: { cookie } });
  assert.deepEqual([res.status, res.body.attempt.via], [200, 'Test iPhone'], 'a browser on the phone says where it came from');
  const crossSite = await on.tailnet('POST', '/api/aspirations', { body: { text: 'x' }, headers: { cookie, origin: 'https://evil.example' } });
  assert.deepEqual([crossSite.status, crossSite.body.code], [403, 'forbidden_origin']);
});

test('a change made here is announced to every open page under "aspirations"', async () => {
  fresh();
  await new Promise((r) => setTimeout(r, 200));
  const stream = await off.stream(off.local, '/api/events');
  assert.ok(await stream.sawEvent('hello'));
  await off.local('POST', '/api/aspirations', { body: { text: 'learn the cello' } });
  assert.ok(await stream.sawEvent('aspirations', 3000));
  assert.equal(stream.events.includes('change'), false, 'and the task list is not reloaded for it');
  stream.close();
});
