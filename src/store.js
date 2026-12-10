// The todo store: tasks, and the rules for changing them.
//
// The list is worked out from a history of events (history.js): every change here
// is an event, checked by the rules below and then appended to this device's log,
// and every read is from the fold of the history. The rules for each kind of event
// are here too, as `defineKind`s: they run when a change is asked for, and again
// whenever the history is folded, on this Mac or any other device, and must reach
// the same answer each time (see kinds.js). todos.json is written after each
// change, in the shape it has always had, for Claude sessions still running an
// older MCP server; see docs/SYNC.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConflictError, NotFoundError, TodoError } from './errors.js';
import { DATA_FILE } from './paths.js';
import { inZone, nowMs, realNow, withClock } from './clock.js';
import { Unchanged, defineKind, ref } from './kinds.js';
import { applyEvent } from './fold.js';
import { commit, current, edit, part } from './history.js';
import { view as fileView } from './projection.js';
import {
  DEFAULT_SORT, QueryError, addDays as dayAfter, blockedBy, formatEstimate, isReady, isWaiting, parseEstimate,
  selectTasks, sortTasks, taskIndex, todayView, withReadiness,
} from './query.js';

export { ConflictError, DATA_FILE, NotFoundError, TodoError, nowMs, withClock };

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PORT = Number(process.env.TODO_PORT || 7420);
export const DASHBOARD_URL = `http://127.0.0.1:${PORT}`;

// The data file's shape. 2 added dependencies, start dates, estimates, waiting and
// links. Each of their fields has an empty default that is filled in on reading, so
// an older file needs no change to be read, and an older copy of this code (an MCP
// server that a Claude session started before the update) keeps the new fields
// when it writes. Still, the first time the newer shape is written, the file as it
// was is kept beside it, and never overwritten (see projection.js).
export const SCHEMA = 2;
export const BACKUP_FILE = path.join(path.dirname(DATA_FILE), `${path.basename(DATA_FILE, '.json')}.backup-before-dependencies.json`);
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;

export const STATUSES = ['todo', 'in_progress', 'blocked', 'done'];
export const PRIORITIES = ['high', 'medium', 'low'];
export const ASSIGNEES = ['me', 'claude'];
export const STATUS_LABELS = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done' };
export const REPEATS = ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly', 'yearly'];
export const REPEAT_LABELS = { daily: 'daily', weekdays: 'every weekday', weekly: 'weekly', biweekly: 'every 2 weeks', monthly: 'monthly', yearly: 'yearly' };

// The wall clock, for the times a change is stamped with. While an event is
// folded it is the event's own.
const now = () => new Date(realNow()).toISOString();

// The list as todos.json has it: { version, nextId, updatedAt, todos, schema }.
// A copy: the caller may change it freely.
export function load() {
  return structuredClone(fileView('todos', { todos: part('todos') }));
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms) {
  try {
    Atomics.wait(sleeper, 0, 0, ms);
  } catch {
    const until = Date.now() + ms; // environments that forbid Atomics.wait on the main thread
    while (Date.now() < until);
  }
}

function acquireLock(lockDir) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    try {
      if (Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS) {
        fs.rmdirSync(lockDir);
        continue;
      }
    } catch {
      continue; // lock vanished between mkdir and stat; retry immediately
    }
    if (Date.now() > deadline) throw new TodoError('Timed out waiting for the todo store lock');
    sleep(15);
  }
}

// Runs fn() while holding the lock at `lockDir`, a folder made to take it and
// removed to give it back, as every copy of this app has taken its locks.
export function withLock(lockDir, fn) {
  acquireLock(lockDir);
  try {
    return fn();
  } finally {
    fs.rmdirSync(lockDir);
  }
}

// Changes the list the way an older copy of this app would have: fn(db) edits
// todos.json's contents as it likes, and what it changed is taken in as events,
// as a write to the file by an older MCP server would be. For tests, and for
// repairs by hand. If fn throws, nothing is written.
export function mutate(fn) {
  return edit('todos', fn);
}

// One watcher per folder, however many of its files are being watched: the system
// only has so many to give, and the todo list and the habits live side by side.
const watched = new Map(); // folder -> { watcher, listeners: Set of { name, changed } }

// Calls onChange() (debounced) whenever `file` is replaced. Returns an unsubscribe function.
export function watchFile(file, onChange) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  let folder = watched.get(dir);
  if (!folder) {
    const listeners = new Set();
    const watcher = fs.watch(dir, (_event, filename) => {
      for (const listener of listeners) if (!filename || filename === listener.name) listener.changed();
    });
    folder = { watcher, listeners };
    watched.set(dir, folder);
  }
  let timer;
  const listener = {
    name: path.basename(file),
    changed: () => {
      clearTimeout(timer);
      timer = setTimeout(onChange, 40);
    },
  };
  folder.listeners.add(listener);
  return () => {
    clearTimeout(timer);
    folder.listeners.delete(listener);
    if (folder.listeners.size) return;
    folder.watcher.close();
    watched.delete(dir);
  };
}

// Calls onChange() (debounced) whenever the data file is replaced. Returns an unsubscribe function.
export const watchStore = (onChange) => watchFile(DATA_FILE, onChange);

// ---------- dates ----------

const nowDate = () => new Date(nowMs());

export function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const today = () => ymd(nowDate());

// "2026-10-05 09:58" in local time.
export function localStamp(iso) {
  const d = new Date(iso);
  return `${ymd(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// "oct 20", "october 20th", "20 oct", optionally with a year. Without a year it
// means the next such date. Returns YYYY-MM-DD, or null if it isn't a month-day.
function parseMonthDay(v) {
  let name; let day; let year;
  let m = v.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/);
  if (m) [, name, day, year] = m;
  else if ((m = v.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?(?:,?\s+(\d{4}))?$/))) [, day, name, year] = m;
  else return null;
  const month = MONTHS.findIndex((mo) => mo.startsWith(name));
  if (month < 0) return null;
  const make = (y) => {
    const d = new Date(y, month, Number(day));
    return d.getMonth() === month && d.getDate() === Number(day) ? d : null;
  };
  let d = make(year ? Number(year) : nowDate().getFullYear());
  if (d && !year && ymd(d) < today()) d = make(d.getFullYear() + 1);
  return d ? ymd(d) : null;
}

function addDays(n) {
  const d = nowDate();
  d.setDate(d.getDate() + n);
  return ymd(d);
}

// Accepts YYYY-MM-DD, today, tomorrow, yesterday, +3d, +2w, "in 3 days", "in 2 weeks",
// "next week", a weekday name ("fri", "next friday"), or a month and day ("oct 20").
// `what` names the date in the error: the due date, or the start date.
export function parseDue(value, what = 'due date') {
  if (value === null || value === undefined) return null;
  const v = String(value).trim().toLowerCase();
  if (v === '' || v === 'none' || v === 'null') return null;
  if (v === 'today') return addDays(0);
  if (v === 'tomorrow' || v === 'tmrw' || v === 'tmr') return addDays(1);
  if (v === 'yesterday') return addDays(-1);
  if (v === 'next week') return addDays(7);
  let m = v.match(/^(?:\+|in\s+)(\d+)\s*(d|days?|w|wks?|weeks?)?$/);
  if (m) return addDays(Number(m[1]) * (m[2]?.startsWith('w') ? 7 : 1));
  m = v.match(/^(?:next\s+)?([a-z]+)$/);
  if (m) {
    const idx = WEEKDAYS.findIndex((w) => m[1].length >= 3 && w.startsWith(m[1]));
    if (idx >= 0) {
      const diff = (idx - nowDate().getDay() + 7) % 7 || 7;
      return addDays(diff);
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, mo, d] = v.split('-').map(Number);
    const date = new Date(y, mo - 1, d);
    if (date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d) return v;
  }
  const monthDay = parseMonthDay(v);
  if (monthDay) return monthDay;
  throw new TodoError(`Unrecognized ${what} "${value}". Use YYYY-MM-DD, today, tomorrow, +3d, a weekday name, or a date like "oct 20".`);
}

function parseYmd(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// Same day-of-month n months later, clamped to the month's length (Jan 31 -> Feb 28).
function addMonths(d, n, day) {
  const out = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(out.getFullYear(), out.getMonth() + 1, 0).getDate();
  out.setDate(Math.min(day, last));
  return out;
}

// Next due date for a repeating task: one interval after `from` (its due date, or
// today if it had none), stepping forward until the result is in the future so a
// long-overdue task doesn't come back already overdue.
export function nextDue(from, repeat) {
  const t0 = today();
  let d = parseYmd(from || t0);
  const anchorDay = d.getDate();
  do {
    switch (repeat) {
      case 'daily': d.setDate(d.getDate() + 1); break;
      case 'weekdays': do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6); break;
      case 'weekly': d.setDate(d.getDate() + 7); break;
      case 'biweekly': d.setDate(d.getDate() + 14); break;
      case 'monthly': d = addMonths(d, 1, anchorDay); break;
      case 'yearly': d = addMonths(d, 12, anchorDay); break;
      default: throw new TodoError(`Invalid repeat "${repeat}"`);
    }
  } while (ymd(d) <= t0);
  return ymd(d);
}

// Reminder time in the user's local time. Accepts "YYYY-MM-DD HH:MM", a day word plus a
// time ("today 15:00", "tomorrow 9am", "fri 14:30"), a bare time (today), a bare day
// (9:00 that day), relative offsets ("+30m", "+2h", "in 2 days"), or an ISO timestamp
// with a zone. Returns an ISO string, or null to clear.
export function parseRemind(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  const v = raw.toLowerCase();
  if (v === '' || v === 'none' || v === 'null') return null;
  const bad = () => new TodoError(`Unrecognized reminder time "${value}". Use "YYYY-MM-DD HH:MM", "tomorrow 9am", "fri 14:30", or "+2h".`);

  let m = v.match(/^(?:\+|in\s+)(\d+)\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?)$/);
  if (m) {
    const ms = { m: 60e3, h: 3600e3, d: 864e5 }[m[2][0]];
    return new Date(nowMs() + Number(m[1]) * ms).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}t[\d:.]+(z|[+-]\d{2}:?\d{2})$/.test(v)) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) throw bad();
    return d.toISOString();
  }

  let day;
  let hour = 9;
  let minute = 0;
  m = v.match(/^(.*?)(?:^|\s+at\s+|\s+|t)(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*(am|pm)?$/);
  if (m && (m[3] !== undefined || m[4])) { // a colon or am/pm is what makes it a time
    try {
      day = m[1].trim() ? parseDue(m[1].trim()) : today();
    } catch {
      throw bad();
    }
    hour = Number(m[2]);
    minute = Number(m[3] || 0);
    if (m[4] === 'pm' && hour < 12) hour += 12;
    if (m[4] === 'am' && hour === 12) hour = 0;
  } else {
    try {
      day = parseDue(v);
    } catch {
      throw bad();
    }
  }
  if (!day || hour > 23 || minute > 59) throw bad();
  const d = parseYmd(day);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

// ---------- validation ----------

function oneOf(field, value, allowed) {
  const v = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  const alias = {
    med: 'medium', normal: 'medium', doing: 'in_progress', complete: 'done', completed: 'done', open: 'todo', you: 'me', user: 'me',
    every_day: 'daily', every_weekday: 'weekdays', every_week: 'weekly', every_2_weeks: 'biweekly', fortnightly: 'biweekly',
    every_month: 'monthly', every_year: 'yearly', annually: 'yearly',
  };
  const resolved = allowed.includes(v) ? v : alias[v];
  if (!allowed.includes(resolved)) throw new TodoError(`Invalid ${field} "${value}". Expected one of: ${allowed.join(', ')}`);
  return resolved;
}

function cleanTags(tags) {
  const list = Array.isArray(tags) ? tags : String(tags ?? '').split(',');
  return [...new Set(list.map((t) => String(t).trim().replace(/^[#@]/, '').toLowerCase()).filter(Boolean))];
}

const cleanText = (v) => (v === null || v === undefined ? '' : String(v)).trim();

function cleanRepeat(v) {
  const s = cleanText(v).toLowerCase();
  return s === '' || s === 'none' || s === 'never' || s === 'null' ? null : oneOf('repeat', s, REPEATS);
}

function cleanSubtaskTitles(list) {
  if (!Array.isArray(list)) throw new TodoError('Subtasks must be a list of titles');
  return list.map((s) => cleanText(s && typeof s === 'object' ? s.title : s).slice(0, 300)).filter(Boolean);
}

// Todo ids: a list (12, "12" or "#12"), or text with commas. Nothing is no ids.
// Whether they name todos is checked against the list (see checkDependencies).
// On a device, a task it made offline is named "~4" (or -4), as in the Go port.
function cleanIds(v, field) {
  if (v === null || v === undefined) return [];
  const list = Array.isArray(v) ? v : String(v).split(',').filter((s) => s.trim());
  return [...new Set(list.map((x) => {
    const m = String(x).trim().replace(/^#/, '').match(/^(~|-)?(\d+)$/);
    if (!m) throw new TodoError(`Invalid ${field} "${x}". Expected todo ids, like 12 or #12.`);
    return m[1] ? -Number(m[2]) : Number(m[2]);
  }))];
}

function cleanEstimate(v) {
  try {
    return parseEstimate(v);
  } catch (e) {
    throw e instanceof QueryError ? new TodoError(e.message) : e;
  }
}

// A link is a URL (http, https, mailto or file) or a path to a file, from / or ~.
function isLink(s) {
  if (/^[/~]/.test(s)) return !/[\r\n]/.test(s);
  if (!/^(https?|mailto|file):/i.test(s) || /\s/.test(s)) return false;
  try {
    return !!new URL(s);
  } catch {
    return false;
  }
}

function cleanLinks(v) {
  if (v === null || v === undefined) return [];
  const list = [...new Set((Array.isArray(v) ? v : [v]).map(cleanText).filter(Boolean))];
  const bad = list.find((link) => link.length > 2000 || !isLink(link));
  if (bad !== undefined) throw new TodoError(`"${bad.slice(0, 100)}" isn't a link. Use a URL that starts with https://, http://, mailto: or file://, or a path to a file that starts with / or ~.`);
  if (list.length > 50) throw new TodoError('A todo can have at most 50 links.');
  return list;
}

// A task's key: a name another program gives the task so that it can find it
// again ("mail-1799…" for a mail follow-up). One line, at most 200 characters,
// any text; empty clears it. No two tasks that aren't deleted share one (see
// checkKey). Not the idempotency key of a request, which is kept on activity.
function cleanKey(v) {
  const s = cleanText(v);
  if (!s) return null;
  if (s.length > 200) throw new TodoError('A key can be at most 200 characters.');
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new TodoError('A key must be one line of text, with no control characters.');
  return s;
}

// The value of whichever of two names for a field the input uses.
const either = (input, a, b) => (a in input ? input[a] : input[b]);

// Normalizes the user-editable fields of a todo. Unknown keys are ignored.
export function cleanFields(input) {
  const out = {};
  if ('title' in input) {
    const title = cleanText(input.title);
    if (!title) throw new TodoError('Title cannot be empty');
    out.title = title.slice(0, 500);
  }
  if ('notes' in input) out.notes = cleanText(input.notes);
  if ('status' in input) out.status = oneOf('status', input.status, STATUSES);
  if ('priority' in input) out.priority = oneOf('priority', input.priority, PRIORITIES);
  if ('assignee' in input) out.assignee = oneOf('assignee', input.assignee, ASSIGNEES);
  if ('due' in input) out.due = parseDue(input.due);
  if ('project' in input) out.project = cleanText(input.project) || null;
  if ('tags' in input) out.tags = cleanTags(input.tags);
  if ('repeat' in input) out.repeat = cleanRepeat(input.repeat);
  if ('remindAt' in input || 'remind_at' in input) out.remindAt = parseRemind(input.remindAt ?? input.remind_at);
  if ('dependsOn' in input || 'depends_on' in input) out.dependsOn = cleanIds(either(input, 'dependsOn', 'depends_on'), 'depends_on');
  if ('startDate' in input || 'start_date' in input) out.startDate = parseDue(either(input, 'startDate', 'start_date'), 'start date');
  if ('estimate' in input) out.estimateMinutes = cleanEstimate(input.estimate);
  else if ('estimateMinutes' in input) {
    const v = input.estimateMinutes;
    if (v !== null && !Number.isInteger(v)) throw new TodoError('estimateMinutes must be a whole number of minutes, or null.');
    out.estimateMinutes = cleanEstimate(v);
  }
  if ('waitingOn' in input || 'waiting_on' in input) out.waitingOn = cleanText(either(input, 'waitingOn', 'waiting_on')).slice(0, 300) || null;
  if ('links' in input) out.links = cleanLinks(input.links);
  if ('key' in input) out.key = cleanKey(input.key);
  return out;
}

// A key names one task: a change that would give a second task (not deleted,
// done or not) a key another already has is refused. Only where the change is
// made (live): two devices that each gave a key offline both keep it, and
// GET /tasks?key= lists both.
function checkKey(db, todo, key) {
  if (!key) return;
  const other = db.todos.find((t) => t !== todo && t.key === key);
  if (other) throw new TodoError(`#${other.id} "${other.title}" already has the key "${key}". A key names one task.`);
}

// Whether a todo's dates make sense together.
function checkDates(todo) {
  if (todo.startDate && todo.due && todo.startDate > todo.due) {
    throw new TodoError(`The start date (${todo.startDate}) is after the due date (${todo.due}). A todo can't start after it is due: change one of them.`);
  }
}

// The chain of dependencies that leads from todo `from` to todo `to`, as ids
// ([from, ..., to]), or null if none does.
function chain(index, from, to) {
  const seen = new Set();
  const walk = (id) => {
    if (id === to) return [id];
    if (seen.has(id)) return null;
    seen.add(id);
    for (const next of index.get(id)?.dependsOn || []) {
      const rest = walk(next);
      if (rest) return [id, ...rest];
    }
    return null;
  };
  return walk(from);
}

// Checks that `todo` can depend on each of `ids`: each is a todo, not this one, and
// none of them already depends on this one, directly or through others. That would
// be a loop in which each waits for the other and none can ever be ready.
function checkDependencies(db, todo, ids) {
  const index = taskIndex(db.todos);
  for (const id of ids) {
    if (id === todo.id) throw new TodoError(`#${todo.id} can't depend on itself.`);
    if (!index.has(id)) throw new TodoError(`Can't depend on #${id}: there is no todo #${id}.`);
    const loop = chain(index, id, todo.id);
    if (loop) {
      throw new TodoError(`Can't make #${todo.id} depend on #${id}: #${id} already depends on #${todo.id} (${loop.map((n) => `#${n}`).join(' → ')}), so that would be a loop.`);
    }
  }
}

// While folding, a dependency that no longer fits (its todo was deleted on
// another device, or two devices together made a loop) is left out, and the
// todo's activity says why. Returns the ids that fit.
function dependenciesThatFit(db, todo, ids, notes) {
  return ids.filter((id) => {
    try {
      checkDependencies(db, todo, [id]);
      return true;
    } catch (e) {
      notes.push(`#${todo.id} depends on #${id} not added: ${e.message.replace(/^Can't[^:]*: /, '')}`);
      return false;
    }
  });
}

// "#7 "Buy paint"", or "#7" for a todo that is no longer there.
function named(db, id) {
  const t = db.todos.find((x) => x.id === id);
  return t ? `#${id} "${t.title}"` : `#${id}`;
}

function describeDependencies(db, from, to) {
  const added = to.filter((id) => !from.includes(id));
  const removed = from.filter((id) => !to.includes(id));
  return [
    added.length && `now depends on ${added.map((id) => named(db, id)).join(', ')}`,
    removed.length && `no longer depends on ${removed.map((id) => named(db, id)).join(', ')}`,
  ].filter(Boolean);
}

const numberOf = (id) => Number(String(id).replace(/^#/, ''));

function findIn(db, id) {
  const n = ref('task', numberOf(id));
  const todo = db.todos.find((t) => t.id === n);
  if (!todo) throw new NotFoundError(`No todo with id #${id}`);
  return todo;
}

// Every todo carries `rev`, bumped on each change to it. A writer that passes the
// revision it last saw (`ifRev`) is refused if someone else got there first.
function checkRev(todo, ifRev) {
  if (ifRev !== undefined && ifRev !== null && Number(ifRev) !== todo.rev) throw new ConflictError(todo);
}

// An activity entry. `via` names the device or client when the change did not come
// from the Mac app itself, e.g. { by: 'me', via: 'iPhone' }. `key` is the
// idempotency key of the request that made the change, if it had one.
function entry(at, by, kind, text, via, key) {
  return { at, by, kind, text, ...(via ? { via } : {}), ...(key ? { key } : {}) };
}

// A client that might send the same change twice (a retry after the answer was
// lost) gives it a key. The key is kept on the activity entries the change wrote,
// and a second request with the same key changes nothing.
const alreadyDone = (todo, key) => !!key && todo.activity.some((a) => a.key === key);

// Who last set a todo's title or notes, and when: a change from another device
// that didn't know of it keeps the value it replaces as a conflict copy.
const setByKey = (n, field) => `${n}.${field}`;
function noteSetter(meta, n, field, ctx) {
  meta.setBy[setByKey(n, field)] = { uid: ctx.uid, by: ctx.by, ...(ctx.via ? { via: ctx.via } : {}), at: ctx.at };
}

// A todo that was deleted is kept, to be restored, with the changes that came
// after it from devices that didn't know. Folding such a change keeps it there.
function findOrKeep(state, id, ctx) {
  const db = state.todos;
  const n = ref('task', numberOf(id));
  const todo = db.todos.find((t) => t.id === n);
  if (todo) return todo;
  const gone = state.meta.deleted[n];
  if (gone && !ctx.live) {
    // Kept with the numbers the hub gave it, to be applied again as it was.
    const ev = ctx.num && !ctx.ev.p?.num ? { ...ctx.ev, p: { ...ctx.ev.p, num: ctx.num } } : ctx.ev;
    gone.after.push(structuredClone(ev));
    const where = state.meta.names[ctx.device] ?? ctx.device;
    throw new NotFoundError(`Changed on ${where} after #${n} was deleted${gone.where ? ` on ${gone.where}` : ''}.`);
  }
  throw new NotFoundError(`No todo with id #${id}`);
}

// ---------- operations ----------

export function getTodo(id) {
  return findIn(load(), id);
}

// Options: `via` labels the activity with a device or client name; `key` makes the
// call safe to repeat (a second call with the same key returns the task already created).
export function createTodo(input, by, { via, key } = {}) {
  if (!('title' in input)) throw new TodoError('Title is required');
  const fields = cleanFields(input);
  const subtasks = cleanSubtaskTitles(input.subtasks ?? []);
  const comment = cleanText(input.comment);
  return commit('task.create', { fields, ...(subtasks.length ? { subtasks } : {}), ...(comment ? { comment } : {}) }, { by, via, key });
}

defineKind('task.create', {
  domains: ['todos'],
  apply(state, p, ctx) {
    const db = state.todos;
    const { by, via, key } = ctx;
    const repeated = key && db.todos.find((t) => alreadyDone(t, key));
    if (repeated) return new Unchanged(repeated);
    const fields = structuredClone(p.fields);
    // A device names a task it made offline by its provisional number until the hub numbers it.
    if (fields.dependsOn) fields.dependsOn = fields.dependsOn.map((d) => ref('task', d));
    const ts = now();
    const todo = {
      id: db.nextId++,
      title: fields.title,
      notes: '',
      status: 'todo',
      priority: 'medium',
      due: null,
      project: null,
      tags: [],
      assignee: 'me',
      subtasks: (p.subtasks ?? []).map((title, i) => ({ id: i + 1, title, done: false })),
      repeat: null,
      remindAt: null,
      remindedAt: null,
      dependsOn: [],
      startDate: null,
      estimateMinutes: null,
      waitingOn: null,
      waitingSince: null,
      links: [],
      rev: 1,
      createdBy: by,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
      activity: [entry(ts, by, 'event', 'created this task', via, key)],
      ...fields,
    };
    if (todo.status === 'done') todo.completedAt = ts;
    if (todo.waitingOn) todo.waitingSince = ts;
    if (ctx.live) {
      checkDependencies(db, todo, todo.dependsOn);
      checkDates(todo);
      checkKey(db, todo, todo.key);
    } else {
      const notes = [];
      todo.dependsOn = dependenciesThatFit(db, todo, todo.dependsOn, notes);
      if (notes.length) todo.activity.push(entry(ts, by, 'event', notes.join(' · '), via));
    }
    if (p.comment) todo.activity.push(entry(ts, by, 'comment', p.comment, via, key));
    db.todos.push(todo);
    for (const f of ['title', 'notes']) if (f in fields) noteSetter(state.meta, todo.id, f, ctx);
    return todo;
  },
});

function describeChange(key, from, to) {
  switch (key) {
    case 'status': return `moved ${STATUS_LABELS[from]} → ${STATUS_LABELS[to]}`;
    case 'notes': return 'edited notes';
    case 'title': return `renamed to "${to}"`;
    case 'tags': return to.length ? `set tags ${to.map((t) => '@' + t).join(' ')}` : 'cleared tags';
    case 'assignee': return `assigned to ${to === 'me' ? 'you' : 'Claude'}`;
    case 'repeat': return to ? `set to repeat ${REPEAT_LABELS[to]}` : 'stopped repeating';
    case 'remindAt': return to ? `set a reminder for ${localStamp(to)}` : 'cleared the reminder';
    case 'startDate': return to ? `set the start date to ${to}` : 'cleared the start date';
    case 'key': return to ? `set the key to ${to}` : 'cleared the key';
    case 'estimateMinutes': return to ? `set the estimate to ${formatEstimate(to)}` : 'cleared the estimate';
    case 'waitingOn': return !to ? `stopped waiting on ${from}` : from ? `now waiting on ${to}` : `waiting on ${to}`;
    case 'links': {
      const added = to.filter((l) => !from.includes(l));
      const removed = from.filter((l) => !to.includes(l));
      if (!added.length && !removed.length) return 'reordered links';
      const list = (links) => links.join(', ');
      return [added.length && `added link${added.length > 1 ? 's' : ''} ${list(added)}`, removed.length && `removed link${removed.length > 1 ? 's' : ''} ${list(removed)}`].filter(Boolean).join(' · ');
    }
    default: return to === null ? `cleared ${key}` : `set ${key} to ${to}`;
  }
}

// The dependencies a patch leaves a todo with: dependsOn replaces the list, then
// add_depends_on and remove_depends_on (ids) add to it and take from it.
function dependenciesAfter(todo, fields, ops) {
  let ids = 'dependsOn' in fields ? fields.dependsOn : todo.dependsOn;
  if (ops.add) ids = [...new Set([...ids, ...ops.add])];
  if (ops.remove) {
    const missing = ops.remove.find((id) => !ids.includes(id));
    if (missing !== undefined) throw new TodoError(`#${todo.id} doesn't depend on #${missing}, so there is nothing to remove.`);
    ids = ids.filter((id) => !ops.remove.includes(id));
  }
  return ids;
}

const SUBTASK_OPS = ['add_subtasks', 'rename_subtask', 'check_subtasks', 'uncheck_subtasks', 'remove_subtasks'];

// Subtask edits, applied inside a change. Keys on the patch:
//   add_subtasks: [titles]   check_subtasks / uncheck_subtasks / remove_subtasks: [ids]
//   rename_subtask: { id, title }
// While folding, an edit to a subtask that another device removed is left out.
function applySubtaskOps(todo, patch, changes, live) {
  const quoted = (list) => list.map((s) => `"${s.title}"`).join(', ');
  const pick = (ids) => (Array.isArray(ids) ? ids : [ids]).flatMap((id) => {
    const sub = todo.subtasks.find((s) => s.id === Number(id));
    if (!sub && live) throw new TodoError(`Todo #${todo.id} has no subtask ${id}`);
    return sub ? [sub] : [];
  });

  if (patch.add_subtasks) {
    let nextId = Math.max(0, ...todo.subtasks.map((s) => s.id)) + 1;
    const added = patch.add_subtasks.map((title) => ({ id: nextId++, title, done: false }));
    todo.subtasks.push(...added);
    if (added.length) changes.push(`added subtask${added.length > 1 ? 's' : ''} ${quoted(added)}`);
  }
  if (patch.rename_subtask) {
    const [sub] = pick(patch.rename_subtask.id);
    const { title } = patch.rename_subtask;
    if (sub && title !== sub.title) {
      changes.push(`renamed subtask "${sub.title}" to "${title}"`);
      sub.title = title;
    }
  }
  for (const [key, done, verb] of [['check_subtasks', true, 'checked off'], ['uncheck_subtasks', false, 'unchecked']]) {
    if (!patch[key]) continue;
    const hit = pick(patch[key]).filter((s) => s.done !== done);
    for (const sub of hit) sub.done = done;
    if (hit.length) changes.push(`${verb} ${quoted(hit)}`);
  }
  if (patch.remove_subtasks) {
    const gone = pick(patch.remove_subtasks);
    todo.subtasks = todo.subtasks.filter((s) => !gone.includes(s));
    if (gone.length) changes.push(`removed subtask${gone.length > 1 ? 's' : ''} ${quoted(gone)}`);
  }
}

// The subtask edits of a patch, cleaned, as an event carries them.
function cleanSubtaskOps(patch) {
  const out = {};
  if (patch.add_subtasks) out.add_subtasks = cleanSubtaskTitles(patch.add_subtasks);
  if (patch.rename_subtask) {
    const title = cleanText(patch.rename_subtask.title).slice(0, 300);
    if (!title) throw new TodoError('Subtask title cannot be empty');
    out.rename_subtask = { id: patch.rename_subtask.id, title };
  }
  for (const key of ['check_subtasks', 'uncheck_subtasks', 'remove_subtasks']) if (patch[key]) out[key] = patch[key];
  return out;
}

// Creates the next occurrence of a repeating todo that was just completed. The
// completed one stops repeating (it stays in Done as history); the copy carries
// the repeat forward with a fresh checklist, and its reminder and start date move
// as far as its due date did. It keeps the estimate and the links, and starts
// out depending on nothing and waiting on nothing.
function spawnNext(state, todo, ts, by, via) {
  const db = state.todos;
  const due = nextDue(todo.due, todo.repeat);
  const days = Math.round((parseYmd(due) - parseYmd(todo.due || today())) / 864e5);
  let remindAt = null;
  if (todo.remindAt) {
    const shifted = new Date(todo.remindAt);
    shifted.setDate(shifted.getDate() + days);
    if (shifted.getTime() > realNow()) remindAt = shifted.toISOString();
  }
  const next = {
    ...structuredClone(todo),
    id: db.nextId++,
    status: 'todo',
    due,
    subtasks: todo.subtasks.map((s) => ({ ...s, done: false })),
    remindAt,
    remindedAt: null,
    dependsOn: [],
    startDate: todo.startDate ? dayAfter(todo.startDate, days) : null,
    waitingOn: null,
    waitingSince: null,
    rev: 1,
    createdAt: ts,
    updatedAt: ts,
    completedAt: null,
    activity: [entry(ts, by, 'event', `created this task (repeats ${REPEAT_LABELS[todo.repeat]}, follows #${todo.id})`, via)],
  };
  // A key names one task: the one completed keeps it.
  delete next.key;
  db.todos.push(next);
  state.meta.nextOf[todo.id] = next.id;
  for (const f of ['title', 'notes']) {
    const setter = state.meta.setBy[setByKey(todo.id, f)];
    if (setter) state.meta.setBy[setByKey(next.id, f)] = setter;
  }
  todo.repeat = null;
  return next;
}

// Returns { todo, next, unblocked }: `next` is the new occurrence when completing a
// repeating todo, else null. `unblocked` lists the open todos that were waiting for
// this one to be done and now depend on nothing unfinished (whether they are ready
// also depends on their start date, waiting and status: see isReady in query.js).
// Besides the fields, the patch can carry subtask edits (see applySubtaskOps) and
// add_depends_on / remove_depends_on: ids to add to the dependencies, or take away.
// Options: `ifRev` refuses the write (ConflictError) unless the todo is still at that
// revision; `via` labels the activity entries with a device or client name; `key`
// makes the call safe to repeat (a second call with the same key changes nothing,
// and is not a conflict even though the first one moved the revision on).
export function updateTodo(id, patch, by, { ifRev, via, key } = {}) {
  const fields = cleanFields(patch);
  const comment = cleanText(patch.comment);
  const ops = {
    ...('add_depends_on' in patch ? { add: cleanIds(patch.add_depends_on, 'add_depends_on') } : {}),
    ...('remove_depends_on' in patch ? { remove: cleanIds(patch.remove_depends_on, 'remove_depends_on') } : {}),
  };
  const subs = cleanSubtaskOps(patch);
  const p = { task: numberOf(id), fields, ...(comment ? { comment } : {}), ...(Object.keys(subs).length ? { subs } : {}), ...(Object.keys(ops).length ? { ops } : {}) };
  if (Number.isNaN(p.task)) throw new NotFoundError(`No todo with id #${id}`);
  return commit('task.set', p, { by, via, key, ifRev });
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

defineKind('task.set', {
  domains: ['todos'],
  apply(state, p, ctx) {
    const db = state.todos;
    const { by, via, key } = ctx;
    const todo = findOrKeep(state, p.task, ctx);
    if (alreadyDone(todo, key)) return new Unchanged({ todo, next: null, unblocked: [] });
    checkRev(todo, ctx.ifRev);
    if (p.files) return applyFromFile(state, todo, p, ctx);
    const ts = now();
    const changes = [];
    const fields = structuredClone(p.fields);
    delete fields.dependsOn;
    const becameDone = fields.status === 'done' && todo.status !== 'done';

    // Dependencies are kept per pair: what this change added and took away, as its
    // writer saw the list, so that another device's additions meanwhile stay.
    if (ctx.live && ('dependsOn' in p.fields || p.ops)) {
      const list = dependenciesAfter(todo, p.fields, p.ops ?? {});
      checkDependencies(db, todo, list.filter((d) => !todo.dependsOn.includes(d)));
      p.deps = { add: list.filter((d) => !todo.dependsOn.includes(d)), remove: todo.dependsOn.filter((d) => !list.includes(d)), list };
    }
    const notes = [];
    if (p.deps) {
      // By the numbers they have now: a task the writer made offline was named provisionally.
      const r = (d) => ref('task', d);
      const deps = { add: p.deps.add.map(r), remove: p.deps.remove.map(r), list: p.deps.list.map(r) };
      let list = todo.dependsOn.filter((d) => !deps.remove.includes(d));
      const adding = deps.add.filter((d) => !list.includes(d));
      list = [...list, ...(ctx.live ? adding : dependenciesThatFit(db, todo, adding, notes))];
      if (same([...list].sort(), [...deps.list].sort())) list = [...deps.list];
      changes.push(...describeDependencies(db, todo.dependsOn, list));
      todo.dependsOn = list;
    }

    // Each field takes the value of the change that set it last. A title or notes
    // set by a device that didn't know of the last change keeps the value it
    // replaces as a conflict copy.
    if (ctx.live) {
      for (const f of ['title', 'notes']) {
        if (f in fields) (p.base ??= {})[f] = state.meta.setBy[setByKey(todo.id, f)]?.uid ?? null;
      }
    }
    if (ctx.live && 'key' in fields && fields.key !== todo.key) checkKey(db, todo, fields.key);
    for (const [field, value] of Object.entries(fields)) {
      if (same(todo[field], value)) continue;
      if (field === 'title' || field === 'notes') keepCopy(state, todo, field, p.base?.[field] ?? null, ctx);
      // A reminder's time is written in the activity as a local time: the writer's.
      changes.push(field === 'remindAt' ? inZone(ctx.zone, () => describeChange(field, todo[field], value)) : describeChange(field, todo[field], value));
      if (field === 'status') todo.completedAt = value === 'done' ? ts : null;
      if (field === 'remindAt') todo.remindedAt = null;
      if (field === 'waitingOn' && !(value && todo.waitingOn)) todo.waitingSince = value ? ts : null; // a new wait starts now; rewording one doesn't
      todo[field] = value;
    }
    for (const f of ['title', 'notes']) if (f in fields) noteSetter(state.meta, todo.id, f, ctx);
    if (ctx.live) checkDates(todo);
    else crossedDates(todo, fields, changes, ctx);
    applySubtaskOps(todo, p.subs ?? {}, changes, ctx.live);
    let next = null;
    if (becameDone && todo.repeat) {
      next = inZone(ctx.zone, () => spawnNext(state, todo, ts, by, via)); // its dates are the writer's local ones
      changes.push(`next occurrence is #${next.id}, due ${next.due}`);
    }
    changes.push(...notes);
    if (changes.length) todo.activity.push(entry(ts, by, 'event', changes.join(' · '), via, key));
    if (p.comment) todo.activity.push(entry(ts, by, 'comment', p.comment, via, key));
    if (changes.length || p.comment) {
      todo.updatedAt = ts;
      todo.rev += 1;
    }
    let unblocked = [];
    if (becameDone && ctx.live) {
      const index = taskIndex(db.todos);
      unblocked = db.todos.filter((t) => t.status !== 'done' && t.dependsOn.includes(todo.id) && !blockedBy(t, index).length);
    }
    return { todo, next, unblocked };
  },
});

// A start date after the due date, from two devices that each moved one: the
// later change stands, and the other date is cleared, so no device is left with
// a todo the API would refuse.
function crossedDates(todo, fields, changes, ctx) {
  if (!(todo.startDate && todo.due && todo.startDate > todo.due)) return;
  const where = ctx.state.meta.names[ctx.device] ?? ctx.device;
  if ('startDate' in fields && !('due' in fields)) {
    changes.push(`due date ${todo.due} cleared: it was before the start date set on ${where}`);
    todo.due = null;
  } else {
    changes.push(`start date ${todo.startDate} cleared: it was after the due date set on ${where}`);
    todo.startDate = null;
  }
}

// Keeps the value a change replaces when the change didn't know of it: its writer
// based it on another change to the same field. Every device keeps the same
// copies, to be shown and settled (see settleConflict).
function keepCopy(state, todo, field, base, ctx) {
  const setter = state.meta.setBy[setByKey(todo.id, field)];
  if ((setter?.uid ?? null) === base) return;
  const copies = (state.meta.conflicts[todo.id] ??= []);
  if (copies.some((c) => c.field === field && c.value === todo[field])) return;
  copies.push({
    id: Math.max(0, ...copies.map((c) => c.id)) + 1,
    field,
    value: todo[field],
    by: setter?.by ?? null,
    ...(setter?.via ? { via: setter.via } : {}),
    device: setter?.uid ? setter.uid.slice(0, setter.uid.lastIndexOf(':')) : null,
    at: setter?.at ?? null,
    uid: setter?.uid ?? null,
  });
}

// A change an older copy of the app wrote to todos.json directly: its fields as
// it left them, its subtasks, the dependencies it added and took away, and the
// activity entries it wrote, word for word.
function applyFromFile(state, todo, p, ctx) {
  const db = state.todos;
  const notes = [];
  for (const [field, value] of Object.entries(p.fields)) {
    if (field === 'title' || field === 'notes') {
      keepCopy(state, todo, field, p.base?.[field] ?? null, ctx);
      noteSetter(state.meta, todo.id, field, ctx);
    }
    todo[field] = structuredClone(value);
  }
  if (p.subtasks) todo.subtasks = structuredClone(p.subtasks);
  if (p.deps) {
    const kept = todo.dependsOn.filter((d) => !p.deps.remove.includes(d));
    const adding = p.deps.add.filter((d) => !kept.includes(d));
    todo.dependsOn = [...kept, ...dependenciesThatFit(db, todo, adding, notes)];
  }
  for (const e of p.entries ?? []) todo.activity.push(structuredClone(e));
  if (notes.length) todo.activity.push(entry(now(), ctx.by, 'event', notes.join(' · '), ctx.via));
  todo.updatedAt = now();
  todo.rev += 1;
  return { todo, next: null, unblocked: [] };
}

// ---------- reminders ----------

// Open todos whose reminder time has passed and hasn't been delivered yet.
export function pendingReminders(todos, at = Date.now()) {
  return todos.filter((t) => t.status !== 'done' && t.remindAt && !t.remindedAt && Date.parse(t.remindAt) <= at);
}

// Records that reminders were delivered. Deliberately leaves updatedAt and the
// activity log alone. Each names the reminder time it was for: a reminder changed
// meanwhile, on another device, fires again.
export function markReminded(ids) {
  const todos = part('todos').todos;
  const tasks = ids.map((id) => {
    const t = todos.find((x) => x.id === id);
    return { task: id, remindAt: t?.remindAt ?? null };
  });
  return commit('task.reminded', { tasks });
}

defineKind('task.reminded', {
  domains: ['todos'],
  apply(state, p) {
    const ts = now();
    for (const { task, remindAt } of p.tasks) {
      const t = state.todos.todos.find((x) => x.id === ref('task', task));
      if (t && t.remindAt === remindAt) t.remindedAt = ts;
    }
  },
});

// Todos that depended on the deleted one no longer do, and say so in their
// activity, credited to `by` (and `via`) as the deletion was. The todo itself is
// kept in the history, and can be restored (restoreTodo).
export function deleteTodo(id, { ifRev, by = 'me', via } = {}) {
  const task = numberOf(id);
  if (Number.isNaN(task)) throw new NotFoundError(`No todo with id #${id}`);
  return commit('task.delete', { task }, { by, via, ifRev });
}

defineKind('task.delete', {
  domains: ['todos'],
  apply(state, p, ctx) {
    const db = state.todos;
    const todo = findIn(db, p.task);
    checkRev(todo, ctx.ifRev);
    db.todos = db.todos.filter((t) => t !== todo);
    const ts = now();
    state.meta.deleted[todo.id] = {
      task: structuredClone(todo), at: ts, by: ctx.by, ...(ctx.via ? { via: ctx.via } : {}), uid: ctx.uid,
      where: state.meta.names[ctx.device] ?? null, after: [],
    };
    for (const t of db.todos.filter((x) => x.dependsOn.includes(todo.id))) {
      t.dependsOn = t.dependsOn.filter((d) => d !== todo.id);
      t.activity.push(entry(ts, ctx.by, 'event', `no longer depends on #${todo.id} "${todo.title}", which was deleted`, ctx.via));
      t.updatedAt = ts;
      t.rev += 1;
    }
    return todo;
  },
});

// The todos deleted, newest first: { id, title, deletedAt, by, via, edits }, where
// `edits` counts the changes made to it elsewhere after it was deleted.
export function deletedTodos() {
  const gone = current().meta.deleted;
  return Object.values(gone)
    .map((d) => ({ id: d.task.id, title: d.task.title, deletedAt: d.at, by: d.by, ...(d.via ? { via: d.via } : {}), edits: d.after.length }))
    .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt) || b.id - a.id);
}

// Brings a deleted todo back, with the changes made to it elsewhere after it was
// deleted, in the order they were made. The todos that depended on it don't
// depend on it again: that was a change to them, and it stands.
export function restoreTodo(id, by = 'me', { via, key } = {}) {
  const task = numberOf(id);
  if (Number.isNaN(task)) throw new NotFoundError(`No deleted todo #${id}`);
  return commit('task.restore', { task }, { by, via, key });
}

defineKind('task.restore', {
  domains: ['todos'],
  apply(state, p, ctx) {
    const db = state.todos;
    const n = ref('task', p.task);
    const gone = state.meta.deleted[n];
    if (!gone) throw new NotFoundError(`No deleted todo #${p.task}`);
    if (db.todos.some((t) => t.id === n)) throw new TodoError(`#${n} is not deleted.`);
    delete state.meta.deleted[n];
    const todo = gone.task;
    const ts = now();
    todo.activity.push(entry(ts, ctx.by, 'event', 'restored this task', ctx.via, ctx.key));
    todo.rev += 1;
    todo.updatedAt = ts;
    const i = db.todos.findIndex((t) => t.id > n);
    db.todos.splice(i < 0 ? db.todos.length : i, 0, todo);
    for (const ev of gone.after) applyEvent(state, ev, {});
    return db.todos.find((t) => t.id === n);
  },
});

// ---------- conflict copies ----------

// The conflict copies a todo has: [{ id, field, value, by, via, device, at }].
export function conflictsOf(id) {
  const state = current();
  const todo = findIn(state.todos, id);
  return structuredClone(state.meta.conflicts[todo.id] ?? []);
}

// How many conflict copies each todo that has any has: { id: n }.
export function copyCounts() {
  return Object.fromEntries(Object.entries(current().meta.conflicts).map(([id, list]) => [id, list.length]));
}

// Settles a field's copies: `keep` is a copy's id (that value becomes the field's)
// or "current" (the value stays); `drop` lists copies to drop and leaves the rest.
export function settleConflict(id, { field, keep, drop } = {}, by = 'me', { via, key } = {}) {
  const task = numberOf(id);
  if (Number.isNaN(task)) throw new NotFoundError(`No todo with id #${id}`);
  if (keep === undefined && !Array.isArray(drop)) throw new TodoError('Say which copy to keep ("keep": its id, or "current"), or which to drop ("drop": [ids]).');
  return commit('task.settle', { task, ...(field ? { field } : {}), ...(keep !== undefined ? { keep } : {}), ...(drop ? { drop } : {}) }, { by, via, key });
}

defineKind('task.settle', {
  domains: ['todos'],
  apply(state, p, ctx) {
    const todo = findOrKeep(state, p.task, ctx);
    const copies = state.meta.conflicts[todo.id] ?? [];
    const ts = now();
    let left = copies;
    let field = null; // the field it settles, when it keeps a value
    if (p.keep !== undefined && p.keep !== 'current') {
      const copy = copies.find((c) => c.id === Number(p.keep));
      // Folding, a copy another device's settle already took is no reason to refuse:
      // the value this settle chose is in it (below).
      if (!copy && (ctx.live || p.value === undefined)) throw new NotFoundError(`#${todo.id} has no conflict copy ${p.keep}.`);
      field = copy?.field ?? p.field;
      left = copies.filter((c) => c.field !== field);
      if (copy && todo[copy.field] !== copy.value) {
        todo.activity.push(entry(ts, ctx.by, 'event', `${describeChange(copy.field, todo[copy.field], copy.value)} (kept the copy from ${state.meta.names[copy.device] ?? copy.device ?? 'another device'})`, ctx.via, ctx.key));
        todo[copy.field] = copy.value;
        noteSetter(state.meta, todo.id, copy.field, ctx);
        todo.rev += 1;
        todo.updatedAt = ts;
      }
    } else if (p.keep === 'current') {
      if (!p.field) throw new TodoError('Say which field\'s copies to settle: "title" or "notes".');
      field = p.field;
      left = copies.filter((c) => c.field !== p.field);
    }
    if (p.drop) left = left.filter((c) => !p.drop.map(Number).includes(c.id));
    if (left.length === copies.length && p.keep === undefined) return new Unchanged(structuredClone(copies));
    if (left.length) state.meta.conflicts[todo.id] = left;
    else delete state.meta.conflicts[todo.id];
    if (field && ctx.live) {
      // What it settled on, so that the later of two settles wins (docs/SYNC.md §6).
      p.field = field;
      p.value = todo[field];
    } else if (field && p.value !== undefined && todo[field] !== p.value) {
      // The field changed meanwhile on another device, earlier in the order (it
      // settled the same copies differently, or edited the field): this settle is
      // the later change and wins, and the value it replaces is kept as a copy.
      keepCopy(state, todo, field, ctx.uid, ctx);
      todo.activity.push(entry(ts, ctx.by, 'event', `${describeChange(field, todo[field], p.value)} (settled on ${state.meta.names[ctx.device] ?? ctx.device})`, ctx.via, ctx.key));
      todo[field] = p.value;
      noteSetter(state.meta, todo.id, field, ctx);
      todo.rev += 1;
      todo.updatedAt = ts;
    }
    return state.meta.conflicts[todo.id] ?? [];
  },
});

// ---------- queries ----------

// What to list and in what order is decided in query.js, the same rules the
// dashboard and the API use.
// filters: { status: 'open'|'all'|'done'|<status>|[statuses], project, tag, tagMode, priority,
//            assignee, query, due, overdue, start, hasStart, ready, blockedByDeps, waiting, sort, limit }
// project, tag and priority take one value or a list, any of which will do. A
// project of "" is no filter at all, as it always was here; in a list, it is no project.
// hasStart and blockedByDeps can also be given as has_start and blocked_by_deps.
// Each todo comes with what is worked out about it (see withReadiness in query.js).
export function listTodos(filters = {}) {
  const db = load();
  const t0 = today();
  const s = filters.status ?? 'open';
  const status = s === 'all' || s === 'open' ? s : (Array.isArray(s) ? s : [s]).map((x) => oneOf('status', x, STATUSES));
  const several = (v) => (Array.isArray(v) ? v : String(v).split(','));
  const filter = {
    status,
    project: Array.isArray(filters.project) ? filters.project : filters.project || null,
    tag: filters.tag,
    tagMode: filters.tagMode,
    priority: filters.priority ? several(filters.priority).map((p) => oneOf('priority', p, PRIORITIES)) : null,
    assignee: filters.assignee ? oneOf('assignee', filters.assignee, ASSIGNEES) : null,
    q: filters.query,
    due: filters.due || (filters.overdue ? 'overdue' : null),
    start: filters.start,
    hasStart: filters.hasStart ?? filters.has_start,
    ready: filters.ready,
    blockedByDeps: filters.blockedByDeps ?? filters.blocked_by_deps,
    waiting: filters.waiting,
  };
  const list = selectTasks(withReadiness(db.todos, t0), { filter, sort: filters.sort }, t0);
  return { todos: filters.limit ? list.slice(0, Number(filters.limit)) : list, total: list.length, summary: summarize(db.todos) };
}

// Every todo, or one, with what is worked out about it (see withReadiness in query.js).
export const todosWithReadiness = (todos = load().todos) => withReadiness(todos, today());

export function todoWithReadiness(id) {
  const todos = load().todos;
  const n = findIn({ todos }, id).id;
  return todosWithReadiness(todos).find((t) => t.id === n);
}

// Open todos grouped by when they are due. The menu bar item shows the first four
// groups; the API returns all five. The first two are the Today view's (see
// query.js), here in the list's usual order.
export function dueGroups(todos) {
  const t0 = today();
  const week = addDays(7);
  const open = sortTasks(todos.filter((t) => t.status !== 'done'));
  const byDue = (a, b) => a.due.localeCompare(b.due);
  const now = todayView(todos, t0, DEFAULT_SORT);
  return {
    overdue: now.overdue,
    today: now.today,
    upcoming: open.filter((t) => t.due && t.due > t0 && t.due <= week).sort(byDue), // the next 7 days
    undated: open.filter((t) => !t.due),
    later: open.filter((t) => t.due && t.due > week).sort(byDue),
  };
}

// What the daily summary notification says: { title, body, tasks }, or null when
// nothing is due today or overdue. Like the Today view, it counts only what is ready.
export function dailySummary(todos) {
  const t0 = today();
  const index = taskIndex(todos);
  const tasks = todos.filter((t) => t.status !== 'done' && t.due && t.due <= t0 && isReady(t, index, t0));
  if (!tasks.length) return null;
  const overdue = tasks.filter((t) => t.due < t0).length;
  const dueToday = tasks.length - overdue;
  const title = [dueToday && `${dueToday} due today`, overdue && `${overdue} overdue`].filter(Boolean).join(' · ');
  const more = tasks.length > 4 ? `, and ${tasks.length - 4} more` : '';
  return { title, body: tasks.slice(0, 4).map((t) => t.title).join(', ') + more, tasks };
}

// The tiles' counts. Overdue and due today are the Today view's two groups, so
// the Dock badge and the menu bar count exactly what that view lists: only what is
// ready. `blocked` counts the status; blocked_by_deps the open todos that depend on
// one that isn't done.
export function summarize(todos) {
  const t0 = today();
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  const open = todos.filter((t) => t.status !== 'done');
  const now = todayView(todos, t0);
  const index = taskIndex(todos);
  return {
    open: open.length,
    in_progress: open.filter((t) => t.status === 'in_progress').length,
    blocked: open.filter((t) => t.status === 'blocked').length,
    overdue: now.overdue.length,
    due_today: now.today.length,
    claude: open.filter((t) => t.assignee === 'claude').length,
    done_7d: todos.filter((t) => t.status === 'done' && t.completedAt >= weekAgo).length,
    ready: open.filter((t) => isReady(t, index, t0)).length,
    blocked_by_deps: open.filter((t) => blockedBy(t, index).length).length,
    waiting: open.filter(isWaiting).length,
  };
}
