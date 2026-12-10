// The settings of aspirations: each number this feature decides with, as a named
// parameter the owner can change and see the history of.
//
// The starting values were guesses. docs/ASPIRATIONS-TUNING.md says which of
// them really move the outcomes (measured with scripts/simulate-aspirations.js)
// and so which are here at all, which feedback may propose changes to, and which
// are only changed by hand. The rest are fixed constants in trials.js.
//
// The values in use live in aspirations.json, under `tuning`: { values, history,
// nextChange }. `values` holds only what differs from the default, so a default
// improved in a later version reaches everyone who never changed it. Every change
// goes through setParam, which appends to `history` with who made it and why.
//
// A round keeps the values it started with to its end (round.tuning, and the
// plan and bar it was given); a change applies to new rounds and new promotions,
// never to one already running, as a habit's new schedule counts from the day it
// changes.

import { TodoError } from './errors.js';
import { nowMs } from './clock.js';
import { Unchanged, defineKind } from './kinds.js';
import { commit, part } from './history.js';
import { ANCHORS, RULES, UNLOGGED } from './trials.js';
import { startQueued } from './aspirations.js';

export const SOURCES = ['owner', 'feedback', 'claude'];

// How a setting may be changed:
//   feedback  proposals may be made from the owner's answers and what happened
//   learned   proposals come from corrections only, never from a question
//   hand      only the owner changes it
// When it takes effect:
//   round      new rounds take it; a round under way keeps the value it started with
//   promotion  the next wish said or promoted
//   now        at once
export const PARAMS = [
  {
    key: 'promote.days', label: 'Days said before testing', kind: 'int', default: RULES.promote.days, min: 1, max: 7, step: 1, unit: 'days',
    tune: 'feedback', applies: 'promotion',
    what: 'How many different days a wish must be said on, within the window, before it becomes a pre-habit.',
  },
  {
    key: 'promote.window', label: 'Window for those days', kind: 'int', default: RULES.promote.window, min: 15, max: 180, step: 15, unit: 'days',
    tune: 'hand', applies: 'promotion',
    what: 'The days a wish was said on count only within this many days of today.',
  },
  {
    key: 'queue.max', label: 'Pre-habits at once', kind: 'int', default: RULES.queue, min: 1, max: 5, step: 1, unit: 'pre-habits',
    tune: 'hand', applies: 'promotion',
    what: 'At most this many pre-habits run at once. A wish promoted beyond that waits its turn, and starts when one finishes.',
  },
  {
    key: 'wish.fade', label: 'Wishes fade after', kind: 'int', default: RULES.fade, min: 0, max: 365, step: 15, unit: 'days',
    tune: 'hand', applies: 'now',
    what: 'A wish not said again for this many days fades from the list of wishes. It is kept, not deleted, and saying it again brings it back. 0: never.',
  },
  {
    key: 'match.similarity', label: 'Wish matching', kind: 'number', default: RULES.similarity, min: 0.3, max: 0.8, step: 0.05, unit: 'share of words',
    tune: 'learned', applies: 'now',
    what: 'How many of their words two wordings must share to count as the same wish. Learned from corrections, never asked about.',
  },
  {
    key: 'round.length', label: 'Round length', kind: 'int', default: RULES.plan.length, min: 7, max: 42, step: 7, unit: 'days',
    tune: 'feedback', applies: 'round',
    what: 'How long a new pre-habit’s first round runs.',
  },
  {
    key: 'round.perWeek', label: 'Attempts a week', kind: 'int', default: 7, min: 1, max: 7, step: 1, unit: 'days a week',
    tune: 'feedback', applies: 'round',
    what: 'How often a new pre-habit asks for an attempt: 7 is every day, fewer is that many days a week, whichever they are.',
  },
  {
    key: 'bar.minRate', label: 'Graduation rate', kind: 'number', default: RULES.bar.minRate, min: 0.5, max: 0.95, step: 0.05, unit: 'share',
    tune: 'feedback', applies: 'round',
    what: 'The share of the days asked for that must be done for a round to graduate.',
  },
  {
    key: 'bar.minAttempts', label: 'Fewest days counted', kind: 'int', default: RULES.bar.minAttempts, min: 3, max: 30, step: 1, unit: 'days',
    tune: 'hand', applies: 'round',
    what: 'A round can graduate only once at least this many days have counted: a rate over a few tries is noise.',
  },
  {
    key: 'count.unlogged', label: 'Days with nothing logged', kind: 'choice', default: RULES.unlogged, choices: UNLOGGED, unit: null,
    tune: 'feedback', applies: 'round',
    what: 'Whether a day asked for that ends with nothing logged counts as missed, or is left out of the rate (skipped).',
  },
  {
    key: 'bar.anchor', label: 'Anchor required', kind: 'choice', default: RULES.bar.anchor, choices: ANCHORS, unit: null,
    tune: 'hand', applies: 'round',
    what: 'Whether graduating also needs the successes to share a place, a time, a cue, either one, or both a place and a time.',
  },
  {
    key: 'bar.anchorShare', label: 'Anchor share', kind: 'number', default: RULES.bar.anchorShare, min: 0.5, max: 0.95, step: 0.05, unit: 'share',
    tune: 'hand', applies: 'round',
    what: 'When an anchor is required, the share of successes it must hold.',
  },
  {
    key: 'bar.windowMinutes', label: 'Time window', kind: 'int', default: RULES.bar.windowMinutes, min: 10, max: 90, step: 5, unit: 'minutes either side',
    tune: 'hand', applies: 'round',
    what: 'How near one time successes must be to count as the same time of day.',
  },
  {
    key: 'bar.maxWindows', label: 'Times of day', kind: 'int', default: RULES.bar.maxWindows, min: 1, max: 6, step: 1, unit: 'windows',
    tune: 'hand', applies: 'round',
    what: 'A time anchor may be spread over at most this many times of day.',
  },
  {
    key: 'reminder.on', label: 'Pre-habit reminders', kind: 'bool', default: true, unit: null,
    tune: 'hand', applies: 'now',
    what: 'Whether a pre-habit with an intended time reminds you of it.',
  },
  {
    key: 'reminder.lead', label: 'Remind before', kind: 'int', default: 0, min: 0, max: 60, step: 5, unit: 'minutes',
    tune: 'hand', applies: 'now',
    what: 'How long before a pre-habit’s intended time the reminder comes.',
  },
  {
    key: 'questions.perDay', label: 'Questions a day', kind: 'int', default: 1, min: 0, max: 3, step: 1, unit: 'questions',
    tune: 'hand', applies: 'now',
    what: 'At most this many feedback questions are shown a day. 0 asks none.',
  },
  {
    key: 'questions.paused', label: 'Pause all questions', kind: 'bool', default: false, unit: null,
    tune: 'hand', applies: 'now',
    what: 'Asks no feedback questions at all until turned off.',
  },
  {
    key: 'tuning.auto', label: 'Apply small changes automatically', kind: 'bool', default: false, unit: null,
    tune: 'hand', applies: 'now',
    what: 'Applies a proposed one-step change on its own, with a notice and an undo, instead of waiting for you to accept it.',
  },
];

const BY_KEY = new Map(PARAMS.map((p) => [p.key, p]));
export const DEFAULTS = Object.freeze(Object.fromEntries(PARAMS.map((p) => [p.key, p.default])));

export function paramOf(key) {
  const param = BY_KEY.get(String(key));
  if (!param) throw new TodoError(`Unknown setting "${key}". Settings: ${PARAMS.map((p) => p.key).join(', ')}.`);
  return param;
}

const round4 = (v) => Math.round(v * 1e4) / 1e4;

// A value for a setting, checked against its kind, bounds and step.
export function checkValue(key, value) {
  const p = paramOf(key);
  if (p.kind === 'bool') {
    if (typeof value !== 'boolean') throw new TodoError(`"${key}" must be true or false.`);
    return value;
  }
  if (p.kind === 'choice') {
    const v = String(value ?? '').trim().toLowerCase();
    if (!p.choices.includes(v)) throw new TodoError(`"${key}" must be one of: ${p.choices.join(', ')}.`);
    return v;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TodoError(`"${key}" must be a number from ${p.min} to ${p.max}.`);
  if (p.kind === 'int' && !Number.isInteger(value)) throw new TodoError(`"${key}" must be a whole number from ${p.min} to ${p.max}.`);
  if (value < p.min - 1e-9 || value > p.max + 1e-9) throw new TodoError(`"${key}" must be from ${p.min} to ${p.max}${p.unit ? ` (${p.unit})` : ''}.`);
  const steps = (value - p.min) / p.step;
  if (Math.abs(steps - Math.round(steps)) > 1e-6 && value !== p.max) throw new TodoError(`"${key}" moves in steps of ${p.step} from ${p.min}.`);
  return p.kind === 'int' ? value : round4(value);
}

// The value one step from `value` in `direction` (+1 or -1), or null past the bounds.
export function stepFrom(key, value, direction) {
  const p = paramOf(key);
  if (p.kind === 'bool') return null;
  if (p.kind === 'choice') {
    const i = p.choices.indexOf(value) + direction;
    return i >= 0 && i < p.choices.length ? p.choices[i] : null;
  }
  const next = round4(value + direction * p.step);
  return next < p.min - 1e-9 || next > p.max + 1e-9 ? null : next;
}

// Every setting's value in force in a file: what was set, else the default.
export function settingsOf(db) {
  const set = db?.tuning?.values ?? {};
  const out = { ...DEFAULTS };
  for (const [k, v] of Object.entries(set)) if (BY_KEY.has(k)) out[k] = v;
  return out;
}

// The plan a new pre-habit starts with, from the settings.
export function planFrom(settings) {
  const n = settings['round.perWeek'];
  return {
    schedule: n >= 7 ? { kind: 'daily' } : { kind: 'weekly', target: n },
    length: n >= 7 ? settings['round.length'] : Math.max(7, Math.ceil(settings['round.length'] / 7) * 7),
    time: null,
    place: null,
    conditions: [],
    cue: null,
    minimum: null,
    bar: barFrom(settings),
  };
}

export const barFrom = (s) => ({
  minRate: s['bar.minRate'], minAttempts: s['bar.minAttempts'], anchor: s['bar.anchor'],
  anchorShare: s['bar.anchorShare'], windowMinutes: s['bar.windowMinutes'], maxWindows: s['bar.maxWindows'],
});

// What a round records of the settings it started with: those that apply per round.
export const roundSnapshot = (settings) => Object.fromEntries(PARAMS.filter((p) => p.applies === 'round').map((p) => [p.key, settings[p.key]]));

// How a value reads: "80%", "14 days", "every day", "left out".
export function formatValue(key, value) {
  const p = paramOf(key);
  if (p.kind === 'bool') return value ? 'on' : 'off';
  if (key === 'count.unlogged') return value === 'skipped' ? 'left out' : 'counted as missed';
  if (key === 'round.perWeek') return value >= 7 ? 'every day' : `${value} days a week`;
  if (key === 'wish.fade' && value === 0) return 'never';
  if (key === 'reminder.lead' && value === 0) return 'at the time';
  if (p.kind === 'choice') return value;
  if (p.unit === 'share' || p.unit === 'share of words') return `${Math.round(value * 100)}%`;
  return p.unit ? `${value} ${value === 1 ? p.unit.replace(/s\b/, '') : p.unit}` : String(value);
}

// ---------- changing them ----------

const iso = (ms) => new Date(ms).toISOString();
const emptyTuning = () => ({ values: {}, history: [], nextChange: 1 });
const tuningOf = (db) => {
  db.tuning ??= emptyTuning();
  db.tuning.values ??= {};
  db.tuning.history ??= [];
  db.tuning.nextChange ??= 1;
  return db.tuning;
};

// Sets a value inside a change already under the lock (feedback.js uses this to
// apply a proposal along with what led to it). Returns the history entry, or
// null when the value is already that.
export function changeParam(db, key, value, { reason, source = 'owner', by = 'me', via, evidence, auto, undoes } = {}) {
  const p = paramOf(key);
  if (!SOURCES.includes(source)) throw new TodoError(`Invalid source "${source}". Expected one of: ${SOURCES.join(', ')}`);
  const to = checkValue(key, value);
  const from = settingsOf(db)[key];
  if (from === to) return null;
  const t = tuningOf(db);
  if (to === p.default) delete t.values[key];
  else t.values[key] = to;
  const entry = {
    id: t.nextChange++, key, from, to, reason: String(reason ?? '').trim().slice(0, 500) || null, source, by,
    ...(via ? { via } : {}), ...(evidence ? { evidence } : {}), ...(auto ? { auto: true } : {}), ...(undoes ? { undoes } : {}),
    at: iso(nowMs()),
  };
  t.history.push(entry);
  // More room for pre-habits lets the wishes waiting start.
  if (key === 'queue.max') startQueued(db, by, via);
  return entry;
}

// The settings as clients show them, without the proposals (see feedback.js).
export function settingsView(db) {
  const values = settingsOf(db);
  const history = db.tuning?.history ?? [];
  return PARAMS.map((p) => ({
    ...p,
    value: values[p.key],
    isDefault: values[p.key] === p.default,
    shown: formatValue(p.key, values[p.key]),
    shownDefault: formatValue(p.key, p.default),
    history: history.filter((h) => h.key === p.key),
  }));
}

export function getSettings() {
  return settingsOf(part('aspirations'));
}

// Changes a setting. Options: `reason` (said in the history), `source`: "owner",
// "feedback" or "claude", `key` to make it safe to repeat. Returns
// { change, settings } (change is null when it already had that value). The
// value stated last, on any device, holds on all.
export function setParam(key, value, { reason, source = 'owner', by = 'me', via, key: idem } = {}) {
  checkValue(key, value);
  return commit('setting.set', { key, value, ...(reason !== undefined && reason !== null ? { reason } : {}), source }, { by, via, key: idem });
}

defineKind('setting.set', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const t = tuningOf(db);
    const idem = ctx.key;
    const repeated = idem && t.history.find((h) => h.idem === idem);
    if (repeated) return new Unchanged({ change: repeated, settings: settingsOf(db) });
    const change = changeParam(db, p.key, p.value, { reason: p.reason, source: p.source, by: ctx.by, via: ctx.via });
    if (!change) return new Unchanged({ change: null, settings: settingsOf(db) });
    if (idem) change.idem = idem;
    return { change, settings: settingsOf(db) };
  },
});

// Puts one setting back to its default.
export const resetParam = (key, options = {}) => setParam(key, paramOf(key).default, { reason: 'Reset to default', ...options });

// Puts every setting back to its default, one history entry each.
export function resetAll({ by = 'me', via, source = 'owner' } = {}) {
  return commit('setting.reset', { source }, { by, via });
}

defineKind('setting.reset', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const changes = PARAMS.map((x) => changeParam(db, x.key, x.default, { reason: 'Reset all to default', source: p.source, by: ctx.by, via: ctx.via })).filter(Boolean);
    if (!changes.length) return new Unchanged({ changes, settings: settingsOf(db) });
    return { changes, settings: settingsOf(db) };
  },
});

// Takes a change back: the setting returns to what it was before, if it still
// has the value the change gave it. The undo is itself in the history.
export function undoChange(id, { by = 'me', via } = {}) {
  if (Number.isNaN(Number(id))) throw new TodoError(`No settings change #${id}.`);
  return commit('setting.undo', { change: Number(id) }, { by, via });
}

defineKind('setting.undo', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const t = tuningOf(db);
    const entry = t.history.find((h) => h.id === p.change);
    if (!entry) throw new TodoError(`No settings change #${p.change}.`);
    if (t.history.some((h) => h.undoes === entry.id)) return new Unchanged({ change: null, settings: settingsOf(db) });
    if (settingsOf(db)[entry.key] !== entry.to) throw new TodoError(`"${entry.key}" has changed again since change #${entry.id}; change it directly instead.`);
    const change = changeParam(db, entry.key, entry.from, { reason: `Undid change #${entry.id}`, source: 'owner', by: ctx.by, via: ctx.via, undoes: entry.id });
    return { change, settings: settingsOf(db) };
  },
});
