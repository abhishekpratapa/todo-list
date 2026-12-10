// Sync, on a device: the Node client of the hub's sync routes (docs/SYNC.md,
// sections 11 to 15). The second Mac runs it (phase 8), and the hub's tests use
// it to sync as a real device would. The Go service and the iPhone do the same
// in their own languages, in the same steps:
//
//   1. hello: how much of every log this device has, and the hash there. The hub
//      answers with its own counts, and a problem if anything is wrong.
//   2. push: what the hub lacks of this device's own log, in order.
//   3. pull: what this device lacks of every other log, the hub's own first.
//
// It works on the data folder's files (sync/logs, sync/device.json, sync/hub.json)
// and folds nothing itself: whatever folds this device's list notices the lines
// it appends, as it notices any other process's (history.js, readMore).
//
// It is quiet when the hub can't be reached: it retries after 30 s, then twice as
// long each time, up to every 30 minutes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Log, listLogs, withLock } from './log.js';
import { LAYOUT } from './fold.js';
import { statusLine } from './sync-status.js';

const DAY = 86_400_000;
export const BACKOFF = { first: 30_000, most: 30 * 60_000 };
export const EVERY = 5 * 60_000; // a sync this often while all is well
const PUSH = { events: 500, bytes: 3_500_000 }; // under the hub's 4 MB, with room for the JSON around the lines
const TIMEOUT = 15_000;

export class SyncClientError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------- reaching the hub ----------

// Plain HTTP only to a Tailscale address (or this machine); HTTPS otherwise.
// Nothing is sent through a proxy, and no redirect is followed.
const inRange = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (a === 100 && b >= 64 && b < 128) || a === 127;
  }
  return /^fd7a:115c:a1e0:/i.test(ip) || ip === '::1';
};
export function checkAddress(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new SyncClientError('bad_address', `${address} is not an address, such as https://studio.tail1234.ts.net.`);
  }
  if (url.protocol === 'https:') return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:' && (inRange(host) || host === 'localhost')) return url;
  throw new SyncClientError('bad_address', 'The Mac is reached over HTTPS (tailscale serve), or over plain HTTP only at a Tailscale address.');
}

function httpRequest(base, { method, path: p, token, headers = {}, body }) {
  const url = new URL(p, base);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method,
      agent: false, // no pooling and no proxy
      timeout: TIMEOUT,
      headers: {
        ...headers,
        authorization: `Bearer ${token}`,
        'x-todos-client': headers['x-todos-client'] ?? 'todosd',
        ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // answered below as not the hub
        }
        resolve({ status: res.statusCode, body: parsed });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new SyncClientError('unreachable', 'The Mac took too long to answer.')));
    req.on('error', reject);
    req.end(payload);
  });
}

// ---------- the client ----------

// dataDir   the device's data folder (sync/ is inside it)
// address   the hub's address; token its device token (or read from sync/token)
// headers   sent with every request (tests: what `tailscale serve` adds)
// here      what this device is called in a sentence, for the status line
// standing  () => { conflicts, deletedWhileEdited }, from the device's fold
// hold      (fn) => runs fn holding the history's locks; by default sync/lock alone.
//           The second Mac's todosd passes history.holding, which also folds what
//           was appended and writes the files, in the same hold.
// onSync    (status) => called after each sync, as todosd tells its clients
export function createSyncClient({ dataDir, address = null, token = null, headers = {}, here = 'this device', standing = () => ({}), now = Date.now, request = httpRequest, hold = null, onSync = () => {} } = {}) {
  const syncDir = path.join(dataDir, 'sync');
  const logsDir = path.join(syncDir, 'logs');
  const deviceFile = path.join(syncDir, 'device.json');
  const hubFile = path.join(syncDir, 'hub.json');
  const tokenFile = path.join(syncDir, 'token');
  const lock = path.join(syncDir, 'lock');
  const locked = hold ?? ((fn) => withLock(lock, fn));
  const logs = new Map();

  const readJson = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const writeJson = (file, value, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : undefined);
    fs.renameSync(tmp, file);
  };

  let hub = readJson(hubFile, {});
  if (address) hub.address = address;
  let running = null; // the sync under way, if one is
  let state = hub.problem ? 'stopped' : 'ok';
  let timer = null;
  let stopped = false;

  const save = () => writeJson(hubFile, hub);
  const device = () => {
    const d = readJson(deviceFile, null);
    if (!d?.id) throw new SyncClientError('no_device', `${deviceFile} is missing.`);
    return d;
  };
  const tokenNow = () => token ?? (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null);

  // Every log, read up to its end, as Log objects (log.js).
  function readLogs() {
    for (const id of listLogs(logsDir)) {
      let log = logs.get(id);
      if (!log) logs.set(id, (log = new Log(logsDir, id)));
      if (log.readMore() === null) {
        log = new Log(logsDir, id);
        log.readMore();
        logs.set(id, log);
      }
    }
    const own = device().id;
    if (!logs.has(own)) logs.set(own, new Log(logsDir, own));
    return logs;
  }

  async function call(method, p, body, as = null) {
    const t = as ?? tokenNow();
    if (!hub.address) throw new SyncClientError('not_set_up', 'Sync isn\'t set up: todos sync setup <address>.');
    if (!t) throw new SyncClientError('not_set_up', 'There is no token for the Mac: todos sync setup <address>.');
    const base = checkAddress(hub.address);
    let answer;
    try {
      answer = await request(base, { method, path: p, token: t, headers, body });
    } catch (e) {
      throw new SyncClientError('unreachable', e.message || 'The Mac can\'t be reached.');
    }
    if (answer.status === 401) throw new SyncClientError('token_refused', 'The Mac no longer accepts this device\'s token.', { action: 'todos sync setup <address>' });
    if (answer.status >= 300 && answer.status < 400) throw new SyncClientError('unreachable', `The Mac's address answered with a redirect (${answer.status}), which isn't followed.`);
    if (!answer.body && answer.status !== 204) throw new SyncClientError('unreachable', `Something at ${hub.address} answered that isn't Todos (${answer.status}).`);
    return answer;
  }

  // The problem in this device's words, with what to do about it.
  function word(p) {
    const theMac = 'the Mac';
    switch (p.code) {
      case 'layout_hub_newer': return { ...p, message: `${theMac} has a newer Todos`, action: `update Todos on ${here}` };
      case 'layout_device_newer': return { ...p, message: `${here}'s Todos is newer than ${theMac}'s`, action: 'update Todos on the Mac' };
      case 'diverged':
      case 'restored':
      case 'device_taken': return { ...p, message: `${here}'s history and ${theMac}'s differ (a copy or a restored backup)`, action: 'todos sync repair' };
      case 'clock_ahead': return { ...p, message: `${here}'s clock is ${Math.round((p.skewMs ?? DAY) / DAY) || 1} day${(p.skewMs ?? DAY) >= 2 * DAY ? 's' : ''} ahead`, action: 'set it right, then todos sync (or todos sync repair)' };
      case 'clock_behind': return { ...p, message: `${here}'s clock is more than a day behind`, action: 'set it right, then todos sync' };
      case 'token_refused': return { ...p, message: `${theMac} no longer accepts ${here}'s token`, action: 'todos sync setup <address>' };
      case 'wrong_device': return { ...p, message: 'this token belongs to another device', action: 'todos sync setup <address> with a token of its own' };
      default: return { ...p, action: p.action ?? 'todos sync status' };
    }
  }

  // ---------- one sync ----------

  async function hello() {
    const d = device();
    readLogs();
    const mine = Object.fromEntries([...logs].map(([id, log]) => [id, { n: log.count, hash: log.hash }]));
    const { status, body } = await call('POST', '/api/v1/sync/hello', { device: d.id, name: d.name, layout: LAYOUT, app: 'todos node', now: new Date(now()).toISOString(), logs: mine });
    if (status !== 200) throw new SyncClientError(body?.error?.code || 'refused', body?.error?.message || `The Mac answered ${status}.`);
    hub.name = body.name ?? hub.name;
    hub.id = body.hub;
    hub.skewMs = now() - Date.parse(body.now); // ahead is positive
    // How much of this device's log the hub has, even when it names a problem:
    // repair dates again only what the hub doesn't have, and a push whose answer
    // was lost may have reached it.
    if (Number.isInteger(body.logs?.[d.id]?.n)) hub.sent = body.logs[d.id].n;
    if (body.problem) throw new SyncClientError(body.problem.code, body.problem.message, { problem: body.problem, answer: body });
    // Where this device has more of a log than the hub, it checks the hub's hash
    // at the hub's count against its own.
    for (const [id, theirs] of Object.entries(body.logs)) {
      const log = logs.get(id);
      if (!log || !theirs.n || log.count <= theirs.n) continue;
      if (log.hashAt(theirs.n) !== theirs.hash) throw new SyncClientError('diverged', `This device's copy of ${id} and the Mac's differ.`, { problem: { code: 'diverged', log: id } });
    }
    return body;
  }

  // Before this device's first push, a copy of what it has.
  function backUpFirst() {
    if (hub.backedUp) return;
    hub.backedUp = backup('first-sync');
    save();
  }

  function backup(label) {
    const time = new Date(now()).toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
    const backups = path.join(dataDir, 'backups');
    let dir = path.join(backups, `${time}-${label}`);
    for (let i = 2; fs.existsSync(dir); i += 1) dir = path.join(backups, `${time}-${label}-${i}`);
    return locked(() => {
      fs.mkdirSync(dir, { recursive: true });
      const skip = new Set([backups, path.join(syncDir, 'fold'), lock, tokenFile]);
      const filter = (src) => !skip.has(src) && !src.endsWith('.lock') && !src.endsWith('.tmp');
      for (const name of fs.readdirSync(dataDir)) {
        const src = path.join(dataDir, name);
        if (filter(src)) fs.cpSync(src, path.join(dir, name), { recursive: true, filter });
      }
      return dir;
    });
  }

  async function push(from) {
    const own = logs.get(device().id);
    let next = from;
    const numbered = {};
    while (next <= own.count) {
      const lines = [];
      let bytes = 0;
      for (const line of own.lines(next - 1, Math.min(own.count, next - 1 + PUSH.events))) {
        if (lines.length && bytes + line.length > PUSH.bytes) break;
        lines.push(line);
        bytes += line.length + 8;
      }
      const { status, body } = await call('POST', '/api/v1/sync/push', { device: device().id, from: next, events: lines });
      if (status !== 200) {
        const e = body?.error ?? {};
        Object.assign(numbered, e.numbered ?? {});
        if (Number.isInteger(e.n)) hub.sent = e.n;
        throw new SyncClientError(e.code || 'refused', e.message || `The Mac answered ${status}.`, { problem: { code: e.code, message: e.message, s: e.s }, n: e.n });
      }
      Object.assign(numbered, body.numbered);
      hub.sent = body.n;
      next = body.n + 1;
    }
    return numbered;
  }

  // Appends pulled lines to this device's copies of those logs, each carrying on
  // from where its copy ends. A line that doesn't is left, and asked for again.
  function takeLines(lines) {
    const own = device().id;
    const byLog = new Map();
    for (const line of lines) {
      const ev = JSON.parse(line);
      if (ev.d === own) continue; // never its own back (repair takes it with takeOwn)
      if (!byLog.has(ev.d)) byLog.set(ev.d, { lines: [], events: [] });
      byLog.get(ev.d).lines.push(line);
      byLog.get(ev.d).events.push(ev);
    }
    let taken = 0;
    let ahead = null;
    locked(() => {
      readLogs();
      for (const [id, batch] of byLog) {
        let log = logs.get(id);
        if (!log) logs.set(id, (log = new Log(logsDir, id)));
        const start = batch.events.findIndex((e) => e.s === log.count + 1);
        if (start < 0) continue;
        let end = start;
        while (end < batch.events.length && batch.events[end].s === log.count + 1 + (end - start)) {
          // Nothing more than a day ahead of this device's clock: that is the hub's clock gone wrong.
          if (batch.events[end].t > now() + DAY) {
            ahead = id;
            break;
          }
          end += 1;
        }
        log.appendLines(batch.lines.slice(start, end), batch.events.slice(start, end));
        taken += end - start;
      }
    });
    return { taken, ahead };
  }

  async function pull({ own = false } = {}) {
    let taken = 0;
    for (let rounds = 0; rounds < 10_000; rounds += 1) {
      readLogs();
      const have = [...logs].filter(([id]) => own || id !== device().id).map(([id, log]) => `${id}:${log.count}`).join(',');
      const { status, body } = await call('GET', `/api/v1/sync/pull?have=${encodeURIComponent(have)}${own ? '&own=true' : ''}`);
      if (status !== 200) throw new SyncClientError(body?.error?.code || 'refused', body?.error?.message || `The Mac answered ${status}.`);
      const lines = own ? body.events.filter((l) => JSON.parse(l).d === device().id) : body.events;
      const got = own ? takeOwn(lines) : takeLines(lines);
      taken += got.taken;
      if (got.ahead) throw new SyncClientError('hub_clock_ahead', `Events from ${got.ahead} are dated more than a day ahead of this device's clock.`, { problem: { code: 'hub_clock_ahead', message: 'the Mac\'s clock, or this device\'s, is more than a day out' } });
      if (!body.more || (!got.taken && !lines.length)) break;
      if (own && !lines.length) break;
    }
    hub.logs = Object.fromEntries([...logs].map(([id, log]) => [id, log.count]));
    return taken;
  }

  // Repair of a restored backup: this device's own log, back from the hub.
  function takeOwn(lines) {
    let taken = 0;
    locked(() => {
      const log = readLogs().get(device().id);
      const events = lines.map((l) => JSON.parse(l));
      const start = events.findIndex((e) => e.s === log.count + 1);
      if (start < 0) return;
      log.appendLines(lines.slice(start), events.slice(start));
      taken = events.length - start;
    });
    return { taken, ahead: null };
  }

  // Syncs once. Resolves to the status. Never rejects: what went wrong is in the status.
  function sync() {
    if (running) return running;
    running = (async () => {
      state = 'syncing';
      hub.lastTry = new Date(now()).toISOString();
      try {
        const answer = await hello();
        if (answer.first) backUpFirst();
        const own = device().id;
        hub.sent = answer.logs[own]?.n ?? 0;
        const pushed = await push((answer.logs[own]?.n ?? 0) + 1);
        const pulled = await pull();
        hub.lastSync = new Date(now()).toISOString();
        hub.failures = 0;
        hub.problem = null;
        hub.nextTry = null;
        state = 'ok';
        save();
        return { ...status(), pushed: Object.keys(pushed).length, pulled };
      } catch (thrown) {
        // Anything unexpected (a log that can't be read) stops sync and says why.
        const e = thrown instanceof SyncClientError ? thrown : new SyncClientError('error', thrown.message);
        if (e.code === 'unreachable') {
          hub.failures = (hub.failures ?? 0) + 1;
          hub.nextTry = new Date(now() + backoff(hub.failures)).toISOString();
          state = 'offline';
        } else {
          hub.problem = word(e.problem ?? { code: e.code, message: e.message, action: e.action });
          state = 'stopped';
        }
        save();
        return status();
      } finally {
        running = null;
        try {
          onSync(status());
        } catch {
          // a listener's trouble isn't sync's
        }
      }
    })();
    return running;
  }

  // ---------- when to sync ----------

  function schedule(ms) {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(async () => {
      await sync();
      schedule(state === 'offline' ? backoff(hub.failures) : EVERY);
    }, ms);
    timer.unref?.();
  }

  let soon = null;
  // After a change: within a second, several changes going together. While the
  // hub can't be reached, one try, without resetting the backoff.
  function poke() {
    if (soon || stopped || state === 'stopped') return;
    soon = setTimeout(async () => {
      soon = null;
      const failures = hub.failures ?? 0;
      await sync();
      if (state === 'offline') {
        hub.failures = failures;
        save();
      } else schedule(EVERY);
    }, 1000);
    soon.unref?.();
  }

  // ---------- status ----------

  function status() {
    let toSend = 0;
    let id = null;
    try {
      id = device().id;
      readLogs();
      toSend = Math.max(0, (logs.get(id)?.count ?? 0) - (hub.sent ?? 0));
    } catch {
      // no device yet
    }
    const on = !!hub.address && !!tokenNow();
    const s = {
      state: !on ? 'off' : state,
      role: 'device',
      device: id,
      hub: hub.address ?? null,
      lastSync: hub.lastSync ?? null,
      lastTry: hub.lastTry ?? null,
      nextTry: hub.nextTry ?? null,
      toSend,
      ...standing(),
      clock: { skewMs: Number.isFinite(hub.skewMs) ? hub.skewMs : 0 },
      problem: hub.problem ?? null,
    };
    return { ...s, line: statusLine(s, { now: now(), here }) };
  }

  // ---------- repair ----------

  // What repair would do about the problem sync stopped on, and with `yes`, does
  // it. Before changing anything it copies the data folder to backups/<time>-repair/.
  async function repair({ yes = false } = {}) {
    let problem = null;
    try {
      await hello();
    } catch (e) {
      if (!(e instanceof SyncClientError) || e.code === 'unreachable') throw e;
      problem = e.problem ?? { code: e.code };
    }
    const own = device().id;
    readLogs();
    const ownLog = logs.get(own);
    const sent = hub.sent ?? 0;
    const unsentAhead = () => ownLog.events.slice(sent).filter((e) => e.t > now() + 60_000).length;

    let plan;
    if (!problem && !unsentAhead()) return { problem: null, plan: ['Nothing to repair.'], done: false };
    if (!problem || problem.code === 'clock_ahead') {
      const n = ownLog.count - sent;
      plan = [`Date the ${n === 1 ? 'event' : `${n} events`} not yet sent as of now, keeping ${n === 1 ? 'its' : 'their'} place in order.`];
    } else if (problem.code === 'restored') {
      plan = ['Take back from the Mac the events of this device that this copy lost (it was restored from a backup). Nothing is lost.'];
    } else if (problem.code === 'diverged' && problem.log && problem.log !== own) {
      plan = [`This device's copy of ${problem.log} differs from the Mac's: replace it with the Mac's.`];
    } else if (problem.code === 'diverged' || problem.code === 'device_taken') {
      plan = ['Make this install a device of its own: a new device id, with the events it made since it was copied, dated as of now. The history it shares with the other install stays that one\'s.'];
    } else {
      return { problem, plan: [`Repair can't help with this: ${word(problem).message}.`], done: false };
    }
    if (!yes) return { problem, plan, done: false };

    const kept = backup('repair');
    if (!problem || problem.code === 'clock_ahead') restamp(sent);
    else if (problem.code === 'restored') await pull({ own: true });
    else if (problem.code === 'diverged' && problem.log && problem.log !== own) await replaceLog(problem.log);
    else await becomeOwnDevice();
    hub.problem = null;
    state = 'ok';
    save();
    const after = await sync();
    return { problem, plan, done: true, backup: kept, status: after };
  }

  // The events from `from` on, dated as of now, in the same order. They never
  // left this device, so nobody has them under their old stamps.
  function restamp(from) {
    locked(() => {
      readLogs();
      const own = logs.get(device().id);
      const others = [...logs].filter(([id]) => id !== own.device).flatMap(([, l]) => l.events);
      const before = [...others, ...own.events.slice(0, from)];
      const top = before.reduce((m, e) => (e.t > m.t || (e.t === m.t && e.c > m.c) ? e : m), { t: 0, c: 0 });
      const wall = now();
      let last = wall > top.t ? { t: wall, c: -1 } : { t: top.t, c: top.c };
      const fresh = own.events.slice(from).map((e) => {
        last = { t: last.t, c: last.c + 1 };
        return { ...e, t: last.t, c: last.c, at: new Date(wall).toISOString() };
      });
      own.cut(from);
      own.append(fresh);
    });
  }

  async function replaceLog(id) {
    locked(() => {
      fs.rmSync(path.join(logsDir, `${id}.jsonl`), { force: true });
      logs.delete(id);
    });
    await pull();
  }

  // A copy that went on by itself becomes a device of its own. The events it
  // shares with the hub's copy stay the other install's; its own since then go
  // to a new log under a new id, dated as of now, with a token of its own.
  async function becomeOwnDevice() {
    const d = device();
    const fresh = `${d.id.split('-')[0]}-${Array.from(crypto.randomBytes(4), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('')}`;
    // A token of its own, bound at once to the new id with nothing of its own yet.
    // With it, the old id's log is another device's, and can be pulled whole.
    const made = await call('POST', '/api/v1/sync/devices', { name: d.name });
    if (made.status !== 201) throw new SyncClientError(made.body?.error?.code || 'refused', made.body?.error?.message || `The Mac answered ${made.status}.`);
    const body = made.body;
    const hi = await call('POST', '/api/v1/sync/hello', { device: fresh, name: d.name, layout: LAYOUT, app: 'todos node', now: new Date(now()).toISOString(), logs: {} }, body.token);
    if (hi.status !== 200 || hi.body.problem) throw new SyncClientError(hi.body?.problem?.code || 'refused', hi.body?.problem?.message || `The Mac answered ${hi.status}.`);
    // The hub's copy of the old log, to find where the two went apart; every other
    // log is brought up to date on the way.
    const theirs = [];
    for (let rounds = 0; ; rounds += 1) {
      readLogs();
      const have = [...logs].filter(([id]) => id !== d.id).map(([id, l]) => `${id}:${l.count}`).concat(`${d.id}:${theirs.length}`).join(',');
      const got = await call('GET', `/api/v1/sync/pull?have=${encodeURIComponent(have)}&limit=5000`, undefined, body.token);
      if (got.status !== 200) throw new SyncClientError('refused', `The Mac answered ${got.status}.`);
      const mine = got.body.events.filter((l) => JSON.parse(l).d === d.id);
      const taken = takeLines(got.body.events.filter((l) => JSON.parse(l).d !== d.id)).taken;
      theirs.push(...mine);
      if (!got.body.more) break;
      if ((!mine.length && !taken) || rounds > 10_000) throw new SyncClientError('refused', 'The Mac\'s copy of this device\'s history couldn\'t be read.');
    }
    locked(() => {
      readLogs();
      const old = logs.get(d.id);
      const ownLines = old.lines(0, old.count);
      let split = 0;
      while (split < ownLines.length && split < theirs.length && ownLines[split] === theirs[split]) split += 1;
      const since = old.events.slice(split);
      // The old log becomes the hub's copy of it; what this install made since goes to the new one.
      fs.rmSync(old.file, { force: true });
      const replaced = new Log(logsDir, d.id);
      replaced.appendLines(theirs, theirs.map((l) => JSON.parse(l)));
      logs.set(d.id, replaced);
      const others = [...logs.values()].flatMap((l) => l.events);
      const top = others.reduce((m, e) => (e.t > m.t || (e.t === m.t && e.c > m.c) ? e : m), { t: 0, c: 0 });
      const wall = now();
      let last = wall > top.t ? { t: wall, c: -1 } : { t: top.t, c: top.c };
      const next = () => {
        last = { t: last.t, c: last.c + 1 };
        return { t: last.t, c: last.c, at: new Date(wall).toISOString() };
      };
      // Only what was made before the two went apart: after it, both installs went
      // on from the same provisional counter, and the copy's own keep their numbers
      // under its new id.
      const aliases = numbersGiven(others, d.id, split);
      // Its name first, then what it made, in their order.
      const named = { v: LAYOUT, d: fresh, s: 1, ...next(), z: Intl.DateTimeFormat().resolvedOptions().timeZone, k: 'device.name', p: { name: d.name } };
      const moved = since.map((e, i) => ({ ...e, d: fresh, s: i + 2, ...next(), p: renumber(e.p, aliases, e.k) }));
      const log = new Log(logsDir, fresh);
      log.append([named, ...moved]);
      logs.set(fresh, log);
      writeJson(deviceFile, { ...d, id: fresh, copiedFrom: d.id });
      fs.writeFileSync(tokenFile, `${body.token}\n`, { mode: 0o600 });
      token = null;
      hub.sent = 0;
      hub.backedUp = null;
    });
  }

  // Starts syncing with the hub at `address` with a device token (see
  // deviceToken), forgetting any earlier hub. The token is kept in sync/token,
  // readable by the owner alone.
  function setup(addr, deviceTok) {
    checkAddress(addr);
    hub = { address: addr };
    fs.mkdirSync(syncDir, { recursive: true });
    fs.writeFileSync(tokenFile, `${deviceTok}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
    token = null;
    state = 'ok';
    stopped = false;
    save();
    return status();
  }

  function off() {
    clearTimeout(timer);
    stopped = true;
    fs.rmSync(tokenFile, { force: true });
    token = null;
    hub.problem = null;
    hub.failures = 0;
    hub.nextTry = null;
    save();
    return status();
  }

  return {
    sync,
    status,
    repair,
    poke,
    setup,
    off,
    hello,
    get on() {
      return !!hub.address && !!tokenNow();
    },
    start() {
      stopped = false;
      schedule(0);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(soon);
    },
  };
}

// Checks that `address` is a hub this device can sync with, and gets a device
// token for it: a device token (tdv1_) is checked and kept; the shared access
// token is traded for one of this device's own, and not kept (docs/SYNC.md,
// section 12). Resolves to { token, name, revision }. Throws a SyncClientError:
// unreachable, token_refused, hub_too_old (a Todos older than revision 10, which
// can't sync), not_hub. `hub` in the answer is the hub's device id.
export async function deviceToken({ address, token, name = 'Mac', headers = {}, request = httpRequest }) {
  const base = checkAddress(address);
  const given = String(token ?? '').trim();
  if (!given) throw new SyncClientError('token_refused', 'Paste the access token from the other Mac.');
  const ask = async (method, p, body, t = given) => {
    try {
      return await request(base, { method, path: p, token: t, headers, body });
    } catch (e) {
      throw new SyncClientError('unreachable', e.message || 'The Mac can\'t be reached.');
    }
  };
  const info = await ask('GET', '/api/v1/info');
  const mac = ['127.0.0.1', 'localhost', '::1'].includes(base.hostname.replace(/^\[|\]$/g, '')) ? `localhost:${base.port}` : base.hostname.split('.')[0];
  if (info.status === 401 || info.status === 403) throw new SyncClientError('token_refused', `${mac} didn't accept that access token. Copy it again on that Mac (Remote Access → Copy Access Token).`);
  if (info.status !== 200 || !info.body?.apiVersion) throw new SyncClientError('unreachable', `Something at ${address} answered that isn't Todos (${info.status}).`);
  const revision = info.body.apiVersion.revision ?? 0;
  if (revision < 10 || !info.body.role) throw new SyncClientError('hub_too_old', 'The other Mac\'s Todos is too old to sync. Update it there.', { revision });
  if (info.body.role !== 'hub') throw new SyncClientError('not_hub', 'That Mac syncs with another one itself. Sync with the Mac that keeps the list.');
  // Which hub this is, so a device that already follows another can refuse it.
  const st = await ask('GET', '/api/v1/sync/status');
  const hub = st.status === 200 ? st.body?.device ?? null : null;
  if (given.startsWith('tdv1_')) return { token: given, revision, hub };
  const made = await ask('POST', '/api/v1/sync/devices', { name });
  if (made.status !== 201 || !made.body?.token) throw new SyncClientError(made.body?.error?.code || 'refused', made.body?.error?.message || `The Mac answered ${made.status}.`);
  return { token: made.body.token, revision, hub };
}

// How long to wait after the nth failure in a row: 30 s, then twice as long each
// time, up to 30 minutes.
export const backoff = (failures) => Math.min(BACKOFF.first * 2 ** Math.max(0, failures - 1), BACKOFF.most);

// ---------- copy repair: provisional numbers ----------

// The numbers the hub gave a device's provisional things, from its hub.number
// events: "type:-n" -> the real number. An event with p.prov j made its things
// -j, -j+1, … (and its events -1000·j, …), which the hub numbered from `first`.
function numbersGiven(events, device, upTo) {
  const prov = new Map(events.filter((e) => e.d === device && e.s <= upTo && e.p?.prov).map((e) => [`${e.d}:${e.s}`, e.p.prov]));
  const given = []; // { type, start (the provisional first), first (the real one) }
  for (const e of events) {
    if (e.k !== 'hub.number') continue;
    for (const [uid, types] of Object.entries(e.p.for ?? {})) {
      const j = prov.get(uid);
      if (!j) continue;
      for (const [type, first] of Object.entries(types)) given.push({ type, start: ['task', 'habit', 'asp'].includes(type) ? -j : -j * 1000, first });
    }
  }
  return given;
}

// The fields of a payload that name something by number, and of what type.
const REFS = { task: 'task', habit: 'habit', aspiration: 'asp', id: 'asp', change: 'change', dependsOn: 'task', add: 'task', remove: 'task', add_depends_on: 'task', remove_depends_on: 'task' };
const TARGETS = { 'habit.undo': 'hev', 'asp.undo': 'aev' };

// A payload with every provisional number of the old device's that the hub has
// numbered replaced by the real one: under the new device id, its provisional
// numbers would mean nothing.
function renumber(p, given, kind) {
  const real = (type, n) => {
    if (!(Number.isInteger(n) && n < 0)) return n;
    // The event that made it is the one whose range starts nearest below it.
    const span = type === 'hev' || type === 'aev' ? 1000 : Infinity;
    const best = given.filter((g) => g.type === type && g.start <= n && n - g.start < span).sort((a, b) => b.start - a.start)[0];
    return best ? best.first + (n - best.start) : n;
  };
  const walk = (v, type) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, type));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'prov' ? x : walk(x, REFS[k] ?? (k === 'targets' ? TARGETS[kind] : null) ?? type)]));
    return type ? real(type, v) : v;
  };
  return walk(p, null);
}
