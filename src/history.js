// The history on disk, and the fold of it kept in memory: what every read and
// every change of the list goes through. See docs/SYNC.md, sections 2 to 10.
//
// A change is an event. It is checked by applying it to a copy of the list as it
// is (that is where the rules refuse it), then appended to this device's log
// under sync/lock, and the copy becomes the list. Several processes write the same
// log (the app, each Claude session's MCP server, the command), so each one first
// takes in what the others appended.
//
// The three JSON files are a projection: written from the fold after each change,
// in today's shape, for Claude sessions still running an older MCP server, which
// write them directly, and for anyone who opens them. What such a session writes
// is noticed, and taken in as events from a device of its own (projection.js).
// Nothing reads the files back as the list.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ASPIRATIONS_FILE, BACKUPS_DIR, BEFORE_SYNC_DIR, DATA_DIR, DATA_FILE, DEVICE_FILE, FOLD_DIR, HABITS_FILE, LOGS_DIR,
  PROJECTION_FILE, SYNC_DIR, SYNC_LOCK, UNREAD_DIR,
} from './paths.js';
import { Log, acquire, listLogs, release } from './log.js';
import { Folder, LAYOUT, applyEvent, canonical, cloneState, compare } from './fold.js';
import { pinnedMs } from './clock.js';
import { Unchanged } from './kinds.js';
import { TodoError } from './errors.js';
import * as projection from './projection.js';
import { cleanFields } from './store.js';
// Every kind of event has to be known before anything is folded.
import './habits.js';
import './aspirations.js';
import './tuning.js';
import './feedback.js';

export const DOMAINS = ['todos', 'habits', 'aspirations'];
export const FILES = { todos: DATA_FILE, habits: HABITS_FILE, aspirations: ASPIRATIONS_FILE };
// Taken in this order, the order an older copy of the app took them in when it
// took two (an aspiration's graduation makes a habit), so no two writers wait on
// each other.
const FILE_LOCKS = [ASPIRATIONS_FILE, HABITS_FILE, DATA_FILE].map((f) => `${f}.lock`);
// How many events between checkpoints (docs/SYNC.md, section 8). Tests make it small.
const CHECKPOINT_EVERY = Number(process.env.TODO_SYNC_CHECKPOINT_EVERY) || 2000;
export const FILES_DEVICE_NAME = 'Claude session (older Todos)';

let h = null; // what has been read: { device, logs, folder, deviceSig, last }
let inside = 0; // > 0 while this process holds the locks
const fileSigs = {}; // name -> what the file looked like when last checked
const problems = {}; // name -> { message, hash, kept } for a file that couldn't be taken in

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const statSig = (file) => {
  try {
    const st = fs.statSync(file);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return 'none';
  }
};
const readJsonFile = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const randomId = () => Array.from(crypto.randomBytes(4), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');

function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

// Runs fn() holding sync/lock, then every file's lock: no older copy of the app
// writes a file meanwhile. Re-entrant within a process.
function locked(fn) {
  if (inside) return fn();
  fs.mkdirSync(SYNC_DIR, { recursive: true });
  const held = [];
  try {
    for (const lock of [SYNC_LOCK, ...FILE_LOCKS]) {
      acquire(lock, { onTimeout: () => new TodoError('Timed out waiting for the todo store lock') });
      held.push(lock);
    }
    inside += 1;
    try {
      return fn();
    } finally {
      inside -= 1;
    }
  } finally {
    for (const lock of held.reverse()) release(lock);
  }
}

// ---------- reading the history ----------

function deviceSig() {
  return statSig(DEVICE_FILE);
}

// Reads every log from the start, from the newest checkpoint that fits them.
function readAll() {
  const device = readJsonFile(DEVICE_FILE, null);
  if (!device?.id) throw new TodoError(`The history in ${SYNC_DIR} has no device.json. Move the sync folder away to start it again from the files.`);
  if (device.layout > LAYOUT) throw new TodoError(`The history in ${SYNC_DIR} was written by a newer version of Todos.`);
  const logs = new Map();
  const events = [];
  for (const id of listLogs(LOGS_DIR)) {
    const log = new Log(LOGS_DIR, id);
    events.push(...log.readMore());
    logs.set(id, log);
  }
  if (!logs.has(device.id)) logs.set(device.id, new Log(LOGS_DIR, device.id));
  const folder = new Folder({ every: CHECKPOINT_EVERY });
  const cp = findCheckpoint(logs, events);
  folder.load(events, cp);
  h = { device, logs, folder, deviceSig: deviceSig(), last: highest(events), checkpointed: cp?.pos ?? 0, prov: lastProv(device.id, events) };
  for (const name of DOMAINS) delete fileSigs[name];
  if (folder.order.length - h.checkpointed >= CHECKPOINT_EVERY) writeCheckpoint();
}

const highest = (events) => events.reduce((m, e) => (!m || e.t > m.t || (e.t === m.t && e.c > m.c) ? { t: e.t, c: e.c } : m), null) ?? { t: 0, c: 0 };
// The last provisional number this device gave (docs/SYNC.md, section 4).
const lastProv = (id, events, from = 0) => events.reduce((m, e) => (e.d === id && e.p?.prov > m ? e.p.prov : m), from);
const isDevice = () => h.device.role === 'device';

// Catches up with whatever other processes appended. Returns the parts of the
// list that may have changed.
function catchUp() {
  if (!h || deviceSig() !== h.deviceSig) {
    readAll();
    return new Set(DOMAINS);
  }
  const fresh = [];
  for (const id of listLogs(LOGS_DIR)) {
    let log = h.logs.get(id);
    if (!log) {
      log = new Log(LOGS_DIR, id);
      h.logs.set(id, log);
    }
    const more = log.readMore();
    if (more === null) {
      readAll();
      return new Set(DOMAINS);
    }
    fresh.push(...more);
  }
  if (!fresh.length) return new Set();
  const top = highest(fresh);
  if (top.t > h.last.t || (top.t === h.last.t && top.c > h.last.c)) h.last = top;
  h.prov = lastProv(h.device.id, fresh, h.prov);
  const touched = h.folder.add(fresh);
  maybeCheckpoint();
  return touched;
}

// The history set up and caught up, and the files checked for changes made by
// someone else. Every read starts here.
function ready() {
  if (!h || deviceSig() !== h.deviceSig) {
    if (!fs.existsSync(DEVICE_FILE)) locked(() => {
      if (!fs.existsSync(DEVICE_FILE)) setUp();
    });
  }
  catchUp();
  if (!inside) checkFiles();
}

// ---------- reading the list ----------

// Runs fn() reading `state` as the list: what a reader would show of a state
// folded elsewhere. The conformance suite asks its queries this way, of the
// state a case's logs fold to. fn must not change anything.
let reading = null;
export function readingState(state, fn) {
  const before = reading;
  reading = state;
  try {
    return fn();
  } finally {
    reading = before;
  }
}

// The fold as it stands. Callers must not change it.
export function current() {
  if (reading) return reading;
  ready();
  return h.folder.state;
}

// One part of the list, refused while its file holds a change that couldn't be
// taken in (see checkFiles), as an older copy of the app refused to read it.
export function part(name) {
  if (reading) return reading[name];
  const state = current();
  if (problems[name]) throw new TodoError(problems[name].message);
  return state[name];
}

export function device() {
  ready();
  return h.device;
}

// ---------- changing it ----------

function stamp(kind, payload, { by, via, key } = {}, device = h.device.id) {
  const now = Date.now();
  const last = h.last;
  const [t, c] = now > last.t ? [now, 0] : [last.t, last.c + 1];
  h.last = { t, c };
  const log = h.logs.get(device);
  const pin = pinnedMs();
  return {
    v: LAYOUT, d: device, s: log.count + 1, t, c,
    at: new Date(now).toISOString(),
    z: Intl.DateTimeFormat().resolvedOptions().timeZone,
    k: kind,
    ...(by && by !== 'me' ? { by } : {}),
    ...(via ? { via } : {}),
    ...(key ? { key } : {}),
    ...(pin !== null && pin !== now ? { pin } : {}),
    p: payload,
  };
}

// Makes a change: an event of `kind`, applied to a copy of the list, refused by
// throwing if the rules refuse it, otherwise appended to this device's log and
// written to the files. Returns what the kind's rule returns. Options: `by`, `via`
// and `key` go in the event; anything else (the revision a change was based on)
// is only for the rule to check now, and isn't recorded.
export function commit(kind, payload, options = {}) {
  ready();
  return locked(() => {
    catchUp();
    checkFiles();
    const { by, via, key, ...extra } = options;
    const { ev, trial, out } = attempt(kind, payload, { by, via, key }, h.device.id, extra);
    if (out.outcome !== 'applied') return structuredClone(out.result);
    for (const name of out.touched) if (problems[name]) throw new TodoError(problems[name].message);
    h.logs.get(h.device.id).append([ev]);
    if (ev.p.prov) h.prov = ev.p.prov;
    h.folder.adopt(ev, trial);
    writeFiles(out.touched);
    maybeCheckpoint();
    return structuredClone(out.result);
  });
}

// A change tried on a copy of the list: { ev, trial, out }. On the hub it takes
// the next numbers. On a device, what it makes is numbered provisionally until the
// hub numbers it (docs/SYNC.md, section 4): p.prov j makes -j, -j+1, …, so the next
// j is the last plus the most things of one type it made, as generate.js's
// Device.make and the Go store do. Throws if the rules refuse it.
function attempt(kind, payload, meta, deviceId, extra = {}) {
  const saved = h.last;
  const once = (prov) => {
    h.last = saved;
    const p = structuredClone(payload);
    if (prov) p.prov = prov;
    const trial = cloneState(h.folder.state);
    const ev = stamp(kind, p, meta, deviceId);
    try {
      return { ev, trial, out: applyEvent(trial, ev, { live: true, numbers: h.folder.numbers, extra }) };
    } catch (e) {
      h.last = saved;
      throw e;
    }
  };
  if (!isDevice()) return once(0);
  let tried = once(h.prov + 1);
  const made = tried.trial.meta.unnumbered[`${tried.ev.d}:${tried.ev.s}`];
  if (!made) {
    delete tried.ev.p.prov;
    return tried;
  }
  const most = Math.max(...Object.values(made).map((n) => (n > 1 ? n : 1)));
  if (most > 1) tried = once(h.prov + most);
  return tried;
}

// Changes a part of the list the way an older copy of the app did: fn(db) edits
// the file's contents, and what it changed is taken in as events from the files
// device, exactly as a write by an older MCP server would be.
export function edit(name, fn) {
  ready();
  return locked(() => {
    catchUp();
    checkFiles();
    const base = projection.view(name, h.folder.state);
    const db = structuredClone(base);
    const result = fn(db);
    if (result instanceof Unchanged) return result.value;
    const drafts = projection.diff(name, base, projection.normalize(name, db), h.folder.state);
    const touched = appendFor(filesDevice(), drafts, () => ({ file: FILES[name], kept: keepUnread(name, `${JSON.stringify(db, null, 2)}\n`) }));
    writeFiles(new Set([...touched, name]));
    return result;
  });
}

// Appends events this device writes for someone else (the files device), already
// stamped, and folds them.
function appendFor(deviceId, drafts, aside = () => null) {
  if (isDevice()) return appendOnDevice(drafts, aside);
  if (!h.logs.has(deviceId)) h.logs.set(deviceId, new Log(LOGS_DIR, deviceId));
  const log = h.logs.get(deviceId);
  if (!log.count) drafts = [{ k: 'device.name', p: { name: FILES_DEVICE_NAME, role: 'files' } }, ...drafts];
  const touched = new Set();
  for (const d of drafts) {
    const ev = stamp(d.k, d.p, { by: d.by, via: d.via }, deviceId);
    const trial = cloneState(h.folder.state);
    const out = applyEvent(trial, ev, { live: true, numbers: h.folder.numbers });
    // A difference the rules refuse still happened in the file: it is kept, inert.
    log.append([ev]);
    if (out.outcome === 'applied') {
      h.folder.adopt(ev, trial);
      for (const name of out.touched) touched.add(name);
    } else {
      h.folder.add([ev]);
    }
  }
  return touched;
}

// On a device, what an older session wrote to a file goes into this device's own
// log, since only that log is sent to the hub, and only as kinds a device may
// write. A task it added becomes a task.create, numbered provisionally; edits and
// deletions go as they are. What a device can't write (a habit or an aspiration
// put whole, which only the hub may import) is refused safely: the file as it was
// written is kept in sync/unread/ and named (setAside), and the file is written
// again from the list. A raised nextId alone is bookkeeping, and is let go.
const TASK_COPY = ['title', 'notes', 'status', 'priority', 'due', 'project', 'tags', 'assignee', 'repeat', 'remindAt', 'startDate', 'estimateMinutes', 'waitingOn', 'links', 'dependsOn', 'key'];

function onDevice(d) {
  if (d.k === 'import.task') {
    const t = d.p.task;
    const fields = cleanFields(Object.fromEntries(TASK_COPY.filter((k) => t[k] !== undefined && t[k] !== null && !(Array.isArray(t[k]) && !t[k].length)).map((k) => [k, t[k]])));
    const subtasks = (t.subtasks ?? []).map((s) => s.title).filter((x) => typeof x === 'string' && x.trim());
    return { ...d, k: 'task.create', p: { fields, ...(subtasks.length ? { subtasks } : {}) } };
  }
  if (d.k === 'import.meta' && Object.values(d.p).every((f) => Object.keys(f).every((k) => k === 'nextId' || k === 'nextEventId'))) return null;
  if (d.k.startsWith('import.')) throw new TodoError(`an older Claude session changed ${d.k.slice(7)} in a way only the Mac that keeps the list can take in`);
  return d;
}

function appendOnDevice(drafts, aside) {
  const touched = new Set();
  const refused = [];
  for (const draft of drafts) {
    try {
      const d = onDevice(draft);
      if (!d) continue;
      const { ev, trial, out } = attempt(d.k, d.p, { by: d.by, via: d.via ?? FILES_DEVICE_NAME }, h.device.id);
      if (out.outcome !== 'applied') continue;
      h.logs.get(h.device.id).append([ev]);
      if (ev.p.prov) h.prov = ev.p.prov;
      h.folder.adopt(ev, trial);
      for (const name of out.touched) touched.add(name);
    } catch (e) {
      refused.push(e.message);
    }
  }
  if (refused.length) setAside(aside(), [...new Set(refused)].join('; '));
  return touched;
}

const ASIDE_FILE = path.join(UNREAD_DIR, 'set-aside.json');
const ASIDE_SHOWN = 7 * 86_400_000; // named in the menu this long; the copy is kept for good

function setAside(kept, why) {
  if (!kept) return;
  const list = readJsonFile(ASIDE_FILE, []);
  list.push({ file: kept.file, kept: kept.kept, message: `A change an older Claude session wrote to ${path.basename(kept.file)} couldn't be taken in on this device (${why}). The file as it wrote it is kept.`, at: new Date().toISOString() });
  writeAtomic(ASIDE_FILE, `${JSON.stringify(list.slice(-50), null, 2)}\n`);
}

// ---------- sync: what a device takes in from the hub ----------

// Runs fn() (the sync client appending what it pulled) holding every lock an
// older copy of the app takes, then folds what was appended and writes the files.
// So an older session never reads a file that lacks what was just pulled, and
// can't write back a copy that would undo it.
export function holding(fn) {
  ready();
  return locked(() => {
    // What an older session wrote is taken in first, under its locks, so that
    // writing the files afterwards can't write over it.
    const caught = catchUp();
    checkFiles();
    const result = fn();
    writeFiles(new Set([...caught, ...catchUp()]));
    return result;
  });
}

// ---------- sync: what the hub takes in from other devices ----------

export class SyncRefusal extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// Each log this history holds: { device: { n, hash } }.
export function logs() {
  ready();
  return Object.fromEntries([...h.logs].map(([id, log]) => [id, { n: log.count, hash: log.hash }]));
}

// The hash of a log's first n events: '' for none, null if it has fewer.
export function hashAt(device, n) {
  ready();
  const log = h.logs.get(device);
  if (!log) return n ? null : '';
  return log.hashAt(n);
}

// Lines from+1 to to of a log, exactly as they were written.
export function linesOf(device, from, to) {
  ready();
  const log = h.logs.get(device);
  return log ? log.lines(from, Math.min(to, log.count)) : [];
}

// Takes in another device's events, already checked one by one (sync-hub.js):
// `lines` as that device wrote them, `events` parsed, the first being event
// `from` of its log. What the hub already has must be exactly what it has (a
// push repeated after its answer was lost); the rest is appended, folded, and
// what it made is numbered in a hub.number of the hub's own, in the same hold of
// the lock. Returns { n, numbered }: how much of that log the hub now has, and
// the numbers given, by event uid.
export function takeIn(device, from, lines, events) {
  ready();
  if (h.device.role !== 'hub') throw new SyncRefusal('not_hub', 'This Todos is not a hub.');
  if (device === h.device.id || device === filesDevice()) throw new SyncRefusal('not_yours', `${device} is the hub's own log.`);
  return locked(() => {
    catchUp();
    // An older session may have written a file while this waited for its lock:
    // taken in now, before the files are written from the fold.
    checkFiles();
    if (!h.logs.has(device)) h.logs.set(device, new Log(LOGS_DIR, device));
    const log = h.logs.get(device);
    if (from > log.count + 1) throw new SyncRefusal('gap', `The Mac has ${log.count} of ${device}'s events, and these start at ${from}.`, { n: log.count });
    const have = log.lines(from - 1, Math.min(log.count, from - 1 + lines.length));
    for (const [i, line] of have.entries()) {
      if (line !== lines[i]) throw new SyncRefusal('diverged', `Event ${device}:${from + i} differs from the Mac's copy of it.`, { n: log.count, s: from + i });
    }
    const fresh = events.slice(have.length);
    if (!fresh.length) return { n: log.count, numbered: {} };
    log.appendLines(lines.slice(have.length), fresh);
    const top = highest(fresh);
    if (top.t > h.last.t || (top.t === h.last.t && top.c > h.last.c)) h.last = top;
    const touched = h.folder.add(fresh);
    const numbering = h.folder.numbering();
    if (numbering) {
      const ev = stamp('hub.number', numbering);
      h.logs.get(h.device.id).append([ev]);
      for (const name of h.folder.add([ev])) touched.add(name);
    }
    writeFiles(touched);
    maybeCheckpoint();
    return { n: log.count, numbered: numbering?.for ?? {} };
  });
}

// What the fold says about where things stand, for the status.
export function standing() {
  const { meta } = current();
  return {
    conflicts: Object.values(meta.conflicts).filter((list) => list?.length).length,
    deletedWhileEdited: Object.values(meta.deleted).filter((d) => d.after?.length).length,
    unnumbered: Object.keys(meta.unnumbered).length,
  };
}

// Copies the data folder to backups/<time>-<label>/: the files, the logs, the
// device, before-sync/. Not the checkpoints (worked out again from the logs),
// nor the locks. Returns the folder. Nothing ever deletes these.
export function backup(label) {
  ready();
  return locked(() => {
    const time = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
    let dir = path.join(BACKUPS_DIR, `${time}-${label}`);
    for (let i = 2; fs.existsSync(dir); i += 1) dir = path.join(BACKUPS_DIR, `${time}-${label}-${i}`);
    // Never a token: backups are kept for good.
    const skip = new Set([BACKUPS_DIR, FOLD_DIR, SYNC_LOCK, path.join(SYNC_DIR, 'todosd.pid'), path.join(SYNC_DIR, 'token')]);
    fs.mkdirSync(dir, { recursive: true });
    const filter = (src) => !skip.has(src) && !src.endsWith('.lock') && !src.endsWith('.tmp');
    // Entry by entry, since the backups are inside the folder copied.
    for (const name of fs.readdirSync(DATA_DIR)) {
      const src = path.join(DATA_DIR, name);
      if (filter(src)) fs.cpSync(src, path.join(dir, name), { recursive: true, filter });
    }
    return dir;
  });
}

// ---------- the files ----------

function writeFiles(names) {
  const record = readJsonFile(PROJECTION_FILE, {});
  let changed = false;
  for (const name of DOMAINS) {
    if (!names.has(name) || problems[name]) continue;
    const file = FILES[name];
    const text = projection.render(name, h.folder.state);
    projection.backUpBeforeWriting(name);
    writeAtomic(file, text);
    record[name] = { hash: sha(text) };
    fileSigs[name] = statSig(file);
    changed = true;
  }
  if (changed) writeAtomic(PROJECTION_FILE, `${JSON.stringify(record, null, 2)}\n`);
}

// Notices a file someone else changed: an older MCP server that wrote it
// directly, or the owner. What changed is taken in as events. A file that can't
// be read is kept aside and named, and isn't written over until it is put right.
function checkFiles() {
  const suspects = [];
  for (const name of DOMAINS) {
    const sig = statSig(FILES[name]);
    if (fileSigs[name] === sig && !problems[name]) continue;
    const recorded = readJsonFile(PROJECTION_FILE, {})[name];
    if (sig === 'none') {
      if (!recorded) {
        fileSigs[name] = sig;
        delete problems[name];
      } else suspects.push(name);
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(FILES[name], 'utf8');
    } catch {
      continue;
    }
    // The file is what was last written. It is settled here, unless the history
    // may have gone on without it: while it couldn't be read (nothing was written
    // over it), or when this process hasn't looked at it yet (another may have
    // stopped between appending and writing). That is checked under the lock.
    if (recorded && recorded.hash === sha(text) && !problems[name] && fileSigs[name] !== undefined) {
      fileSigs[name] = sig;
      continue;
    }
    suspects.push(name);
  }
  if (!suspects.length) return;
  locked(() => {
    catchUp();
    const rewrite = new Set();
    for (const name of suspects) {
      const file = FILES[name];
      const sig = statSig(file);
      const record = readJsonFile(PROJECTION_FILE, {});
      if (sig === 'none') {
        // Removed. The file is only a view of the history: it is written again.
        delete problems[name];
        rewrite.add(name);
        continue;
      }
      const text = fs.readFileSync(file, 'utf8');
      const hash = sha(text);
      if (record[name]?.hash === hash) {
        fileSigs[name] = sig;
        delete problems[name];
        // Behind the history: written again, so an older session reading it next
        // doesn't take what it lacks for a deletion and write that back.
        // Compared as content: the last release's own files differ from ours only
        // in the order of their keys, and are left as they are.
        const read = projection.parse(name, text);
        if (!read.error && canonical(JSON.parse(projection.render(name, h.folder.state))) !== canonical(read.db)) rewrite.add(name);
        continue;
      }
      const read = projection.parse(name, text);
      if (read.error) {
        if (problems[name]?.hash !== hash) problems[name] = { message: read.error, hash, kept: keepUnread(name, text) };
        fileSigs[name] = sig;
        continue;
      }
      delete problems[name];
      const drafts = projection.diff(name, projection.view(name, h.folder.state), read.db, h.folder.state);
      for (const touched of appendFor(filesDevice(), drafts, () => ({ file, kept: keepUnread(name, text) }))) rewrite.add(touched);
      // Written again even when nothing could be taken from it, so the file and
      // the history agree; an unchanged file is just the same bytes.
      rewrite.add(name);
    }
    writeFiles(rewrite);
  });
}

const filesDevice = () => `${h.device.id}-files`;

function keepUnread(name, text) {
  const kept = path.join(UNREAD_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${path.basename(FILES[name])}`);
  writeAtomic(kept, text);
  return kept;
}

// Files that couldn't be taken in, for the status line: [{ file, message, kept }].
// On a device, also what was set aside in the last week (appendOnDevice).
export function unread() {
  current();
  const since = Date.now() - ASIDE_SHOWN;
  const aside = readJsonFile(ASIDE_FILE, []).filter((a) => Date.parse(a.at) > since).map(({ file, message, kept }) => ({ file, message, kept }));
  return [...DOMAINS.filter((n) => problems[n]).map((n) => ({ file: FILES[n], message: problems[n].message, kept: problems[n].kept })), ...aside];
}

// ---------- setting up: a new history, or one made from today's files ----------

// Makes this folder's history. With today's files there, they become its first
// events, carried exactly as they are, and are copied to before-sync/ first. The
// files themselves are left as they are: they are already the projection of the
// history just made, which is checked before anything else happens.
function setUp() {
  if (listLogs(LOGS_DIR).length) {
    throw new TodoError(`The history in ${SYNC_DIR} has logs but no device.json. Move the sync folder away to start it again from the files.`);
  }
  const present = DOMAINS.filter((n) => fs.existsSync(FILES[n]));
  const parsed = {};
  for (const name of present) {
    const text = fs.readFileSync(FILES[name], 'utf8');
    const read = projection.parse(name, text);
    if (read.error) throw new TodoError(`${read.error} Todos can't make its history from it until it is put right.`);
    parsed[name] = { db: read.db, raw: JSON.parse(text), text };
  }
  const id = `${shortName()}-${randomId()}`;
  const device = { id, name: os.hostname().split('.')[0] || 'Mac', role: 'hub', layout: LAYOUT, created: new Date().toISOString() };
  const madeBefore = [];
  if (present.length) {
    if (fs.existsSync(BEFORE_SYNC_DIR)) {
      throw new TodoError(`${BEFORE_SYNC_DIR} is already there, from an earlier start of the history. It is never written over: move it away to make the history again from the files.`);
    }
    fs.mkdirSync(BEFORE_SYNC_DIR, { recursive: true });
    for (const f of [...present.map((n) => FILES[n]), projection.TODO_BACKUP_FILE, projection.HABITS_BACKUP_FILE]) {
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(BEFORE_SYNC_DIR, path.basename(f)));
    }
    madeBefore.push(BEFORE_SYNC_DIR);
  }
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const logs = new Map([[id, new Log(LOGS_DIR, id)]]);
  h = { device, logs, folder: new Folder({ every: CHECKPOINT_EVERY }), deviceSig: null, last: { t: 0, c: 0 }, checkpointed: 0 };
  try {
    const drafts = [{ k: 'device.name', p: { name: device.name, role: 'hub' } }, ...projection.importEvents(parsed)];
    const events = drafts.map((d, i) => ({ ...stamp(d.k, d.p, { by: d.by, via: d.via }), s: i + 1 }));
    logs.get(id).append(events);
    h.folder.add(events);
    // The check: the files written from the history must be the files.
    for (const name of present) {
      const back = JSON.parse(projection.render(name, h.folder.state));
      const was = projection.normalize(name, parsed[name].db);
      if (canonical(back) !== canonical(was)) {
        const diff = projection.firstDifference(was, back);
        throw new TodoError(`Making the history from ${FILES[name]} didn't give back the same list (${diff}). Nothing was changed.`);
      }
    }
    const record = Object.fromEntries(present.map((n) => [n, { hash: sha(parsed[n].text) }]));
    writeAtomic(PROJECTION_FILE, `${JSON.stringify(record, null, 2)}\n`);
    writeAtomic(DEVICE_FILE, `${JSON.stringify(device, null, 2)}\n`);
  } catch (e) {
    h = null;
    fs.rmSync(LOGS_DIR, { recursive: true, force: true });
    fs.rmSync(PROJECTION_FILE, { force: true });
    for (const dir of madeBefore) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  h.deviceSig = deviceSig();
}

// Makes this folder's history a device's, to sync with a hub (docs/SYNC.md,
// section 20: the second Mac). The list this Mac kept until now is a different
// list, numbered its own way, so it isn't merged: the whole folder is copied to
// backups/<time>-own-list/ first, then the history starts again as a device whose
// only event is its name. Its first sync brings the hub's list. The files are
// written again from it, empty until then. Returns { device, kept }.
export function becomeDevice({ name } = {}) {
  ready();
  return locked(() => {
    catchUp();
    if (isDevice()) return { device: h.device, kept: null };
    const kept = backup('own-list');
    for (const p of [LOGS_DIR, FOLD_DIR, UNREAD_DIR, DEVICE_FILE, PROJECTION_FILE, path.join(SYNC_DIR, 'hub.json'), path.join(SYNC_DIR, 'token')]) {
      fs.rmSync(p, { recursive: true, force: true });
    }
    const id = `${shortName()}-${randomId()}`;
    const device = { id, name: name || os.hostname().split('.')[0] || 'Mac', role: 'device', layout: LAYOUT, created: new Date().toISOString() };
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    // The clock carries on from the old history's, so nothing made here sorts before it.
    h = { device, logs: new Map([[id, new Log(LOGS_DIR, id)]]), folder: new Folder({ every: CHECKPOINT_EVERY }), deviceSig: null, last: h.last, checkpointed: 0, prov: 0 };
    const ev = stamp('device.name', { name: device.name });
    h.logs.get(id).append([ev]);
    h.folder.add([ev]);
    writeAtomic(DEVICE_FILE, `${JSON.stringify(device, null, 2)}\n`);
    h.deviceSig = deviceSig();
    for (const n of DOMAINS) delete problems[n];
    writeFiles(new Set(DOMAINS));
    return { device, kept };
  });
}

const shortName = () => (process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'lin' : 'dev');

// ---------- checkpoints ----------

// A checkpoint is the fold after the first `pos` events in order, with how many
// of each log that was and their hashes there. It is only ever a shortcut: one
// that doesn't fit the logs (another layout, or logs that differ) is passed over.
function findCheckpoint(logs, events) {
  let names;
  try {
    names = fs.readdirSync(FOLD_DIR).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
  } catch {
    return null;
  }
  const sorted = [...events].sort(compare);
  for (const name of names) {
    let text;
    let cp;
    try {
      text = fs.readFileSync(path.join(FOLD_DIR, name), 'utf8');
      cp = JSON.parse(text);
    } catch {
      continue;
    }
    if (!cp || cp.layout !== LAYOUT || !cp.state || cp.pos > sorted.length) continue;
    const fits = Object.entries(cp.counts).every(([d, n]) => logs.get(d)?.hashes[n - 1] === cp.hashes[d])
      && Object.values(cp.counts).reduce((a, b) => a + b, 0) === cp.pos
      && sorted.slice(0, cp.pos).every((e) => e.s <= (cp.counts[e.d] ?? 0));
    // The text is kept, to read the state again if an event arrives from before it.
    if (fits) return { pos: cp.pos, state: cp.state, read: () => JSON.parse(text).state };
  }
  return null;
}

function maybeCheckpoint() {
  if (h.folder.order.length - h.checkpointed >= CHECKPOINT_EVERY) writeCheckpoint();
}

function writeCheckpoint() {
  const order = h.folder.order;
  const counts = {};
  for (const e of order) counts[e.d] = Math.max(counts[e.d] ?? 0, e.s);
  const hashes = Object.fromEntries(Object.entries(counts).map(([d, n]) => [d, h.logs.get(d)?.hashes[n - 1]]));
  const cp = { layout: LAYOUT, pos: order.length, written: new Date().toISOString(), counts, hashes, state: h.folder.state };
  try {
    writeAtomic(path.join(FOLD_DIR, `${order.length}.json`), JSON.stringify(cp));
    h.checkpointed = order.length;
    pruneCheckpoints();
  } catch {
    // A checkpoint is only a shortcut; failing to write one changes nothing.
  }
}

// The last five are kept, and the newest of each month before them.
function pruneCheckpoints() {
  const names = fs.readdirSync(FOLD_DIR).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
  const months = new Set();
  for (const [i, name] of names.entries()) {
    const file = path.join(FOLD_DIR, name);
    if (i < 5) {
      months.add(fs.statSync(file).mtime.toISOString().slice(0, 7));
      continue;
    }
    const month = fs.statSync(file).mtime.toISOString().slice(0, 7);
    if (months.has(month)) fs.rmSync(file, { force: true });
    else months.add(month);
  }
}

// For tests and the conformance runner: forget what was read, so the next read
// starts from the disk.
export function forget() {
  h = null;
  for (const name of DOMAINS) {
    delete fileSigs[name];
    delete problems[name];
  }
}

// What the history holds, for the status line and tests.
export function summary() {
  ready();
  return {
    device: h.device,
    logs: Object.fromEntries([...h.logs].map(([id, log]) => [id, { n: log.count, hash: log.hash }])),
    events: h.folder.order.length,
    checkpoint: h.checkpointed,
  };
}

export { DATA_DIR };
