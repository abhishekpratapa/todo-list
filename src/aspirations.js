// Aspirations: the road from "I'd like to type faster" to a habit that sticks.
//
// A wish is written down and kept, and nothing shows it day to day. Said on
// enough different days, it becomes a pre-habit: an experiment run in rounds
// ("every day for 14 days"), each attempt logged as done or missed with when,
// where and what else was going on. A round that meets its bar can graduate into
// a real habit, made with createHabit; one that doesn't is revised and tried
// again, and the rounds before are kept.
//
// Every change is an event in the history (history.js), and `aspirations.json`
// is written from it in the shape it has always had, as habits.json is. Graduating
// makes a habit in the same change.
//
// The list holds each aspiration (its title, stage, plan and rounds) and one
// append-only list of events: each time it was said, each attempt, each undo,
// and each change of stage. Nothing about how a round is going is stored:
// trials.js works it out from the events each time someone asks.

import { ConflictError, NotFoundError, TodoError } from './errors.js';
import { ASPIRATIONS_FILE } from './paths.js';
import { SYSTEM_ZONE, nowMs } from './clock.js';
import { Unchanged, current as applying, defineKind, folding, ref, stateOf } from './kinds.js';
import { commit, edit, part } from './history.js';
import { watchFile } from './store.js';
import { cleanDays, cleanTime, getHabit, habitFields, makeHabit } from './habits.js';
import { addDays, habitDay, isZone } from './streaks.js';
import {
  ANCHORS, OUTCOMES, RULES, STAGES,
  analyzeRound, asks, bestMatch, indexAttempts, planLine, roundEnd, roundLine, saidDays, similarity, titleOf, wordsOf,
} from './trials.js';
import { DEFAULTS, barFrom, planFrom, roundSnapshot, settingsOf } from './tuning.js';

export { ASPIRATIONS_FILE, Unchanged };
// Where this Mac is, or where the device was that made the change being folded.
const fallbackZone = () => applying()?.zone ?? SYSTEM_ZONE;
const KEYS_KEPT = 20;
const MAX_PHRASINGS = 20;
const MAX_CONDITIONS = 12;
const MAX_TAGS = 10;
export { RULES, STAGES };

// A refusal with a code a client can act on: "bar_not_met", "outside_round", ...
export class AspirationError extends TodoError {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// A change named the revision it was based on, and the aspiration has changed since.
export class AspirationConflictError extends ConflictError {
  constructor(aspiration) {
    super(aspiration);
    this.message = `"${aspiration.title}" has changed since you loaded it (it is now at revision ${aspiration.rev})`;
  }
}

// ---------- the list ----------

const iso = (ms) => new Date(ms).toISOString();

// The aspirations as aspirations.json has them. A copy: the caller may change it freely.
export function loadAspirations() {
  return structuredClone(part('aspirations'));
}

// Changes the aspirations the way an older copy of the app did, as store.mutate
// does for todos: fn(db) edits the file's contents, and what changed is taken in.
export function mutateAspirations(fn) {
  return edit('aspirations', fn);
}

// The list's version and when it last changed, or null when it can't be read right now.
export function aspirationsState() {
  try {
    const { version, updatedAt } = part('aspirations');
    return { version, updatedAt };
  } catch {
    return null;
  }
}

export const aspirationsVersion = () => aspirationsState()?.version ?? null;

// Calls onChange() (debounced) whenever the aspirations file is replaced. Returns an unsubscribe function.
export const watchAspirations = (onChange) => watchFile(ASPIRATIONS_FILE, onChange);

// ---------- validation ----------

const cleanText = (v) => (v === null || v === undefined ? '' : String(v)).trim().replace(/\s+/g, ' ');
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const listOf = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

function onlyKeys(what, object, allowed) {
  const unknown = Object.keys(object).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new TodoError(`Unknown ${what} field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`);
}

function wholeNumber(field, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new TodoError(`"${field}" must be a whole number from ${min} to ${max}.`);
  return value;
}

function fraction(field, value) {
  if (typeof value !== 'number' || !(value > 0) || value > 1) throw new TodoError(`"${field}" must be a number above 0 and at most 1, for example 0.8.`);
  return Math.round(value * 1e4) / 1e4;
}

// How often a plan asks: "daily", { kind: "days", days }, or { kind: "weekly", target }.
function cleanSchedule(input) {
  const raw = typeof input === 'string' ? { kind: input } : input;
  if (!isObject(raw)) throw new TodoError('"schedule" must be "daily", { "kind": "days", "days": ["mon", "wed"] } or { "kind": "weekly", "target": 4 }.');
  const kind = cleanText(raw.kind).toLowerCase();
  if (kind === 'daily') {
    onlyKeys('schedule', raw, ['kind']);
    return { kind };
  }
  if (kind === 'days') {
    onlyKeys('schedule', raw, ['kind', 'days']);
    return { kind, days: cleanDays(raw.days) };
  }
  if (kind === 'weekly') {
    onlyKeys('schedule', raw, ['kind', 'target']);
    return { kind, target: wholeNumber('target', raw.target, 1, 7) };
  }
  throw new TodoError(`Invalid schedule kind "${raw.kind}". Expected one of: daily, days, weekly`);
}

const BAR_FIELDS = ['minRate', 'minAttempts', 'anchor', 'anchorShare', 'windowMinutes', 'maxWindows'];

function cleanBar(input, base) {
  if (!isObject(input)) throw new TodoError('"bar" must be an object, for example { "minRate": 0.8, "anchor": "time" }.');
  onlyKeys('bar', input, BAR_FIELDS);
  const bar = { ...base };
  if ('minRate' in input) bar.minRate = fraction('minRate', input.minRate);
  if ('minAttempts' in input) bar.minAttempts = wholeNumber('minAttempts', input.minAttempts, 0, 120);
  if ('anchor' in input) {
    const a = cleanText(input.anchor).toLowerCase();
    if (!ANCHORS.includes(a)) throw new TodoError(`Invalid anchor "${input.anchor}". Expected one of: ${ANCHORS.join(', ')}`);
    bar.anchor = a;
  }
  if ('anchorShare' in input) bar.anchorShare = fraction('anchorShare', input.anchorShare);
  if ('windowMinutes' in input) bar.windowMinutes = wholeNumber('windowMinutes', input.windowMinutes, 5, 180);
  if ('maxWindows' in input) bar.maxWindows = wholeNumber('maxWindows', input.maxWindows, 1, 6);
  return bar;
}

const cleanName = (field, value, max) => {
  const name = cleanText(value).toLowerCase().replace(/^#/, '');
  if (!name) throw new TodoError(`A ${field} needs a name.`);
  if (name.length > max) throw new TodoError(`A ${field} can be at most ${max} characters: "${name}".`);
  return name;
};

function cleanConditionNames(value) {
  if (!Array.isArray(value)) throw new TodoError('"conditions" must be a list of names, for example ["slept well", "after coffee"].');
  const names = [...new Set(value.map((v) => cleanName('condition', v, 40)))];
  if (names.length > MAX_CONDITIONS) throw new TodoError(`A plan can track at most ${MAX_CONDITIONS} conditions.`);
  return names;
}

const PLAN_FIELDS = ['schedule', 'length', 'weeks', 'time', 'place', 'conditions', 'cue', 'minimum', 'bar'];

// A plan, as `input` changes `base` (a whole plan): what it leaves out stays as it was.
//   schedule    "daily", { kind: "days", days }, { kind: "weekly", target }
//   length      how many days a round runs (or `weeks`); whole weeks for a weekly plan
//   time        the time it is meant to be done at, "07:30", or null
//   place       where it is meant to be done, or null
//   conditions  names of things to note on each attempt: ["slept well"]
//   cue         something that already happens, to do it after: "after coffee"
//               (noted on each attempt like a condition), or null
//   minimum     the smallest version that still counts: "2 minutes of typing"
//   bar         what graduating takes (see RULES.bar)
export function cleanPlan(input, base = defaultPlan()) {
  if (input === undefined || input === null) return base;
  if (!isObject(input)) throw new TodoError('A plan must be an object, for example { "schedule": "daily", "length": 14 }.');
  onlyKeys('plan', input, PLAN_FIELDS);
  const plan = { cue: null, minimum: null, ...base, bar: { ...base.bar } };
  if ('schedule' in input) plan.schedule = cleanSchedule(input.schedule);
  if ('weeks' in input && 'length' in input) throw new TodoError('Give "length" (days) or "weeks", not both.');
  if ('weeks' in input) plan.length = wholeNumber('weeks', input.weeks, 1, 17) * 7;
  if ('length' in input) plan.length = wholeNumber('length', input.length, 3, 120);
  if ('time' in input) plan.time = cleanTime('time', input.time);
  if ('place' in input) plan.place = cleanText(input.place).slice(0, 60) || null;
  if ('conditions' in input) plan.conditions = cleanConditionNames(input.conditions ?? []);
  if ('cue' in input) plan.cue = input.cue === null || cleanText(input.cue) === '' ? null : cleanName('cue', input.cue, 40);
  if ('minimum' in input) plan.minimum = cleanText(input.minimum).slice(0, 120) || null;
  if ('bar' in input) plan.bar = cleanBar(input.bar, plan.bar);
  // A cue is noted on each attempt as a condition, so it is tracked like one.
  if (plan.cue && !plan.conditions.includes(plan.cue)) {
    if (plan.conditions.length >= MAX_CONDITIONS) throw new TodoError(`A plan can track at most ${MAX_CONDITIONS} conditions, its cue included.`);
    plan.conditions = [...plan.conditions, plan.cue];
  }
  if (plan.bar.anchor === 'cue' && !plan.cue) throw new TodoError('A cue anchor needs a cue in the plan, for example "after coffee".');
  if (plan.schedule.kind === 'weekly' && plan.length % 7) {
    throw new TodoError(`A plan counted in weeks runs whole weeks: 7, 14, 21 days and so on, not ${plan.length}.`);
  }
  return plan;
}

// The plan a new pre-habit starts with, from the settings in force (the
// defaults when none are given).
export const defaultPlan = (settings = DEFAULTS) => planFrom(settings);

function findIn(db, id) {
  const n = ref('asp', Number(String(id).replace(/^#/, '')));
  const asp = db.aspirations.find((a) => a.id === n);
  if (!asp) throw new NotFoundError(`No aspiration with id #${id}`);
  return asp;
}

const eventsOf = (db, asp) => db.events.filter((e) => e.aspiration === asp.id);
const checkRev = (db, asp, ifRev) => {
  if (ifRev !== undefined && ifRev !== null && Number(ifRev) !== asp.rev) throw new AspirationConflictError(view(db, asp));
};

// ---------- where and when ----------

// The zone the user is in, as far as any device has said: the latest report
// here or in the habits file, else this Mac's. Habits and aspirations then agree
// on what day it is.
function currentZone(db) {
  let habitsZone = null;
  try {
    habitsZone = (stateOf(db)?.habits ?? part('habits')).zone;
  } catch {
    // An unreadable habits file says nothing about where the user is.
  }
  const latest = [db.zone, habitsZone].filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  return latest?.name ?? fallbackZone();
}

// When and where something happened: what the client says, or here and now.
// Something sent late by a phone that was offline is judged as of when it happened.
function moment(db, { at, zone }) {
  const now = nowMs();
  let when = now;
  if (at !== undefined && at !== null) {
    when = typeof at === 'string' ? Date.parse(at) : NaN;
    if (Number.isNaN(when)) throw new TodoError('"at" must be a timestamp, for example 2026-10-12T18:30:00Z.');
    if (when > now + 5 * 60_000) throw new TodoError('"at" is when it happened, so it cannot be in the future.');
  }
  const named = zone !== undefined && zone !== null;
  if (named && !isZone(zone)) throw new TodoError(`Unknown time zone "${zone}". Use a name like America/Chicago.`);
  return { when, zone: named ? zone : currentZone(db), named };
}

// A device said where it is. Later news wins. Kept in this file: the habits file
// is never written from here.
function noteZone(db, zone, when) {
  if (db.zone && Date.parse(db.zone.at) > when) return;
  db.zone = { name: zone, at: iso(when) };
}

const today = (db) => habitDay(nowMs(), currentZone(db), RULES.dayStart);
export const todayIn = today;

// Which day an attempt is for: the day it happened, or yesterday if asked, until today ends.
function countedDay(when, zone, asked) {
  const day = habitDay(when, zone, RULES.dayStart);
  if (asked === undefined || asked === null || asked === 'today' || asked === day) return { day, backfilled: false };
  const yesterday = addDays(day, -1);
  if (asked === 'yesterday' || asked === yesterday) return { day: yesterday, backfilled: true };
  if (typeof asked !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asked)) throw new TodoError('"date" must be a date (YYYY-MM-DD), "today" or "yesterday".');
  if (asked > day) throw new AspirationError('too_early', 'That day hasn’t come yet.');
  throw new AspirationError('too_late', 'You can log yesterday until the end of today, but no further back.');
}

// ---------- what clients are shown ----------

const currentRound = (asp) => (asp.stage === 'prehabit' ? asp.rounds[asp.rounds.length - 1] ?? null : null);
const roundEvents = (events, round) => events.filter((e) => (e.kind === 'attempt' && e.round === round.n) || e.kind === 'undo');
// A round's attempts and undos, for working it out elsewhere (feedback.js).
export const roundEventsIn = (db, asp, round) => roundEvents(eventsOf(db, asp), round);

function said(asp, events, day, settings) {
  const expressions = events.filter((e) => e.kind === 'express');
  const all = [...new Set(expressions.map((e) => e.day))].sort();
  return {
    days: saidDays(expressions, day, asp.since, settings['promote.window']).length,
    needed: settings['promote.days'],
    window: settings['promote.window'],
    times: expressions.length,
    dates: all,
    lastDay: all[all.length - 1] ?? null,
    last: expressions.length ? expressions[expressions.length - 1].at : null,
  };
}

// A wish not said again for `wish.fade` days fades from the list. One waiting
// its turn to be tested doesn't.
const fadedOn = (asp, lastDay, day, settings) => asp.stage === 'wish' && !asp.queued && settings['wish.fade'] > 0 && !!lastDay && lastDay < addDays(day, -settings['wish.fade']);

// Today or yesterday as a pre-habit's buttons see it.
function dayView(round, byDay, day) {
  const inside = day >= round.start && day <= round.end && !(round.stopped && day > round.stopped);
  const asked = inside && (round.plan.schedule.kind === 'weekly' || asks(round.plan, day));
  const attempt = byDay.get(day);
  return { day, asked, outcome: attempt?.outcome ?? null, ...(attempt ? { attempt: attempt.id } : {}) };
}

// When a pre-habit reminds, on the clock: its intended time less the settings'
// lead, or null without a time or with reminders off. The settings in force now,
// not the round's: reminders are not part of what a round is judged on.
function remindAt(plan, settings) {
  if (!plan.time || !settings['reminder.on']) return null;
  const m = (((Number(plan.time.slice(0, 2)) * 60 + Number(plan.time.slice(3, 5)) - settings['reminder.lead']) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const ROUND_SUMMARY = ['n', 'start', 'end', 'day', 'left', 'complete', 'outcome', 'asked', 'done', 'missed', 'unlogged', 'total', 'rate', 'met', 'canMeet', 'calendar'];
const summary = (a) => ({ ...Object.fromEntries(ROUND_SUMMARY.map((k) => [k, a[k]])), line: roundLine(a) });

// An aspiration as the API and the MCP tools show it. With `detail`, every round
// worked out in full, and the attempts behind them.
function view(db, asp, { detail = false } = {}) {
  if (folding()) return { id: asp.id, title: asp.title, stage: asp.stage };
  const events = eventsOf(db, asp);
  const day = today(db);
  const settings = settingsOf(db);
  const saidNow = said(asp, events, day, settings);
  const shown = {
    id: asp.id,
    title: asp.title,
    phrasings: asp.phrasings,
    stage: asp.stage,
    note: asp.note,
    plan: asp.plan,
    planLine: asp.plan ? planLine(asp.plan) : null,
    bar: asp.plan?.bar ?? barFrom(settings),
    habitId: asp.habitId,
    queued: asp.queued ?? null,
    faded: fadedOn(asp, saidNow.lastDay, day, settings),
    rev: asp.rev,
    createdAt: asp.createdAt,
    updatedAt: asp.updatedAt,
    said: saidNow,
  };
  const round = currentRound(asp);
  if (round) {
    const a = analyzeRound(round, roundEvents(events, round), day, asp.title);
    const byDay = indexAttempts(roundEvents(events, round));
    // What started the round: a promotion (by hand, by being said often enough,
    // or from the queue) or a revision. Notices say "is now a pre-habit" only for the first.
    const began = events.findLast((e) => (e.kind === 'promote' || e.kind === 'revise') && e.round === round.n);
    shown.round = {
      ...summary(a), plan: round.plan, tuning: round.tuning ?? null, check: a.check, suggestion: a.suggestion,
      began: began?.kind ?? null, startedAt: began?.at ?? null,
    };
    shown.today = dayView(round, byDay, day);
    shown.yesterday = dayView(round, byDay, addDays(day, -1));
    shown.remind = remindAt(round.plan, settings);
    // Where it was last done, for a "Done" that fills the place in by itself.
    shown.lastPlace = events.findLast((e) => e.kind === 'attempt' && e.place)?.place ?? null;
  }
  if (!detail) return shown;
  const undone = new Set(events.flatMap((e) => (e.kind === 'undo' ? e.targets : [])));
  shown.rounds = asp.rounds.map((r) => ({ ...analyzeRound(r, roundEvents(events, r), day, asp.title), stopped: r.stopped ?? null, tuning: r.tuning ?? null }));
  shown.attempts = events.filter((e) => e.kind === 'attempt').map((e) => ({ ...e, undone: undone.has(e.id) }));
  shown.history = events.filter((e) => !['express', 'attempt', 'undo'].includes(e.kind)); // the changes of stage
  return shown;
}

// Wishes most said first, then most recently said; the rest oldest first.
function order(a, b) {
  const rank = { prehabit: 0, wish: 1, habit: 2, dropped: 3 };
  if (a.stage !== b.stage) return rank[a.stage] - rank[b.stage];
  if (a.stage === 'wish' && !!a.queued !== !!b.queued) return a.queued ? -1 : 1;
  if (a.stage === 'wish' && a.queued) return a.queued.localeCompare(b.queued) || a.id - b.id;
  if (a.stage === 'wish') return b.said.days - a.said.days || String(b.said.last).localeCompare(String(a.said.last)) || a.id - b.id;
  return a.id - b.id;
}

// ---------- reading ----------

// Options: `stage`, one stage, a list, or "all". Wishes and dropped aspirations
// are only listed when asked for: nothing shows a wish unless the owner goes
// looking. Wishes that have faded are left out unless `faded` is true (or the
// stage is "all"). `wishes` is always how many there are, faded ones aside, for
// a quiet count, and `faded` how many have faded.
export function listAspirations({ stage, faded = false } = {}) {
  const db = part('aspirations');
  const wanted = stage === undefined || stage === null || stage === '' ? ['prehabit', 'habit']
    : stage === 'all' ? STAGES
      : listOf(stage).flatMap((s) => String(s).split(',')).map((s) => cleanText(s).toLowerCase()).filter(Boolean);
  for (const s of wanted) if (!STAGES.includes(s)) throw new TodoError(`Invalid stage "${s}". Expected one of: ${STAGES.join(', ')}, all`);
  const all = db.aspirations.filter((a) => wanted.includes(a.stage) || a.stage === 'wish').map((a) => view(db, a));
  const wishes = all.filter((a) => a.stage === 'wish');
  const withFaded = faded === true || faded === 'true' || stage === 'all';
  const shown = all.filter((a) => wanted.includes(a.stage) && (withFaded || !a.faded)).sort(order);
  return structuredClone({ aspirations: shown, wishes: wishes.filter((a) => !a.faded).length, faded: wishes.filter((a) => a.faded).length, zone: currentZone(db), version: db.version });
}

export function getAspiration(id) {
  const db = part('aspirations');
  return structuredClone(view(db, findIn(db, id), { detail: true }));
}

const candidates = (db) => db.aspirations.map((a) => ({ id: a.id, stage: a.stage, texts: [a.title, ...a.phrasings] }));

// What saying `text` now would do, without writing anything: which aspiration it
// would count towards (or none: a new wish), on how many days it has been said,
// and whether this would make it a pre-habit. For a capture box that says what
// it will do as you type.
export function previewExpress(text) {
  const db = part('aspirations');
  if (!wordsOf(text).size) return { match: null, days: 0, saidToday: false, promotes: false, line: null };
  const s = settingsOf(db);
  const found = bestMatch(text, candidates(db), s['match.similarity']);
  const day = today(db);
  if (!found) {
    const promotes = s['promote.days'] <= 1;
    return { match: null, days: 0, saidToday: false, promotes, line: previewLine(null, 0, false, s['promote.days']) };
  }
  const asp = findIn(db, found.id);
  const expressions = eventsOf(db, asp).filter((e) => e.kind === 'express');
  const since = asp.stage === 'dropped' ? day : asp.since;
  const days = asp.stage === 'dropped' ? 0 : saidDays(expressions, day, since, s['promote.window']).length;
  const saidToday = asp.stage !== 'dropped' && expressions.some((e) => e.day === day);
  const promotes = asp.stage === 'wish' && !asp.queued && !saidToday && days + 1 >= s['promote.days'];
  const line = asp.queued ? `A wish: “${asp.title}”, waiting its turn to be tested. It will be noted.` : previewLine(asp, days, saidToday, s['promote.days']);
  return { match: { id: asp.id, title: asp.title, stage: asp.stage }, days, saidToday, promotes, line };
}

const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `on ${n} days`);

// "A wish. Said twice before; once more and it becomes a pre-habit."
function previewLine(asp, days, saidToday, need) {
  if (!asp) return `A new wish. Said on ${need} different days, it becomes a pre-habit.`;
  if (asp.stage === 'prehabit') return `Already a pre-habit: “${asp.title}”. It will be noted.`;
  if (asp.stage === 'habit') return `Already a habit: “${asp.title}”. It will be noted.`;
  if (asp.stage === 'dropped') return `“${asp.title}” was dropped. This brings it back as a wish.`;
  const left = need - days - (saidToday ? 0 : 1);
  const before = `A wish: “${asp.title}”. Said ${times(days)} before${saidToday ? ', today included' : ''}`;
  if (left <= 0) return `${before}; this makes it a pre-habit.`;
  return `${before}; ${left === 1 ? 'once more' : `${left} more days`}${saidToday ? ' on another day' : ''} and it becomes a pre-habit.`;
}

// ---------- expressing ----------

const remember = (asp, key) => {
  if (key) asp.keys = [...asp.keys, key].slice(-KEYS_KEPT);
};
const sameWords = (a, b) => cleanText(a).toLowerCase().replace(/[.!?]+$/, '') === cleanText(b).toLowerCase().replace(/[.!?]+$/, '');

function addPhrasing(asp, text) {
  if (!text || asp.phrasings.some((p) => sameWords(p, text))) return false;
  asp.phrasings = [...asp.phrasings, text].slice(-MAX_PHRASINGS);
  return true;
}

// Starts the next round with `plan`, recording the settings it starts with: it
// keeps them to its end, whatever changes meanwhile.
function startRound(asp, plan, day, settings) {
  const n = (asp.rounds[asp.rounds.length - 1]?.n ?? 0) + 1;
  asp.plan = plan;
  asp.queued = null;
  asp.rounds.push({ n, plan, start: day, end: roundEnd(day, plan), outcome: null, closedOn: null, stopped: null, why: null, tuning: roundSnapshot(settings) });
  return n;
}

const running = (db) => db.aspirations.filter((a) => a.stage === 'prehabit').length;

// Starts the wishes waiting their turn, first queued first, while there is room
// for another pre-habit. Each starts with the settings' plan as of now.
export function startQueued(db, by, via) {
  const settings = settingsOf(db);
  const waiting = db.aspirations.filter((a) => a.stage === 'wish' && a.queued).sort((a, b) => a.queued.localeCompare(b.queued) || a.id - b.id);
  const started = [];
  for (const asp of waiting) {
    if (running(db) >= settings['queue.max']) break;
    const n = startRound(asp, nextPlan(asp, settings), today(db), settings);
    asp.stage = 'prehabit';
    lifecycle(db, asp, 'promote', { from: 'wish', to: 'prehabit', round: n, auto: true, fromQueue: true }, nowMs(), by, via);
    touch(asp);
    started.push(asp.id);
  }
  return started;
}

// Closes the round under way. `last` is the last day it ran.
function closeRound(asp, outcome, day, last, why) {
  const round = asp.rounds[asp.rounds.length - 1];
  if (!round || round.outcome) return;
  round.outcome = outcome;
  round.closedOn = day;
  round.stopped = last < round.end ? last : null;
  round.why = why || null;
}

const lifecycle = (db, asp, kind, fields, when, by, via, key) => {
  const event = { id: db.nextEventId++, aspiration: asp.id, kind, ...fields, at: iso(when), by, ...(via ? { via } : {}), ...(key ? { key } : {}) };
  db.events.push(event);
  return event;
};

const touch = (asp) => {
  asp.rev += 1;
  asp.updatedAt = iso(nowMs());
};

// The one entry point for "I'd like to …". With `id`, it counts towards that
// aspiration; without, `text` is matched against every aspiration (see
// bestMatch in trials.js), and a new wish is made when nothing matches. Said
// on enough different days (RULES.promote), a wish becomes a pre-habit with its
// plan (the default, or the last one it had) and round 1 starts today. A
// dropped aspiration said again is a wish again, its history kept, counting
// from that day. A pre-habit or habit said again is just noted.
//
// Input: `text`, and `at` and `zone` for something said earlier on another
// device. Returns { aspiration, matched, created, revived, promoted, days, message }.
export function express(text, by, { via, id, key, at, zone } = {}) {
  const said = cleanText(text).slice(0, 200);
  if ((id === undefined || id === null) && !wordsOf(said).size) {
    throw new TodoError(said ? `"${said}" doesn’t say what you’d like to do.` : 'Say what you’d like to do, for example "type faster".');
  }
  const p = { text: said, ...(id !== undefined && id !== null ? { id: Number(String(id).replace(/^#/, '')) } : {}), ...(at !== undefined && at !== null ? { at } : {}), ...(zone !== undefined && zone !== null ? { zone } : {}) };
  return commit('asp.express', p, { by, via, key });
}

// Which aspiration a wording counts towards is decided by the fold, against the
// aspirations as they are by then: two devices that each heard "type faster"
// while apart end up on one wish. When and where it was said are the writer's.
defineKind('asp.express', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key } = ctx;
    const said = p.text;
    const repeated = key && db.events.find((e) => e.key === key && e.kind === 'express');
    if (repeated) {
      const asp = findIn(db, repeated.aspiration);
      return new Unchanged(expressed(db, asp, repeated, !repeated.created));
    }
    if (ctx.live) {
      const m = moment(db, { at: p.at, zone: p.zone });
      Object.assign(p, { at: iso(m.when), zone: m.zone, ...(m.named ? { named: true } : {}) });
    }
    const moment_ = { when: Date.parse(p.at), zone: p.zone, named: !!p.named };
    const day = habitDay(moment_.when, moment_.zone, RULES.dayStart);
    const settings = settingsOf(db);
    let asp;
    let matched = false;
    let found = null;
    if (p.id !== undefined) {
      asp = findIn(db, p.id);
      matched = true;
    } else {
      found = bestMatch(said, candidates(db), settings['match.similarity']);
      if (found) {
        asp = findIn(db, found.id);
        matched = true;
      }
    }
    // What feedback learns from: a new wording taken as an old wish (which the
    // owner may say is wrong), and one put with a wish by hand that the matching
    // would not have put there (a correction).
    let merged = null;
    let corrected = null;
    let created = false;
    let revived = false;
    if (!asp) {
      asp = newWish(db, said, by, via);
      created = true;
    } else {
      let changed = addPhrasing(asp, said);
      if (changed && found) merged = { score: found.score, with: found.text };
      if (changed && !found && said) {
        const best = Math.max(0, ...[asp.title, ...asp.phrasings.filter((x) => x !== said)].map((t) => similarity(said, t, settings['match.similarity']).score));
        if (best > 0 && best < settings['match.similarity']) corrected = { score: best };
      }
      if (asp.stage === 'dropped') {
        lifecycle(db, asp, 'revive', { from: 'dropped', to: 'wish', day }, moment_.when, by, via);
        asp.stage = 'wish';
        asp.since = day;
        revived = true;
        changed = true;
      }
      if (changed) touch(asp);
    }
    const event = {
      id: db.nextEventId++, aspiration: asp.id, kind: 'express', text: said, day, at: iso(moment_.when), zone: moment_.zone, by,
      ...(via ? { via } : {}), ...(created ? { created: true } : {}), ...(revived ? { revived: true } : {}),
      ...(merged ? { merged } : {}), ...(corrected ? { corrected } : {}), ...(key ? { key } : {}),
    };
    db.events.push(event);
    if (moment_.named) noteZone(db, moment_.zone, moment_.when);
    if (asp.stage === 'wish' && !asp.queued) {
      const now = today(db);
      const days = saidDays(eventsOf(db, asp).filter((e) => e.kind === 'express'), now, asp.since, settings['promote.window']).length;
      if (days >= settings['promote.days']) {
        if (running(db) >= settings['queue.max']) {
          // Too many trials at once is the usual way they all fail: this one waits its turn.
          asp.queued = now;
          lifecycle(db, asp, 'queue', { day: now, ahead: running(db) }, nowMs(), by, via);
          event.queued = true;
        } else {
          const n = startRound(asp, nextPlan(asp, settings), now, settings);
          lifecycle(db, asp, 'promote', { from: 'wish', to: 'prehabit', round: n, auto: true }, nowMs(), by, via);
          asp.stage = 'prehabit';
          event.promoted = true;
        }
        if (!created) touch(asp);
      }
    }
    return expressed(db, asp, event, matched);
  },
});

function newWish(db, said, by, via) {
  const ts = iso(nowMs());
  const asp = {
    id: db.nextId++,
    title: titleOf(said).slice(0, 120),
    phrasings: [said],
    stage: 'wish',
    note: null,
    plan: null,
    habitId: null,
    rounds: [],
    since: null, // the day it last became a wish again; days said before don't count
    queued: null, // the day it was promoted while too many pre-habits ran: waiting its turn
    rev: 1,
    createdBy: by,
    ...(via ? { createdVia: via } : {}),
    createdAt: ts,
    updatedAt: ts,
    keys: [],
  };
  db.aspirations.push(asp);
  return asp;
}

// Takes a wording, and every time it was said, out of an aspiration it was
// wrongly counted towards, into a wish of its own: the owner said "these are
// different". Inside a change already under the lock (feedback.js). Returns the
// new wish.
export function splitPhrasing(db, asp, text, by, via) {
  const moved = db.events.filter((e) => e.aspiration === asp.id && e.kind === 'express' && sameWords(e.text, text));
  if (!moved.length) throw new AspirationError('not_found', `“${text}” was never counted towards “${asp.title}”.`);
  const wish = newWish(db, moved[0].text, by, via);
  for (const e of moved) e.aspiration = wish.id;
  asp.phrasings = asp.phrasings.filter((p) => !sameWords(p, text));
  lifecycle(db, asp, 'split', { into: wish.id, text: moved[0].text }, nowMs(), by, via);
  lifecycle(db, wish, 'split', { from: asp.id, text: moved[0].text }, nowMs(), by, via);
  touch(asp);
  return wish;
}

export const viewIn = (db, asp) => view(db, asp);

function expressed(db, asp, event, matched) {
  if (folding()) return null;
  const aspiration = view(db, asp);
  const result = { aspiration, matched, created: !!event.created, revived: !!event.revived, promoted: !!event.promoted, queued: !!event.queued, days: aspiration.said.days };
  return { ...result, message: expressLine(aspiration, result) };
}

// The result in one sentence, for Claude to repeat and the clients to show.
export function expressLine(asp, { created, revived, promoted, queued, days }) {
  const need = asp.said?.needed ?? RULES.promote.days;
  const title = `“${asp.title}”`;
  if (promoted) return `${title} has now been said on ${days} different days, so it is a pre-habit: ${planLine(asp.plan)}, starting today.`;
  if (queued) return `${title} has now been said on ${days} different days. It is next in line to be tested, once a pre-habit running now finishes.`;
  if (asp.stage === 'wish' && asp.queued) return `${title} is waiting its turn to be tested. Noted.`;
  if (asp.stage === 'prehabit') return `${title} is already a pre-habit (${asp.round.line}). Noted.`;
  if (asp.stage === 'habit') return `${title} is already a habit. Noted.`;
  const left = need - days;
  const rest = `${left === 1 ? 'one more day' : `${left} more days`} and it becomes a pre-habit.`;
  if (created) return `A new wish: ${title}. Said once; ${rest}`;
  if (revived) return `${title} is a wish again, with its history kept. Said once since; ${rest}`;
  return `${title} is a wish, said on ${days === 1 ? '1 day' : `${days} different days`}; ${rest}`;
}

// ---------- stages ----------

// Makes a wish (or a dropped aspiration) a pre-habit now, whatever its count,
// with `plan` over the plan it had or the default. Round 1 (or the next) starts
// today. Folded after another device made it a pre-habit first, it changes nothing.
export function promote(id, plan, by, { via, key, ifRev } = {}) {
  return commit('asp.promote', { aspiration: numberOf(id), ...(plan !== undefined && plan !== null ? { plan } : {}) }, { by, via, key, ifRev });
}

const numberOf = (id) => Number(String(id).replace(/^#/, ''));
const checkLive = (db, asp, ctx) => checkRev(db, asp, ctx.ifRev);

defineKind('asp.promote', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key } = ctx;
    const asp = findIn(db, p.aspiration);
    if (key && db.events.some((e) => e.key === key)) return new Unchanged(view(db, asp));
    checkLive(db, asp, ctx);
    if (asp.stage === 'prehabit') throw new AspirationError('already', `"${asp.title}" is already a pre-habit. Revise its plan instead.`);
    if (asp.stage === 'habit') throw new AspirationError('already', `"${asp.title}" is already a habit.`);
    const settings = settingsOf(db);
    const next = cleanPlan(p.plan, nextPlan(asp, settings));
    const from = asp.stage;
    const day = today(db);
    // How far it had got on its own: promoting by hand long after it was said
    // often enough says the threshold is too slow (see feedback.js).
    const expressions = eventsOf(db, asp).filter((e) => e.kind === 'express');
    const saidNow = { days: saidDays(expressions, day, asp.since, settings['promote.window']).length, times: expressions.filter((e) => !asp.since || e.day >= asp.since).length, needed: settings['promote.days'] };
    const n = startRound(asp, next, day, settings);
    asp.stage = 'prehabit';
    lifecycle(db, asp, 'promote', { from, to: 'prehabit', round: n, said: saidNow }, nowMs(), by, via, key);
    touch(asp);
    return view(db, asp);
  },
});

// Closes the round under way as revised, and starts the next today with `plan`
// over the one it had. The rounds before, and their attempts, are kept.
export function revise(id, plan, why, by, { via, key, ifRev } = {}) {
  return commit('asp.revise', { aspiration: numberOf(id), ...(plan !== undefined && plan !== null ? { plan } : {}), ...(why ? { why } : {}) }, { by, via, key, ifRev });
}

defineKind('asp.revise', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key } = ctx;
    const asp = findIn(db, p.aspiration);
    if (key && db.events.some((e) => e.key === key)) return new Unchanged(view(db, asp));
    checkLive(db, asp, ctx);
    if (asp.stage !== 'prehabit') throw new AspirationError('not_prehabit', `"${asp.title}" is not a pre-habit, so it has no round to revise.`);
    const settings = settingsOf(db);
    const next = cleanPlan(p.plan, revisedBase(asp, settings));
    const day = today(db);
    const reason = cleanText(p.why).slice(0, 300);
    closeRound(asp, 'revised', day, addDays(day, -1), reason);
    const n = startRound(asp, next, day, settings);
    lifecycle(db, asp, 'revise', { round: n, ...(reason ? { why: reason } : {}) }, nowMs(), by, via, key);
    touch(asp);
    return view(db, asp);
  },
});

// The plan a new round starts from: the one it last had (see revisedBase), or,
// never tested, the settings' default. A dropped pre-habit promoted again takes
// a bar setting changed since, as a revision does.
const nextPlan = (asp, settings) => (asp.plan ? revisedBase(asp, settings) : defaultPlan(settings));

// What a revision starts from: the plan it had, except that a part of the bar
// left at the default the last round started with takes the default now. What
// the owner chose stays; a setting changed since reaches the next round.
function revisedBase(asp, settings) {
  const last = asp.rounds[asp.rounds.length - 1];
  const then = last?.tuning;
  if (!then) return asp.plan;
  const bar = { ...asp.plan.bar };
  const now = barFrom(settings);
  for (const field of Object.keys(now)) {
    const key = `bar.${field}`;
    if (key in then && bar[field] === then[key]) bar[field] = now[field];
  }
  return { ...asp.plan, bar };
}

const HABIT_FIELDS = ['name', 'icon', 'color', 'schedule', 'dayStart'];

// The habit a graduation made, as it is now; just its id if it has since been deleted.
function madeBefore(id) {
  try {
    return getHabit(id);
  } catch {
    return { id };
  }
}

// Makes the pre-habit a habit. The round's bar must be met (refused with
// "bar_not_met" and the checklist otherwise) unless `force` is given, which a
// client offers only after saying what isn't met. The habit is the suggested one
// (see suggestHabit in trials.js) with anything in `habit` over it, made in the
// same change; if it can't be made, nothing about the aspiration changes.
// Returns { aspiration, habit }.
export function graduate(id, habit, by, { via, key, ifRev, force = false } = {}) {
  const input = habit ?? {};
  if (!isObject(input)) throw new TodoError('The habit must be an object, for example { "name": "Typing" }.');
  onlyKeys('habit', input, HABIT_FIELDS);
  return commit('asp.graduate', { aspiration: numberOf(id), habit: input, ...(force ? { force: true } : {}) }, { by, via, key, ifRev });
}

defineKind('asp.graduate', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key } = ctx;
    const asp = findIn(db, p.aspiration);
    const repeated = key && db.events.find((e) => e.key === key && e.kind === 'graduate');
    if (repeated) return new Unchanged({ aspiration: view(db, asp), habit: madeBefore(repeated.habit) });
    checkLive(db, asp, ctx);
    const round = currentRound(asp);
    const day = today(db);
    // Whether the bar is met, and the habit it makes, are decided where it graduates.
    if (ctx.live) {
      if (!round) throw new AspirationError('not_prehabit', `"${asp.title}" is not a pre-habit, so there is nothing to graduate.`);
      const a = analyzeRound(round, roundEvents(eventsOf(db, asp), round), day, asp.title);
      const unmet = a.check.requirements.filter((r) => !r.met);
      if (unmet.length && !p.force) {
        throw new AspirationError('bar_not_met', `"${asp.title}" hasn’t met its bar yet: ${unmet.map((r) => r.text).join(' ')}`, { check: a.check });
      }
      const suggested = a.suggestedHabit;
      Object.assign(p, {
        fields: habitFields({ name: suggested.name, schedule: suggested.schedule, ...p.habit }),
        round: round.n,
        note: suggested.note ?? null,
        ...(unmet.length ? { unmet: unmet.map((r) => r.id) } : {}),
      });
      delete p.habit;
    }
    let made = makeHabit(state, p.fields, { by, via, key: `aspiration-${asp.id}-round-${p.round}` });
    if (made instanceof Unchanged) made = made.value;
    else ctx.touched.add('habits');
    // Dropped or graduated on another device first: the habit made here stays,
    // since a habit the owner made isn't taken away by a sync, and the
    // aspiration is left as the other device left it.
    if (!round || round.n !== p.round) return { aspiration: view(db, asp), habit: made };
    closeRound(asp, 'graduated', day, day, p.note);
    asp.stage = 'habit';
    asp.habitId = made.id;
    lifecycle(db, asp, 'graduate', { round: round.n, habit: made.id, day, ...(p.unmet ? { forced: p.unmet } : {}) }, nowMs(), by, via, key);
    touch(asp);
    const started = startQueued(db, by, via);
    return { aspiration: view(db, asp), habit: made, ...(started.length ? { started } : {}) };
  },
});

// Puts an aspiration away at any stage, keeping its history; saying it again
// brings it back as a wish. A habit it graduated into is left as it is.
export function drop(id, why, by, { via, key, ifRev } = {}) {
  return commit('asp.drop', { aspiration: numberOf(id), ...(why ? { why } : {}) }, { by, via, key, ifRev });
}

defineKind('asp.drop', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key } = ctx;
    const asp = findIn(db, p.aspiration);
    if (key && db.events.some((e) => e.key === key)) return new Unchanged(view(db, asp));
    checkLive(db, asp, ctx);
    if (asp.stage === 'dropped') return new Unchanged(view(db, asp));
    const day = today(db);
    const reason = cleanText(p.why).slice(0, 300);
    if (asp.stage === 'prehabit') closeRound(asp, 'dropped', day, day, reason);
    lifecycle(db, asp, 'drop', { from: asp.stage, to: 'dropped', ...(reason ? { why: reason } : {}) }, nowMs(), by, via, key);
    asp.stage = 'dropped';
    asp.queued = null;
    touch(asp);
    startQueued(db, by, via);
    return view(db, asp);
  },
});

// Deletes an aspiration and everything it recorded. Every client asks first.
export function deleteAspiration(id, { ifRev, by = 'me', via } = {}) {
  return commit('asp.delete', { aspiration: numberOf(id) }, { by, via, ifRev });
}

defineKind('asp.delete', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const asp = findIn(db, p.aspiration);
    checkLive(db, asp, ctx);
    db.aspirations = db.aspirations.filter((a) => a !== asp);
    db.events = db.events.filter((e) => e.aspiration !== asp.id);
    if (asp.stage === 'prehabit') startQueued(db, ctx.by, ctx.via);
    return { id: asp.id, title: asp.title };
  },
});

// Edits the title, the note, or the bar of the round under way (what has been
// logged stays as it was; only what counts as graduating changes).
export function updateAspiration(id, patch, { ifRev, key } = {}) {
  if (!isObject(patch)) throw new TodoError('An edit must be an object, for example { "title": "Type faster" }.');
  const fields = {};
  if ('title' in patch) {
    fields.title = cleanText(patch.title).slice(0, 120);
    if (!fields.title) throw new TodoError('An aspiration needs a title.');
  }
  if ('note' in patch) fields.note = cleanText(patch.note).slice(0, 1000) || null;
  return commit('asp.set', { aspiration: numberOf(id), fields, ...('bar' in patch ? { bar: patch.bar } : {}) }, { key, ifRev });
}

defineKind('asp.set', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const asp = findIn(db, p.aspiration);
    if (ctx.key && asp.keys.includes(ctx.key)) return new Unchanged(view(db, asp));
    checkLive(db, asp, ctx);
    let bar = null;
    if ('bar' in p) {
      const round = currentRound(asp);
      if (!round) throw new AspirationError('not_prehabit', `"${asp.title}" is not a pre-habit, so it has no bar to change.`);
      bar = cleanBar(p.bar, round.plan.bar);
    }
    let changed = false;
    for (const field of ['title', 'note']) {
      if (!(field in p.fields) || p.fields[field] === asp[field]) continue;
      asp[field] = p.fields[field];
      changed = true;
    }
    if (bar) {
      const round = currentRound(asp);
      if (JSON.stringify(bar) !== JSON.stringify(round.plan.bar)) {
        round.plan = { ...round.plan, bar };
        asp.plan = round.plan;
        changed = true;
      }
    }
    if (!changed) return new Unchanged(view(db, asp));
    touch(asp);
    remember(asp, ctx.key);
    return view(db, asp);
  },
});

// ---------- attempts ----------

const ATTEMPT_FIELDS = ['outcome', 'at', 'zone', 'date', 'day', 'place', 'conditions', 'tags', 'note'];

function cleanConditions(value) {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw new TodoError('"conditions" must be an object of names and true or false, for example { "slept well": true }.');
  const out = {};
  for (const [raw, on] of Object.entries(value)) {
    if (typeof on !== 'boolean') throw new TodoError(`Condition "${raw}" must be true or false.`);
    out[cleanName('condition', raw, 40)] = on;
  }
  if (Object.keys(out).length > MAX_CONDITIONS) throw new TodoError(`An attempt can note at most ${MAX_CONDITIONS} conditions.`);
  return Object.keys(out).length ? out : null;
}

function cleanTags(value) {
  const tags = [...new Set(listOf(value).map((t) => cleanName('tag', t, 30)))];
  if (tags.length > MAX_TAGS) throw new TodoError(`An attempt can have at most ${MAX_TAGS} tags.`);
  return tags;
}

// Logs an attempt at a pre-habit: { outcome: "done" | "missed", at, zone, date
// ("yesterday" to log late), place, conditions: { "slept well": true }, tags,
// note }. The day must be one the round under way asks for. Each day counts
// once, by the latest outcome logged for it. Returns { aspiration, attempt }.
export function log(id, input, by, { via, key } = {}) {
  if (!isObject(input)) throw new TodoError('An attempt must be an object, for example { "outcome": "done" }.');
  onlyKeys('attempt', input, ATTEMPT_FIELDS);
  const outcome = cleanText(input.outcome).toLowerCase();
  if (!OUTCOMES.includes(outcome)) throw new TodoError(`Invalid outcome "${input.outcome ?? ''}". Expected one of: ${OUTCOMES.join(', ')}`);
  return commit('asp.attempt', { aspiration: numberOf(id), input: { ...input } }, { by, via, key });
}

defineKind('asp.attempt', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const asp = findIn(db, p.aspiration);
    const repeated = ctx.key && db.events.find((e) => e.key === ctx.key && e.kind === 'attempt');
    if (repeated) return new Unchanged({ aspiration: view(db, asp), attempt: repeated });
    return logInto(db, asp, p, ctx.by, ctx);
  },
});

// Logs an attempt inside a change (feedback.js uses this when an answer says what
// happened on a day left empty). `p` is the event's payload: `input` as asked,
// which is checked and recorded as the attempt's fields, live; folding, the
// recorded fields. The round is the one the day falls in.
export function logInto(db, asp, p, by, { via, key, live = true } = {}) {
  if (live) {
    const { input } = p;
    onlyKeys('attempt', input, ATTEMPT_FIELDS);
    const outcome = cleanText(input.outcome).toLowerCase();
    if (!OUTCOMES.includes(outcome)) throw new TodoError(`Invalid outcome "${input.outcome ?? ''}". Expected one of: ${OUTCOMES.join(', ')}`);
    const place = cleanText(input.place).slice(0, 60) || null;
    const conditions = cleanConditions(input.conditions);
    const tags = cleanTags(input.tags);
    const note = cleanText(input.note).slice(0, 500) || null;
    const round = currentRound(asp);
    if (!round) throw new AspirationError('not_prehabit', `"${asp.title}" is not a pre-habit, so there is nothing to log.`);
    const { when, zone, named } = moment(db, input);
    const { day, backfilled } = countedDay(when, zone, input.date ?? input.day);
    if (day < round.start || day > round.end) {
      throw new AspirationError('outside_round', `Round ${round.n} of "${asp.title}" runs ${round.start} to ${round.end}; ${day} is outside it.`);
    }
    if (!asks(round.plan, day) && round.plan.schedule.kind !== 'weekly') {
      throw new AspirationError('not_asked', `The plan for "${asp.title}" doesn’t ask for ${day}.`);
    }
    delete p.input;
    Object.assign(p, {
      outcome, day, at: iso(when), zone, ...(named ? { named: true } : {}), ...(backfilled ? { backfilled: true } : {}),
      ...(place ? { place } : {}), ...(conditions ? { conditions } : {}), ...(tags.length ? { tags } : {}), ...(note ? { note } : {}),
    });
  }
  const round = asp.stage === 'prehabit' ? asp.rounds.findLast((r) => p.day >= r.start && p.day <= r.end) : null;
  if (!round) throw new AspirationError('outside_round', `No round of "${asp.title}" takes in ${p.day}.`);
  const attempt = {
    id: db.nextEventId++, aspiration: asp.id, kind: 'attempt', round: round.n, outcome: p.outcome, day: p.day, at: p.at, zone: p.zone,
    ...(p.place ? { place: p.place } : {}), ...(p.conditions ? { conditions: p.conditions } : {}), ...(p.tags ? { tags: p.tags } : {}), ...(p.note ? { note: p.note } : {}),
    by, ...(via ? { via } : {}), ...(p.backfilled ? { backfilled: true } : {}), ...(key ? { key } : {}),
  };
  db.events.push(attempt);
  if (p.named) noteZone(db, p.zone, Date.parse(p.at));
  return { aspiration: view(db, asp), attempt };
}

// Takes attempts back. Input is one of:
//   { attempts: [ids], keys: [idempotency keys] }   exactly those
//   { date }                                          every attempt that day ("today", "yesterday" or a date)
// A device that was offline names what it saw, so its undo can't remove an
// attempt logged somewhere else in the meantime. The undo records exactly what it
// took back.
export function undo(id, input, by, { via, key } = {}) {
  if (!isObject(input)) throw new TodoError('Say what to take back, for example { "attempts": [12] } or { "date": "today" }.');
  return commit('asp.undo', { aspiration: numberOf(id), input: { ...input } }, { by, via, key });
}

defineKind('asp.undo', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key } = ctx;
    const asp = findIn(db, p.aspiration);
    if (key && db.events.some((e) => e.key === key)) return new Unchanged({ aspiration: view(db, asp), undone: [] });
    const events = eventsOf(db, asp);
    const undone = new Set(events.flatMap((e) => (e.kind === 'undo' ? e.targets : [])));
    const standing = events.filter((e) => e.kind === 'attempt' && !undone.has(e.id));
    if (ctx.live) {
      const { input } = p;
      const { when, zone } = moment(db, input);
      let targets;
      if (input.attempts !== undefined || input.keys !== undefined) {
        const ids = listOf(input.attempts).map(Number);
        const keys = listOf(input.keys).map(String);
        targets = standing.filter((e) => ids.includes(e.id) || (e.key && keys.includes(e.key)));
      } else {
        const round = currentRound(asp);
        const { day } = countedDay(when, zone, input.date ?? input.day);
        targets = standing.filter((e) => e.day === day && (!round || e.round === round.n));
      }
      if (!targets.length) return new Unchanged({ aspiration: view(db, asp), undone: [] });
      delete p.input;
      Object.assign(p, { at: iso(when), targets: targets.map((e) => e.id) });
    }
    const targets = p.targets.map((n) => ref('aev', n)).filter((n) => standing.some((e) => e.id === n));
    if (!targets.length) return new Unchanged({ aspiration: view(db, asp), undone: [] });
    db.events.push({ id: db.nextEventId++, aspiration: asp.id, kind: 'undo', targets, at: p.at, by, ...(via ? { via } : {}), ...(key ? { key } : {}) });
    return { aspiration: view(db, asp), undone: targets };
  },
});
