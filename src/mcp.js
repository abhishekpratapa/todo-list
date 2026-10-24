#!/usr/bin/env node
// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), no dependencies.
// Each Claude session spawns its own copy; they all share the store in store.js.
//
// When this Mac uses another Mac's list (Todos → Use Another Mac's List…), the
// tools work on that list instead, through the Todos app on this Mac (see
// app-client.js). The changes are credited to the session there as they would
// be here, with X-Todos-Claude-Session.

import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  DASHBOARD_URL, STATUS_LABELS, STATUSES, PRIORITIES, ASSIGNEES, REPEATS, REPEAT_LABELS, TodoError,
  createTodo, updateTodo, deleteTodo, listTodos, load, today, localStamp, todoWithReadiness, todosWithReadiness,
} from './store.js';
import { QueryError, SORT_KEYS, TODAY_VIEW, formatEstimate, sortTasks, todayView } from './query.js';
import { HABIT_COLORS, checkIn, createHabit, deleteHabit, getHabit, habitHistory, listHabits, undo } from './habits.js';
import * as habitText from './habit-text.js';
import { createAppClient, hostInUse } from './app-client.js';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `This is the user's personal todo list. The user and all of their Claude sessions (Claude Code and Cowork) share it, and the user watches it live in the Todos app on their Mac (also at ${DASHBOARD_URL} in a browser while the app is running).
- Check it when the user asks what they need to do, what's on their plate, or what to work on next.
- When the user mentions something they need to get done, offer to add it, or add it directly if they ask you to.
- When you start working on a task that's on the list, set its status to in_progress and its assignee to claude. Leave short progress comments on long tasks, and mark the task done when you finish. Then the user and other sessions can see where things stand.
- A task can have subtasks (a checklist). When you work through a task that has them, check each one off as you finish it.
- A task can repeat, and can have a reminder time that notifies the user on their Mac. Set these when the user asks ("every Monday", "remind me at 3pm").
- This list is for the user's real to-dos. Don't add your own step-by-step work items unless the user asks you to.
- The user also tracks habits here: routines such as brushing their teeth or going to the gym, each with a streak. Use habit_list to see them and how today stands, and habit_log when the user tells you they did one. Don't create or delete a habit unless the user explicitly asks you to.
- When the user asks what to work on today, or what needs doing now, start with todo_today: what is overdue, then what is due today, most important first.
- A task can depend on other tasks (depends_on), have a start date before which it can't begin (start_date), an estimate, links, and something outside the list it is waiting for (waiting_on, e.g. "Raguram's reply"). It is ready when every task it depends on is done, its start date has come, and it isn't waiting. todo_today and todo_list with ready: true show what can be worked on now. When the user says they are waiting on someone or something, set waiting_on; when one task can't start until another is done, set depends_on.`;

// Label for activity entries, e.g. "Claude Code · my-repo".
let actor = 'Claude';

function actorFor(clientInfo) {
  const name = String(clientInfo?.name || '').toLowerCase();
  let label = 'Claude';
  if (name.includes('claude-code')) label = 'Claude Code';
  else if (name.includes('cowork') || name.includes('agent')) label = 'Cowork';
  else if (name) label = `Claude (${clientInfo.name})`;
  const cwd = process.cwd();
  const project = cwd === '/' || cwd === os.homedir() ? null : path.basename(cwd);
  return project ? `${label} · ${project}` : label;
}

// ---------- formatting ----------

function dueHint(due, status) {
  if (!due) return '';
  if (status === 'done') return `due ${due}`;
  const days = Math.round((new Date(due + 'T00:00') - new Date(today() + 'T00:00')) / 864e5);
  if (days < 0) return `due ${due} (OVERDUE by ${-days}d)`;
  if (days === 0) return `due ${due} (today)`;
  if (days === 1) return `due ${due} (tomorrow)`;
  return `due ${due} (in ${days}d)`;
}

// Whole days from one YYYY-MM-DD to another.
const daysBetween = (from, to) => Math.round((new Date(to + 'T00:00') - new Date(from + 'T00:00')) / 864e5);

function startHint(t) {
  if (!t.startDate) return '';
  const days = daysBetween(today(), t.startDate);
  return t.status === 'done' || days <= 0 ? `starts ${t.startDate}` : `starts ${t.startDate} (in ${days}d)`;
}

// How many whole days a task has been waiting.
const daysWaiting = (t) => (t.waitingSince ? daysBetween(localStamp(t.waitingSince).slice(0, 10), today()) : 0);

// "3d", or "since today", for how long a task has been waiting.
const waitedFor = (t) => (daysWaiting(t) > 0 ? `${daysWaiting(t)}d` : 'since today');

const ids = (list) => list.map((id) => `#${id}`).join(', ');

function line(t) {
  const open = t.status !== 'done';
  const meta = [
    t.priority !== 'medium' ? `${t.priority} priority` : null,
    dueHint(t.due, t.status) || null,
    startHint(t) || null,
    t.estimateMinutes ? `est ${formatEstimate(t.estimateMinutes)}` : null,
    t.project ? `project: ${t.project}` : null,
    t.tags.length ? t.tags.map((x) => '@' + x).join(' ') : null,
    t.assignee === 'claude' ? 'assigned: claude' : null,
    t.subtasks.length ? `subtasks ${t.subtasks.filter((x) => x.done).length}/${t.subtasks.length} done` : null,
    t.repeat ? `repeats ${REPEAT_LABELS[t.repeat]}` : null,
    t.remindAt && !t.remindedAt && open ? `reminder ${localStamp(t.remindAt)}` : null,
    open && t.blockedBy?.length ? `blocked by ${ids(t.blockedBy)}` : null,
    open && t.waitingOn ? `waiting on ${t.waitingOn} (${waitedFor(t)})` : null,
  ].filter(Boolean);
  return `#${t.id} [${STATUS_LABELS[t.status]}] ${t.title}${meta.length ? ' — ' + meta.join(' · ') : ''}`;
}

// Why an open task isn't ready, in short phrases. `related` (id -> task) names
// the tasks it waits on, when it has them.
function notReadyBecause(t, related = new Map()) {
  const named = (id) => (related.get(id) ? `#${id} "${related.get(id).title}"` : `#${id}`);
  return [
    t.status === 'blocked' ? 'marked blocked' : null,
    t.blockedBy?.length ? `waits on ${t.blockedBy.map(named).join(', ')}` : null,
    t.scheduled ? `starts ${t.startDate}` : null,
    t.waitingOn ? `waiting on ${t.waitingOn} ${daysWaiting(t) > 0 ? `for ${daysWaiting(t)}d, since ${localStamp(t.waitingSince).slice(0, 10)}` : 'since today'}` : null,
  ].filter(Boolean);
}

// One task in full. `related` (id -> task) has the tasks it depends on and the
// ones that depend on it. A task from a Mac older than API revision 8 has none
// of the fields that came with it.
function detail(t, related = new Map()) {
  const dependsOn = t.dependsOn || [];
  const links = t.links || [];
  const out = [
    line(t),
    `created ${localStamp(t.createdAt)} by ${t.createdBy === 'me' ? 'user' : t.createdBy}` +
      (t.completedAt ? ` · completed ${localStamp(t.completedAt)}` : ''),
  ];
  const dependents = t.dependents || [];
  if (t.status !== 'done' && typeof t.ready === 'boolean' && (dependsOn.length || dependents.length || t.startDate || t.waitingOn)) {
    out.push(t.ready ? 'Ready to work on.' : `Not ready: ${notReadyBecause(t, related).join('; ')}.`);
  }
  const brief = (id) => {
    const r = related.get(id);
    return r ? `  #${id} [${STATUS_LABELS[r.status]}] ${r.title}` : `  #${id}`;
  };
  if (dependsOn.length) out.push('', 'Depends on (it is ready once each of these is done):', ...dependsOn.map(brief));
  if (dependents.length) out.push('', 'Dependents (these wait for it):', ...dependents.map(brief));
  if (links.length) out.push('', 'Links:', ...links.map((l) => `  ${l}`));
  if (t.subtasks.length) {
    out.push('', 'Subtasks (number = subtask id):');
    for (const x of t.subtasks) out.push(`  [${x.done ? 'x' : ' '}] ${x.id}. ${x.title}`);
  }
  if (t.notes) out.push('', 'Notes:', t.notes);
  if (t.activity.length) {
    out.push('', 'Activity:');
    for (const a of t.activity.slice(-20)) {
      const who = a.by === 'me' ? 'user' : a.by;
      out.push(`- ${localStamp(a.at)} ${who}${a.kind === 'comment' ? ': ' : ' '}${a.text}`);
    }
  }
  return out.join('\n');
}

const nextLine = (next) => (next ? `\nIt repeats, so the next occurrence was created: ${line(next)}` : '');

// What completing a task did for the tasks that waited for it.
function unblockedLines(unblocked = []) {
  const ready = unblocked.filter((t) => t.ready);
  const notYet = unblocked.filter((t) => !t.ready);
  return [
    ready.length ? `\nNow ready: ${ready.map((t) => `#${t.id} ${t.title}`).join(', ')}` : '',
    ...notYet.map((t) => `\n#${t.id} ${t.title} no longer waits on other todos, but isn't ready yet: ${notReadyBecause(t).join('; ')}.`),
  ].join('');
}

function summaryLine(s) {
  const parts = [`${s.open} open`, `${s.in_progress} in progress`];
  if (s.blocked) parts.push(`${s.blocked} blocked`);
  if (s.overdue) parts.push(`${s.overdue} overdue`);
  if (s.due_today) parts.push(`${s.due_today} due today`);
  if (s.ready !== undefined) parts.push(`${s.ready} ready`); // not from a Mac older than API revision 8
  if (s.blocked_by_deps) parts.push(`${s.blocked_by_deps} blocked by dependencies`);
  if (s.waiting) parts.push(`${s.waiting} waiting`);
  parts.push(`${s.done_7d} done in last 7d`);
  return `${parts.join(' · ')}  (today is ${today()})`;
}

// ---------- where the list is ----------

// Every task with what is worked out about it, by id.
const byId = (tasks) => new Map(tasks.map((t) => [t.id, t]));

// A change's result, with what is worked out about each task in it from the list as it is now.
function described({ todo, next, unblocked }) {
  const now = byId(todosWithReadiness());
  return { todo: now.get(todo.id), next: next && now.get(next.id), unblocked: unblocked.map((t) => now.get(t.id)) };
}

// This Mac's own list, in its files. Tasks come with what is worked out about
// them (see withReadiness in query.js).
const here = {
  listTodos: (args) => listTodos({ limit: 100, ...args, tagMode: args.tag_mode }),
  todayView() {
    const date = today();
    return { ...todayView(todosWithReadiness(), date), date };
  },
  getTodo: (id) => todoWithReadiness(id),
  related: async () => byId(todosWithReadiness()),
  addTodo: (args) => todoWithReadiness(createTodo(args, actor).id),
  updateTodo: (id, patch) => described(updateTodo(id, patch, actor)),
  complete: (id, comment) => described(updateTodo(id, { status: 'done', comment }, actor)),
  deleteTodo(id) {
    const task = todoWithReadiness(id); // to say which tasks no longer depend on it
    deleteTodo(id, { by: actor });
    return task;
  },
  listHabits: ({ archived }) => listHabits({ archived }),
  getHabit: (id) => getHabit(id),
  checkIn: (id, input) => checkIn(id, input, actor),
  habitHistory: (id, range) => habitHistory(id, range),
  undo: (id, input) => undo(id, input, actor),
  addHabit: (input) => createHabit(input, actor),
  deleteHabit: (id) => deleteHabit(id),
};

const TASK_FIELDS = ['title', 'notes', 'status', 'priority', 'due', 'project', 'tags', 'assignee', 'repeat'];
// The tools' names for what API revision 8 added, and the API's.
const PLANNING_FIELDS = { depends_on: 'dependsOn', start_date: 'startDate', estimate: 'estimate', waiting_on: 'waitingOn', links: 'links' };
const PLANNING_FILTERS = { ready: 'ready', blocked_by_deps: 'blockedByDeps', waiting: 'waiting', has_start: 'hasStart', start: 'start' };
const planningFields = (args) => Object.fromEntries(Object.entries(PLANNING_FIELDS).filter(([k]) => args[k] !== undefined).map(([k, api]) => [api, args[k]]));
const pick = (from, keys) => Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
const idOf = (id) => {
  const n = String(id ?? '').replace(/^#/, '');
  if (!/^\d+$/.test(n)) throw new TodoError(`No todo with id #${id}`);
  return n;
};
const listArg = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

const given = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);

// Another Mac's list, through the Todos app on this Mac, which passes it on.
// Answers in the same shapes as `here`.
function there(app, host) {
  async function call(method, p, body, headers) {
    let res;
    try {
      res = await app.request(method, p, body, headers);
    } catch (e) {
      throw new TodoError(`Couldn't reach the Todos app on this Mac: ${e.message}`);
    }
    if (res.status >= 400) throw new TodoError(res.body?.error?.message || `The Todos app answered ${res.status}.`);
    return res.body;
  }
  const overwrite = { 'if-match': '*' }; // as on this Mac, where a session's change is not checked against a revision
  // Sorting, lists of projects and tags, and the Today view came with API revision 7;
  // dependencies, start dates, estimates, waiting and links with revision 8.
  const revision = async () => (await call('GET', '/api/v1/meta')).api?.revision ?? 1;
  async function needsPlanning() {
    if ((await revision()) < 8) {
      throw new TodoError(`Dependencies, start dates, estimates, waiting and links need a newer Todos app on ${host.name}. Update it there; everything else works as it is.`);
    }
  }
  const usesPlanning = (args) => [...Object.keys(PLANNING_FIELDS), 'add_depends_on', 'remove_depends_on'].some((k) => args[k] !== undefined);
  const list = {
    async listTodos({ status, project, tag, tag_mode: tagMode, priority, assignee, query, due, overdue, sort, limit, ...rest } = {}) {
      const several = (v) => (Array.isArray(v) ? v.length > 1 : String(v ?? '').includes(','));
      // An older Mac would ignore a sort and read a list as one name: it is refused instead.
      if ((given(sort) || several(project) || several(tag) || given(tagMode) || /^(tomorrow|before:|after:)/i.test(String(due ?? ''))) && (await revision()) < 7) {
        throw new TodoError(`Sorting, lists of projects or tags, tag_mode and due tomorrow, before: or after: need a newer Todos app on ${host.name}. Update it there; everything else works as it is.`);
      }
      // And it would ignore these filters, and list everything.
      if (Object.keys(PLANNING_FILTERS).some((k) => given(rest[k])) || /(^|,)\s*-?\s*(start|waiting)\s*(,|$)/i.test(String(sort ?? ''))) await needsPlanning();
      const q = new URLSearchParams({ status: status || 'open', limit: String(limit || 100) });
      const text = (v) => [].concat(v).join(',');
      if (Array.isArray(project) ? given(project) : project) q.set('project', text(project));
      if (given(tag)) q.set('tag', text(tag));
      if (given(tagMode)) q.set('tagMode', tagMode);
      if (given(priority)) q.set('priority', text(priority));
      if (assignee) q.set('assignee', assignee);
      if (query) q.set('q', query);
      if (due || overdue) q.set('due', due || 'overdue');
      if (given(sort)) q.set('sort', sort);
      for (const [name, api] of Object.entries(PLANNING_FILTERS)) if (given(rest[name])) q.set(api, String(rest[name]));
      const { tasks, total, summary } = await call('GET', `/api/v1/tasks?${q}`);
      return { todos: tasks, total, summary };
    },
    async todayView() {
      if ((await revision()) >= 7) return call('GET', '/api/v1/today');
      // An older Mac has the same two groups in /due, in the list's usual order.
      const due = await call('GET', '/api/v1/due');
      return { overdue: sortTasks(due.overdue, TODAY_VIEW.sort), today: sortTasks(due.today, TODAY_VIEW.sort), date: due.date };
    },
    getTodo: async (id) => (await call('GET', `/api/v1/tasks/${idOf(id)}`)).task,
    // The tasks a task depends on and that depend on it, when it has any.
    async related(task) {
      if (!task.dependsOn?.length && !task.dependents?.length) return new Map();
      return byId((await call('GET', '/api/v1/tasks?status=all&limit=500')).tasks);
    },
    async addTodo(args) {
      if (usesPlanning(args)) await needsPlanning();
      const body = { ...pick(args, TASK_FIELDS), ...planningFields(args), ...(args.remind_at !== undefined ? { remindAt: args.remind_at } : {}) };
      if (args.subtasks) body.subtasks = args.subtasks;
      let { task } = await call('POST', '/api/v1/tasks', body);
      if (args.comment) ({ task } = await call('POST', `/api/v1/tasks/${task.id}/comments`, { text: args.comment }));
      return task;
    },
    async updateTodo(id, patch) {
      const n = idOf(id);
      if (usesPlanning(patch)) await needsPlanning();
      const fields = { ...pick(patch, TASK_FIELDS), ...planningFields(patch) };
      if (patch.remind_at !== undefined) fields.remindAt = patch.remind_at;
      let task = null;
      let next = null;
      let unblocked = [];
      if (Object.keys(fields).length) ({ task, next, unblocked = [] } = await call('PATCH', `/api/v1/tasks/${n}`, fields, overwrite));
      if (listArg(patch.add_depends_on).length) ({ task } = await call('POST', `/api/v1/tasks/${n}/dependencies`, { ids: listArg(patch.add_depends_on) }));
      for (const dep of listArg(patch.remove_depends_on)) ({ task } = await call('DELETE', `/api/v1/tasks/${n}/dependencies/${idOf(dep)}`));
      if (listArg(patch.add_subtasks).length) ({ task } = await call('POST', `/api/v1/tasks/${n}/subtasks`, { titles: listArg(patch.add_subtasks) }));
      for (const sub of listArg(patch.check_subtasks)) ({ task } = await call('PATCH', `/api/v1/tasks/${n}/subtasks/${sub}`, { done: true }));
      for (const sub of listArg(patch.uncheck_subtasks)) ({ task } = await call('PATCH', `/api/v1/tasks/${n}/subtasks/${sub}`, { done: false }));
      for (const sub of listArg(patch.remove_subtasks)) ({ task } = await call('DELETE', `/api/v1/tasks/${n}/subtasks/${sub}`));
      if (patch.comment) ({ task } = await call('POST', `/api/v1/tasks/${n}/comments`, { text: patch.comment }));
      return { todo: task || (await list.getTodo(n)), next: next || null, unblocked };
    },
    async complete(id, comment) {
      const { task, next, unblocked = [] } = await call('POST', `/api/v1/tasks/${idOf(id)}/complete`, comment ? { comment } : undefined);
      return { todo: task, next: next || null, unblocked };
    },
    async deleteTodo(id) {
      const task = await list.getTodo(id);
      await call('DELETE', `/api/v1/tasks/${task.id}`, undefined, overwrite);
      return task;
    },
    listHabits: ({ archived }) => call('GET', `/api/v1/habits${archived ? '?archived=true' : ''}`),
    getHabit: async (id) => (await call('GET', `/api/v1/habits/${idOf(id)}`)).habit,
    checkIn: (id, input) => call('POST', `/api/v1/habits/${idOf(id)}/checkins`, pick(input, ['slot', 'day', 'source'])),
    habitHistory: (id, { from, to }) => call('GET', `/api/v1/habits/${idOf(id)}/history?${new URLSearchParams({ from, to })}`),
    undo: async (id, input) => ({ habit: (await call('POST', `/api/v1/habits/${idOf(id)}/undo`, input)).habit }),
    addHabit: async (input) => (await call('POST', '/api/v1/habits', input)).habit,
    async deleteHabit(id) {
      const habit = await list.getHabit(id);
      await call('DELETE', `/api/v1/habits/${habit.id}`, undefined, overwrite);
      return habit;
    },
  };
  return list;
}

// Which list a tool works on: this Mac's own, or the other Mac's it uses. Asked on
// every call, so switching in the app takes effect at once.
async function theList() {
  const host = hostInUse();
  if (!host) return here;
  const app = createAppClient({ headers: { 'x-todos-claude-session': actor } });
  if (!(await app.ready())) {
    throw new TodoError(`This Mac uses the todo list on ${host.name}, through the Todos app, which isn't running and couldn't be started. Open Todos on this Mac and try again.`);
  }
  return there(app, host);
}

// ---------- tools ----------

const fieldProps = {
  notes: { type: 'string', description: 'Longer description, context, links, acceptance criteria. Markdown is fine.' },
  status: { type: 'string', enum: STATUSES },
  priority: { type: 'string', enum: PRIORITIES },
  due: { type: ['string', 'null'], description: 'Due date: YYYY-MM-DD, "today", "tomorrow", "+3d", or a weekday like "fri". null clears it.' },
  project: { type: ['string', 'null'], description: 'Project or area this belongs to, e.g. a repo name, "work", "personal".' },
  tags: { type: 'array', items: { type: 'string' }, description: 'Short labels, e.g. ["bug", "errand"]. Replaces existing tags.' },
  assignee: { type: 'string', enum: ASSIGNEES, description: '"me" = the user does it; "claude" = a Claude session is doing it.' },
  repeat: { type: 'string', enum: [...REPEATS, 'none'], description: 'Makes the task repeat. When it is completed, the next occurrence is created automatically with the next due date. "none" stops it repeating.' },
  remind_at: { type: ['string', 'null'], description: 'When to notify the user on their Mac, in their local time: "YYYY-MM-DD HH:MM", "tomorrow 9am", "fri 14:30", or relative like "+2h". null clears it.' },
  depends_on: { type: ['array', 'null'], items: { type: 'integer' }, description: 'Ids of todos this one waits on: it is ready only once each of them is done. Replaces the list; null or [] clears it. A dependency that would make a loop is refused.' },
  start_date: { type: ['string', 'null'], description: 'The day work can start, in the same forms as due. Until then the todo is scheduled, not ready. Can\'t be after the due date. null clears it.' },
  estimate: { type: ['string', 'integer', 'null'], description: 'How long it should take: "15m", "1h", "1h30m", "0.5d" (a day is 8 hours), or a number of minutes. null clears it.' },
  waiting_on: { type: ['string', 'null'], description: 'Someone or something outside the list this is waiting for, e.g. "Raguram\'s reply". While it is set the todo isn\'t ready, and when it started waiting is kept. null clears it.' },
  links: { type: ['array', 'null'], items: { type: 'string' }, description: 'URLs, or paths to files (starting with / or ~). Replaces the list; null or [] clears it.' },
};

// How many waiting todos todo_today lists before it says how many more there are.
const WAITING_SHOWN = 10;

const subtaskIds = (what) => ({ type: 'array', items: { type: 'integer' }, description: `Ids of subtasks to ${what} (see todo_get).` });

const TOOLS = [
  {
    name: 'todo_list',
    title: 'List todos',
    description: 'List the user\'s todos with a summary (open, overdue, due today...). By default shows open items (to do, in progress, blocked), sorted by status, then priority, then due date. project, tag and priority take a list as well as one value: a todo with any of them matches. For what to work on today, todo_today is quicker. ready: true lists what can be worked on now: every todo it depends on done, its start date come, not waiting on anything, and not marked blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'all', ...STATUSES], description: 'Default "open" (everything not done).' },
        project: { type: ['string', 'array'], items: { type: 'string' }, description: 'A project, or a list of them. Case doesn\'t matter. In a list, "" means no project.' },
        tag: { type: ['string', 'array'], items: { type: 'string' }, description: 'A tag, or a list of them: todos with any of them, or every one with tag_mode "all".' },
        tag_mode: { type: 'string', enum: ['any', 'all'], description: 'Whether a todo needs any of the tags (the default) or all of them.' },
        priority: { type: ['string', 'array'], items: { type: 'string', enum: PRIORITIES }, description: 'A priority, or a list of them.' },
        assignee: { type: 'string', enum: ASSIGNEES },
        query: { type: 'string', description: 'Words that must all appear, ignoring case, in the title, notes, project, tags or subtasks.' },
        due: { type: 'string', description: 'overdue, today, tomorrow, week (today through 7 days out), none, any, before:YYYY-MM-DD or after:YYYY-MM-DD (leaving that day out), or a date YYYY-MM-DD (due on or before it).' },
        overdue: { type: 'boolean', description: 'Only overdue items (the same as due "overdue").' },
        ready: { type: 'boolean', description: 'true: only todos that can be worked on now. false: only those that can\'t.' },
        blocked_by_deps: { type: 'boolean', description: 'true: only todos that depend on a todo that isn\'t done. false: only those that don\'t.' },
        waiting: { type: 'boolean', description: 'true: only todos waiting on something outside the list (waiting_on). false: only those that aren\'t.' },
        has_start: { type: 'boolean', description: 'true: only todos with a start date. false: only those without.' },
        start: { type: 'string', description: 'The start date, in the forms due takes (all but overdue): today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (starting on or before it). after: today\'s date lists what is scheduled for later.' },
        sort: { type: 'string', description: `Keys separated by commas, each ascending unless it starts with -: ${SORT_KEYS.join(', ')}. priority ascending is most important first; todos with no due date or no project go last either way. Example: "due,-priority".` },
        limit: { type: 'integer', minimum: 1, description: 'Max items to return (default 100).' },
      },
    },
    annotations: { readOnlyHint: true },
    async run(args, list) {
      const { todos, total, summary } = await list.listTodos(args);
      const body = todos.length ? todos.map(line).join('\n') : '(no matching todos)';
      const more = total > todos.length ? `\n…and ${total - todos.length} more (raise limit or narrow filters)` : '';
      return `${summaryLine(summary)}\n\n${body}${more}`;
    },
  },
  {
    name: 'todo_get',
    title: 'Get todo details',
    description: 'Get one todo with its full notes and activity history, what it depends on and what depends on it, and whether it is ready.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    annotations: { readOnlyHint: true },
    async run({ id }, list) {
      const t = await list.getTodo(id);
      return detail(t, await list.related(t));
    },
  },
  {
    name: 'todo_add',
    title: 'Add todo',
    description: 'Add a new item to the user\'s todo list. Write the title as a short imperative ("Renew passport"), and put details in notes.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        ...fieldProps,
        subtasks: { type: 'array', items: { type: 'string' }, description: 'Checklist of steps, in order.' },
        comment: { type: 'string', description: 'Optional first activity comment.' },
      },
      required: ['title'],
    },
    async run(args, list) {
      const t = await list.addTodo(args);
      return `Added ${line(t)}`;
    },
  },
  {
    name: 'todo_update',
    title: 'Update todo',
    description: 'Change fields on a todo, like status, priority, due date, notes, or assignee; add, check off, or remove subtasks; and/or leave a progress comment. Only the fields you pass change. Use comment to post progress updates the user will see on the dashboard. add_depends_on and remove_depends_on change one dependency at a time, without resending depends_on.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        title: { type: 'string' },
        ...fieldProps,
        add_subtasks: { type: 'array', items: { type: 'string' }, description: 'Titles of subtasks to append to the checklist.' },
        check_subtasks: subtaskIds('check off'),
        uncheck_subtasks: subtaskIds('uncheck'),
        remove_subtasks: subtaskIds('remove'),
        add_depends_on: { type: 'array', items: { type: 'integer' }, description: 'Ids of todos to add to what this one depends on, keeping the rest.' },
        remove_depends_on: { type: 'array', items: { type: 'integer' }, description: 'Ids of todos this one should no longer depend on.' },
        comment: { type: 'string', description: 'Progress note added to the activity log, e.g. "Opened PR #42, waiting on review".' },
      },
      required: ['id'],
    },
    async run({ id, ...patch }, list) {
      const { todo, next, unblocked } = await list.updateTodo(id, patch);
      return `Updated ${line(todo)}${nextLine(next)}${unblockedLines(unblocked)}`;
    },
  },
  {
    name: 'todo_complete',
    title: 'Complete todos',
    description: 'Mark one or more todos as done, with an optional closing comment such as what was done or a link to the result. Completing a repeating todo creates its next occurrence. The result says which todos that waited for it are now ready.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'integer' }, minItems: 1 },
        comment: { type: 'string' },
      },
      required: ['ids'],
    },
    async run({ ids, comment }, list) {
      const lines = [];
      for (const id of ids) {
        try {
          const { todo, next, unblocked } = await list.complete(id, comment);
          lines.push(`Completed ${line(todo)}${nextLine(next)}${unblockedLines(unblocked)}`);
        } catch (e) {
          if (e instanceof TodoError) lines.push(`Error on #${id}: ${e.message}`);
          else throw e;
        }
      }
      return lines.join('\n');
    },
  },
  {
    name: 'todo_delete',
    title: 'Delete todo',
    description: 'Permanently delete a todo. Only use this when the user asks, or for an item that was added by mistake or is a duplicate. To close a finished item, use todo_complete.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    annotations: { destructiveHint: true },
    async run({ id }, list) {
      const t = await list.deleteTodo(id);
      const freed = t.dependents || [];
      return `Deleted #${t.id} ${t.title}${freed.length ? `\n${ids(freed)} no longer ${freed.length > 1 ? 'depend' : 'depends'} on it.` : ''}`;
    },
  },
  {
    name: 'todo_today',
    title: 'What to do today',
    description: 'What the user should work on today: open todos that are ready (nothing they depend on is unfinished, their start date has come, and they aren\'t waiting on anything) and overdue, then those due today, each most important first and then oldest first; then what the user is waiting on, longest first. Use it when the user asks what to work on today, what is due, or what needs doing now. It is the Today view of the user\'s Todos app, and its count is the one on the app\'s Dock badge.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    async run(_args, list) {
      // An older Mac (before API revision 8) has no waiting or held groups.
      const { overdue, today: dueToday, waiting = [], held = [], date } = await list.todayView();
      if (!overdue.length && !dueToday.length && !waiting.length && !held.length) return `Nothing is overdue or due today (today is ${date}).`;
      const counts = [`${overdue.length} overdue`, `${dueToday.length} due today`, waiting.length ? `${waiting.length} waiting` : null].filter(Boolean);
      const sections = [['Overdue', overdue], ['Due today', dueToday]].filter(([, tasks]) => tasks.length).map(([label, tasks]) => `${label}:\n${tasks.map(line).join('\n')}`);
      if (!overdue.length && !dueToday.length) sections.push('Nothing that is ready is overdue or due today.');
      if (waiting.length) {
        const more = waiting.length > WAITING_SHOWN ? `\n…and ${waiting.length - WAITING_SHOWN} more (todo_list with waiting: true)` : '';
        sections.push(`Waiting on, longest first:\n${waiting.slice(0, WAITING_SHOWN).map(line).join('\n')}${more}`);
      }
      if (held.length) sections.push(`Due now but not ready, so not listed: ${held.map((t) => `#${t.id} ${t.title} (${notReadyBecause(t).join('; ')})`).join(' · ')}`);
      return `${counts.join(' · ')}  (today is ${date})\n\n${sections.join('\n\n')}`;
    },
  },
];

// ---------- habit tools ----------

const habitId = { type: 'integer', description: 'The habit\'s id (see habit_list).' };
const habitSlot = { type: 'string', description: 'For a habit done at several times of day, which one: its name, e.g. "Morning" or "Evening" (see habit_list). Left out, it is whichever is still to do.' };
const habitDayArg = { type: 'string', enum: ['today', 'yesterday'], description: 'Default "today". Yesterday can be logged until today ends; nothing further back can.' };

// "Brush teeth (evening)", "Gym for yesterday".
const logged = (habit, slot, day) => `${habit.name}${slot ? ` (${habitText.slotName(habit, slot).toLowerCase()})` : ''}${day === 'yesterday' ? ' for yesterday' : ''}`;

async function habitList({ archived = false } = {}, list) {
  const { habits } = await list.listHabits({ archived });
  if (!habits.length) return '(no habits yet)';
  const current = habits.filter((h) => !h.archived);
  const { due, done, off } = habitText.forToday(current);
  const left = habitText.leftToday(current);
  const sections = [['To do today', due], ['Done today', done], ['Nothing today', off], ['Archived', habits.filter((h) => h.archived)]]
    .filter(([, list]) => list.length)
    .map(([label, list]) => `${label}:\n${list.map((h) => habitText.detail(h)).join('\n')}`);
  return `${current.length} habit${current.length === 1 ? '' : 's'} · ${left ? `${left} check-in${left === 1 ? '' : 's'} left today` : 'nothing left today'}\n\n${sections.join('\n\n')}`;
}

TOOLS.push(
  {
    name: 'habit_list',
    title: 'List habits',
    description: 'List the user\'s habits: what is still to do today, what is done, each habit\'s schedule and its streak. Streaks are worked out by the Todos app; report them as given.',
    inputSchema: { type: 'object', properties: { archived: { type: 'boolean', description: 'Also list habits the user has archived.' } } },
    annotations: { readOnlyHint: true },
    run: habitList,
  },
  {
    name: 'habit_log',
    title: 'Log a habit',
    description: 'Check in one of the user\'s habits: record that they did it. Use this when the user tells you they did something they track as a habit ("I just flossed", "log the gym for yesterday"). Don\'t log a habit on a guess.',
    inputSchema: { type: 'object', properties: { id: habitId, slot: habitSlot, day: habitDayArg }, required: ['id'] },
    async run({ id, slot, day }, list) {
      const already = (habit) => `Nothing to log: ${habit.name} is already checked in${day === 'yesterday' ? ' for yesterday' : ' for today'}.\n${habitText.line(habit)}`;
      // A habit counted in weeks takes one visit a day. A second would be recorded and count for nothing.
      const before = await list.getHabit(id);
      const which = { today: 'today', yesterday: 'yesterday' }[day ?? 'today']; // anything else is for checkIn to refuse
      if (before.schedule.kind === 'weekly' && (slot === undefined || slot === null) && which && before[which].done) return already(before);
      const { habit, checkin } = await list.checkIn(id, { slot, day, source: 'claude' });
      if (!checkin) return already(habit);
      return `Logged ${logged(habit, checkin.slot, day)}.\n${habitText.detail(habit)}`;
    },
  },
  {
    name: 'habit_undo',
    title: 'Take back a habit check-in',
    description: 'Take back a check-in that a Claude session logged, for one logged by mistake. Check-ins the user made themselves (in the app, on their iPhone, from the command line) are left alone: those are theirs to take back.',
    inputSchema: { type: 'object', properties: { id: habitId, slot: habitSlot, day: habitDayArg }, required: ['id'] },
    async run({ id, slot, day }, list) {
      const habit = await list.getHabit(id);
      const on = habit[day === 'yesterday' ? 'yesterday' : 'today'].day;
      const wanted = slot === undefined || slot === null ? null : String(slot).trim().toLowerCase();
      const known = habit.schedule.slots?.find((s) => s.id === wanted || s.name.toLowerCase() === wanted);
      if (wanted !== null && !known) throw new TodoError(`"${habit.name}" has no slot "${slot}".`);
      const standing = (await list.habitHistory(id, { from: on, to: on })).events.filter((e) => e.kind === 'done' && !e.undone && (!known || e.slot === known.id));
      const ours = standing.filter((e) => e.source === 'claude');
      if (!ours.length) {
        const others = standing.length ? ' It is checked in, but not by a Claude session, so it was left as it is.' : '';
        return `Nothing to take back: no Claude session logged ${logged(habit, known?.id, day)}.${others}\n${habitText.line(habit)}`;
      }
      const after = (await list.undo(id, { checkins: ours.map((e) => e.id) })).habit;
      return `Took back the check-in: ${logged(habit, known?.id, day)}.\n${habitText.line(after)}`;
    },
  },
  {
    name: 'habit_add',
    title: 'Add habit',
    description: 'Create a new habit. Only use this when the user explicitly asks you to create one, and confirm its schedule with them first if they did not give it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short, e.g. "Brush teeth".' },
        icon: { type: 'string', description: 'One emoji.' },
        color: { type: 'string', enum: HABIT_COLORS },
        schedule: {
          type: 'object',
          description: 'When it is done. One of: {"kind":"daily","slots":[...]} every day; {"kind":"days","days":["mon","wed","fri"],"slots":[...]} on those days of the week; {"kind":"weekly","target":3,"remind":{"days":["mon","wed","fri"],"time":"17:30"}} a number of days a week, whichever they are (remind is optional). A slot is a time of day: {"name":"Morning","remind":"07:30","from":"05:00","until":"11:00","nudge":"08:30"}, where only name is needed, remind is when to be reminded, from and until the hours it belongs in, and nudge a second reminder. Times are 24-hour, in the user\'s local time.',
        },
        day_start: { type: 'string', description: 'When the habit\'s day begins, default "03:00", so a late evening still counts for the day before.' },
      },
      required: ['name', 'schedule'],
    },
    async run({ day_start: dayStart, ...input }, list) {
      const habit = await list.addHabit(dayStart === undefined ? input : { ...input, dayStart });
      return `Added habit ${habitText.detail(habit)}`;
    },
  },
  {
    name: 'habit_delete',
    title: 'Delete habit',
    description: 'Permanently delete a habit together with its whole history and streak. Only use this when the user explicitly asks you to delete it. To stop a habit and keep its history, the user can pause or archive it in the Todos app instead.',
    inputSchema: { type: 'object', properties: { id: habitId }, required: ['id'] },
    annotations: { destructiveHint: true },
    async run({ id }, list) {
      const habit = await list.deleteHabit(id);
      return `Deleted habit #${habit.id} ${habit.name}`;
    },
  },
);

// ---------- JSON-RPC plumbing ----------

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params = {} } = msg;
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case 'initialize': {
      actor = actorFor(params.clientInfo);
      const requested = params.protocolVersion;
      return reply(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'todolist', title: 'Todo List', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS.map(({ run, ...def }) => def) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return fail(id, -32602, `Unknown tool: ${params.name}`);
      try {
        return reply(id, { content: [{ type: 'text', text: await tool.run(params.arguments || {}, await theList()) }] });
      } catch (e) {
        if (!(e instanceof TodoError || e instanceof QueryError)) console.error(e);
        return reply(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      if (isRequest) fail(id, -32601, `Method not found: ${method}`);
  }
}

// Messages are handled one at a time, in order, so answers come back in the order asked.
let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (text) => {
  if (!text.trim()) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return fail(null, -32700, 'Parse error');
  }
  for (const m of Array.isArray(msg) ? msg : [msg]) queue = queue.then(() => handle(m)).catch((e) => console.error(e));
});
rl.on('close', () => queue.then(() => process.exit(0)));
