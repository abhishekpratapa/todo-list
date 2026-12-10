// Aspirations over /api/v1: the routes, who may use them, what they answer, and
// the live update. The rules themselves (matching, promotion, rounds, rates,
// graduating) are tested with a pinned clock in aspirations.test.js and
// trials.test.js, and the settings and questions in tuning.test.js and
// feedback.test.js; here the clock is the real one, so earlier days are reached
// with `at`, as a phone that was offline would send them.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after, before } from 'node:test';
import { boot, forget, store } from './support/helpers.js';

const aspirations = await import('../src/aspirations.js');
const habits = await import('../src/habits.js');
const { API_REVISION } = await import('../src/api-v1.js');

const ZONE = 'America/Chicago';
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

let s;
// The phone: over the tailnet, with the access token, naming itself.
const phone = (method, p, { headers = {}, ...rest } = {}) => s.tailnet(method, `/api/v1${p}`, { ...rest, headers: { ...s.bearer(), 'x-todos-client': 'iPhone', ...headers } });
// The `todos` command on this Mac: the local socket, with no token.
const cli = (method, p, options) => s.sock(method, `/api/v1${p}`, options);
const fresh = () => {
  forget(aspirations.ASPIRATIONS_FILE, habits.HABITS_FILE);
};
const say = (text, extra = {}) => phone('POST', '/aspirations', { body: { text, zone: ZONE, ...extra } });
// A wish said on three different days, so it is a pre-habit with round 1 starting today.
async function prehabit(text = 'I’d like to type faster') {
  await say(text, { at: ago(2) });
  await say(text, { at: ago(1) });
  const res = await say(text);
  assert.equal(res.body.promoted, true, res.body.message);
  return res.body.aspiration;
}

before(async () => {
  s = await boot({ socket: true });
});
after(() => s.close());

test('revision 9 or later, and older clients are still welcome', async () => {
  assert.ok(API_REVISION >= 9, 'aspirations came in revision 9');
  assert.equal((await phone('GET', '/meta')).body.api.revision, API_REVISION);
  const { cli, ios } = (await phone('GET', '/info')).body.minClientVersions;
  assert.deepEqual({ cli, ios }, { cli: '0.1.0', ios: '1.0' }, 'aspirations ask nothing new of the clients already out there');
});

test('saying a wish: new, matched, counted once a day, and kept out of the list', async () => {
  fresh();
  const first = await say('I’d like to type faster', { at: ago(1) });
  assert.equal(first.status, 201);
  assert.equal(first.headers.location, `/api/v1/aspirations/${first.body.aspiration.id}`);
  assert.equal(first.headers.etag, '"1"');
  assert.deepEqual([first.body.created, first.body.matched, first.body.days, first.body.aspiration.stage], [true, false, 1, 'wish']);
  assert.match(first.body.message, /^A new wish: “Type faster”\. Said once; 2 more days and it becomes a pre-habit\.$/);

  // Said again in other words, on another day: the same wish, counted.
  const again = await say('I want to start typing faster');
  assert.equal(again.status, 200);
  assert.deepEqual([again.body.matched, again.body.created, again.body.days, again.body.aspiration.id], [true, false, 2, first.body.aspiration.id]);
  assert.deepEqual(again.body.aspiration.phrasings, ['I’d like to type faster', 'I want to start typing faster']);
  // And once more the same day: still two days.
  assert.equal((await say('type faster')).body.days, 2);
  // A near miss is a wish of its own.
  assert.equal((await say('type up notes')).body.created, true);
  // The bare line works too, as text/plain.
  const plain = await phone('POST', '/aspirations', { body: 'meditate in the morning', headers: { 'content-type': 'text/plain' } });
  assert.deepEqual([plain.status, plain.body.aspiration.title], [201, 'Meditate in the morning']);

  // Nothing shows a wish unless asked for; the count is always there.
  const list = (await phone('GET', '/aspirations')).body;
  assert.deepEqual(Object.keys(list).sort(), ['aspirations', 'faded', 'version', 'wishes', 'zone']);
  assert.deepEqual([list.aspirations.length, list.wishes, list.zone], [0, 3, ZONE]);
  const wishes = (await phone('GET', '/aspirations?stage=wish')).body.aspirations;
  assert.deepEqual(wishes.map((w) => [w.title, w.said.days]), [['Type faster', 2], ['Meditate in the morning', 1], ['Type up notes', 1]], 'most said first, then most recently said');
  assert.equal((await phone('GET', '/aspirations?stage=someday')).status, 400);
  assert.equal((await phone('GET', '/aspirations?faded=maybe')).status, 400);

  // What saying it would do, without saying it.
  const preview = (await phone('POST', '/aspirations/preview', { body: { text: 'type faster' } })).body;
  assert.deepEqual([preview.match.title, preview.days, preview.saidToday, preview.promotes], ['Type faster', 2, true, false]);
  assert.equal((await phone('GET', '/aspirations?stage=wish')).body.aspirations.length, 3, 'a preview writes nothing');

  // Refusals.
  assert.equal((await say('')).body.error.code, 'invalid');
  assert.equal((await phone('POST', '/aspirations', { body: { text: 'x', habit: true } })).body.error.code, 'unknown_field');
  assert.equal((await phone('POST', '/aspirations', { body: { text: 'type faster', id: 99 } })).status, 404);
});

test('a third day makes it a pre-habit, with its round under way', async () => {
  fresh();
  const asp = await prehabit();
  assert.equal(asp.stage, 'prehabit');
  assert.deepEqual([asp.round.n, asp.round.day, asp.round.plan.length, asp.planLine], [1, 1, 14, 'every day for 14 days']);
  assert.deepEqual([asp.today.asked, asp.today.outcome], [true, null]);
  const list = (await phone('GET', '/aspirations')).body;
  assert.deepEqual([list.aspirations.map((a) => a.id), list.wishes], [[asp.id], 0], 'pre-habits are listed; there are no wishes left');
  // Said again, it is just noted.
  const noted = (await say('type faster')).body;
  assert.deepEqual([noted.promoted, noted.aspiration.stage], [false, 'prehabit']);
  assert.match(noted.message, /is already a pre-habit \(Round 1 · day 1 of 14\)\. Noted\.$/);
});

test('attempts: logged, repeated with a key, taken back, and refused outside the round', async () => {
  fresh();
  const { id } = await prehabit();
  const done = await phone('POST', `/aspirations/${id}/attempts`, {
    body: { outcome: 'done', place: 'Stanford', conditions: { 'slept well': true }, tags: ['coffee'], note: 'ten minutes' },
    headers: { 'idempotency-key': 'attempt-typing-0001' },
  });
  assert.equal(done.status, 201);
  assert.equal(done.headers.etag, `"${done.body.aspiration.rev}"`, 'an attempt does not move the revision, and says what it is');
  const { attempt } = done.body;
  assert.deepEqual([attempt.outcome, attempt.place, attempt.conditions, attempt.tags, attempt.via, attempt.round], ['done', 'Stanford', { 'slept well': true }, ['coffee'], 'iPhone', 1]);
  assert.deepEqual([done.body.aspiration.today.outcome, done.body.aspiration.round.done], ['done', 1]);

  const repeat = await phone('POST', `/aspirations/${id}/attempts`, { body: { outcome: 'done' }, headers: { 'idempotency-key': 'attempt-typing-0001' } });
  assert.deepEqual([repeat.status, repeat.body.attempt.id], [200, attempt.id], 'the same key is the same attempt');

  // The latest outcome for a day is the one that counts.
  const missed = (await cli('POST', `/aspirations/${id}/attempts`, { body: { outcome: 'missed', tags: ['tired'] } })).body;
  assert.deepEqual([missed.aspiration.today.outcome, missed.aspiration.round.done, missed.aspiration.round.missed], ['missed', 0, 1]);

  // Taking back the missed one leaves the done one standing.
  const undone = await phone('POST', `/aspirations/${id}/undo`, { body: { attempts: [missed.attempt.id] } });
  assert.deepEqual([undone.status, undone.body.undone, undone.body.aspiration.today.outcome], [200, [missed.attempt.id], 'done']);
  assert.deepEqual((await phone('POST', `/aspirations/${id}/undo`, { body: { attempts: [missed.attempt.id] } })).body.undone, [], 'twice is nothing more');

  // In full: every attempt, the undone one marked.
  const full = await phone('GET', `/aspirations/${id}`);
  assert.equal(full.headers.etag, `"${full.body.aspiration.rev}"`);
  assert.deepEqual(full.body.aspiration.attempts.map((a) => [a.outcome, a.undone]), [['done', false], ['missed', true]]);
  assert.equal(full.body.aspiration.rounds.length, 1);
  assert.ok(Array.isArray(full.body.aspiration.rounds[0].conditions) && full.body.aspiration.rounds[0].places.top.name === 'Stanford');

  // Before the round started, and not an outcome.
  const early = await phone('POST', `/aspirations/${id}/attempts`, { body: { outcome: 'done', date: 'yesterday' } });
  assert.deepEqual([early.status, early.body.error.code], [400, 'outside_round']);
  assert.equal((await phone('POST', `/aspirations/${id}/attempts`, { body: { outcome: 'maybe' } })).status, 400);
  assert.equal((await phone('POST', `/aspirations/${id}/attempts`, { body: { outcome: 'done', mood: 'good' } })).body.error.code, 'unknown_field');
  // A wish has no round.
  const wish = (await say('learn the cello')).body.aspiration;
  assert.equal((await phone('POST', `/aspirations/${wish.id}/attempts`, { body: { outcome: 'done' } })).body.error.code, 'not_prehabit');
});

test('editing needs the revision; changes of stage may name one', async () => {
  fresh();
  const asp = await prehabit();
  const blind = await phone('PATCH', `/aspirations/${asp.id}`, { body: { note: 'ten minutes a day' } });
  assert.deepEqual([blind.status, blind.body.error.code], [428, 'precondition_required']);
  assert.match(blind.body.error.message, /aspiration's rev/);
  const edited = await phone('PATCH', `/aspirations/${asp.id}`, { body: { note: 'ten minutes a day', bar: { minRate: 0.7 } }, headers: { 'if-match': `"${asp.rev}"` } });
  assert.deepEqual([edited.status, edited.body.aspiration.note, edited.body.aspiration.round.plan.bar.minRate, edited.body.aspiration.rev], [200, 'ten minutes a day', 0.7, asp.rev + 1]);
  const stale = await phone('PATCH', `/aspirations/${asp.id}`, { body: { title: 'Typing' }, headers: { 'if-match': `"${asp.rev}"` } });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.current.note], [409, 'conflict', 'ten minutes a day']);
  assert.equal((await phone('PATCH', `/aspirations/${asp.id}`, { body: { title: 'Typing', rev: asp.rev + 1 } })).body.aspiration.title, 'Typing', 'the revision can ride in the body');
  assert.equal((await phone('PATCH', `/aspirations/${asp.id}`, { body: { stage: 'habit', rev: asp.rev + 2 } })).body.error.code, 'unknown_field');

  // Revising, with a stale revision and then without one.
  const plan = { schedule: { kind: 'weekly', target: 4 }, weeks: 3, time: '08:45', place: 'Stanford', minimum: '2 minutes of typing' };
  assert.equal((await phone('POST', `/aspirations/${asp.id}/revise`, { body: { plan, rev: 1 } })).status, 409);
  const revised = (await phone('POST', `/aspirations/${asp.id}/revise`, { body: { plan, why: 'every day was too much' } })).body.aspiration;
  assert.deepEqual([revised.round.n, revised.planLine, revised.round.plan.minimum], [2, '4 times a week for 3 weeks', '2 minutes of typing']);
  const full = (await phone('GET', `/aspirations/${asp.id}`)).body.aspiration;
  assert.deepEqual(full.rounds.map((r) => [r.n, r.outcome]), [[1, 'revised'], [2, null]], 'the round before is kept');
  assert.equal((await phone('POST', `/aspirations/${asp.id}/revise`, { body: { plan: { length: 2 } } })).status, 400);
  assert.equal((await phone('POST', `/aspirations/${asp.id}/promote`)).body.error.code, 'already');

  // Dropping keeps it; promoting by hand brings it back at once.
  const dropped = (await phone('POST', `/aspirations/${asp.id}/drop`, { body: { why: 'not now' } })).body.aspiration;
  assert.equal(dropped.stage, 'dropped');
  assert.deepEqual((await phone('GET', '/aspirations?stage=dropped')).body.aspirations.map((a) => a.id), [asp.id]);
  const back = await phone('POST', `/aspirations/${asp.id}/promote`, { body: { plan: { length: 7 } } });
  assert.deepEqual([back.status, back.body.aspiration.stage, back.body.aspiration.round.n, back.body.aspiration.round.plan.length], [200, 'prehabit', 3, 7]);

  // Deleting needs the revision too.
  assert.equal((await phone('DELETE', `/aspirations/${asp.id}`)).status, 428);
  assert.equal((await phone('DELETE', `/aspirations/${asp.id}?rev=1`)).status, 409);
  assert.equal((await phone('DELETE', `/aspirations/${asp.id}`, { headers: { 'if-match': `"${back.body.aspiration.rev}"` } })).status, 204);
  assert.equal((await phone('GET', `/aspirations/${asp.id}`)).status, 404);
});

test('graduating: refused with the checklist until the bar is met, then a real habit', async () => {
  fresh();
  const asp = await prehabit();
  await phone('POST', `/aspirations/${asp.id}/attempts`, { body: { outcome: 'done' } });
  const habitsBefore = fs.existsSync(habits.HABITS_FILE) ? fs.readFileSync(habits.HABITS_FILE, 'utf8') : null;

  const refused = await phone('POST', `/aspirations/${asp.id}/graduate`);
  assert.deepEqual([refused.status, refused.body.error.code], [400, 'bar_not_met']);
  const { requirements } = refused.body.error.check;
  assert.deepEqual(requirements.map((r) => [r.id, r.met]), [['complete', false], ['rate', true], ['attempts', false]], 'the same checklist every client shows');
  assert.match(refused.body.error.message, /hasn’t met its bar yet: The round is complete: day 1 of 14\./);
  assert.equal(fs.existsSync(habits.HABITS_FILE) ? fs.readFileSync(habits.HABITS_FILE, 'utf8') : null, habitsBefore, 'nothing was made');
  assert.equal((await phone('POST', `/aspirations/${asp.id}/graduate`, { body: { force: 'yes' } })).status, 400);

  // Anyway, as the owner said after seeing what isn't met.
  const made = await phone('POST', `/aspirations/${asp.id}/graduate`, { body: { force: true, habit: { name: 'Typing', icon: '⌨️' } }, headers: { 'idempotency-key': 'graduate-typing-01' } });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.aspiration.stage, made.body.aspiration.habitId, made.body.habit.name, made.body.habit.icon], ['habit', made.body.habit.id, 'Typing', '⌨️']);
  const habit = (await phone('GET', `/habits/${made.body.habit.id}`)).body.habit;
  // Its slot is the time the one success was logged at, named by part of day.
  assert.deepEqual([habit.name, habit.schedule.kind, habit.schedule.slots.length], ['Typing', 'daily', 1]);
  assert.match(habit.schedule.slots[0].name, /^(Morning|Afternoon|Evening|Night)$/);
  const again = await phone('POST', `/aspirations/${asp.id}/graduate`, { body: { force: true }, headers: { 'idempotency-key': 'graduate-typing-01' } });
  assert.equal(again.body.habit.id, made.body.habit.id, 'a retry makes no second habit');
  assert.equal((await phone('GET', '/habits')).body.habits.length, 1);
  assert.equal((await phone('POST', `/aspirations/${asp.id}/graduate`, { body: { force: true } })).body.error.code, 'not_prehabit');
  assert.deepEqual((await phone('GET', '/aspirations')).body.aspirations.map((a) => [a.stage, a.habitId]), [['habit', habit.id]]);
});

test('settings: read, changed with a reason, credited, reset and taken back', async () => {
  fresh();
  const view = (await phone('GET', '/aspirations/tuning')).body;
  for (const key of ['settings', 'proposals', 'questions', 'feedback', 'notices', 'history', 'survival', 'today']) assert.ok(key in view, key);
  const length = view.settings.find((x) => x.key === 'round.length');
  assert.deepEqual([length.value, length.default, length.isDefault, typeof length.what], [14, 14, true, 'string']);

  const set = await phone('POST', '/aspirations/tuning/settings', { body: { key: 'round.length', value: 21, reason: 'two weeks felt short' } });
  assert.equal(set.status, 200);
  assert.deepEqual([set.body.change.from, set.body.change.to, set.body.change.source, set.body.change.via, set.body.change.reason], [14, 21, 'owner', 'iPhone', 'two weeks felt short']);
  assert.equal(set.body.tuning.settings.find((x) => x.key === 'round.length').value, 21);
  // A new pre-habit starts with it.
  assert.equal((await prehabit('read before bed')).round.plan.length, 21);

  // From a Claude session on another Mac, it is Claude's change.
  const claude = await phone('POST', '/aspirations/tuning/settings', { body: { key: 'promote.days', value: 4 }, headers: { 'x-todos-claude-session': 'Claude Code · my-repo' } });
  assert.deepEqual([claude.body.change.source, claude.body.change.by], ['claude', 'Claude Code · my-repo']);

  // Out of bounds, unknown, or the same value.
  assert.equal((await phone('POST', '/aspirations/tuning/settings', { body: { key: 'round.length', value: 1000 } })).status, 400);
  assert.equal((await phone('POST', '/aspirations/tuning/settings', { body: { key: 'no.such', value: 1 } })).status, 400);
  assert.equal((await phone('POST', '/aspirations/tuning/settings', { body: { key: 'round.length', value: 21 } })).body.change, null);

  const undone = (await phone('POST', '/aspirations/tuning/undo', { body: { change: claude.body.change.id } })).body;
  assert.deepEqual([undone.change.key, undone.change.to, undone.change.undoes], ['promote.days', 3, claude.body.change.id]);
  const reset = (await phone('POST', '/aspirations/tuning/reset', { body: { key: 'round.length' } })).body;
  assert.deepEqual(reset.changes.map((c) => [c.key, c.to]), [['round.length', 14]]);
  await phone('POST', '/aspirations/tuning/settings', { body: { key: 'questions.perDay', value: 2 } });
  const all = (await phone('POST', '/aspirations/tuning/reset')).body;
  assert.deepEqual(all.changes.map((c) => c.key), ['questions.perDay']);
  assert.ok(all.tuning.settings.every((x) => x.isDefault));
  assert.equal((await phone('POST', '/aspirations/tuning/proposals', { body: { proposal: 'round.length:up', decision: 'accept' } })).status, 404, 'no evidence, no proposal');
  assert.equal((await phone('POST', '/aspirations/tuning/proposals', { body: { proposal: 'round.length:up', decision: 'maybe' } })).status, 400);
});

test('questions: asked at their moment, answered, put off, and stopped', async () => {
  fresh();
  const asp = await prehabit();
  const due = (await phone('GET', '/aspirations/feedback')).body;
  assert.deepEqual([due.due.length, due.perDay, due.paused], [1, 1, false]);
  const [q] = due.due;
  assert.deepEqual([q.ask, q.aspiration, q.choices.map((c) => c.id)], ['promote', asp.id, ['soon', 'right', 'late']]);
  assert.equal(q.text, 'Right time to start testing “Type faster”?');

  assert.equal((await phone('POST', '/aspirations/feedback', { body: { question: q.id, choice: 'perhaps' } })).body.error.code, 'bad_choice');
  const answered = await phone('POST', '/aspirations/feedback', { body: { question: q.id, choice: 'right' } });
  assert.equal(answered.status, 200);
  assert.deepEqual([answered.body.answer.ask, answered.body.answer.choice, answered.body.answer.values.setting], ['promote', 'right', 3]);
  assert.equal((await phone('POST', '/aspirations/feedback', { body: { question: q.id, choice: 'right' } })).body.error.code, 'answered');
  assert.equal((await phone('GET', '/aspirations/feedback')).body.due.length, 0, 'one a day');

  // Another day's allowance, another moment: "Not now" puts it off; "Stop asking this" stops the kind.
  fresh();
  await phone('POST', '/aspirations/tuning/settings', { body: { key: 'questions.perDay', value: 3 } });
  await prehabit();
  const next = (await phone('GET', '/aspirations/feedback')).body.due[0];
  const later = (await phone('POST', '/aspirations/feedback', { body: { question: next.id, choice: 'notnow' } })).body;
  assert.equal(later.dismissed.question, next.id);
  assert.equal((await phone('GET', '/aspirations/feedback')).body.due.length, 0, 'not again today');
  const stopped = (await phone('POST', '/aspirations/feedback', { body: { question: next.id, choice: 'stop' } })).body;
  assert.deepEqual(stopped.stopped, ['promote']);
  assert.deepEqual((await phone('GET', '/aspirations/tuning')).body.questions.kinds.find((k) => k.ask === 'promote').stopped, true);
  const resumed = (await phone('POST', '/aspirations/feedback/asks', { body: { ask: 'promote', asking: true } })).body;
  assert.deepEqual(resumed.stopped, []);
  assert.equal((await phone('POST', '/aspirations/feedback/asks', { body: { ask: 'everything', asking: false } })).body.error.code, 'bad_question');
});

test('the same rules of admission as the rest of the API', async () => {
  fresh();
  await say('type faster');
  assert.equal((await s.tailnet('GET', '/api/v1/aspirations')).status, 401);
  assert.equal((await s.tailnet('POST', '/api/v1/aspirations', { headers: { cookie: await s.signIn(), origin: 'https://elsewhere.example' }, body: { text: 'x' } })).status, 403);
  const cookie = await s.signIn();
  assert.equal((await s.tailnet('POST', '/api/v1/aspirations', { headers: { cookie }, body: { text: 'type faster' } })).status, 200);
  assert.equal((await phone('PUT', '/aspirations/1')).status, 405);
  assert.equal((await phone('GET', '/aspirations/typing')).status, 404);
  assert.equal((await phone('POST', '/aspirations', { body: '{ not json', headers: { 'content-type': 'application/json' } })).body.error.code, 'invalid_json');

  // With remote access off the port has no API at all, and the socket still has all of it.
  s.remote.setEnabled(false);
  assert.equal((await s.local('GET', '/api/v1/aspirations?stage=wish', { headers: s.bearer() })).status, 404);
  const viaSocket = await cli('GET', '/aspirations?stage=wish');
  assert.deepEqual([viaSocket.status, viaSocket.body.aspirations.length], [200, 1]);
  const said = await cli('POST', '/aspirations', { body: { text: 'type faster' }, headers: { 'x-todos-client': 'todos 0.3.0' } });
  assert.equal(said.status, 200);
  s.remote.setEnabled(true);
});

test('aspirations are announced on the live updates under their own name', async () => {
  fresh();
  await say('type faster');
  await new Promise((r) => setTimeout(r, 200)); // let the changes so far be announced before anyone is listening
  const live = await s.stream(s.tailnet, '/api/v1/events', s.bearer());
  const local = await s.stream(s.sock, '/api/v1/events');
  assert.equal(await live.sawEvent('hello'), true);
  assert.equal(await local.sawEvent('hello'), true);
  const listVersion = store.load().version;

  await say('learn the cello');
  assert.equal(await live.sawEvent('aspirations', 5000), true);
  assert.equal(await local.sawEvent('aspirations', 5000), true);
  const announced = live.messages.find((m) => m.event === 'aspirations');
  assert.deepEqual(announced.data, { version: listVersion, aspirations: (await phone('GET', '/aspirations')).body.version }, 'the list\'s version unchanged, and the aspirations\' own');
  assert.equal(live.events.includes('change'), false, 'a client that knows nothing of aspirations is not told to reload the list');
  assert.equal(live.events.includes('habits'), false);

  // Reading, and a preview, announce nothing.
  const count = live.events.length;
  await phone('GET', '/aspirations?stage=wish');
  await phone('POST', '/aspirations/preview', { body: { text: 'type faster' } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(live.events.length, count);
  live.close();
  local.close();
});
