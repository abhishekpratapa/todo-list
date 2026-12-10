// todos.json, habits.json and aspirations.json, as a projection of the history.
//
// After each change the files are written from the fold, in exactly the shape
// they have always had, so that a Claude session still running an older MCP
// server (which reads and writes them directly, under their locks) goes on
// working, and so does anything else that reads them. When such a session writes
// one, the difference from what was last written becomes events, in the log of a
// device of their own; see docs/SYNC.md, section 10. Here:
//   - render(): a file's text, from the fold;
//   - parse(): a file as found, or why it can't be taken in;
//   - diff(): what changed in a file, as events;
//   - importEvents(): today's files as the first events of a new history;
//   - the import.* kinds, which put a task, habit, aspiration or entry exactly as
//     a file had it.

import fs from 'node:fs';
import path from 'node:path';
import { ASPIRATIONS_FILE, DATA_FILE, HABITS_FILE } from './paths.js';
import { canonical } from './fold.js';
import { defineKind, linkState } from './kinds.js';

export const TODO_BACKUP_FILE = path.join(path.dirname(DATA_FILE), `${path.basename(DATA_FILE, '.json')}.backup-before-dependencies.json`);
export const HABITS_BACKUP_FILE = `${DATA_FILE}.before-habits`;
const TODO_SCHEMA = 2;
const SCHEMAS = { habits: 1, aspirations: 1 };

const same = (a, b) => canonical(a) === canonical(b);

// ---------- writing ----------

// One event per line: a long history stays readable, and the file stays small.
function serializeHabits({ events, ...rest }) {
  const lines = events.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
  return JSON.stringify({ ...rest, events: [] }, null, 2).replace(/"events": \[\]\n\}$/, () => `"events": [${lines ? `\n${lines}\n  ` : ''}]\n}`) + '\n';
}

// One event per line, as in habits.json; the feedback answers too.
function serializeAspirations({ events, feedback, ...rest }) {
  const block = (list) => {
    const lines = list.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
    return `[${lines ? `\n${lines}\n  ` : ''}]`;
  };
  const tail = feedback ? { feedback: [], events: [] } : { events: [] };
  let text = JSON.stringify({ ...rest, ...tail }, null, 2);
  text = text.replace(/"events": \[\]\n\}$/, () => `"events": ${block(events)}\n}`);
  if (feedback) text = text.replace(/"feedback": \[\],\n/, () => `"feedback": ${block(feedback)},\n`);
  return `${text}\n`;
}

// A todo deleted by an older copy of this code is still named by the ones that
// depended on it. It holds nothing up, and is left out of what is shown.
function withoutDangling(todos) {
  const ids = new Set(todos.map((t) => t.id));
  return todos.map((t) => (t.dependsOn.some((id) => !ids.has(id)) ? { ...t, dependsOn: t.dependsOn.filter((id) => ids.has(id)) } : t));
}

// A part of the list as its file has it.
export function view(name, state) {
  if (name === 'todos') return { ...state.todos, todos: withoutDangling(state.todos.todos) };
  return state[name];
}

export function render(name, state) {
  const db = view(name, state);
  if (name === 'todos') return `${JSON.stringify(db, null, 2)}\n`;
  if (name === 'habits') return serializeHabits(db);
  return serializeAspirations(db);
}

// Before writing a file, what an older copy of the app kept the first time it
// wrote a newer shape: the todo file as it was before schema 2, and the todo file
// as it was before the first habit.
export function backUpBeforeWriting(name) {
  if (name === 'todos' && !fs.existsSync(TODO_BACKUP_FILE) && fs.existsSync(DATA_FILE)) {
    let schema = TODO_SCHEMA;
    try {
      schema = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).schema ?? 1;
    } catch {
      // A file that can't be read isn't the older shape this keeps.
    }
    if (schema < TODO_SCHEMA) fs.copyFileSync(DATA_FILE, TODO_BACKUP_FILE);
  }
  if (name === 'habits' && !fs.existsSync(HABITS_FILE) && !fs.existsSync(HABITS_BACKUP_FILE) && fs.existsSync(DATA_FILE)) {
    fs.copyFileSync(DATA_FILE, HABITS_BACKUP_FILE);
  }
}

// ---------- reading ----------

// The fields added to a todo after it was first written, filled in as an older
// version's load() did, so that a todo from any version reads the same.
export function withDefaults(t) {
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
  return t;
}

export function normalize(name, db) {
  if (name !== 'todos') return db;
  const out = { ...db, todos: db.todos.map((t) => withDefaults({ ...t })) };
  out.todos = withoutDangling(out.todos);
  return out;
}

const UNREADABLE = {
  todos: () => `Todo data file is not valid JSON: ${DATA_FILE}`,
  habits: () => `Habit data file is not valid JSON: ${HABITS_FILE}`,
  aspirations: () => `Aspirations data file is not valid JSON: ${ASPIRATIONS_FILE}`,
};
const NEWER = {
  todos: () => `The todo data file was written by a newer version of Todos: ${DATA_FILE}`,
  habits: () => `The habit data file was written by a newer version of Todos: ${HABITS_FILE}`,
  aspirations: () => `The aspirations data file was written by a newer version of Todos: ${ASPIRATIONS_FILE}`,
};
const LISTS = { todos: ['todos'], habits: ['habits', 'events'], aspirations: ['aspirations', 'events'] };

// { db } normalized, or { error } saying why the file can't be taken in.
export function parse(name, text) {
  let db;
  try {
    db = JSON.parse(text);
  } catch {
    return { error: UNREADABLE[name]() };
  }
  if (!db || typeof db !== 'object' || LISTS[name].some((k) => !Array.isArray(db[k]))) return { error: UNREADABLE[name]() };
  if (db.schema > (name === 'todos' ? TODO_SCHEMA : SCHEMAS[name])) return { error: NEWER[name]() };
  return { db: normalize(name, db) };
}

// Where two values first differ, for a message.
export function firstDifference(a, b, at = '') {
  if (same(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = firstDifference(a[k], b[k], `${at}${Array.isArray(a) ? `[${k}]` : `.${k}`}`);
      if (d) return d;
    }
  }
  return `${at || 'the whole file'}: ${JSON.stringify(a)?.slice(0, 80)} became ${JSON.stringify(b)?.slice(0, 80)}`;
}

// ---------- a new history from today's files ----------

const MIGRATION = { from: 'migration' };

// Today's files as the first events of the history, each thing carried exactly as
// the file has it. `parsed` is { name: { db } } for the files there are.
export function importEvents(parsed) {
  const out = [];
  const meta = (name, db) => out.push({ k: 'import.meta', p: { ...MIGRATION, [name]: db } });
  if (parsed.todos) {
    const { todos, ...rest } = parsed.todos.raw ?? parsed.todos.db;
    meta('todos', { ...rest, todos: [] });
    for (const task of todos) out.push({ k: 'import.task', p: { ...MIGRATION, task } });
  }
  if (parsed.habits) {
    const { habits, events, ...rest } = parsed.habits.raw ?? parsed.habits.db;
    meta('habits', { ...rest, habits: [], events: [] });
    for (const habit of habits) out.push({ k: 'import.habit', p: { ...MIGRATION, habit } });
    for (const event of events) out.push({ k: 'import.habit-event', p: { ...MIGRATION, event } });
  }
  if (parsed.aspirations) {
    const { aspirations, events, feedback, ...rest } = parsed.aspirations.raw ?? parsed.aspirations.db;
    meta('aspirations', { ...rest, aspirations: [], events: [], ...(feedback ? { feedback: [] } : {}) });
    for (const aspiration of aspirations) out.push({ k: 'import.aspiration', p: { ...MIGRATION, aspiration } });
    for (const event of events) out.push({ k: 'import.asp-event', p: { ...MIGRATION, event } });
    for (const entry of feedback ?? []) out.push({ k: 'import.feedback', p: { ...MIGRATION, entry } });
  }
  return out;
}

// ---------- what an older copy of the app wrote ----------

const VIA = 'Claude session (older Todos)';

// The entries of `now` that `was` didn't have: those after it when it is a
// prefix, as when a session appended to the activity, else those not in it.
function added(was = [], now = []) {
  if (was.length <= now.length && was.every((e, i) => same(e, now[i]))) return now.slice(was.length);
  const before = new Set(was.map(canonical));
  return now.filter((e) => !before.has(canonical(e)));
}

const TASK_OWN = new Set(['id', 'activity', 'subtasks', 'dependsOn', 'rev', 'updatedAt']);

function diffTodos(base, file, state) {
  const out = [];
  if (file.nextId > base.nextId) out.push({ k: 'import.meta', p: { todos: { nextId: file.nextId } }, via: VIA });
  const was = new Map(base.todos.map((t) => [t.id, t]));
  const now = new Set(file.todos.map((t) => t.id));
  for (const t of file.todos) if (!was.has(t.id)) out.push({ k: 'import.task', p: { task: t }, by: t.createdBy ?? 'claude', via: VIA });
  for (const t of file.todos) {
    const old = was.get(t.id);
    if (!old || same(old, t)) continue;
    const fields = {};
    for (const k of new Set([...Object.keys(old), ...Object.keys(t)])) {
      if (!TASK_OWN.has(k) && !same(old[k], t[k])) fields[k] = t[k] ?? null;
    }
    const add = t.dependsOn.filter((id) => !old.dependsOn.includes(id));
    const remove = old.dependsOn.filter((id) => !t.dependsOn.includes(id));
    const entries = added(old.activity, t.activity);
    const subtasks = same(old.subtasks, t.subtasks) ? null : t.subtasks;
    if (!Object.keys(fields).length && !add.length && !remove.length && !entries.length && !subtasks) continue;
    const base_ = {};
    for (const f of ['title', 'notes']) if (f in fields) base_[f] = state.meta.setBy[`${t.id}.${f}`]?.uid ?? null;
    const last = entries[entries.length - 1];
    out.push({
      k: 'task.set',
      p: {
        task: t.id, files: true, fields,
        ...(subtasks ? { subtasks } : {}),
        ...(add.length || remove.length ? { deps: { add, remove } } : {}),
        ...(entries.length ? { entries } : {}),
        ...(Object.keys(base_).length ? { base: base_ } : {}),
      },
      by: last?.by ?? 'claude',
      via: last?.via ?? VIA,
    });
  }
  for (const t of base.todos) if (!now.has(t.id)) out.push({ k: 'task.delete', p: { task: t.id }, by: 'claude', via: VIA });
  return out;
}

// Habits and aspirations are put whole: what an older session wrote there is the
// rules already applied (a check-in's slot, a wish's promotion), so it is taken
// as it is rather than worked out again.
function diffObjects(base, file, { list, kind, removed, key }) {
  const out = [];
  const was = new Map(base[list].map((x) => [x.id, x]));
  for (const x of file[list]) if (!was.has(x.id) || !same(was.get(x.id), x)) out.push({ k: kind, p: { [key]: x }, by: x.createdBy ?? x.by ?? 'claude', via: VIA });
  if (removed) {
    const now = new Set(file[list].map((x) => x.id));
    for (const x of base[list]) if (!now.has(x.id)) out.push({ k: removed, p: { [key]: x.id }, by: 'claude', via: VIA });
  }
  return out;
}

function diffMeta(name, base, file) {
  const fields = {};
  for (const k of ['nextId', 'nextEventId']) if (file[k] > base[k]) fields[k] = file[k];
  if (!same(base.zone, file.zone) && file.zone) fields.zone = file.zone;
  return Object.keys(fields).length ? [{ k: 'import.meta', p: { [name]: fields }, via: VIA }] : [];
}

export function diff(name, base, file, state) {
  if (name === 'todos') return diffTodos(base, file, state);
  if (name === 'habits') {
    const events = diffObjects(base, file, { list: 'events', kind: 'import.habit-event', key: 'event' });
    const habits = diffObjects(base, file, { list: 'habits', kind: 'import.habit', removed: 'habit.delete', key: 'habit' });
    // A deleted habit takes its events with it; the habit goes last, after any new ones.
    return [...diffMeta(name, base, file), ...habits.filter((d) => d.k !== 'habit.delete'), ...events, ...habits.filter((d) => d.k === 'habit.delete')];
  }
  const asps = diffObjects(base, file, { list: 'aspirations', kind: 'import.aspiration', removed: 'asp.delete', key: 'aspiration' });
  const events = diffObjects(base, file, { list: 'events', kind: 'import.asp-event', key: 'event' });
  const feedback = diffObjects({ feedback: base.feedback ?? [] }, { feedback: file.feedback ?? [] }, { list: 'feedback', kind: 'import.feedback', key: 'entry' });
  const tuning = same(base.tuning ?? null, file.tuning ?? null) ? [] : [{ k: 'import.tuning', p: { tuning: file.tuning ?? null }, via: VIA }];
  return [...diffMeta(name, base, file), ...asps.filter((d) => d.k !== 'asp.delete'), ...events, ...feedback, ...tuning, ...asps.filter((d) => d.k === 'asp.delete')];
}

// ---------- the import kinds ----------

// Migration events put things back exactly and are not changes: they leave each
// part's version as the file had it.
const quiet = (p, ctx) => {
  if (p.from === 'migration') ctx.touched.clear();
};

// Puts `x` in `list` in place of the one with its id, or at the end.
function put(list, x) {
  const i = list.findIndex((y) => y.id === x.id);
  if (i >= 0) list[i] = x;
  else list.push(x);
}

defineKind('import.meta', {
  domains: [],
  apply(state, p, ctx) {
    for (const name of ['todos', 'habits', 'aspirations']) {
      if (!p[name]) continue;
      if (p.from === 'migration') {
        state[name] = structuredClone(p[name]);
        continue;
      }
      const db = state[name];
      for (const k of ['nextId', 'nextEventId']) if (p[name][k] > db[k]) db[k] = p[name][k];
      if (p[name].zone) db.zone = structuredClone(p[name].zone);
      ctx.touched.add(name);
    }
    linkState(state);
    quiet(p, ctx);
  },
});

defineKind('import.task', {
  domains: ['todos'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    const db = state.todos;
    const task = withDefaults(structuredClone(p.task));
    if (db.todos.some((t) => t.id === task.id) || state.meta.deleted[task.id]) {
      // An older session numbered it as this history numbered something else
      // meanwhile: it takes the next number, and says so.
      const was = task.id;
      task.id = db.nextId++;
      task.activity.push({ at: ctx.at, by: ctx.by, kind: 'event', text: `was #${was} where an older copy of Todos made it, but #${was} was taken, so it is #${task.id}` });
    }
    db.todos.push(task);
    if (task.id >= db.nextId) db.nextId = task.id + 1;
    return task;
  },
});

defineKind('import.habit', {
  domains: ['habits'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    const db = state.habits;
    put(db.habits, structuredClone(p.habit));
    if (p.habit.id >= db.nextId) db.nextId = p.habit.id + 1;
  },
});

defineKind('import.habit-event', {
  domains: ['habits'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    const db = state.habits;
    put(db.events, structuredClone(p.event));
    if (p.event.id >= db.nextEventId) db.nextEventId = p.event.id + 1;
  },
});

defineKind('import.aspiration', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    const db = state.aspirations;
    put(db.aspirations, structuredClone(p.aspiration));
    if (p.aspiration.id >= db.nextId) db.nextId = p.aspiration.id + 1;
  },
});

defineKind('import.asp-event', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    const db = state.aspirations;
    put(db.events, structuredClone(p.event));
    if (p.event.id >= db.nextEventId) db.nextEventId = p.event.id + 1;
  },
});

defineKind('import.feedback', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    const db = state.aspirations;
    db.feedback ??= [];
    put(db.feedback, structuredClone(p.entry));
    if (p.entry.id >= db.nextEventId) db.nextEventId = p.entry.id + 1;
  },
});

defineKind('import.tuning', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    quiet(p, ctx);
    if (p.tuning) state.aspirations.tuning = structuredClone(p.tuning);
    else delete state.aspirations.tuning;
  },
});

// A device says who it is: its name, for "You · laptop" in the activity.
defineKind('device.name', {
  domains: [],
  apply(state, p, ctx) {
    state.meta.names[ctx.device] = p.name;
    if (p.role === 'hub') state.meta.hub = ctx.device;
  },
});

// The hub numbers what other devices made (docs/SYNC.md, section 4). The fold
// reads these ahead of the events they number (see Folder.add), so applying one
// changes nothing.
defineKind('hub.number', { domains: [], apply() {} });
