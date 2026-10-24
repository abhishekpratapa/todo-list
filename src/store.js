// Shared todo store: a single JSON file that the dashboard server and every
// MCP server process (one per Claude session) read and write concurrently.
// Writes go through a mkdir-based lock and an atomic rename, so readers never
// see a half-written file and concurrent writers never clobber each other.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SORT, QueryError, addDays as dayAfter, blockedBy, formatEstimate, isReady, isWaiting, parseEstimate,
  selectTasks, sortTasks, taskIndex, todayView, withReadiness,
} from './query.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// One canonical location shared by the app, the dev server, and every MCP process,
// regardless of where the code itself lives. Matches the Electron app's userData dir.
function defaultDataFile() {
  const base = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Todos')
    : path.join(os.homedir(), '.todos');
  return path.join(base, 'data', 'todos.json');
}

export const DATA_FILE = process.env.TODO_DATA_FILE || defaultDataFile();
export const PORT = Number(process.env.TODO_PORT || 7420);
export const DASHBOARD_URL = `http://127.0.0.1:${PORT}`;

const LOCK_DIR = `${DATA_FILE}.lock`;

// The data file's shape. 2 added dependencies, start dates, estimates, waiting and
// links. Each of their fields has an empty default that load() fills in, so an
// older file needs no change to be read, and an older copy of this code (an MCP
// server that a Claude session started before the update) keeps the new fields
// when it writes. Still, the first time the newer shape is written, the file as it
// was is kept beside it, and never overwritten.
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

export class TodoError extends Error {}
export class NotFoundError extends TodoError {}

// A write named the revision it was based on, and the todo has changed since.
export class ConflictError extends TodoError {
  constructor(todo) {
    super(`Todo #${todo.id} has changed since you loaded it (it is now at revision ${todo.rev})`);
    this.current = todo;
  }
}

const emptyDb = () => ({ version: 0, nextId: 1, updatedAt: null, todos: [] });
const now = () => new Date().toISOString();

export function load() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return emptyDb();
    throw e;
  }
  let db;
  try {
    db = JSON.parse(raw);
  } catch {
    throw new TodoError(`Todo data file is not valid JSON: ${DATA_FILE}`);
  }
  // Fill in fields added after a todo was created (older versions, older MCP processes).
  for (const t of db.todos) {
    t.subtasks ??= [];
    t.repeat ??= null;
    t.remindAt ??= null;
    t.remindedAt ??= null;
    t.rev ??= 1;
    t.dependsOn ??= [];
    t.startDate ??= null;
    t.estimateMinutes ??= null;
    t.waitingOn ??= null;
    t.waitingSince ??= null;
    t.links ??= [];
  }
  // A todo deleted by an older copy of this code is still named by the ones that
  // depended on it. It holds nothing up, and is gone from them at the next write.
  const ids = new Set(db.todos.map((t) => t.id));
  for (const t of db.todos) if (t.dependsOn.some((id) => !ids.has(id))) t.dependsOn = t.dependsOn.filter((id) => ids.has(id));
  return db;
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

function acquireLock(lockDir = LOCK_DIR) {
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

// Runs fn() while holding the lock at `lockDir`. Habits keep their own file and
// lock (see habits.js) and take it the same way the todo store takes its own.
export function withLock(lockDir, fn) {
  acquireLock(lockDir);
  try {
    return fn();
  } finally {
    fs.rmdirSync(lockDir);
  }
}

// What a mutation returns when it turned out there was nothing to do: the value
// is handed back and the file is left alone, so no change is announced.
class Unchanged {
  constructor(value) {
    this.value = value;
  }
}

// Before the first write in the current shape: a copy of the file as it was.
function migrate(db) {
  if ((db.schema ?? 1) >= SCHEMA) return;
  if (fs.existsSync(DATA_FILE) && !fs.existsSync(BACKUP_FILE)) fs.copyFileSync(DATA_FILE, BACKUP_FILE);
  db.schema = SCHEMA;
}

// Run fn(db) under the lock and persist the result. If fn throws, nothing is written.
export function mutate(fn) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  acquireLock();
  try {
    const db = load();
    const result = fn(db);
    if (result instanceof Unchanged) return result.value;
    migrate(db);
    db.version += 1;
    db.updatedAt = now();
    const tmp = `${DATA_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n');
    fs.renameSync(tmp, DATA_FILE);
    return result;
  } finally {
    fs.rmdirSync(LOCK_DIR);
  }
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

// "Now", for everything that reads a date relative to today. It is the real time
// unless withClock() has pinned it, which the API does while reading a line that
// was captured earlier: "tomorrow" then means the day after it was typed, not the
// day after it reached this Mac.
let pinnedNow = null;
export const nowMs = () => pinnedNow ?? Date.now();
const nowDate = () => new Date(nowMs());

// Runs fn() with "now" pinned to `at` (a Date or milliseconds). fn must not be async.
export function withClock(at, fn) {
  const before = pinnedNow;
  pinnedNow = at instanceof Date ? at.getTime() : at;
  try {
    return fn();
  } finally {
    pinnedNow = before;
  }
}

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
function cleanIds(v, field) {
  if (v === null || v === undefined) return [];
  const list = Array.isArray(v) ? v : String(v).split(',').filter((s) => s.trim());
  return [...new Set(list.map((x) => {
    const s = String(x).trim().replace(/^#/, '');
    if (!/^\d+$/.test(s)) throw new TodoError(`Invalid ${field} "${x}". Expected todo ids, like 12 or #12.`);
    return Number(s);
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

// The value of whichever of two names for a field the input uses.
const either = (input, a, b) => (a in input ? input[a] : input[b]);

// Normalizes the user-editable fields of a todo. Unknown keys are ignored.
function cleanFields(input) {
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
  return out;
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

function findIn(db, id) {
  const n = Number(String(id).replace(/^#/, ''));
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
  return mutate((db) => {
    const repeated = key && db.todos.find((t) => alreadyDone(t, key));
    if (repeated) return new Unchanged(repeated);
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
      subtasks: subtasks.map((title, i) => ({ id: i + 1, title, done: false })),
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
    checkDependencies(db, todo, todo.dependsOn);
    checkDates(todo);
    const comment = cleanText(input.comment);
    if (comment) todo.activity.push(entry(ts, by, 'comment', comment, via, key));
    db.todos.push(todo);
    return todo;
  });
}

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

// Subtask edits, applied inside a mutation. Keys on the patch:
//   add_subtasks: [titles]   check_subtasks / uncheck_subtasks / remove_subtasks: [ids]
//   rename_subtask: { id, title }
function applySubtaskOps(todo, patch, changes) {
  const quoted = (list) => list.map((s) => `"${s.title}"`).join(', ');
  const pick = (ids) => (Array.isArray(ids) ? ids : [ids]).map((id) => {
    const sub = todo.subtasks.find((s) => s.id === Number(id));
    if (!sub) throw new TodoError(`Todo #${todo.id} has no subtask ${id}`);
    return sub;
  });

  if (patch.add_subtasks) {
    let nextId = Math.max(0, ...todo.subtasks.map((s) => s.id)) + 1;
    const added = cleanSubtaskTitles(patch.add_subtasks).map((title) => ({ id: nextId++, title, done: false }));
    todo.subtasks.push(...added);
    if (added.length) changes.push(`added subtask${added.length > 1 ? 's' : ''} ${quoted(added)}`);
  }
  if (patch.rename_subtask) {
    const [sub] = pick(patch.rename_subtask.id);
    const title = cleanText(patch.rename_subtask.title).slice(0, 300);
    if (!title) throw new TodoError('Subtask title cannot be empty');
    if (title !== sub.title) {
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

// Creates the next occurrence of a repeating todo that was just completed. The
// completed one stops repeating (it stays in Done as history); the copy carries
// the repeat forward with a fresh checklist, and its reminder and start date move
// as far as its due date did. It keeps the estimate and the links, and starts
// out depending on nothing and waiting on nothing.
function spawnNext(db, todo, ts, by, via) {
  const due = nextDue(todo.due, todo.repeat);
  const days = Math.round((parseYmd(due) - parseYmd(todo.due || today())) / 864e5);
  let remindAt = null;
  if (todo.remindAt) {
    const shifted = new Date(todo.remindAt);
    shifted.setDate(shifted.getDate() + days);
    if (shifted.getTime() > Date.now()) remindAt = shifted.toISOString();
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
  db.todos.push(next);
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
    add: 'add_depends_on' in patch ? cleanIds(patch.add_depends_on, 'add_depends_on') : null,
    remove: 'remove_depends_on' in patch ? cleanIds(patch.remove_depends_on, 'remove_depends_on') : null,
  };
  return mutate((db) => {
    const todo = findIn(db, id);
    if (alreadyDone(todo, key)) return new Unchanged({ todo, next: null, unblocked: [] });
    checkRev(todo, ifRev);
    const ts = now();
    const changes = [];
    const becameDone = fields.status === 'done' && todo.status !== 'done';
    const dependsOn = dependenciesAfter(todo, fields, ops);
    checkDependencies(db, todo, dependsOn.filter((d) => !todo.dependsOn.includes(d)));
    changes.push(...describeDependencies(db, todo.dependsOn, dependsOn));
    todo.dependsOn = dependsOn;
    delete fields.dependsOn;
    for (const [key, value] of Object.entries(fields)) {
      if (JSON.stringify(todo[key]) === JSON.stringify(value)) continue;
      changes.push(describeChange(key, todo[key], value));
      if (key === 'status') todo.completedAt = value === 'done' ? ts : null;
      if (key === 'remindAt') todo.remindedAt = null;
      if (key === 'waitingOn' && !(value && todo.waitingOn)) todo.waitingSince = value ? ts : null; // a new wait starts now; rewording one doesn't
      todo[key] = value;
    }
    checkDates(todo);
    applySubtaskOps(todo, patch, changes);
    let next = null;
    if (becameDone && todo.repeat) {
      next = spawnNext(db, todo, ts, by, via);
      changes.push(`next occurrence is #${next.id}, due ${next.due}`);
    }
    if (changes.length) todo.activity.push(entry(ts, by, 'event', changes.join(' · '), via, key));
    if (comment) todo.activity.push(entry(ts, by, 'comment', comment, via, key));
    if (changes.length || comment) {
      todo.updatedAt = ts;
      todo.rev += 1;
    }
    let unblocked = [];
    if (becameDone) {
      const index = taskIndex(db.todos);
      unblocked = db.todos.filter((t) => t.status !== 'done' && t.dependsOn.includes(todo.id) && !blockedBy(t, index).length);
    }
    return { todo, next, unblocked };
  });
}

// ---------- reminders ----------

// Open todos whose reminder time has passed and hasn't been delivered yet.
export function pendingReminders(todos, at = Date.now()) {
  return todos.filter((t) => t.status !== 'done' && t.remindAt && !t.remindedAt && Date.parse(t.remindAt) <= at);
}

// Records that reminders were delivered. Deliberately leaves updatedAt and the activity log alone.
export function markReminded(ids) {
  return mutate((db) => {
    const ts = now();
    for (const t of db.todos) if (ids.includes(t.id)) t.remindedAt = ts;
  });
}

// Todos that depended on the deleted one no longer do, and say so in their
// activity, credited to `by` (and `via`) as the deletion was.
export function deleteTodo(id, { ifRev, by = 'me', via } = {}) {
  return mutate((db) => {
    const todo = findIn(db, id);
    checkRev(todo, ifRev);
    db.todos = db.todos.filter((t) => t !== todo);
    const ts = now();
    for (const t of db.todos.filter((x) => x.dependsOn.includes(todo.id))) {
      t.dependsOn = t.dependsOn.filter((d) => d !== todo.id);
      t.activity.push(entry(ts, by, 'event', `no longer depends on #${todo.id} "${todo.title}", which was deleted`, via));
      t.updatedAt = ts;
      t.rev += 1;
    }
    return todo;
  });
}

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
