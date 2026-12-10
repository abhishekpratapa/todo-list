// Sync, on the hub: the other side of every device's sync (docs/SYNC.md,
// sections 11 to 14). A device says hello with how much of every log it has,
// pushes what the hub lacks of its own log, and pulls what it lacks of the
// others. Everything is a position in an append-only log, so a sync that breaks
// off anywhere is finished by the next one, and anything sent twice is taken once.
//
// The routes are under /api/v1/sync (api-v1.js). Only a device token may sync
// (devices.js); the token is bound to its device at the first hello.
//
// Events travel as the lines their device wrote, byte for byte: the hash of a log
// is of its lines, and every copy of a log, on every device and in every
// language, must hold the same bytes for the hashes to agree.

import { LAYOUT } from './fold.js';
import { eventProblem } from './event-check.js';
import * as history from './history.js';
import { statusLine } from './sync-status.js';

const DAY = 86_400_000;
export const LIMITS = {
  events: 500, // per push
  bytes: 4_000_000, // per request
  event: 64 * 1024, // per event, as its line
  perDay: 50_000, // events from one device in a day
  pull: 2000, // events per pull, unless asked for fewer
  pullMax: 5000,
};

// A device id: a short name and a few letters, as devices make them (mac-8qz2).
const DEVICE_ID = /^[a-z][a-z0-9]{1,15}-[a-z0-9]{2,16}$/;

export class SyncError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const problem = (code, message, extra = {}) => ({ code, message, ...extra });

// What a device must do about each problem, said once here so every client can
// show it. The device words its own message from the code; these are the hub's.
const ACTIONS = {
  diverged: 'todos sync repair',
  restored: 'todos sync repair',
  clock_ahead: 'set the clock right, or todos sync repair',
};

export function createSyncHub({ devices, now = Date.now } = {}) {
  const hubId = () => history.device().id;

  function bound(entry, device) {
    if (!entry.device) throw new SyncError(409, 'hello_first', 'Say hello first: this token isn\'t bound to a device yet.');
    if (device !== undefined && device !== entry.device) throw new SyncError(403, 'wrong_device', `This token syncs as ${entry.device}, not ${device}.`);
    return entry.device;
  }

  // ---------- hello ----------

  function hello(entry, body) {
    const { device, name, layout, now: theirNow, logs: theirs = {} } = body ?? {};
    if (typeof device !== 'string' || !DEVICE_ID.test(device)) throw new SyncError(400, 'invalid', '"device" must be a device id, such as lap-k3x9.');
    if (!Number.isInteger(layout)) throw new SyncError(400, 'invalid', '"layout" must be the layout of history the device speaks.');
    if (!theirs || typeof theirs !== 'object' || Array.isArray(theirs)) throw new SyncError(400, 'invalid', '"logs" must say how much of each log the device has.');
    const hub = history.device();
    const ours = history.logs();
    const answer = (p, extra = {}) => ({
      hub: hub.id,
      name: hub.name,
      layout: LAYOUT,
      now: new Date(now()).toISOString(),
      first: false,
      logs: Object.fromEntries(Object.entries(ours).map(([id, { n }]) => {
        const m = Math.min(n, Number.isInteger(theirs[id]?.n) ? theirs[id].n : n);
        return [id, { n, hash: history.hashAt(id, m) }];
      })),
      problem: p,
      ...extra,
    });

    // The layout first: a device that reads the history differently must not take any of it.
    if (layout < LAYOUT) return answer(problem('layout_hub_newer', `The Mac has a newer Todos (layout ${LAYOUT}, this device ${layout}): update this device.`, { hubLayout: LAYOUT, deviceLayout: layout }));
    if (layout > LAYOUT) return answer(problem('layout_device_newer', `This device's Todos is newer than the Mac's (layout ${layout}, the Mac ${LAYOUT}): update Todos on the Mac.`, { hubLayout: LAYOUT, deviceLayout: layout }));
    if (device === hub.id || device === `${hub.id}-files`) throw new SyncError(403, 'wrong_device', `${device} is the Mac's own.`);

    // The token speaks for one device: the first one that says hello with it.
    if (entry.device && entry.device !== device) {
      return answer(problem('wrong_device', `This token belongs to ${entry.name || entry.device} (${entry.device}). Each device needs a token of its own.`));
    }
    if (!entry.device) {
      const taken = devices.byDevice(device);
      if (taken) return answer(problem('device_taken', `Another token already syncs as ${device}: two installs share one device id.`, { action: ACTIONS.diverged }));
      entry = devices.bind(entry.key, device, name);
    } else if (name && name !== entry.name) {
      entry = devices.update(entry.key, (e) => { e.name = String(name).slice(0, 40); });
    }
    devices.update(entry.key, (e) => { e.lastSeen = new Date(now()).toISOString(); });

    // A clock a day out puts everything it writes in the wrong order for a day.
    const skewMs = Date.parse(theirNow) - now();
    if (skewMs > DAY) return answer(problem('clock_ahead', 'This device\'s clock is more than a day ahead of the Mac\'s.', { skewMs, action: ACTIONS.clock_ahead }));
    if (skewMs < -DAY) return answer(problem('clock_behind', 'This device\'s clock is more than a day behind the Mac\'s.', { skewMs, action: 'set the clock right' }));

    // Every log both have must agree where both have it. The hub checks where the
    // device has no more than it; the device checks the rest with the hashes given.
    for (const [id, mine] of Object.entries(ours)) {
      const t = theirs[id];
      if (!t || !Number.isInteger(t.n) || t.n <= 0 || t.n > mine.n) continue;
      if (history.hashAt(id, t.n) !== t.hash) {
        return answer(problem('diverged', `This device's copy of ${id === device ? 'its own history' : `${id}'s history`} and the Mac's differ (a copy, or a restored backup).`, { log: id, action: ACTIONS.diverged }));
      }
    }
    const own = ours[device]?.n ?? 0;
    const theirsOwn = Number.isInteger(theirs[device]?.n) ? theirs[device].n : 0;
    if (own > theirsOwn) {
      return answer(problem('restored', `The Mac has ${own - theirsOwn} more of this device's events than it does (a restored backup).`, { log: device, action: ACTIONS.restored }));
    }

    // Before taking anything from a device it has nothing from, the hub copies
    // what it has, once per token.
    let first = false;
    if (!own) {
      first = true;
      if (!entry.backedUp) {
        const dir = history.backup(`sync-${device}`);
        devices.update(entry.key, (e) => { e.backedUp = dir; });
      }
    }
    return answer(null, { first });
  }

  // ---------- push ----------

  function push(entry, body) {
    const device = bound(entry, body?.device);
    const { from, events } = body ?? {};
    if (!Number.isInteger(from) || from < 1) throw new SyncError(400, 'invalid', '"from" must be the sequence number of the first event sent.');
    if (!Array.isArray(events) || !events.length) throw new SyncError(400, 'invalid', '"events" must be a list of the lines of the device\'s log.');
    if (events.length > LIMITS.events) throw new SyncError(413, 'too_many', `At most ${LIMITS.events} events at a time.`);

    // At most so many a day, far above any real use: a device gone wrong is stopped.
    const day = new Date(now()).toISOString().slice(0, 10);
    const today = entry.today?.day === day ? entry.today.count : 0;
    if (today + events.length > LIMITS.perDay) throw new SyncError(429, 'too_many_events', `This device has sent ${today} events today, and a device may send at most ${LIMITS.perDay} a day.`);

    // Each event is checked in turn. The first that fails stops the push there:
    // what came before it is taken, nothing after it, since the order must hold.
    const ok = [];
    const parsed = [];
    let bad = null;
    const have = history.logs()[device]?.n ?? 0;
    let prev = from === have + 1 && have ? JSON.parse(history.linesOf(device, have - 1, have)[0]) : null;
    for (const [i, line] of events.entries()) {
      const s = from + i;
      const refuse = (code, reason) => { bad = { s, code, reason }; };
      if (typeof line !== 'string') { refuse('bad_event', 'it is not a line of text'); break; }
      if (Buffer.byteLength(line) > LIMITS.event) { refuse('bad_event', `it is longer than ${LIMITS.event / 1024} KB`); break; }
      if (/[\n\r]/.test(line)) { refuse('bad_event', 'it is not one line'); break; }
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        refuse('bad_event', 'it is not JSON');
        break;
      }
      const why = eventProblem(ev);
      if (why) { refuse('bad_event', why); break; }
      if (ev.d !== device) { refuse('bad_event', `it is ${ev.d}'s, not ${device}'s`); break; }
      if (ev.s !== s) { refuse('bad_event', `its sequence number is ${ev.s}, not ${s}`); break; }
      if (ev.v > LAYOUT) { refuse('bad_event', `it is written in layout ${ev.v}, newer than the Mac's ${LAYOUT}`); break; }
      if (ev.t > now() + DAY) { refuse('clock_ahead', 'it is dated more than a day ahead of the Mac\'s clock'); break; }
      if (prev && (ev.t < prev.t || (ev.t === prev.t && ev.c <= prev.c))) { refuse('bad_event', 'its clock is not after the event before it'); break; }
      ok.push(line);
      parsed.push(ev);
      prev = ev;
    }

    let taken = { n: have, numbered: {} };
    if (ok.length) {
      try {
        taken = history.takeIn(device, from, ok, parsed);
      } catch (e) {
        if (e instanceof history.SyncRefusal) {
          const status = e.code === 'diverged' ? 409 : e.code === 'gap' ? 409 : 403;
          throw new SyncError(status, e.code, e.message, { n: e.n ?? have, ...(e.s ? { s: e.s } : {}), ...(e.code === 'diverged' ? { action: ACTIONS.diverged } : {}) });
        }
        throw e;
      }
      const stamp = new Date(now()).toISOString();
      devices.update(entry.key, (e) => {
        e.today = { day, count: today + ok.length };
        e.lastSync = stamp;
        e.lastSeen = stamp;
      });
    }
    if (bad) {
      throw new SyncError(422, bad.code, `Event ${device}:${bad.s} was refused: ${bad.reason}.`, { n: taken.n, s: bad.s, numbered: taken.numbered });
    }
    return taken;
  }

  // ---------- pull ----------

  // `have` is "device:n,device:n": how much of each log the device has. Logs it
  // doesn't name, it has none of. The hub's own log comes first, so a device
  // learns every number before (or with) what it numbers.
  function pull(entry, query) {
    const device = bound(entry);
    const have = {};
    for (const part of String(query.get('have') || '').split(',').filter(Boolean)) {
      const m = part.match(/^([\w-]+):(\d+)$/);
      if (!m) throw new SyncError(400, 'invalid', '"have" must be device:count pairs, separated by commas.');
      have[m[1]] = Number(m[2]);
    }
    const asked = query.get('limit');
    const limit = asked === null ? LIMITS.pull : Math.min(Math.max(1, Number.parseInt(asked, 10) || LIMITS.pull), LIMITS.pullMax);
    // Repair takes a device's own log back from the hub (a restored backup).
    const own = query.get('own') === 'true';

    const logs = history.logs();
    const hub = hubId();
    const order = [hub, ...Object.keys(logs).filter((id) => id !== hub).sort()].filter((id) => own || id !== device);
    const events = [];
    let bytes = 0;
    let more = false;
    for (const id of order) {
      const from = Math.min(have[id] ?? 0, logs[id].n);
      if (from >= logs[id].n) continue;
      const room = limit - events.length;
      if (room <= 0) {
        more = true;
        break;
      }
      const lines = history.linesOf(id, from, Math.min(logs[id].n, from + room));
      for (const line of lines) {
        if (bytes + line.length > LIMITS.bytes && events.length) {
          more = true;
          break;
        }
        events.push(line);
        bytes += line.length + 3;
      }
      if (more) break;
      if (from + lines.length < logs[id].n) more = true;
    }
    if (!more) devices.update(entry.key, (e) => { e.lastSync = new Date(now()).toISOString(); e.lastSeen = e.lastSync; });
    return { events, more, logs: Object.fromEntries(Object.entries(logs).map(([id, { n }]) => [id, n])) };
  }

  // ---------- status ----------

  // Where things stand, on the hub: its devices and when each last synced.
  function status() {
    const hub = history.device();
    const unread = history.unread();
    const s = {
      state: 'ok',
      role: 'hub',
      device: hub.id,
      name: hub.name,
      layout: LAYOUT,
      devices: devices ? devices.list().map(({ key, device, name, paired, lastSeen, lastSync }) => ({ key, device, name, paired, lastSeen, lastSync })) : [],
      ...history.standing(),
      problem: unread.length ? problem('unread_file', `A change to ${unread.map((u) => u.file.split('/').pop()).join(' and ')} couldn't be taken in: see sync/unread`) : null,
    };
    return { ...s, line: statusLine(s, { now: now(), here: 'this Mac' }) };
  }

  return { hello, push, pull, status };
}
