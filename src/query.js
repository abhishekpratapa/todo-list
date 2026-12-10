// Which tasks a list shows, and in what order: the rules, written down once.
// The server, the MCP server and the dashboard all use this module (the browser
// loads it as /query.js). The command-line client and the iPhone app have ports
// of it, and all three pass the same cases in test/fixtures/query-cases.json, so
// a change to a rule goes there first.
//
// Pure functions only: no I/O and no clock. "Today" (YYYY-MM-DD) is always passed
// in, so a list reads the same wherever and whenever it is worked out.
//
// A sort is an ordered list of keys, each ascending or descending. As text:
// "due,-priority,created", where a leading - means descending.
//
// A filter is a set of fields. Values within one field are OR'ed, and different
// fields are AND'ed: { priority: 'high,medium', tag: 'work' } is "high or medium,
// and tagged work". A field that is left out doesn't narrow the list at all.
//
// Whether a task is ready depends on other tasks (the ones it depends on), so the
// functions that need it take the whole list, or an index of it from taskIndex().

export class QueryError extends Error {}

const STATUSES = ['todo', 'in_progress', 'blocked', 'done'];
const OPEN = ['todo', 'in_progress', 'blocked'];
const PRIORITIES = ['high', 'medium', 'low'];
const ASSIGNEES = ['me', 'claude'];

// ---------- dates ----------

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// The day `n` days after `day`, both YYYY-MM-DD. Counted in UTC, where no day is
// ever 23 or 25 hours long.
export function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---------- readiness ----------

// A task can depend on other tasks (dependsOn, their ids), start on a later day
// (startDate), and wait on something outside the list (waitingOn). None of that is
// a status: whether a task is ready is worked out from those fields every time.
//
// Ready: open and not marked blocked, every task it depends on is done, its start
// date isn't after today, and it isn't waiting on anything. An id that names no
// task (one deleted by an older copy of the app) holds nothing up.

// The tasks by id.
export const taskIndex = (tasks) => new Map(tasks.map((t) => [t.id, t]));

// The ids of the tasks `t` depends on that aren't done yet, in the order it lists them.
export const blockedBy = (t, index) => (t.dependsOn || []).filter((id) => index.has(id) && index.get(id).status !== 'done');

// Not to be started before a later day.
export const isScheduled = (t, today) => !!t.startDate && t.startDate > today;

export const isWaiting = (t) => !!t.waitingOn;

export function isReady(t, index, today) {
  return t.status !== 'done' && t.status !== 'blocked' && !blockedBy(t, index).length && !isScheduled(t, today) && !isWaiting(t);
}

// For each task id, the ids of the tasks that depend on it, lowest first.
export function dependentsIndex(tasks) {
  const out = new Map();
  for (const t of [...tasks].sort((a, b) => a.id - b.id)) {
    for (const id of t.dependsOn || []) out.set(id, [...(out.get(id) || []), t.id]);
  }
  return out;
}

// Each task with what is worked out about it: blockedBy, dependents, scheduled and
// ready. Clients that don't have the rules (or the whole list) read these.
export function withReadiness(tasks, today) {
  const index = taskIndex(tasks);
  const dependents = dependentsIndex(tasks);
  return tasks.map((t) => ({
    ...t,
    blockedBy: blockedBy(t, index),
    dependents: dependents.get(t.id) || [],
    scheduled: isScheduled(t, today),
    ready: isReady(t, index, today),
  }));
}

// ---------- estimates ----------

// An estimate is kept in minutes and read and written as "15m", "1h30m", "0.5d"
// or "1d4h". A day is a working day: 8 hours.
export const DAY_MINUTES = 8 * 60;
const UNIT_MINUTES = { d: DAY_MINUTES, h: 60, m: 1 };
const MAX_ESTIMATE = 1_000_000;
const ESTIMATE_FORMS = 'a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours)';

// Minutes, from text or from a number (which is minutes already). null for
// nothing. Throws a QueryError for anything else.
export function parseEstimate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new QueryError(`Invalid estimate ${value}. Expected ${ESTIMATE_FORMS}.`);
    return checkMinutes(Math.round(value), value);
  }
  const v = String(value).trim().toLowerCase();
  if (v === '' || v === 'none' || v === 'null') return null;
  const part = /(\d+(?:\.\d+)?|\.\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\s*/y;
  let minutes = 0;
  for (let at = 0; at < v.length; at = part.lastIndex) {
    part.lastIndex = at;
    const m = part.exec(v);
    if (!m) throw new QueryError(`Invalid estimate "${value}". Expected ${ESTIMATE_FORMS}.`);
    minutes += Number(m[1]) * UNIT_MINUTES[m[2][0]];
  }
  return checkMinutes(Math.round(minutes), value);
}

function checkMinutes(minutes, value) {
  if (minutes < 1) throw new QueryError(`The estimate "${value}" is less than a minute. Use ${ESTIMATE_FORMS}, or null to clear it.`);
  if (minutes > MAX_ESTIMATE) throw new QueryError(`The estimate "${value}" is too long.`);
  return minutes;
}

// 90 -> "1h30m", 480 -> "1d", 720 -> "1d4h". What it writes, parseEstimate reads back.
export function formatEstimate(minutes) {
  if (minutes === null || minutes === undefined) return '';
  const d = Math.floor(minutes / DAY_MINUTES);
  const h = Math.floor((minutes % DAY_MINUTES) / 60);
  const m = minutes % 60;
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join('');
}

// ---------- sorting ----------

// `default` is the order every list had before sorting could be chosen, and still
// has unless someone picks another: in progress, blocked, to do, then done. Open
// tasks go by priority, then due date (undated last); done tasks by most recently
// finished. Ties always go to the lower id.
// `start` is the start date, and `waiting` when a task started waiting, so
// ascending is the longest wait first.
export const SORT_KEYS = ['default', 'status', 'priority', 'due', 'start', 'waiting', 'created', 'updated', 'completed', 'title', 'project', 'id'];
export const DEFAULT_SORT = 'default';

const STATUS_RANK = { in_progress: 0, blocked: 1, todo: 2, done: 3 };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 }; // so "priority" ascending is most important first

// Titles and project names compare the way a reader expects: ignoring case, in
// their own language's alphabetical order.
const collator = new Intl.Collator(undefined, { sensitivity: 'accent' });
const byNumber = (x, y) => x - y;
const byText = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
const stamp = (iso) => (iso ? Date.parse(iso) : null);

// Each key: what to compare a task by (null when it has nothing to compare), and how.
const KEYS = {
  status: [(t) => STATUS_RANK[t.status], byNumber],
  priority: [(t) => PRIORITY_RANK[t.priority], byNumber],
  due: [(t) => t.due || null, byText],
  start: [(t) => t.startDate || null, byText],
  waiting: [(t) => (t.waitingOn ? stamp(t.waitingSince) : null), byNumber],
  created: [(t) => stamp(t.createdAt), byNumber],
  updated: [(t) => stamp(t.updatedAt), byNumber],
  completed: [(t) => stamp(t.completedAt), byNumber],
  title: [(t) => t.title ?? null, collator.compare],
  project: [(t) => t.project || null, collator.compare],
  id: [(t) => t.id, byNumber],
};

// One key as a comparator. A task with nothing to compare goes last whichever
// way the key runs: undated tasks stay at the bottom of "due" and of "-due" alike.
function byKey(key, desc) {
  const [value, compare] = KEYS[key];
  return (a, b) => {
    const x = value(a);
    const y = value(b);
    const missingX = x === null || x === undefined || Number.isNaN(x);
    const missingY = y === null || y === undefined || Number.isNaN(y);
    if (missingX || missingY) return missingX - missingY;
    return desc ? compare(y, x) : compare(x, y);
  };
}

const byStatus = byKey('status', false);
const byPriority = byKey('priority', false);
const byDue = byKey('due', false);
const byCompleted = byKey('completed', true);

function byDefault(a, b) {
  return byStatus(a, b) || (a.status === 'done' ? byCompleted(a, b) : byPriority(a, b) || byDue(a, b));
}

// "due,-priority" -> [{ key: 'due', desc: false }, { key: 'priority', desc: true }].
// Also takes a list of keys as text, or a list it returned before. Nothing at all
// means the default order. Throws a QueryError naming the valid keys when a key
// isn't one of them.
export function parseSort(spec) {
  const list = Array.isArray(spec) ? spec.map((s) => (typeof s === 'string' ? s : `${s.desc ? '-' : ''}${s.key}`)) : [spec ?? ''];
  const parts = list.join(',').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return [{ key: DEFAULT_SORT, desc: false }];
  return parts.map((part) => {
    const desc = part.startsWith('-');
    const key = desc ? part.slice(1).trim() : part;
    if (!SORT_KEYS.includes(key)) {
      throw new QueryError(`Unknown sort key "${key}". Sort by any of: ${SORT_KEYS.join(', ')}. Separate keys with commas, and put - in front of one to reverse it, as in "due,-priority".`);
    }
    if (desc && key === DEFAULT_SORT) throw new QueryError('The default order can\'t be reversed. Name the keys to sort by instead, as in "-due".');
    return { key, desc };
  });
}

// A comparator for a sort, in any form parseSort takes. The id breaks every
// remaining tie, so the same tasks come out in the same order on every client.
export function compareTasks(spec = DEFAULT_SORT) {
  const chain = [...parseSort(spec).map(({ key, desc }) => (key === DEFAULT_SORT ? byDefault : byKey(key, desc))), byKey('id', false)];
  return (a, b) => {
    for (const compare of chain) {
      const c = compare(a, b);
      if (c) return c;
    }
    return 0;
  };
}

// A sorted copy of `tasks`.
export const sortTasks = (tasks, sort = DEFAULT_SORT) => [...tasks].sort(compareTasks(sort));

// ---------- filtering ----------

// overdue: open, and due before today. week: today through 7 days out. A bare
// date is everything due on or before it; before: and after: leave that day out.
export const DUE_VALUES = ['overdue', 'today', 'tomorrow', 'week', 'none', 'any'];
const DUE_FORMS = 'overdue, today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (due on or before it)';

// A comma-separated string, or a list. Each value trimmed and lowercased.
const values = (v) => (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s ?? '').trim().toLowerCase());
const given = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);

// A field that is given but names nothing (",") matches nothing, as the API's
// filters always have.
function oneOf(field, v, allowed) {
  if (!given(v)) return null;
  const list = values(v).filter(Boolean);
  const bad = list.find((x) => !allowed.includes(x));
  if (bad !== undefined) throw new QueryError(`Invalid ${field} "${bad}". Expected one of: ${allowed.join(', ')}.`);
  return [...new Set(list)];
}

function statuses(v) {
  const list = oneOf('status', v, ['open', 'all', ...STATUSES]);
  if (!list) return null;
  const wanted = new Set(list.flatMap((s) => (s === 'all' ? STATUSES : s === 'open' ? OPEN : [s])));
  return STATUSES.filter((s) => wanted.has(s));
}

// Projects as text are separated by commas, and an empty one means "no project".
// A name with a comma in it still matches as a whole, as it did when this took
// a single name. In a list, each entry is one whole name.
function projects(v) {
  if (v === undefined || v === null || (Array.isArray(v) && !v.length)) return null;
  const list = values(v);
  if (!Array.isArray(v) && String(v).includes(',')) list.push(String(v).trim().toLowerCase());
  return [...new Set(list)];
}

function tags(v) {
  if (!given(v)) return null;
  return [...new Set(values(v).map((t) => t.replace(/^[#@]/, '')).filter(Boolean))];
}

function due(v) {
  if (!given(v)) return null;
  const d = String(v).trim().toLowerCase();
  const m = d.match(/^(?:before|after):(.*)$/);
  if (DUE_VALUES.includes(d) || DATE.test(m ? m[1] : d)) return d;
  throw new QueryError(`Invalid due "${v}". Expected ${DUE_FORMS}.`);
}

// The start date takes the due date's forms, all but overdue.
export const START_VALUES = DUE_VALUES.filter((d) => d !== 'overdue');
const START_FORMS = 'today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (starting on or before it)';

function start(v) {
  if (!given(v)) return null;
  const d = String(v).trim().toLowerCase();
  const m = d.match(/^(?:before|after):(.*)$/);
  if (START_VALUES.includes(d) || DATE.test(m ? m[1] : d)) return d;
  throw new QueryError(`Invalid start "${v}". Expected ${START_FORMS}.`);
}

// true or false, as a value or as text.
function flag(field, v) {
  if (!given(v)) return null;
  const s = String(v).trim().toLowerCase();
  if (s === 'true' || s === 'false') return s === 'true';
  throw new QueryError(`Invalid ${field} "${v}". Expected true or false.`);
}

// A filter as a client sends it, checked and put in one shape. Fields:
//   status         open, all, todo, in_progress, blocked, done
//   priority       high, medium, low
//   assignee       me, claude
//   project        project names, ignoring case; "" means no project
//   tag            tags, with or without a leading # or @
//   tagMode        any (the default: any of the tags) or all (every one of them)
//   due            one of DUE_FORMS
//   start          one of START_FORMS, for the start date
//   hasStart       true (has a start date) or false (has none)
//   ready          true (ready, see isReady) or false (not)
//   blockedByDeps  true (depends on a task that isn't done) or false (doesn't)
//   waiting        true (waiting on something outside the list) or false (isn't)
//   q              words that must all appear in the title, notes, project, tags, subtasks
//                  or what the task is waiting on
//   key            the task's key, exactly (one key: a key may hold commas)
// Every field but due, start, the true-or-false ones, tagMode, q and key takes a
// comma-separated string or a list. Throws a QueryError saying what is wrong with a value.
export function parseFilter(input = {}) {
  const tagMode = given(input.tagMode) ? String(input.tagMode).trim().toLowerCase() : 'any';
  if (tagMode !== 'any' && tagMode !== 'all') throw new QueryError(`Invalid tagMode "${input.tagMode}". Expected any or all.`);
  const words = given(input.q) ? values([].concat(input.q).join(' ').split(/\s+/)).filter(Boolean) : [];
  return {
    status: statuses(input.status),
    priority: oneOf('priority', input.priority, PRIORITIES),
    assignee: oneOf('assignee', input.assignee, ASSIGNEES),
    project: projects(input.project),
    tag: tags(input.tag),
    tagMode,
    due: due(input.due),
    start: start(input.start),
    hasStart: flag('hasStart', input.hasStart),
    ready: flag('ready', input.ready),
    blockedByDeps: flag('blockedByDeps', input.blockedByDeps),
    waiting: flag('waiting', input.waiting),
    q: words.length ? words : null,
    key: given(input.key) && String(input.key).trim() ? String(input.key).trim() : null,
  };
}

// Whether a day (a due or start date, or null) is one a day filter names. week is
// today through 7 days out; a bare date is that day or before; before: and after:
// leave their day out.
function dayMatches(day, d, today) {
  switch (d) {
    case 'today': return day === today;
    case 'tomorrow': return day === addDays(today, 1);
    case 'week': return !!day && day >= today && day <= addDays(today, 7);
    case 'none': return !day;
    case 'any': return !!day;
    default: {
      if (!day) return false;
      if (d.startsWith('before:')) return day < d.slice(7);
      if (d.startsWith('after:')) return day > d.slice(6);
      return day <= d;
    }
  }
}

function dueMatches(t, d, today) {
  return d === 'overdue' ? !!t.due && t.due < today && t.status !== 'done' : dayMatches(t.due, d, today);
}

const is = (want, actual) => want === null || want === actual;

const searchText = (t) => [t.title, t.notes, t.project || '', ...(t.tags || []), ...(t.subtasks || []).map((s) => s.title), t.waitingOn || ''].join('\n').toLowerCase();

function tagsMatch(t, f) {
  const has = (tag) => (t.tags || []).includes(tag);
  return f.tagMode === 'all' ? f.tag.every(has) : f.tag.some(has);
}

// Whether one task passes a filter that parseFilter has already checked. `index`
// (from taskIndex, of the whole list) is needed for ready and blockedByDeps.
export function matches(t, f, today, index) {
  if ((f.ready !== null || f.blockedByDeps !== null) && !index) throw new Error('matches() needs the task index to tell whether a task is ready');
  return (!f.status || f.status.includes(t.status))
    && (!f.priority || f.priority.includes(t.priority))
    && (!f.assignee || f.assignee.includes(t.assignee))
    && (!f.project || f.project.includes((t.project || '').toLowerCase()))
    && (!f.tag || tagsMatch(t, f))
    && (!f.due || dueMatches(t, f.due, today))
    && (!f.start || dayMatches(t.startDate || null, f.start, today))
    && is(f.hasStart, !!t.startDate)
    && is(f.waiting, isWaiting(t))
    && (f.blockedByDeps === null || f.blockedByDeps === blockedBy(t, index).length > 0)
    && (f.ready === null || f.ready === isReady(t, index, today))
    && (!f.q || f.q.every((w) => searchText(t).includes(w)))
    && (!f.key || t.key === f.key);
}

export function filterTasks(tasks, filter, today) {
  const f = parseFilter(filter);
  const index = taskIndex(tasks);
  return tasks.filter((t) => matches(t, f, today, index));
}

// A filter and a sort together: the tasks a list shows, in its order.
export const selectTasks = (tasks, { filter = {}, sort = DEFAULT_SORT } = {}, today) => sortTasks(filterTasks(tasks, filter, today), sort);

// ---------- views ----------

// Today: open tasks that are ready and overdue or due today, in two groups, each
// most important first and then oldest first. Between them they are what the
// Dock, the menu bar and the iPhone's widget count as due now (dueGroups in
// store.js takes its first two groups from here). Then everything that is
// waiting on something outside the list, longest wait first.
export const TODAY_VIEW = {
  sort: 'priority,due',
  groups: [
    { name: 'overdue', label: 'Overdue', filter: { status: 'open', due: 'overdue', ready: true } },
    { name: 'today', label: 'Today', filter: { status: 'open', due: 'today', ready: true } },
    { name: 'waiting', label: 'Waiting on', filter: { status: 'open', waiting: true }, sort: 'waiting' },
  ],
};

// { overdue, today, waiting, held }. `held` is what the first two groups leave
// out for not being ready, other than what is waiting (the waiting group has
// those): open tasks overdue or due today that are marked blocked, depend on
// unfinished tasks, or (with a start date after their due date, which only
// older data can have) haven't started. `sort` replaces the view's own order,
// except the waiting group's.
export function todayView(tasks, today, sort = TODAY_VIEW.sort) {
  const view = Object.fromEntries(TODAY_VIEW.groups.map((g) => [g.name, selectTasks(tasks, { filter: g.filter, sort: g.sort ?? sort }, today)]));
  const index = taskIndex(tasks);
  view.held = sortTasks(tasks.filter((t) => t.status !== 'done' && !!t.due && t.due <= today && !isWaiting(t) && !isReady(t, index, today)), sort);
  return view;
}
