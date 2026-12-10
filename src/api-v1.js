// The versioned API for other clients: /api/v1. On the port it is only served
// while remote access is on, and every route except health and sign-in needs a
// session (see admit() in server.js). On the local socket it is always served,
// with no sign-in (see admitLocal() there). Documented in docs/openapi.json.
//
// Conventions:
//   - Errors are always { "error": { "code", "message" } }.
//   - A task comes back as { "task": {...} } with its revision in the ETag header.
//   - Edits and deletes must say which revision they are based on (If-Match, or
//     "rev" in the body). A stale one gets 409 with the current task instead of
//     overwriting someone else's change.
//   - All changes go through the same store, and the same file lock, as the app
//     and the MCP server, and are recorded in the task's activity with the device
//     or client that made them.

import fs from 'node:fs';
import path from 'node:path';
import { clearedCookie, sessionCookie } from './auth.js';
import { checkIn, createHabit, deleteHabit, getHabit, habitHistory, listHabits, setZone, skipDay, undo, updateHabit } from './habits.js';
import * as aspirations from './aspirations.js';
import * as feedback from './feedback.js';
import * as tuning from './tuning.js';
import { RequestError, json, readJson, readJsonOrText } from './http.js';
import { LAYOUT } from './fold.js';
import { current as historyState, device as historyDevice } from './history.js';
import { DeviceError } from './devices.js';
import { SyncError, createSyncHub } from './sync-hub.js';
import { QueryError, selectTasks, todayView, withReadiness } from './query.js';
import { parseQuickAdd } from './quickadd.js';
import {
  ROOT, ConflictError, NotFoundError, TodoError,
  conflictsOf, copyCounts, createTodo, dailySummary, deleteTodo, deletedTodos, dueGroups, getTodo, load, restoreTodo, settleConflict,
  summarize, today, updateTodo, withClock,
} from './store.js';

// What GET /meta reports, so a client can check it is compatible before relying on
// anything. Within v1 things are only ever added, never removed or changed, and
// each addition raises the revision, so a client needs "version 1, revision N or later".
//   1  Todos 1.4. Has no /meta: a 404 there means revision 1.
//   2  Todos 1.5. GET /meta; `version` in GET /tasks.
//   3  Todos 1.6. Idempotency-Key on every change; `at` on /capture and /capture/preview.
//   4  The release with the command-line client. GET /info; the whole API on the local
//      socket (see socket.js), where a few routes exist that are served nowhere else.
//   5  Habits: everything under /habits, and a `habits` event in the live updates.
//   6  Todos 1.7. X-Todos-Claude-Session on every change, so a Claude session that reaches this
//      list from another Mac is credited with what it does.
//   7  Todos 1.8. Sorting and more filters on GET /tasks: `sort`, lists of projects and tags, `tagMode`,
//      and due tomorrow, before: and after:. GET /today.
//   8  Todos 1.9. Dependencies, start dates, estimates, waiting and links: the fields on every task, with what is
//      worked out from them (blockedBy, dependents, scheduled, ready); /tasks/{id}/dependencies; the
//      filters ready, blockedByDeps, waiting, hasStart and start; the sort keys start and waiting;
//      `unblocked` when a task is completed; the waiting and held groups in GET /today.
//   9  Todos 1.10. Aspirations: everything under /aspirations (wishes, pre-habits, their rounds and attempts,
//      graduating into a habit; the settings and the feedback questions), and an `aspirations`
//      event in the live updates.
//  10  Todos 1.11. Sync (docs/SYNC.md): /sync/hello, /sync/push and /sync/pull for devices with a token of their own,
//      /sync/devices to get one, GET /sync/status; `layout` and `role` in GET /info. Conflict copies:
//      `conflicts` on a task, POST /tasks/{id}/conflicts and /tasks/{id}/conflicts/{n}. Deleted tasks:
//      GET /tasks?deleted=true, POST /tasks/{id}/restore.
//  11  The release after 1.11. A task's `key` (a name another program gives it, unique among tasks that aren't
//      deleted) on create and PATCH, and GET /tasks?key= to find it.
export const API_VERSION = 1;
export const API_REVISION = 11;
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// The oldest version of each kind of client that still works with this app. A
// client older than its entry should stop and ask to be updated; one that isn't
// listed has no minimum.
export const MIN_CLIENT_VERSIONS = { cli: '0.1.0', ios: '1.0', todosd: '0.1.0' };

// What GET /health answers, on the port and on the socket: that the server is
// up, and what it speaks. Nothing about the list, so it needs no sign-in.
export const health = () => ({ status: 'ok', appVersion: APP_VERSION, apiVersion: { version: API_VERSION, revision: API_REVISION } });

const EDITABLE = ['title', 'notes', 'status', 'priority', 'due', 'project', 'tags', 'assignee', 'repeat', 'remindAt',
  'dependsOn', 'startDate', 'estimate', 'estimateMinutes', 'waitingOn', 'links', 'key'];
const HABIT_EDITABLE = ['name', 'icon', 'color', 'dayStart', 'schedule', 'paused', 'archived'];
const ASPIRATION_EDITABLE = ['title', 'note', 'bar'];
const ATTEMPT_FIELDS = ['outcome', 'at', 'zone', 'date', 'place', 'conditions', 'tags', 'note'];

const error = (res, status, code, message, extra = {}) => json(res, status, { error: { code, message, ...extra } });

// Lists leave out each task's activity log to stay small; `comments` says how many there are.
const brief = ({ activity, ...task }) => ({ ...task, comments: activity.filter((a) => a.kind === 'comment').length });

// Tasks as the API gives them: each with what is worked out about it from the
// whole list `todos` (see withReadiness in query.js). Returns a function of one task.
function describing(todos = load().todos) {
  const worked = new Map(withReadiness(todos, today()).map((t) => [t.id, t]));
  // How many conflict copies a task has, when it has any (revision 10).
  const copies = copyCounts();
  const named = naming();
  return (t) => {
    const out = named(worked.get(t.id) ?? t);
    return copies[t.id] ? { ...out, copies: copies[t.id] } : out;
  };
}

// On a device (the second Mac), a task carries `ref`, how it is named: "23", or
// "~4" while the hub hasn't numbered it; and `was`, the "~4" it had here before
// it was numbered, as the Go service and the iPhone give them (revision 10). The
// hub's answers stay as they always were.
const refOf = (n) => (n < 0 ? `~${-n}` : String(n));
function naming() {
  const me = historyDevice();
  if (me.role !== 'device') return (t) => t;
  const was = {};
  const prefix = `${me.id}:task:`;
  for (const [k, n] of Object.entries(historyState().meta.aliases)) if (k.startsWith(prefix)) was[n] = Number(k.slice(prefix.length));
  return (t) => ({ ...t, ref: refOf(t.id), ...(was[t.id] !== undefined ? { was: refOf(was[t.id]) } : {}) });
}

// A number from a path: 23, #23, or on a device ~4 (or -4) for one it made
// offline. Once the hub has numbered it, ~4 leads to its number.
const PATH_TYPES = { tasks: 'task', habits: 'habit', aspirations: 'asp' };
function pathNumber(raw, type) {
  const m = decodeURIComponent(String(raw)).match(/^(~|-)?(\d+)$/);
  if (!m) return raw;
  const n = m[1] ? -Number(m[2]) : Number(m[2]);
  if (n >= 0) return String(n);
  const me = historyDevice();
  return String(historyState().meta.aliases[`${me.id}:${type}:${n}`] ?? n);
}

// `next` is a repeating task's next occurrence; `unblocked` the tasks that completing
// it left with nothing unfinished to depend on, in brief.
function sendTask(res, status, task, { next, unblocked, ...extra } = {}) {
  const describe = describing();
  res.setHeader('ETag', `"${task.rev}"`);
  // Its conflict copies, when it has any (revision 10). Left out otherwise, so a
  // task without them reads as it always has.
  const conflicts = conflictsOf(task.id);
  json(res, status, {
    task: { ...describe(task), ...(conflicts.length ? { conflicts } : {}) },
    ...(next !== undefined ? { next: next && describe(next) } : {}),
    ...(unblocked ? { unblocked: unblocked.map((t) => brief(describe(t))) } : {}),
    ...extra,
  });
}

function sendHabit(res, status, habit, extra = {}) {
  res.setHeader('ETag', `"${habit.rev}"`);
  json(res, status, { habit, ...extra });
}

function sendAspiration(res, status, aspiration, extra = {}) {
  res.setHeader('ETag', `"${aspiration.rev}"`);
  json(res, status, { aspiration, ...extra });
}

// A JSON object containing only the fields this endpoint accepts.
export function only(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'invalid', 'Expected a JSON object.');
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new RequestError(400, 'unknown_field', `Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`);
  return body;
}

// The revision a change is based on: If-Match ("3", W/"3" or 3), or `rev` in the
// body or query. `If-Match: *` means "overwrite whatever is there" and returns
// null. Leaving it out altogether is refused, so nothing is overwritten by accident.
function expectedRev(req, fallback, what = 'task') {
  const header = req.headers['if-match'];
  const raw = header !== undefined ? String(header).trim() : fallback;
  if (raw === undefined || raw === null || raw === '') {
    throw new RequestError(428, 'precondition_required', `Say which revision you are changing: send If-Match with the ${what}'s rev (or "rev" in the body). If-Match: * overwrites regardless.`);
  }
  if (raw === '*') return null;
  const m = String(raw).match(/^(?:W\/)?"?(\d+)"?$/);
  if (!m) throw new RequestError(400, 'invalid', `The revision must be the ${what}'s rev, for example If-Match: "3".`);
  return Number(m[1]);
}

// The revision a change of stage may name (promote, revise, graduate, drop).
// Unlike an edit, it may be left out: each of these checks what stage the
// aspiration is in, so a stale one can't undo someone else's work, and a
// Claude session saying "make it a habit" has no revision to give.
function optionalRev(req, fallback) {
  if (req.headers['if-match'] === undefined && (fallback === undefined || fallback === null)) return undefined;
  return expectedRev(req, fallback, 'aspiration');
}

// A client that might send the same change twice (a retry after the answer was lost,
// or a change queued while offline) names it with an Idempotency-Key header. The
// second time nothing is done again, and the answer is the task as it is now.
export function idempotencyKey(req) {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  const key = String(raw).trim();
  if (!/^[\w-]{8,64}$/.test(key)) throw new RequestError(400, 'invalid', 'Idempotency-Key must be 8 to 64 letters, digits, hyphens or underscores.');
  return key;
}

// When a captured line was typed, if the client says. Relative dates in the line
// ("tomorrow", "fri", "3pm") are then read from that moment instead of from now.
function capturedAt(at) {
  if (at === undefined || at === null) return null;
  const time = typeof at === 'string' ? Date.parse(at) : NaN;
  if (Number.isNaN(time)) throw new RequestError(400, 'invalid', '"at" must be a timestamp, for example 2026-10-12T18:30:00Z.');
  if (time > Date.now() + 5 * 60_000) throw new RequestError(400, 'invalid', '"at" is when the line was typed, so it cannot be in the future.');
  return time;
}

const readLine = (text, at) => {
  const time = capturedAt(at);
  return time === null ? parseQuickAdd(text) : withClock(time, () => parseQuickAdd(text));
};

// ---------- listing ----------

function wholeNumber(q, name, fallback, max) {
  const raw = q.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new RequestError(400, 'invalid', `${name} must be a whole number.`);
  return Math.min(Number(raw), max);
}

// The filters and sort are query.js's, read as text. Each filter is left out
// when it isn't given, except status, which is "open" unless it says otherwise.
const FILTERS = ['priority', 'assignee', 'project', 'tag', 'tagMode', 'due', 'start', 'hasStart', 'ready', 'blockedByDeps', 'waiting', 'q', 'key'];

function listTasks(q) {
  // The deleted tasks, newest first, to restore one from (revision 10).
  if (q.get('deleted') === 'true') {
    const deleted = deletedTodos();
    return { deleted, total: deleted.length };
  }
  const limit = wholeNumber(q, 'limit', 200, 500);
  const offset = wholeNumber(q, 'offset', 0, Number.MAX_SAFE_INTEGER);
  const filter = { status: q.get('status') || 'open', ...Object.fromEntries(FILTERS.map((name) => [name, q.get(name)])) };
  const db = load();
  const matching = selectTasks(withReadiness(db.todos, today()), { filter, sort: q.get('sort') }, today());
  // `version` is the list's version, the same number live updates announce.
  const copies = copyCounts();
  const named = naming();
  const withCopies = (t) => (copies[t.id] ? { ...named(t), copies: copies[t.id] } : named(t));
  return { tasks: matching.slice(offset, offset + limit).map((t) => brief(withCopies(t))), total: matching.length, summary: summarize(db.todos), version: db.version };
}

// The folder a session was started in, as the command-line client reports it:
// an existing folder, by its full path. Null when it didn't say.
export function startedIn(folder) {
  if (folder === undefined || folder === null) return null;
  let found = false;
  try {
    found = typeof folder === 'string' && path.isAbsolute(folder) && fs.statSync(folder).isDirectory();
  } catch {
    // not there, or not readable
  }
  if (!found) throw new RequestError(400, 'invalid', '"folder" must be the full path of an existing folder.');
  return path.resolve(folder);
}

// Who a change is by. "me" unless the request says it comes from a Claude session,
// with X-Todos-Claude-Session: "Claude Code · my-repo", as the MCP server sends it
// when it works on this list from another Mac. The change is then credited to the
// session, as it would be had the session run here. Anyone with the token could
// send it: like the device labels, it says who did something, and grants nothing.
function author(req) {
  const raw = req.headers['x-todos-claude-session'];
  if (raw === undefined) return 'me';
  const label = String(raw).replace(/[^\w .,()'’·-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return /^(Claude|Cowork)\b/.test(label) ? label : 'me';
}

function subtaskOf(taskId, subtaskId) {
  const task = getTodo(taskId);
  if (!task.subtasks.some((s) => s.id === Number(subtaskId))) throw new NotFoundError(`Task #${task.id} has no subtask ${subtaskId}`);
  return task;
}

// ---------- routes ----------

// `sessions` is Start with Claude as src/claude-session.js makes it: { session, started }.
// `deviceSync` is the sync client of a device's todosd (the second Mac; see
// todosd.js): what the device's own /sync routes drive. Null on the hub.
export function createV1({ remote, openStream, viaLabel, sessions, deviceSync = null }) {
  const sync = createSyncHub({ devices: remote?.devices ?? null });
  // The device a request syncs for: only a device token may sync.
  const deviceOf = (ctx) => {
    if (ctx.session?.kind !== 'device') throw new RequestError(403, 'device_token_needed', 'Syncing needs a token of this device\'s own: on the Mac, Todos → Remote Access → Add a Device…');
    return ctx.session.entry;
  };
  const onDevice = () => !!deviceSync && historyDevice().role === 'device';
  const mustBeDevice = () => {
    if (!onDevice()) throw new RequestError(400, 'not_device', 'This Mac keeps the list: other devices sync with it.');
    return deviceSync;
  };
  // What every change records: who it came through, and its idempotency key if it has one.
  const write = async (req, ctx) => ({ key: idempotencyKey(req), via: await viaLabel(req, ctx) });
  // The body of a request that may come with none at all.
  const optional = async (req, ctx, allowed) => (req.headers['content-length'] > 0 ? only(await readJson(req, ctx.bodyLimit), allowed) : {});
  // Who changes a setting, and as what: the owner, or a Claude session.
  const changer = async (req, ctx) => {
    const by = author(req);
    return { by, via: await viaLabel(req, ctx), source: by === 'me' ? 'owner' : 'claude' };
  };

  // [method, path template, handler({ req, res, ctx, url, params }), where]
  // `where` limits a route to one listener: 'port' or 'socket'. Elsewhere the path
  // is answered exactly as one that does not exist. Most routes are on both.
  const ROUTES = [
    // Reveals nothing: that something answers here is already visible from the connection itself.
    ['GET', '/health', ({ res }) => json(res, 200, { status: 'ok' })],

    // Sign in: exchange the access token for a session cookie. There is nothing to
    // sign in to on the socket.
    ['POST', '/session', async ({ req, res, ctx }) => {
      const { token } = only(await readJson(req, ctx.bodyLimit), ['token']);
      if (typeof token !== 'string' || !remote.checkToken(token.trim())) return ctx.refuseBadToken();
      res.setHeader('Set-Cookie', sessionCookie(remote.issueSession(), { secure: ctx.secure }));
      return json(res, 200, { ok: true });
    }, 'port'],
    ['GET', '/session', ({ res, ctx }) => json(res, 200, { kind: ctx.session.kind })],
    ['DELETE', '/session', ({ res, ctx }) => {
      res.setHeader('Set-Cookie', clearedCookie({ secure: ctx.secure }));
      return json(res, 200, { ok: true });
    }, 'port'],

    ['GET', '/meta', ({ res }) => json(res, 200, { api: { version: API_VERSION, revision: API_REVISION }, app: { name: 'Todos', version: APP_VERSION } })],
    // The health check's answer, plus how old a client may be and still work.
    // The layout is the history's (docs/SYNC.md, section 13); the role says whether this is the hub.
    ['GET', '/info', ({ res }) => json(res, 200, { ...health(), layout: LAYOUT, role: historyDevice().role, minClientVersions: MIN_CLIENT_VERSIONS })],

    // Sync (sync-hub.js). A device with a token of its own says hello, pushes
    // what the hub lacks of its log, and pulls what it lacks of the others. Only
    // over the port, which is to say through `tailscale serve`.
    ['POST', '/sync/hello', async ({ req, res, ctx }) => json(res, 200, sync.hello(deviceOf(ctx), await readJson(req, ctx.bodyLimit))), 'port'],
    ['POST', '/sync/push', async ({ req, res, ctx }) => {
      const entry = deviceOf(ctx);
      return json(res, 200, sync.push(entry, await readJson(req, ctx.syncLimit)));
    }, 'port'],
    ['GET', '/sync/pull', ({ res, ctx, url }) => json(res, 200, sync.pull(deviceOf(ctx), url.searchParams)), 'port'],
    // A token for a device of its own: asked for with the shared token (the phone
    // already paired with it, `todos sync setup` given it), or with a device token
    // (repair, making a copy a device of its own). Shown once.
    ['POST', '/sync/devices', async ({ req, res, ctx }) => {
      if (ctx.session?.kind !== 'api' && ctx.session?.kind !== 'device') throw new RequestError(403, 'token_needed', 'Ask for a device token with the access token.');
      const { name } = await optional(req, ctx, ['name']);
      if (name !== undefined && name !== null && typeof name !== 'string') throw new RequestError(400, 'invalid', '"name" must be a string.');
      const { token, entry } = remote.devices.add(name, { parent: ctx.session.kind === 'device' ? ctx.session.entry.key : null });
      return json(res, 201, { token, key: entry.key });
    }, 'port'],
    // On the hub, its devices; on a device, where this one stands.
    ['GET', '/sync/status', ({ res }) => json(res, 200, onDevice() ? deviceSync.status() : sync.status())],
    // A device's own sync, as the Go service serves it, for `todos sync` and the
    // app's menu. Only on the socket: they drive this Mac, not the hub.
    ['POST', '/sync', async ({ res }) => json(res, 200, onDevice() && deviceSync.on ? await deviceSync.sync() : onDevice() ? deviceSync.status() : sync.status()), 'socket'],
    ['POST', '/sync/setup', async ({ req, res, ctx }) => {
      if (!deviceSync) throw new RequestError(404, 'not_found', 'Sync isn\'t available here.');
      const { address, token } = only(await readJson(req, ctx.bodyLimit), ['address', 'token']);
      if (typeof address !== 'string' || typeof token !== 'string') throw new RequestError(400, 'invalid', 'Send "address" and "token".');
      return json(res, 200, await deviceSync.setup(address, token));
    }, 'socket'],
    ['GET', '/sync/repair', async ({ res }) => json(res, 200, await mustBeDevice().repair({ yes: false })), 'socket'],
    ['POST', '/sync/repair', async ({ req, res, ctx }) => {
      const { yes } = await optional(req, ctx, ['yes']);
      return json(res, 200, await mustBeDevice().repair({ yes: yes === true }));
    }, 'socket'],
    ['POST', '/sync/off', ({ res }) => json(res, 200, mustBeDevice().off()), 'socket'],

    ['GET', '/events', ({ req, res, ctx }) => openStream(req, res, ctx)],

    ['GET', '/tasks', ({ res, url }) => json(res, 200, listTasks(url.searchParams))],
    ['POST', '/tasks', async ({ req, res, ctx }) => {
      const body = only(await readJson(req, ctx.bodyLimit), [...EDITABLE, 'subtasks']);
      if (!('title' in body)) throw new RequestError(400, 'invalid', 'A task needs a title.');
      let task = createTodo(body, author(req), await write(req, ctx));
      // On a device, a moment for the hub's number while the hub can be reached,
      // so that a task added here looks as it does on the hub (docs/SYNC.md, section 4).
      if (task.id < 0 && onDevice()) {
        await deviceSync.numberSoon?.(1500);
        task = getTodo(pathNumber(`~${-task.id}`, 'task'));
      }
      res.setHeader('Location', `/api/v1/tasks/${refOf(task.id)}`);
      return sendTask(res, 201, task);
    }],

    ['GET', '/tasks/{id}', ({ res, params }) => sendTask(res, 200, getTodo(params.id))],
    ['PATCH', '/tasks/{id}', async ({ req, res, ctx, params }) => {
      const { rev, ...patch } = only(await readJson(req, ctx.bodyLimit), [...EDITABLE, 'rev']);
      const { todo, next, unblocked } = updateTodo(params.id, patch, author(req), { ifRev: expectedRev(req, rev), ...(await write(req, ctx)) });
      return sendTask(res, 200, todo, { next, unblocked });
    }],
    // Tasks that depended on this one no longer do, and say so in their activity.
    ['DELETE', '/tasks/{id}', async ({ req, res, ctx, url, params }) => {
      const ifRev = expectedRev(req, url.searchParams.get('rev'));
      deleteTodo(params.id, { ifRev, by: author(req), via: (await write(req, ctx)).via });
      res.writeHead(204);
      return res.end();
    }],

    // A deleted task back, with what was done to it elsewhere after it was deleted.
    ['POST', '/tasks/{id}/restore', async ({ req, res, ctx, params }) => sendTask(res, 200, restoreTodo(params.id, author(req), await write(req, ctx)))],
    // Settling conflict copies (docs/SYNC.md, section 7): keep one copy as the
    // field's value, drop one, or keep the current value and drop the field's copies.
    ['POST', '/tasks/{id}/conflicts/{n}', async ({ req, res, ctx, params }) => {
      const { keep, drop } = only(await readJson(req, ctx.bodyLimit), ['keep', 'drop']);
      const how = keep === true ? { keep: Number(params.n) } : drop === true ? { drop: [Number(params.n)] } : null;
      if (!how) throw new RequestError(400, 'invalid', 'Send { "keep": true } to make this copy the value, or { "drop": true } to drop it.');
      settleConflict(params.id, how, author(req), await write(req, ctx));
      return sendTask(res, 200, getTodo(params.id));
    }],
    ['POST', '/tasks/{id}/conflicts', async ({ req, res, ctx, params }) => {
      const { field, keep } = only(await readJson(req, ctx.bodyLimit), ['field', 'keep']);
      if (field !== 'title' && field !== 'notes') throw new RequestError(400, 'invalid', 'Say which field\'s copies to settle: "title" or "notes".');
      if (keep !== 'current') throw new RequestError(400, 'invalid', `Send { "field": "${field}", "keep": "current" } to keep the value it has and drop its copies.`);
      settleConflict(params.id, { field, keep }, author(req), await write(req, ctx));
      return sendTask(res, 200, getTodo(params.id));
    }],

    // Additive changes below need no revision: they can't overwrite anyone else's work.
    ['POST', '/tasks/{id}/complete', async ({ req, res, ctx, params }) => {
      const body = req.headers['content-length'] > 0 ? only(await readJson(req, ctx.bodyLimit), ['comment']) : {};
      const { todo, next, unblocked } = updateTodo(params.id, { status: 'done', comment: body.comment }, author(req), await write(req, ctx));
      return sendTask(res, 200, todo, { next, unblocked });
    }],

    // One dependency at a time. Adding one needs no revision, as adding a subtask
    // doesn't; one that names no task, or would make a loop, is refused (400).
    ['POST', '/tasks/{id}/dependencies', async ({ req, res, ctx, params }) => {
      const body = only(await readJson(req, ctx.bodyLimit), ['id', 'ids']);
      const ids = [body.id, ...(Array.isArray(body.ids) ? body.ids : [])].filter((id) => id !== undefined && id !== null);
      if (!ids.length) throw new RequestError(400, 'invalid', 'Send "id", or "ids" as a list: the tasks this one depends on.');
      return sendTask(res, 201, updateTodo(params.id, { add_depends_on: ids }, author(req), await write(req, ctx)).todo);
    }],
    ['DELETE', '/tasks/{id}/dependencies/{dependencyId}', async ({ req, res, ctx, params }) => {
      const task = getTodo(params.id);
      const id = Number(params.dependencyId);
      if (!task.dependsOn.includes(id)) throw new NotFoundError(`Task #${task.id} doesn't depend on #${id}`);
      return sendTask(res, 200, updateTodo(params.id, { remove_depends_on: [id] }, author(req), await write(req, ctx)).todo);
    }],

    ['POST', '/tasks/{id}/subtasks', async ({ req, res, ctx, params }) => {
      const body = only(await readJson(req, ctx.bodyLimit), ['title', 'titles']);
      const titles = [body.title, ...(Array.isArray(body.titles) ? body.titles : [])].filter((t) => typeof t === 'string' && t.trim());
      if (!titles.length) throw new RequestError(400, 'invalid', 'Send "title", or "titles" as a list.');
      return sendTask(res, 201, updateTodo(params.id, { add_subtasks: titles }, author(req), await write(req, ctx)).todo);
    }],
    ['PATCH', '/tasks/{id}/subtasks/{subtaskId}', async ({ req, res, ctx, params }) => {
      const body = only(await readJson(req, ctx.bodyLimit), ['title', 'done']);
      subtaskOf(params.id, params.subtaskId);
      const id = Number(params.subtaskId);
      const patch = {};
      if ('title' in body) patch.rename_subtask = { id, title: body.title };
      if (body.done === true) patch.check_subtasks = [id];
      else if (body.done === false) patch.uncheck_subtasks = [id];
      else if ('done' in body) throw new RequestError(400, 'invalid', '"done" must be true or false.');
      return sendTask(res, 200, updateTodo(params.id, patch, author(req), await write(req, ctx)).todo);
    }],
    ['DELETE', '/tasks/{id}/subtasks/{subtaskId}', async ({ req, res, ctx, params }) => {
      subtaskOf(params.id, params.subtaskId);
      return sendTask(res, 200, updateTodo(params.id, { remove_subtasks: [Number(params.subtaskId)] }, author(req), await write(req, ctx)).todo);
    }],

    ['POST', '/tasks/{id}/comments', async ({ req, res, ctx, params }) => {
      const { text } = only(await readJson(req, ctx.bodyLimit), ['text']);
      if (typeof text !== 'string' || !text.trim()) throw new RequestError(400, 'invalid', 'A comment needs "text".');
      return sendTask(res, 201, updateTodo(params.id, { comment: text }, author(req), await write(req, ctx)).todo);
    }],
    ['GET', '/tasks/{id}/activity', ({ res, url, params }) => {
      const kind = url.searchParams.get('kind');
      if (kind && kind !== 'comment' && kind !== 'event') throw new RequestError(400, 'invalid', 'kind must be comment or event.');
      const { activity } = getTodo(params.id);
      return json(res, 200, { activity: kind ? activity.filter((a) => a.kind === kind) : activity });
    }],

    // Start with Claude, for the `todos` command: what the app's own button would
    // start a session with, and the note in the task once the command has started
    // one. Only on the socket. The answer says where folders are on this Mac, and
    // it is for a program that goes on to run `claude` here.
    ['GET', '/tasks/{id}/claude-session', ({ res, params }) => json(res, 200, sessions.session(getTodo(params.id))), 'socket'],
    ['POST', '/tasks/{id}/claude-session', async ({ req, res, ctx, params }) => {
      const body = req.headers['content-length'] > 0 ? only(await readJson(req, ctx.bodyLimit), ['folder']) : {};
      const folder = startedIn(body.folder);
      return sendTask(res, 200, (await sessions.started(getTodo(params.id), { folder, ...(await write(req, ctx)) })).todo);
    }, 'socket'],

    // Quick capture: one line, parsed exactly as the app's capture box and add bar parse it.
    // Takes JSON { "text": "...", "at"?: when it was typed } or the bare line as text/plain.
    ['POST', '/capture', async ({ req, res, ctx }) => {
      const { text, at } = only(await readJsonOrText(req, ctx.bodyLimit), ['text', 'at']);
      if (typeof text !== 'string' || !text.trim()) throw new RequestError(400, 'invalid', 'Send the line to capture as "text".');
      const parsed = readLine(text, at);
      if (!parsed.title) throw new RequestError(400, 'invalid', 'That line has no title, only dates and markers.');
      const task = createTodo({ ...parsed.fields, title: parsed.title }, author(req), await write(req, ctx));
      res.setHeader('Location', `/api/v1/tasks/${task.id}`);
      return sendTask(res, 201, task, { parsed });
    }],
    ['POST', '/capture/preview', async ({ req, res, ctx }) => {
      const { text, at } = only(await readJsonOrText(req, ctx.bodyLimit), ['text', 'at']);
      return json(res, 200, readLine(typeof text === 'string' ? text : '', at));
    }],

    // What the Mac's menu bar item lists, plus tasks due later than a week out.
    ['GET', '/due', ({ res }) => {
      const { todos } = load();
      const describe = describing(todos);
      const groups = dueGroups(todos);
      const counts = Object.fromEntries(Object.entries(groups).map(([name, list]) => [name, list.length]));
      return json(res, 200, { ...Object.fromEntries(Object.entries(groups).map(([name, list]) => [name, list.map((t) => brief(describe(t)))])), counts, date: today() });
    }],
    // The Today view (see query.js): what is ready and overdue, then what is ready
    // and due today, each most important first; then what is waiting on something
    // outside the list, longest first; and `held`, what is due now but not ready.
    // Its total, of the first two, is what the Dock badge and the menu bar count.
    ['GET', '/today', ({ res }) => {
      const date = today();
      const { todos } = load();
      const describe = describing(todos);
      const view = todayView(todos, date);
      const list = (name) => view[name].map((t) => brief(describe(t)));
      const counts = { overdue: view.overdue.length, today: view.today.length, total: view.overdue.length + view.today.length, waiting: view.waiting.length, held: view.held.length };
      return json(res, 200, { overdue: list('overdue'), today: list('today'), waiting: list('waiting'), held: list('held'), counts, date });
    }],
    // The counts on the dashboard's tiles, and what the 9 AM notification would say right now.
    ['GET', '/summary', ({ res }) => {
      const { todos } = load();
      const daily = dailySummary(todos);
      return json(res, 200, { counts: summarize(todos), daily: daily && { title: daily.title, body: daily.body, tasks: daily.tasks.map(brief) }, date: today() });
    }],

    // Habits: routines to check in on, with streaks (see habits.js). The streaks are
    // worked out here and nowhere else, so every client shows the same numbers.
    ['GET', '/habits', ({ res, url }) => {
      const archived = url.searchParams.get('archived');
      if (archived !== null && archived !== 'true' && archived !== 'false') throw new RequestError(400, 'invalid', 'archived must be true or false.');
      return json(res, 200, listHabits({ archived: archived === 'true' }));
    }],
    ['POST', '/habits', async ({ req, res, ctx }) => {
      const habit = createHabit(only(await readJson(req, ctx.bodyLimit), HABIT_EDITABLE), author(req), await write(req, ctx));
      res.setHeader('Location', `/api/v1/habits/${habit.id}`);
      return sendHabit(res, 201, habit);
    }],
    // Where the user is, from a device that travels with them: "today" follows it.
    ['POST', '/habits/zone', async ({ req, res, ctx }) => json(res, 200, setZone(only(await readJson(req, ctx.bodyLimit), ['zone']).zone))],

    ['GET', '/habits/{id}', ({ res, params }) => sendHabit(res, 200, getHabit(params.id))],
    ['PATCH', '/habits/{id}', async ({ req, res, ctx, params }) => {
      const { rev, ...patch } = only(await readJson(req, ctx.bodyLimit), [...HABIT_EDITABLE, 'rev']);
      return sendHabit(res, 200, updateHabit(params.id, patch, { ifRev: expectedRev(req, rev, 'habit'), key: idempotencyKey(req) }));
    }],
    ['DELETE', '/habits/{id}', ({ req, res, url, params }) => {
      deleteHabit(params.id, { ifRev: expectedRev(req, url.searchParams.get('rev'), 'habit') });
      res.writeHead(204);
      return res.end();
    }],
    ['GET', '/habits/{id}/history', ({ res, url, params }) =>
      json(res, 200, habitHistory(params.id, { from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined }))],

    // Check-ins need no revision: they are only ever added, and a slot checked in
    // twice counts once. `at` and `zone` say when and where it really happened, for
    // a device that was offline at the time.
    ['POST', '/habits/{id}/checkins', async ({ req, res, ctx, params }) => {
      const body = await optional(req, ctx, ['slot', 'at', 'zone', 'day', 'source']);
      const { habit, checkin } = checkIn(params.id, body, author(req), await write(req, ctx));
      return sendHabit(res, checkin ? 201 : 200, habit, { checkin });
    }],
    ['POST', '/habits/{id}/undo', async ({ req, res, ctx, params }) => {
      const body = await optional(req, ctx, ['checkins', 'keys', 'slot', 'day', 'skip', 'at', 'zone']);
      return sendHabit(res, 200, undo(params.id, body, author(req), await write(req, ctx)).habit);
    }],
    ['POST', '/habits/{id}/skips', async ({ req, res, ctx, params }) => {
      const body = await optional(req, ctx, ['day', 'at', 'zone', 'reason']);
      const { habit, skip } = skipDay(params.id, body, author(req), await write(req, ctx));
      return sendHabit(res, skip ? 201 : 200, habit, { skip });
    }],

    // Aspirations: wishes, pre-habits and the habits they became (see aspirations.js).
    // Everything about a round (its rate, the checklist, the conditional rates,
    // the suggestions) is worked out here, so every client shows the same numbers.
    // The list leaves wishes out unless asked for: nothing shows a wish unless the
    // owner goes looking, though `wishes` always says how many there are.
    ['GET', '/aspirations', ({ res, url }) => {
      const faded = url.searchParams.get('faded');
      if (faded !== null && faded !== 'true' && faded !== 'false') throw new RequestError(400, 'invalid', 'faded must be true or false.');
      return json(res, 200, aspirations.listAspirations({ stage: url.searchParams.get('stage') ?? undefined, faded: faded === 'true' }));
    }],
    // "I'd like to ...": counted towards the aspiration it matches (or `id`), or a new wish.
    ['POST', '/aspirations', async ({ req, res, ctx }) => {
      const { text, id, at, zone } = only(await readJsonOrText(req, ctx.bodyLimit), ['text', 'id', 'at', 'zone']);
      if ((id === undefined || id === null) && (typeof text !== 'string' || !text.trim())) throw new RequestError(400, 'invalid', 'Send what you would like to do as "text".');
      if (text !== undefined && text !== null && typeof text !== 'string') throw new RequestError(400, 'invalid', '"text" must be a string.');
      const { aspiration, ...result } = aspirations.express(text ?? '', author(req), { id, at, zone, ...(await write(req, ctx)) });
      if (result.created) res.setHeader('Location', `/api/v1/aspirations/${aspiration.id}`);
      return sendAspiration(res, result.created ? 201 : 200, aspiration, result);
    }],
    // What saying it would do, without saying it: for a capture box that explains itself as you type.
    ['POST', '/aspirations/preview', async ({ req, res, ctx }) => {
      const { text } = only(await readJsonOrText(req, ctx.bodyLimit), ['text']);
      return json(res, 200, aspirations.previewExpress(typeof text === 'string' ? text : ''));
    }],

    // The settings the rules read, and the feedback loop that proposes changes to them (see tuning.js
    // and feedback.js). A change from a Claude session is recorded as Claude's.
    ['GET', '/aspirations/tuning', ({ res }) => json(res, 200, feedback.tuningView())],
    ['POST', '/aspirations/tuning/settings', async ({ req, res, ctx }) => {
      const { key, value, reason } = only(await readJson(req, ctx.bodyLimit), ['key', 'value', 'reason']);
      if (typeof key !== 'string') throw new RequestError(400, 'invalid', 'Send the setting\'s "key" and its new "value".');
      const { change } = tuning.setParam(key, value, { reason, ...(await changer(req, ctx)), key: idempotencyKey(req) });
      return json(res, 200, { change, tuning: feedback.tuningView() });
    }],
    // One setting back to its default, or every one when no key is given.
    ['POST', '/aspirations/tuning/reset', async ({ req, res, ctx }) => {
      const { key } = await optional(req, ctx, ['key']);
      const who = await changer(req, ctx);
      const changes = key === undefined || key === null ? tuning.resetAll(who).changes : [tuning.resetParam(String(key), who).change].filter(Boolean);
      return json(res, 200, { changes, tuning: feedback.tuningView() });
    }],
    ['POST', '/aspirations/tuning/undo', async ({ req, res, ctx }) => {
      const { change: id } = only(await readJson(req, ctx.bodyLimit), ['change']);
      if (!Number.isInteger(id)) throw new RequestError(400, 'invalid', 'Send the number of the change to take back as "change".');
      const { change } = tuning.undoChange(id, await changer(req, ctx));
      return json(res, 200, { change, tuning: feedback.tuningView() });
    }],
    // "Apply" or "Keep 14 days" on a proposal's card. A declined proposal rests for two weeks.
    ['POST', '/aspirations/tuning/proposals', async ({ req, res, ctx }) => {
      const { proposal, decision } = only(await readJson(req, ctx.bodyLimit), ['proposal', 'decision']);
      if (typeof proposal !== 'string') throw new RequestError(400, 'invalid', 'Send the proposal\'s id as "proposal".');
      const { by, via } = await changer(req, ctx);
      let result;
      if (decision === 'accept') result = feedback.acceptProposal(proposal, by, { via, source: by === 'me' ? 'feedback' : 'claude' });
      else if (decision === 'decline') result = feedback.declineProposal(proposal, by, { via });
      else throw new RequestError(400, 'invalid', '"decision" must be accept or decline.');
      return json(res, 200, { ...result, tuning: feedback.tuningView() });
    }],

    // The questions to show now (at most the day's allowance), and the answers to them.
    // "notnow" (Esc, a swipe) dismisses one; "stop" stops asking that kind of question.
    ['GET', '/aspirations/feedback', ({ res }) => json(res, 200, feedback.questionsDue())],
    ['POST', '/aspirations/feedback', async ({ req, res, ctx }) => {
      const { question, choice } = only(await readJson(req, ctx.bodyLimit), ['question', 'choice']);
      if (typeof question !== 'string' || typeof choice !== 'string') throw new RequestError(400, 'invalid', 'Send the question\'s id as "question" and the answer as "choice".');
      const { key, via } = await write(req, ctx);
      const by = author(req);
      if (choice === 'notnow') return json(res, 200, feedback.dismiss(question, by, { via, key }));
      // A question's id starts with its kind: "promote:3:1".
      if (choice === 'stop') return json(res, 200, feedback.stopAsking(question.split(':')[0], by, { via }));
      return json(res, 200, feedback.answer(question, choice, by, { via, key }));
    }],
    // Stopping or resuming a kind of question, from the settings screen.
    ['POST', '/aspirations/feedback/asks', async ({ req, res, ctx }) => {
      const { ask, asking } = only(await readJson(req, ctx.bodyLimit), ['ask', 'asking']);
      if (typeof ask !== 'string' || typeof asking !== 'boolean') throw new RequestError(400, 'invalid', 'Send the kind of question as "ask" and "asking": true or false.');
      const { via } = await write(req, ctx);
      return json(res, 200, (asking ? feedback.resumeAsking : feedback.stopAsking)(ask, author(req), { via }));
    }],

    ['GET', '/aspirations/{id}', ({ res, params }) => sendAspiration(res, 200, aspirations.getAspiration(params.id))],
    // The title, the note, or the bar of the round under way.
    ['PATCH', '/aspirations/{id}', async ({ req, res, ctx, params }) => {
      const { rev, ...patch } = only(await readJson(req, ctx.bodyLimit), [...ASPIRATION_EDITABLE, 'rev']);
      return sendAspiration(res, 200, aspirations.updateAspiration(params.id, patch, { ifRev: expectedRev(req, rev, 'aspiration'), key: idempotencyKey(req) }));
    }],
    // Deleting takes its whole history with it; every client asks first. Dropping keeps it.
    ['DELETE', '/aspirations/{id}', async ({ req, res, ctx, url, params }) => {
      const ifRev = expectedRev(req, url.searchParams.get('rev'), 'aspiration');
      aspirations.deleteAspiration(params.id, { ifRev, by: author(req), via: (await write(req, ctx)).via });
      res.writeHead(204);
      return res.end();
    }],
    ['POST', '/aspirations/{id}/promote', async ({ req, res, ctx, params }) => {
      const { plan, rev } = await optional(req, ctx, ['plan', 'rev']);
      return sendAspiration(res, 200, aspirations.promote(params.id, plan, author(req), { ifRev: optionalRev(req, rev), ...(await write(req, ctx)) }));
    }],
    ['POST', '/aspirations/{id}/revise', async ({ req, res, ctx, params }) => {
      const { plan, why, rev } = await optional(req, ctx, ['plan', 'why', 'rev']);
      return sendAspiration(res, 200, aspirations.revise(params.id, plan, why, author(req), { ifRev: optionalRev(req, rev), ...(await write(req, ctx)) }));
    }],
    // Makes the pre-habit a habit: the suggested one, with anything in `habit` over it. Refused with
    // "bar_not_met" and the checklist while the bar isn't met, unless `force` is true.
    ['POST', '/aspirations/{id}/graduate', async ({ req, res, ctx, params }) => {
      const { habit, force, rev } = await optional(req, ctx, ['habit', 'force', 'rev']);
      if (force !== undefined && typeof force !== 'boolean') throw new RequestError(400, 'invalid', '"force" must be true or false.');
      const { aspiration, ...made } = aspirations.graduate(params.id, habit, author(req), { force, ifRev: optionalRev(req, rev), ...(await write(req, ctx)) });
      return sendAspiration(res, 201, aspiration, made);
    }],
    ['POST', '/aspirations/{id}/drop', async ({ req, res, ctx, params }) => {
      const { why, rev } = await optional(req, ctx, ['why', 'rev']);
      return sendAspiration(res, 200, aspirations.drop(params.id, why, author(req), { ifRev: optionalRev(req, rev), ...(await write(req, ctx)) }));
    }],
    // Attempts need no revision: they are only ever added, and each day counts by its latest.
    // `at` and `zone` say when and where it really happened, for a device that was offline.
    ['POST', '/aspirations/{id}/attempts', async ({ req, res, ctx, params }) => {
      const body = only(await readJson(req, ctx.bodyLimit), ATTEMPT_FIELDS);
      const w = await write(req, ctx);
      // Sent again with the same key, it is the attempt already logged.
      const repeat = !!w.key && aspirations.getAspiration(params.id).attempts.some((a) => a.key === w.key);
      const { aspiration, attempt } = aspirations.log(params.id, body, author(req), w);
      return sendAspiration(res, repeat ? 200 : 201, aspiration, { attempt });
    }],
    ['POST', '/aspirations/{id}/undo', async ({ req, res, ctx, params }) => {
      const body = await optional(req, ctx, ['attempts', 'keys', 'date', 'at', 'zone']);
      const { aspiration, undone } = aspirations.undo(params.id, body, author(req), await write(req, ctx));
      return sendAspiration(res, 200, aspiration, { undone });
    }],
  ].map(([method, template, handler, where]) => ({
    method,
    template,
    handler,
    where,
    names: [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]),
    pattern: new RegExp(`^${template.replace(/\{\w+\}/g, '((?:~|-|%7[eE])?\\d+)')}$`),
  }));

  async function v1(req, res, ctx, url) {
    const path = url.pathname.slice('/api/v1'.length);
    const here = ctx.local ? 'socket' : 'port';
    const matching = ROUTES.filter((r) => r.pattern.test(path) && (!r.where || r.where === here));
    const route = matching.find((r) => r.method === req.method);
    // Something served only on the other listener does not exist on this one.
    const elsewhere = !route && ROUTES.some((r) => r.pattern.test(path) && r.method === req.method);
    if (!matching.length || elsewhere) return error(res, 404, 'not_found', 'No such endpoint.');
    if (!route) {
      res.setHeader('Allow', matching.map((r) => r.method).join(', '));
      return error(res, 405, 'method_not_allowed', `${req.method} is not supported here.`);
    }
    const values = path.match(route.pattern).slice(1);
    const params = Object.fromEntries(route.names.map((name, i) => [name, values[i]]));
    const type = PATH_TYPES[route.template.split('/')[1]];
    if (type && params.id !== undefined) params.id = pathNumber(params.id, type);
    if (params.dependencyId !== undefined) params.dependencyId = pathNumber(params.dependencyId, 'task');
    return route.handler({ req, res, ctx, url, params });
  }

  // Turns a thrown error into a response.
  v1.fail = (res, e) => {
    if (e instanceof SyncError) return error(res, e.status, e.code, e.message, e.extra);
    if (e instanceof DeviceError) return error(res, e.code === 'too_many_devices' ? 409 : 403, e.code, e.message);
    if (e instanceof ConflictError) return error(res, 409, 'conflict', e.message, { current: e.current });
    if (e instanceof NotFoundError) return error(res, 404, 'not_found', e.message);
    if (e instanceof RequestError) return error(res, e.status, e.code, e.message);
    if (e instanceof QueryError) return error(res, 400, 'invalid', e.message);
    // habits.js and aspirations.js give some refusals a code of their own. Graduating
    // before the bar is met also says what isn't met, as the checklist every client shows.
    if (e instanceof TodoError) return error(res, e.code === 'not_found' ? 404 : 400, e.code || 'invalid', e.message, e.check ? { check: e.check } : {});
    console.error(e);
    return error(res, 500, 'internal', 'Internal error');
  };

  // For the test that keeps docs/openapi.json in step with what is actually served.
  v1.routes = ROUTES.map(({ method, template, where }) => ({ method, path: template, ...(where ? { where } : {}) }));

  return v1;
}
