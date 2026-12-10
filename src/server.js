#!/usr/bin/env node
// Local dashboard server: static UI + JSON API + server-sent events that fire
// whenever the data file changes (including writes from Claude sessions).
// Run directly with `npm start`, or by todosd (src/todosd.js) via startServer().
//
// The server always listens on 127.0.0.1 only. With remote access off it behaves
// as it did in 1.3.0: no sign-in, local requests only. With remote access on
// (see remote.js), `tailscale serve` can relay requests from the user's other
// devices, and then every request must be authenticated, including local ones,
// because relayed requests also arrive from 127.0.0.1.
//
// Given a `socketPath`, it also listens on a Unix domain socket that only the
// user can open (see socket.js). That listener serves /health and /api/v1, with
// no sign-in, whether remote access is on or off. It is how the `todos` command
// reaches the app on this Mac, and the only place local-only routes are served.
// Under /api/v1/local/ it also serves the routes todosd gives it (`local`), by
// which the Todos app drives the service (see local-api.js). The app shows the
// cookie todosd gave it, so its requests on the socket count as the app's own.
//
// Given a `host`, this Mac uses another Mac's list (see host.js). What the window
// and the socket ask for is then passed on to that Mac and answered from its list;
// this Mac's own file is left alone. The pages, the health check and starting
// Claude sessions stay here: the folders and programs are this Mac's.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT, DATA_FILE, PORT, TodoError, NotFoundError, ConflictError,
  load, getTodo, createTodo, updateTodo, deleteTodo, summarize, watchStore,
  conflictsOf, copyCounts, deletedTodos, restoreTodo, settleConflict,
} from './store.js';
import { current as historyState } from './history.js';
import { sortTasks } from './query.js';
import { parseQuickAdd, parseWish } from './quickadd.js';
import { HabitError, checkIn, habitHistory, habitsState, listHabits, skipDay, undo, updateHabit, watchHabits } from './habits.js';
import * as habitText from './habit-text.js';
import * as aspirations from './aspirations.js';
import * as feedback from './feedback.js';
import * as tuning from './tuning.js';
import { COOKIE, bearerToken, parseCookies, rateLimiter } from './auth.js';
import { RequestError, json, readBody, readJson } from './http.js';
import { createV1, health, idempotencyKey, only, startedIn } from './api-v1.js';
import { LIMITS as SYNC_LIMITS } from './sync-hub.js';
import { createSessions } from './claude-session.js';
import { HostError, recordOnHost } from './host.js';
import { listenOnSocket, socketPath as defaultSocketPath } from './socket.js';

const PUBLIC_DIR = path.join(ROOT, 'public');
const QUERY_FILE = path.join(ROOT, 'src', 'query.js');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// Headers a reverse proxy adds. `tailscale serve` sets the first three and the Tailscale ones.
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'tailscale-user-login', 'tailscale-user-name', 'tailscale-funnel-request'];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// What someone who has not signed in may fetch while remote access is on: the
// sign-in page and its assets, and the icons a phone needs to show a home-screen app.
const PUBLIC_FILES = new Set(['/login', '/login.js', '/styles.css', '/login.css', '/manifest.webmanifest', '/icons/icon-180.png', '/icons/icon-192.png', '/icons/icon-512.png']);
const isPublic = (method, p) =>
  (method === 'GET' && (PUBLIC_FILES.has(p) || p === '/health' || p === '/api/v1/health')) || (method === 'POST' && p === '/api/v1/session');

// Sent on every response while remote access is on.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

const MAX_STREAMS = 32; // live-update connections, across all devices

// A body with `quick: "Renew passport fri !high #personal"` is parsed as one-line
// entry. Whatever the line specifies wins over the other fields in the body.
function expandQuick(body) {
  if (typeof body.quick !== 'string') return body;
  const { quick, ...rest } = body;
  const { title, fields } = parseQuickAdd(quick);
  return { ...rest, ...fields, title };
}

// A todo that has conflict copies carries `copies`, how many (docs/SYNC.md §6);
// one without reads as it always has.
function snapshot() {
  const db = load();
  const copies = copyCounts();
  const todos = sortTasks(db.todos).map((t) => (copies[t.id] ? { ...t, copies: copies[t.id] } : t));
  return { version: db.version, updatedAt: db.updatedAt, todos, summary: summarize(db.todos) };
}

// A todo's conflict copies for the dashboard, each with the name of the device it
// came from.
function copiesOf(id) {
  const names = historyState().meta.names;
  return conflictsOf(id).map((c) => ({ ...c, from: names[c.device] ?? c.device ?? null }));
}

// Habits as the dashboard shows them: in the order of today's list (to do, done,
// nothing today), each with the lines that say how it stands.
function habitsSnapshot() {
  const { habits, zone, version } = listHabits();
  const groups = habitText.forToday(habits);
  const shown = (group) => (h) => ({
    ...h,
    group,
    text: { progress: habitText.progress(h), schedule: habitText.schedule(h.schedule), atRisk: habitText.atRisk(h), ended: habitText.ended(h) },
  });
  return { version, zone, left: habitText.leftToday(habits), habits: Object.entries(groups).flatMap(([group, list]) => list.map(shown(group))) };
}

// Aspirations as the dashboard shows them: the pre-habits and the habits they
// became (wishes only when asked for, and their count always), with the
// question to show now, if any, and the plan a pre-habit made now would start
// with (for the form that makes one).
function aspirationsSnapshot(stage, faded) {
  return { ...aspirations.listAspirations({ stage, faded }), questions: feedback.questionsDue(), defaultPlan: aspirations.defaultPlan(tuning.getSettings()) };
}

// What a wish says: `text`, or `quick`, a line from the add bar or quick capture
// that starts with ~ or "wish:" (see parseWish in quickadd.js).
function wishText({ text, quick }) {
  if (quick === undefined) return text ?? '';
  const wish = parseWish(quick);
  if (!wish) throw new TodoError('A wish starts with ~ or "wish:", for example "~ type faster".');
  return wish.text;
}

const withoutPort = (host) => host.replace(/:\d+$/, '');
const cleanLabel = (v) => String(v || '').replace(/[^\w .,()'’-]/g, '').trim().slice(0, 40);

// Starts the server on 127.0.0.1:port (0 = any free port).
// Resolves to { url, port, socket, socketProblem, close() }; rejects with the
// listen error (e.g. EADDRINUSE).
//
// `socketPath` is where to open the local socket; leave it out for none. Failing
// to open it does not stop the server: `socket` is then null and `socketProblem`
// is a SocketError saying why.
//
// `handoff` is supplied by the desktop app: { start(todo, options), info() }. It
// starts a Claude session on a task; without it (plain `npm start`) the dashboard
// hides the button and the endpoint answers 501. It also carries { session(todo),
// started(todo, options) } for the socket's claude-session routes (see
// claude-session.js); without the app those work too, with no folder to suggest.
//
// `remote` is the remote-access state from createRemote(). Without it, or while
// it is disabled, there is no sign-in and nothing new is served.
//
// `host` is the other Mac whose list this one uses, from createHost(), or null for
// this Mac's own. setHost() on the result switches between them while it runs.
// todosd keeps remote access off meanwhile.
//
// `local` answers /api/v1/local/* on the socket, and only there: (req, res, ctx, url).
export function startServer({ port = PORT, handoff = null, remote = null, socketPath = null, host: startingHost = null, local: localRoutes = null, deviceSync = null } = {}) {
  let host = startingHost;
  let localHosts = new Set();
  let lastVersion = load().version;
  const streams = new Map(); // open live-update responses -> kind of session that opened them

  const authFailures = rateLimiter({ limit: 10, windowMs: 5 * 60_000 }); // wrong tokens, per client
  const writes = rateLimiter({ limit: 120, windowMs: 60_000 }); // changes, per signed-in client

  // ---------- live updates ----------

  function broadcast() {
    let version;
    try {
      version = load().version;
    } catch {
      return; // unreadable right now; the next change event will catch up
    }
    if (version === lastVersion) return;
    lastVersion = version;
    for (const res of streams.keys()) res.write(`event: change\ndata: ${JSON.stringify({ version })}\n\n`);
  }

  const unwatch = watchStore(broadcast);

  // Habits change on their own, in their own file, and are announced under their
  // own name, so a client that knows nothing of habits never reloads the todo
  // list for one. `version` is still the todo list's, unchanged, for clients that
  // read that number from every event.
  let lastHabits = habitsState();
  const unwatchHabits = watchHabits(() => {
    const habits = habitsState();
    if (!habits || (habits.version === lastHabits?.version && habits.updatedAt === lastHabits?.updatedAt)) return;
    lastHabits = habits;
    for (const res of streams.keys()) res.write(`event: habits\ndata: ${JSON.stringify({ version: lastVersion, habits: habits.version })}\n\n`);
  });
  // Aspirations, likewise, in a file and under a name of their own.
  let lastAspirations = aspirations.aspirationsState();
  const unwatchAspirations = aspirations.watchAspirations(() => {
    const now = aspirations.aspirationsState();
    if (!now || (now.version === lastAspirations?.version && now.updatedAt === lastAspirations?.updatedAt)) return;
    lastAspirations = now;
    for (const res of streams.keys()) res.write(`event: aspirations\ndata: ${JSON.stringify({ version: lastVersion, aspirations: now.version })}\n\n`);
  });
  const heartbeat = setInterval(() => {
    for (const res of streams.keys()) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  function openStream(req, res, ctx) {
    if (ctx.remote && streams.size >= MAX_STREAMS) {
      return refuse(req, res, 503, 'busy', 'Too many live connections. Close a Todos tab on another device and try again.');
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ version: lastVersion })}\n\n`);
    streams.set(res, ctx.session.kind);
    req.on('close', () => streams.delete(res));
  }

  // ---------- admission ----------

  // A refusal in the shape the caller expects: /api/v1 uses { error: { code, message } },
  // the dashboard's own routes use { error: message, code }.
  function refuse(req, res, status, code, message, headers = {}) {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    json(res, status, req.url.startsWith('/api/v1/') ? { error: { code, message } } : { error: message, code });
    return null;
  }

  // Counts a wrong token against the client and answers 401, or 429 once it has sent too many.
  function refuseBadToken(req, res, ip) {
    const slot = authFailures.take(ip);
    if (!slot.ok) return refuse(req, res, 429, 'rate_limited', 'Too many failed attempts. Try again later.', { 'Retry-After': slot.retryAfter });
    return refuse(req, res, 401, 'unauthorized', 'That access token is not valid.');
  }

  // Decides whether a request may proceed. Returns its context, or null after
  // answering it with a refusal.
  function admit(req, res, p) {
    const host = String(req.headers.host || '').toLowerCase();
    const proxied = PROXY_HEADERS.some((h) => h in req.headers);

    if (!remote?.enabled) {
      // The 1.3.0 rules, plus one: nothing relayed by a proxy is answered, so a leftover
      // `tailscale serve` mapping can never reach the server while it has no sign-in.
      if (proxied || !localHosts.has(req.headers.host)) {
        json(res, 403, { error: 'Forbidden host' });
        return null;
      }
      return { remote: false, session: { kind: 'app', id: 'local' }, proxied: false, secure: false, ip: 'local', bodyLimit: 1_000_000 };
    }

    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);

    // Tailscale Funnel would mean the public internet. Todos is for the tailnet only.
    if ('tailscale-funnel-request' in req.headers) return refuse(req, res, 403, 'forbidden', 'Todos is not available over Tailscale Funnel.');

    // The Host must be this machine: localhost for direct requests, the Mac's tailnet
    // name for relayed ones. Anything else is DNS rebinding or a misrouted request.
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').toLowerCase();
    const publicHost = forwardedHost || host;
    const hostOk = proxied
      ? remote.hosts.has(withoutPort(publicHost)) && (localHosts.has(host) || remote.hosts.has(withoutPort(host)))
      : localHosts.has(host);
    if (!hostOk) return refuse(req, res, 403, 'forbidden_host', 'Forbidden host');

    // Optionally, relayed requests must come from the Mac owner's own Tailscale account.
    // Tailscale sets this header itself and overwrites anything a client sends.
    if (proxied && remote.requireOwner) {
      const login = String(req.headers['tailscale-user-login'] || '').toLowerCase();
      if (!remote.ownerLogin || login !== remote.ownerLogin.toLowerCase()) {
        return refuse(req, res, 403, 'forbidden_user', 'This Tailscale account is not allowed to use Todos on this Mac.');
      }
    }

    const secure = req.headers['x-forwarded-proto'] === 'https';
    const ctx = {
      remote: true,
      session: null,
      proxied,
      secure,
      ip: proxied ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'tailnet' : 'local',
      origin: `${secure ? 'https' : 'http'}://${publicHost}`,
      bodyLimit: 256_000,
      refuseBadToken: () => refuseBadToken(req, res, ctx.ip),
    };

    // Who is asking? API clients send the token; browsers send the cookie they got at sign-in.
    // A device that syncs has a token of its own (devices.js), which can do
    // everything the shared one can, and also sync.
    const bearer = bearerToken(req);
    if (bearer !== null) {
      if (remote.checkToken(bearer)) ctx.session = { kind: 'api', id: `api:${ctx.ip}` };
      else {
        const entry = remote.devices?.check(bearer);
        if (!entry) return ctx.refuseBadToken();
        ctx.session = { kind: 'device', id: `device:${entry.key}`, entry };
        // A body as large as a push (sync-hub.js); every other route reads its own limit.
        ctx.syncLimit = SYNC_LIMITS.bytes;
      }
    } else {
      const session = remote.verify(parseCookies(req.headers.cookie)[COOKIE]);
      // The app's own cookie only counts for requests made directly on this Mac.
      if (session && !(session.kind === 'app' && proxied)) ctx.session = session;
    }

    // Cross-site protection for anything that changes state: a browser must be on our
    // own origin. Only token-bearing API clients (and a sign-in from a script) may omit Origin.
    if (!SAFE_METHODS.has(req.method)) {
      const { origin } = req.headers;
      const site = req.headers['sec-fetch-site'];
      const mayOmitOrigin = ctx.session?.kind === 'api' || ctx.session?.kind === 'device' || (!ctx.session && isPublic(req.method, p));
      if ((origin ? origin !== ctx.origin : !mayOmitOrigin) || (site && site !== 'same-origin' && site !== 'none')) {
        return refuse(req, res, 403, 'forbidden_origin', 'Cross-site requests are not allowed.');
      }
    }

    if (!ctx.session && !isPublic(req.method, p)) {
      if (p.startsWith('/api/')) return refuse(req, res, 401, 'unauthorized', 'Sign in required.');
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' }); // a page: go sign in
      res.end();
      return null;
    }

    // Changes are rate limited per signed-in client. The app's own windows are exempt.
    if (ctx.session && ctx.session.kind !== 'app' && !SAFE_METHODS.has(req.method)) {
      const slot = writes.take(ctx.session.id);
      if (!slot.ok) return refuse(req, res, 429, 'rate_limited', 'Too many changes in a short time. Try again shortly.', { 'Retry-After': slot.retryAfter });
    }
    return ctx;
  }

  // The same decision for the socket. Whoever could open the file is the user, so
  // there is no sign-in, no Host to check and no browser to guard against. Nothing
  // relayed is answered here either: if a proxy is ever pointed at the socket
  // file, what it forwards still gets nothing.
  function admitLocal(req, res) {
    if (PROXY_HEADERS.some((h) => h in req.headers)) {
      json(res, 403, { error: { code: 'forbidden', message: 'Relayed requests are not answered on the local socket.' } });
      return null;
    }
    // The Todos app shows the cookie todosd gave it: its changes are the owner's own,
    // made on this Mac, as when the app ran the server itself.
    const app = remote?.verify(parseCookies(req.headers.cookie)[COOKIE])?.kind === 'app';
    const session = app ? { kind: 'app', id: 'local' } : { kind: 'local', id: 'socket' };
    return { local: true, remote: false, session, proxied: false, secure: false, ip: 'local', bodyLimit: 1_000_000 };
  }

  // The label recorded with a change so the activity log can say where it came
  // from. Undefined for the Mac app itself, which stays unlabelled as before.
  async function viaLabel(req, ctx) {
    if (ctx.local && ctx.session.kind === 'app') return undefined;
    if (ctx.local) return cleanLabel(req.headers['x-todos-client']) || 'command line';
    if (!ctx.remote || ctx.session.kind === 'app') return undefined;
    const named = cleanLabel(req.headers['x-todos-client']); // API clients may name themselves
    if (named) return named;
    if (ctx.session.kind === 'device' && ctx.session.entry.name) return cleanLabel(ctx.session.entry.name);
    if (ctx.proxied) {
      const device = await Promise.resolve(remote.deviceName(ctx.ip)).catch(() => null);
      return cleanLabel(device) || cleanLabel(req.headers['tailscale-user-name']) || 'another device';
    }
    return ctx.session.kind === 'api' ? 'API on this Mac' : 'browser on this Mac';
  }

  const v1 = createV1({ remote, openStream, viaLabel, sessions: handoff?.session && handoff?.started ? handoff : createSessions(), deviceSync });

  // ---------- using another Mac's list ----------

  // Starting Claude sessions: the folders and the launching are this Mac's, the
  // record of it goes to the host.
  const hostSessions = () => (handoff?.session && handoff?.started ? handoff : createSessions({ record: recordOnHost(host) }));

  // A task as the host has it, for starting a Claude session on it here.
  async function hostTask(id) {
    const answer = await host.request('GET', `/api/v1/tasks/${id}`);
    if (answer.status === 200) return answer.body.task;
    if (answer.status === 401) throw host.tokenRefused();
    const message = answer.body?.error?.message || `${host.name} answered ${answer.status}.`;
    if (answer.status === 404) throw new NotFoundError(message);
    throw new RequestError(answer.status, answer.body?.error?.code || 'host_refused', message);
  }

  // The window's requests. The page comes from here; what it asks for comes from
  // the host, except starting a Claude session. Resolves to true if it answered.
  async function viaHost(req, res, ctx, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/') || p.startsWith('/api/v1/') || p === '/api/health') return false;
    // Only this Mac's own windows: nothing reaches the host through here from elsewhere.
    if (ctx.session?.kind !== 'app') return refuse(req, res, 403, 'not_here', `This Mac uses the list on ${host.name}. Connect to that Mac instead.`) ?? true;

    if (p === '/api/todos' && req.method === 'GET') {
      const answer = await host.request('GET', '/api/todos');
      if (answer.status === 401) throw host.tokenRefused();
      if (answer.status !== 200) return json(res, answer.status, answer.body) ?? true;
      const { session, ...list } = answer.body;
      return json(res, 200, { ...list, handoff: handoff ? handoff.info() : null, host: host.name }) ?? true;
    }
    const h = p.match(/^\/api\/todos\/(\d+)\/handoff$/);
    if (h && req.method === 'POST') {
      if (!handoff) return json(res, 501, { error: 'Starting a Claude session is only available in the Todos app.' }) ?? true;
      const options = await readJson(req, ctx.bodyLimit);
      return json(res, 200, await handoff.start(await hostTask(h[1]), options)) ?? true;
    }
    host.forward(req, res, {
      path: url.pathname + url.search,
      body: await readBody(req, ctx.bodyLimit),
      refuse: (status, code, message) => json(res, status, { error: message, code }),
    });
    return true;
  }

  // The socket's requests: the `todos` command and Claude sessions on this Mac work
  // on the host's list. "Who am I" and starting a Claude session are answered here.
  async function v1ViaHost(req, res, ctx, url) {
    const p = url.pathname.slice('/api/v1'.length);
    const refuseHere = (status, code, message) => json(res, status, { error: { code, message } });
    // Labelled with this Mac and what asked: "(command line)", or what the client calls itself.
    // A Claude session is named by X-Todos-Claude-Session instead, so it is just this Mac.
    const as = req.headers['x-todos-claude-session'] || ctx.session.kind === 'app' ? null : cleanLabel(req.headers['x-todos-client']) || 'command line';
    if (p === '/session') return req.method === 'GET' ? json(res, 200, { kind: 'local' }) : refuseHere(404, 'not_found', 'No such endpoint.');
    const cs = p.match(/^\/tasks\/(\d+)\/claude-session$/);
    if (cs) {
      if (req.method === 'GET') return json(res, 200, hostSessions().session(await hostTask(cs[1])));
      if (req.method === 'POST') {
        const body = req.headers['content-length'] > 0 ? only(await readJson(req, ctx.bodyLimit), ['folder']) : {};
        const folder = startedIn(body.folder);
        const { todo } = await hostSessions().started(await hostTask(cs[1]), { folder, key: idempotencyKey(req), as });
        res.setHeader('ETag', `"${todo.rev}"`);
        return json(res, 200, { task: todo });
      }
      res.setHeader('Allow', 'GET, POST');
      return refuseHere(405, 'method_not_allowed', `${req.method} is not supported here.`);
    }
    return host.forward(req, res, { path: url.pathname + url.search, body: await readBody(req, ctx.bodyLimit), as, refuse: refuseHere });
  }

  // ---------- routes ----------

  function sendFile(res, file) {
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }

  async function route(req, res, ctx, url) {
    const p = url.pathname;
    const isApp = ctx.session?.kind === 'app'; // the Mac app's own windows (or anything local while remote access is off)

    // Says the server is up and what it speaks, to anyone admit() let through. It
    // needs no sign-in and says nothing about the list. The one route added to what
    // 1.3.0 served while remote access is off.
    if (p === '/health' && req.method === 'GET') return json(res, 200, health());

    if (host && await viaHost(req, res, ctx, url)) return;

    if (ctx.remote) {
      if (p.startsWith('/api/v1/')) return v1(req, res, ctx, url);
      if (p === '/login') {
        if (ctx.session) {
          res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
          return res.end();
        }
        return sendFile(res, path.join(PUBLIC_DIR, 'login.html'));
      }
    }

    // The dashboard's own API. Unchanged since 1.3.0 except for additions: a todo's
    // `rev`, an optional `rev` on PATCH/DELETE, and labels on changes from other devices.

    if (p === '/api/health') return json(res, 200, isApp ? { ok: true, app: 'todos', dataFile: DATA_FILE } : { ok: true, app: 'todos' });

    if (p === '/api/events') return openStream(req, res, ctx);

    if (p === '/api/parse' && req.method === 'POST') return json(res, 200, parseQuickAdd((await readJson(req, ctx.bodyLimit)).text));

    if (p === '/api/todos') {
      if (req.method === 'GET') {
        const body = { ...snapshot(), handoff: handoff && isApp ? handoff.info() : null };
        if (ctx.remote) body.session = ctx.session.kind;
        return json(res, 200, body);
      }
      if (req.method === 'POST') {
        const input = expandQuick(await readJson(req, ctx.bodyLimit));
        return json(res, 201, createTodo(input, 'me', { via: await viaLabel(req, ctx) }));
      }
    }

    // Starting a Claude session runs programs on this Mac, so only the app itself may ask for it.
    const h = p.match(/^\/api\/todos\/(\d+)\/handoff$/);
    if (h && req.method === 'POST') {
      if (!handoff) return json(res, 501, { error: 'Starting a Claude session is only available in the Todos app.' });
      if (!isApp) return refuse(req, res, 403, 'local_only', 'Starting a Claude session is only possible in the Todos app on the Mac itself.');
      return json(res, 200, await handoff.start(getTodo(h[1]), await readJson(req, ctx.bodyLimit)));
    }

    const m = p.match(/^\/api\/todos\/(\d+)$/);
    if (m) {
      if (req.method === 'PATCH') {
        const { rev, ...patch } = await readJson(req, ctx.bodyLimit);
        return json(res, 200, updateTodo(m[1], patch, 'me', { ifRev: rev, via: await viaLabel(req, ctx) }));
      }
      if (req.method === 'DELETE') return json(res, 200, deleteTodo(m[1], { ifRev: url.searchParams.get('rev'), via: await viaLabel(req, ctx) }));
    }

    // Conflict copies and Recently deleted, for the dashboard (docs/SYNC.md §6): the
    // same store calls as /api/v1/tasks/{id}/conflicts and /restore. A number may be
    // a provisional one (-4) on a second Mac.
    const c = p.match(/^\/api\/todos\/(-?\d+)\/conflicts$/);
    if (c && req.method === 'GET') return json(res, 200, { conflicts: copiesOf(c[1]) });
    if (c && req.method === 'POST') {
      const { copy, keep, drop, field } = await readJson(req, ctx.bodyLimit);
      const how = keep === 'current' && (field === 'title' || field === 'notes') ? { field, keep }
        : keep === true && Number.isInteger(copy) ? { keep: copy }
          : drop === true && Number.isInteger(copy) ? { drop: [copy] } : null;
      if (!how) throw new TodoError('Send { "copy": n, "keep": true }, { "copy": n, "drop": true } or { "field": "title" or "notes", "keep": "current" }.');
      settleConflict(c[1], how, 'me', { via: await viaLabel(req, ctx) });
      return json(res, 200, { conflicts: copiesOf(c[1]) });
    }
    if (p === '/api/todos/deleted' && req.method === 'GET') return json(res, 200, { deleted: deletedTodos() });
    const r = p.match(/^\/api\/todos\/(-?\d+)\/restore$/);
    if (r && req.method === 'POST') return json(res, 200, restoreTodo(r[1], 'me', { via: await viaLabel(req, ctx) }));

    // Habits, for the dashboard: today's list, one habit's past, and what is done
    // from here (checking in, taking that back, a rest day, pausing). Each answers
    // with the whole list again, since one check-in can reorder it. Making and
    // editing habits is /api/v1/habits.
    if (p === '/api/habits' && req.method === 'GET') return json(res, 200, habitsSnapshot());
    const hb = p.match(/^\/api\/habits\/(\d+)(?:\/(history|checkins|undo|skips))?$/);
    if (hb) {
      const [, id, what] = hb;
      if (what === 'history' && req.method === 'GET') {
        return json(res, 200, habitHistory(id, { from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined }));
      }
      const change = { checkins: checkIn, undo, skips: skipDay }[what];
      if (change && req.method === 'POST') {
        const { slot, day, skip } = await readJson(req, ctx.bodyLimit);
        change(id, what === 'undo' ? { slot, day, skip } : { slot, day }, 'me', { via: await viaLabel(req, ctx) });
        return json(res, 200, habitsSnapshot());
      }
      if (!what && req.method === 'PATCH') {
        const { paused } = await readJson(req, ctx.bodyLimit);
        updateHabit(id, { paused: !!paused });
        return json(res, 200, habitsSnapshot());
      }
    }

    // Aspirations, for the dashboard: the list (wishes only when asked for),
    // one aspiration in full, saying a wish, and every change of stage and
    // attempt. A change answers with what it did and the list as it now stands,
    // since one can start a wish that was waiting its turn. The Tuning screen and
    // the questions have routes here too. The rules are aspirations.js's; these
    // are the same calls /api/v1/aspirations makes.
    if (p.startsWith('/api/aspirations')) {
      const body = async () => (req.headers['content-length'] > 0 ? readJson(req, ctx.bodyLimit) : {});
      const via = async () => ({ via: await viaLabel(req, ctx) });
      const list = () => aspirationsSnapshot(url.searchParams.get('stage') ?? undefined, url.searchParams.get('faded') === 'true');
      if (p === '/api/aspirations' && req.method === 'GET') return json(res, 200, list());
      if (p === '/api/aspirations' && req.method === 'POST') {
        const input = await body();
        return json(res, 200, { ...aspirations.express(wishText(input), 'me', { id: input.id, ...(await via()) }), list: list() });
      }
      if (p === '/api/aspirations/preview' && req.method === 'POST') return json(res, 200, aspirations.previewExpress(String(wishText(await body()))));
      if (p === '/api/aspirations/tuning' && req.method === 'GET') return json(res, 200, feedback.tuningView());
      const t = p.match(/^\/api\/aspirations\/tuning\/(settings|reset|undo|proposals)$/);
      if (t && req.method === 'POST') {
        const input = await body();
        const who = { by: 'me', source: 'owner', ...(await via()) };
        if (t[1] === 'settings') tuning.setParam(input.key, input.value, { reason: input.reason, ...who });
        if (t[1] === 'reset') (input.key ? tuning.resetParam(String(input.key), who) : tuning.resetAll(who));
        if (t[1] === 'undo') tuning.undoChange(input.change, who);
        if (t[1] === 'proposals') {
          if (input.decision === 'accept') feedback.acceptProposal(input.proposal, 'me', who);
          else if (input.decision === 'decline') feedback.declineProposal(input.proposal, 'me', who);
          else throw new TodoError('"decision" must be accept or decline.');
        }
        return json(res, 200, feedback.tuningView());
      }
      if (p === '/api/aspirations/feedback' && req.method === 'GET') return json(res, 200, feedback.questionsDue());
      if (p === '/api/aspirations/feedback' && req.method === 'POST') {
        const { question, choice } = await body();
        const options = await via();
        if (choice === 'notnow') feedback.dismiss(String(question), 'me', options);
        else if (choice === 'stop') feedback.stopAsking(String(question).split(':')[0], 'me', options);
        else feedback.answer(String(question), String(choice), 'me', options);
        return json(res, 200, list());
      }
      if (p === '/api/aspirations/feedback/asks' && req.method === 'POST') {
        const { ask, asking } = await body();
        (asking ? feedback.resumeAsking : feedback.stopAsking)(String(ask), 'me', await via());
        return json(res, 200, feedback.tuningView());
      }
      const a = p.match(/^\/api\/aspirations\/(\d+)(?:\/(attempts|undo|promote|revise|graduate|drop))?$/);
      if (a) {
        const [, id, what] = a;
        if (!what && req.method === 'GET') return json(res, 200, aspirations.getAspiration(id));
        if (!what && req.method === 'PATCH') {
          const { rev, ...patch } = await body();
          return json(res, 200, aspirations.updateAspiration(id, patch, { ifRev: rev }));
        }
        if (!what && req.method === 'DELETE') {
          aspirations.deleteAspiration(id, { ifRev: url.searchParams.get('rev'), by: 'me', ...(await via()) });
          return json(res, 200, list());
        }
        if (what && req.method === 'POST') {
          const input = await body();
          const options = { ...(await via()), ifRev: input.rev };
          let done;
          if (what === 'attempts') done = aspirations.log(id, input, 'me', options);
          if (what === 'undo') done = aspirations.undo(id, input, 'me', options);
          if (what === 'promote') done = { aspiration: aspirations.promote(id, input.plan, 'me', options) };
          if (what === 'revise') done = { aspiration: aspirations.revise(id, input.plan, input.why, 'me', options) };
          if (what === 'graduate') done = aspirations.graduate(id, input.habit, 'me', { ...options, force: input.force === true });
          if (what === 'drop') done = { aspiration: aspirations.drop(id, input.why, 'me', options) };
          return json(res, 200, { ...done, aspiration: aspirations.getAspiration(id), list: list() });
        }
      }
    }

    if (p.startsWith('/api/')) return json(res, 404, { error: 'Not found' });

    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
    // The rules for filtering and sorting, which the dashboard runs as well. The
    // page loads the server's own copy, so the two can never disagree.
    if (p === '/query.js') return sendFile(res, QUERY_FILE);
    const file = path.join(PUBLIC_DIR, p === '/' ? 'index.html' : path.normalize(p));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'Not found' });
    sendFile(res, file);
  }

  // The socket serves the health check and the versioned API, and nothing else:
  // no dashboard pages, and none of the dashboard's own routes.
  async function routeLocal(req, res, ctx, url) {
    const p = url.pathname;
    if (p === '/health' && req.method === 'GET') return json(res, 200, health());
    if (p.startsWith('/api/v1/local/') && localRoutes) return localRoutes(req, res, ctx, url);
    if (p.startsWith('/api/v1/')) return host ? v1ViaHost(req, res, ctx, url) : v1(req, res, ctx, url);
    return json(res, 404, { error: { code: 'not_found', message: 'No such endpoint.' } });
  }

  // Answers one request. The two listeners differ only in who they let in
  // (`admitting`) and what they serve (`routing`).
  const answer = (admitting, routing) => async (req, res) => {
    let url = null;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      // answered below, after the same checks every request gets
    }
    const ctx = admitting(req, res, url ? url.pathname : '');
    if (!ctx) return;
    if (!url && ctx.local) return json(res, 400, { error: { code: 'bad_request', message: 'Bad request' } });
    if (!url) return json(res, ctx.remote ? 400 : 500, { error: ctx.remote ? 'Bad request' : 'Internal error' });
    try {
      await routing(req, res, ctx, url);
    } catch (e) {
      if (res.headersSent) return res.end();
      if ((ctx.remote || ctx.local) && e.code === 'too_large') {
        // We stopped reading partway through the upload: answer, then hang up rather
        // than leave a half-read request on a connection that might be reused.
        const { socket } = req;
        res.setHeader('Connection', 'close');
        res.once('finish', () => socket?.destroy());
      }
      if (e instanceof HostError) {
        // The host could not be reached, or turned the request down.
        const code = { unreachable: 'host_unreachable', token_refused: 'host_token_refused' }[e.code] || 'host_refused';
        return json(res, 502, ctx.local || url.pathname.startsWith('/api/v1/') ? { error: { code, message: e.message } } : { error: e.message, code });
      }
      if (ctx.local || url.pathname.startsWith('/api/v1/')) return v1.fail(res, e);
      if (e instanceof ConflictError) return json(res, 409, { error: e.message, code: 'conflict', current: e.current });
      if (e instanceof NotFoundError) return json(res, 404, { error: e.message });
      if (e instanceof HabitError) return json(res, 400, { error: e.message, code: e.code }); // "too_late", "skip_limit"...
      if (e instanceof aspirations.AspirationError || e instanceof feedback.FeedbackError) {
        return json(res, e.code === 'not_found' ? 404 : 400, { error: e.message, code: e.code, ...(e.check ? { check: e.check } : {}) }); // "bar_not_met", "outside_round"...
      }
      if (e instanceof TodoError) return json(res, 400, { error: e.message });
      console.error(e);
      json(res, 500, { error: 'Internal error' });
    }
  };

  const server = http.createServer(answer(admit, route));
  const local = socketPath ? http.createServer(answer(admitLocal, routeLocal)) : null;

  // Tighter time limits while other devices can connect; Node's defaults otherwise.
  function applyLimits() {
    const on = !!remote?.enabled;
    server.headersTimeout = on ? 15_000 : 60_000;
    server.requestTimeout = on ? 30_000 : 300_000;
  }

  // When the setting is switched or the token rotated, live connections from other
  // devices are dropped. Their pages reconnect and are checked again. Ones on the
  // socket never depended on either, so they stay.
  const unsubscribe = remote?.onChange(() => {
    applyLimits();
    for (const [res, kind] of streams) {
      if (kind !== 'app' && kind !== 'local') {
        streams.delete(res);
        res.end();
      }
    }
  });

  function close() {
    unwatch();
    unwatchHabits();
    unwatchAspirations();
    unsubscribe?.();
    clearInterval(heartbeat);
    for (const res of streams.keys()) res.end();
    streams.clear();
    for (const listener of [server, local]) {
      listener?.close(); // for the socket, this also removes its file
      listener?.closeAllConnections?.();
    }
  }

  return new Promise((resolve, reject) => {
    server.once('error', (e) => {
      close();
      reject(e);
    });
    server.listen(port, '127.0.0.1', async () => {
      const actual = server.address().port;
      localHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
      applyLimits();
      // The socket comes second, so a copy that could not get its port never touches it.
      const socketProblem = local ? await listenOnSocket(local, socketPath).then(() => null, (e) => e) : null;
      // Switching between this Mac's list and another Mac's: live connections are
      // ended, and the pages and commands that held them reconnect to the new list.
      const setHost = (next) => {
        host = next;
        for (const res of streams.keys()) res.end();
        streams.clear();
      };
      // A device's sync ended: the `sync` event the Go service sends, which the
      // command's board shows as its status line.
      const synced = (status) => {
        for (const res of streams.keys()) res.write(`event: sync\ndata: ${JSON.stringify({ state: status.state, line: status.line })}\n\n`);
      };
      resolve({ url: `http://127.0.0.1:${actual}`, port: actual, socket: local && !socketProblem ? socketPath : null, socketProblem, close, setHost, synced });
    });
  });
}

// Started directly (`node src/server.js`), as opposed to imported. Symlinks are
// resolved first, so it also works when reached through a linked folder.
const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  // Run this way, the local socket is only opened when TODOS_SOCKET says where, so
  // a development server never takes the app's own socket by accident.
  startServer({ socketPath: process.env.TODOS_SOCKET ? defaultSocketPath() : null }).then(
    ({ url, socket, socketProblem, close }) => {
      console.log(`Todo dashboard running at ${url}`);
      console.log(`Data file: ${DATA_FILE}`);
      if (socket) console.log(`Local socket: ${socket}`);
      if (socketProblem) console.error(`No local socket: ${socketProblem.message}`);
      // Closing removes the socket file, so stopping with Ctrl-C leaves nothing behind.
      const stop = () => {
        close();
        process.exit(0);
      };
      if (socket) for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
    },
    (e) => {
      if (e.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Is the Todos app (or another dashboard server) already running?`);
        process.exit(1);
      }
      throw e;
    },
  );
}
