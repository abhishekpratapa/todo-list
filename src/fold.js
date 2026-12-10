// The fold: what the list is, worked out from the events of every device's log.
//
// It is a pure function of the events. It reads no file and no device setting,
// and the clock it uses while applying an event is that event's own (clock.js),
// so every device that has the same events reaches the same state. How each kind
// of event changes the state is said by the module that owns it (kinds.js); this
// file only puts the events in order, numbers what they make, and keeps the fold
// fast when one arrives late. See docs/SYNC.md, sections 3 to 5.
//
// The state is today's three files, as objects, plus what only the history knows:
//   state.todos        todos.json: { version, nextId, updatedAt, todos, schema }
//   state.habits       habits.json
//   state.aspirations  aspirations.json
//   state.meta         deleted tasks, conflict copies, who set each title and note
//                      last, provisional numbers, and events that didn't apply

import { KINDS, Unchanged, during, linkState } from './kinds.js';
import { atEvent, inZones } from './clock.js';

// The layout of the history: the envelope, the kinds, their payloads and the
// rules. Raised whenever an older fold would read an event differently.
export const LAYOUT = 1;
// The shape todos.json is written in (store.js has the same number).
const TODO_SCHEMA = 2;

export const uidOf = (e) => `${e.d}:${e.s}`;

// The total order of every event, the same on every device: the hybrid logical
// clock (t, then c), then the device id as text, then the sequence number.
export function compare(a, b) {
  return a.t - b.t || a.c - b.c || (a.d < b.d ? -1 : a.d > b.d ? 1 : 0) || a.s - b.s;
}

export function emptyState() {
  return linkState({
    todos: { version: 0, nextId: 1, updatedAt: null, todos: [] },
    habits: { schema: 1, version: 0, nextId: 1, nextEventId: 1, updatedAt: null, zone: null, habits: [], events: [] },
    aspirations: { schema: 1, version: 0, nextId: 1, nextEventId: 1, updatedAt: null, zone: null, aspirations: [], events: [] },
    meta: emptyMeta(),
  });
}

export function emptyMeta() {
  return {
    hub: null, // the hub's device id, from its device.name event
    names: {}, // device id -> its name ("laptop")
    deleted: {}, // task number -> the task as it was when deleted, and the events that came after
    conflicts: {}, // task number -> conflict copies of its title and notes
    setBy: {}, // "number.field" -> uid of the event that last set a task's title or notes
    nextOf: {}, // task number -> the number of the occurrence its completion made
    aliases: {}, // "device:type:-n" -> the number the hub gave what that device called -n
    outcomes: {}, // uid -> { outcome, reason } for events that didn't simply apply
    unnumbered: {}, // uid -> { type: count } made provisionally, that the hub hasn't numbered yet
  };
}

export const cloneState = (state) => linkState(structuredClone(state));

// The counters that number things, by type. A change that makes something takes
// the next number of its type; the hub records which numbers each event took, so
// that folding it again, anywhere and in any order, gives the same numbers.
const COUNTERS = {
  task: ['todos', 'nextId'],
  habit: ['habits', 'nextId'],
  hev: ['habits', 'nextEventId'],
  asp: ['aspirations', 'nextId'],
  aev: ['aspirations', 'nextEventId'],
  change: ['aspirations', 'tuning', 'nextChange'],
};
const TYPES = Object.keys(COUNTERS);
const OBJECT_TYPES = new Set(['task', 'habit', 'asp']);

function readCounter(state, type) {
  const [db, a, b] = COUNTERS[type];
  if (b) return state[db][a]?.[b] ?? 1;
  return state[db][a];
}

function writeCounter(state, type, value) {
  const [db, a, b] = COUNTERS[type];
  if (!b) {
    state[db][a] = value;
    return;
  }
  const holder = state[db][a];
  // Tuning that is only there to hold a counter is taken away again when the
  // counter goes back to the start, so the state is as if it was never made.
  if (holder && value === 1 && !Object.keys(holder.values ?? {}).length && !holder.history?.length && Object.keys(holder).length === 3) delete state[db][a];
  else if (holder) holder[b] = value;
  else if (value !== 1) state[db][a] = { values: {}, history: [], nextChange: value };
}

const counters = (state) => Object.fromEntries(TYPES.map((t) => [t, readCounter(state, t)]));

// The first provisional number of each type for a device's event that the hub
// hasn't numbered yet: negative, so it can't be taken for a real one. Counters
// count up, so an event that makes two tasks as p.prov 3 makes -3 and -2: the
// device's next p.prov is the last plus the most things of one type it made.
const provisionalStart = (j) => Object.fromEntries(TYPES.map((t) => [t, OBJECT_TYPES.has(t) ? -j : -j * 1000]));

function note(state, uid, outcome, reason) {
  state.meta.outcomes[uid] = reason ? { outcome, reason } : { outcome };
}

// Applies one event to `state`. Returns { outcome, result, touched }:
//   applied    it changed the state; `touched` names the parts it changed
//   unchanged  there was nothing to do (an idempotency key already seen, say)
//   inert      it no longer fits; the reason is kept in meta.outcomes
// Live (the change is being asked for now), a refusal is thrown instead, and the
// numbers it takes are recorded in its payload.
export function applyEvent(state, ev, { live = false, numbers = null, extra = {} } = {}) {
  const uid = uidOf(ev);
  const spec = KINDS.get(ev.k);
  if (!spec) {
    if (live) throw new Error(`Unknown kind of event: ${ev.k}`);
    note(state, uid, 'inert', `unknown kind "${ev.k}"`);
    return { outcome: 'inert', result: null, touched: new Set() };
  }
  const p = ev.p ?? {};
  const ctx = {
    ev, uid, live, state,
    device: ev.d,
    at: ev.at,
    zone: ev.z ?? null,
    by: ev.by ?? 'me',
    via: ev.via || undefined,
    key: ev.key || undefined,
    touched: new Set(spec.domains),
    num: null, // the numbers the hub gave it, once known (below)
    ...extra, // what a live change is checked against, and isn't recorded (the revision it was based on)
  };

  const saved = counters(state);
  const given = p.num ?? numbers?.[uid] ?? null;
  // A device that isn't the hub numbers what it makes provisionally (p.prov), live
  // and folding alike, until the hub's hub.number gives the real numbers.
  const provisional = !given && !!p.prov;
  const start = given ? { ...saved, ...given } : provisional ? provisionalStart(p.prov) : saved;
  ctx.num = given;
  for (const t of TYPES) if (start[t] !== saved[t]) writeCounter(state, t, start[t]);
  const restore = () => {
    for (const t of TYPES) if (readCounter(state, t) !== saved[t]) writeCounter(state, t, saved[t]);
  };

  let result;
  try {
    result = during(ctx, () => atEvent(Date.parse(ev.at), ev.pin ?? null, () => spec.apply(state, p, ctx)));
  } catch (e) {
    restore();
    if (live) throw e;
    note(state, uid, 'inert', e.message);
    return { outcome: 'inert', result: null, touched: new Set() };
  }
  if (result instanceof Unchanged) {
    restore();
    if (!live) note(state, uid, 'already');
    return { outcome: 'unchanged', result: result.value, touched: new Set() };
  }

  const after = counters(state);
  const used = {};
  const made = {};
  for (const t of TYPES) {
    if (after[t] !== start[t]) {
      used[t] = start[t];
      made[t] = after[t] - start[t];
    }
    writeCounter(state, t, provisional ? saved[t] : Math.max(saved[t], after[t]));
  }
  if (live && !given && !provisional && Object.keys(used).length) p.num = used;
  // What the device that wrote it called the things it made, before they had numbers.
  if (given && p.prov) {
    const prov = provisionalStart(p.prov);
    for (const t of Object.keys(used)) {
      for (let i = 0; i < after[t] - start[t]; i += 1) state.meta.aliases[`${ev.d}:${t}:${prov[t] + i}`] = start[t] + i;
    }
  }
  for (const name of ctx.touched) {
    const db = state[name];
    db.version += 1;
    db.updatedAt = ev.at;
    if (name === 'todos' && (db.schema ?? 1) < TODO_SCHEMA) db.schema = TODO_SCHEMA;
  }
  if (provisional && Object.keys(made).length) state.meta.unnumbered[uid] = made;
  // Something an event made only here, folding, without numbers of its own: a
  // completion from a device that hadn't seen the task repeat, which makes the
  // next occurrence. It took the next number at its place in the order, which a
  // late event sorting before it would change. So the hub numbers it, as it does
  // provisional things, and the number then holds (docs/SYNC.md §4).
  // (Not a restore: what it makes, the events it applies again make, numbered as their own.)
  else if (!live && !given && !provisional && !ev.k.startsWith('import.') && ev.k !== 'task.restore' && Object.keys(made).length) state.meta.unnumbered[uid] = made;
  // Applied after all (a deleted task's edit, when the task is restored).
  delete state.meta.outcomes[uid];
  return { outcome: 'applied', result, touched: ctx.touched };
}

const DOMAINS = ['todos', 'habits', 'aspirations'];

// Folds events as they arrive, in any order and any number of times, keeping the
// state of all of them in the total order. An event that sorts after everything so
// far is applied on top; one that sorts earlier (a device that was offline) sends
// the fold back to the last snapshot before it, and on from there.
export class Folder {
  constructor({ every = 2000, keep = 5 } = {}) {
    this.every = every;
    this.keep = keep;
    this.state = emptyState();
    this.order = []; // every event folded, in order
    this.seen = new Set();
    this.numbers = {}; // uid -> the numbers the hub gave it
    this.snapshots = []; // { pos, state }: the state after the first `pos` events
  }

  // Starts again from a whole history, and optionally a checkpoint: the state
  // after its first `pos` events, which the caller has checked belongs to it.
  // The checkpoint's state becomes the fold's own; with `read` (a function that
  // reads it again) that is kept to go back to, rather than a copy of the state.
  load(events, checkpoint = null) {
    this.order = [...events].sort(compare);
    this.seen = new Set(this.order.map(uidOf));
    this.numbers = {};
    for (const ev of this.order) if (ev.k === 'hub.number') Object.assign(this.numbers, ev.p?.for ?? {});
    // A checkpoint taken before the hub numbered something in it is passed over.
    const waiting = Object.keys(checkpoint?.state.meta.unnumbered ?? {});
    if (waiting.some((uid) => this.numbers[uid])) checkpoint = null;
    // So is one before an event the hub numbered later: kept inert with a deleted
    // task, say, it isn't listed as waiting, yet a restore applies it again.
    if (checkpoint) {
      const before = new Set(this.order.slice(0, checkpoint.pos).map(uidOf));
      const late = this.order.slice(checkpoint.pos).filter((ev) => ev.k === 'hub.number');
      if (late.some((ev) => Object.keys(ev.p?.for ?? {}).some((uid) => before.has(uid)))) checkpoint = null;
    }
    if (!checkpoint) {
      this.snapshots = [];
      this.#refold(0);
      return;
    }
    this.snapshots = [checkpoint.read ? { pos: checkpoint.pos, read: checkpoint.read } : { pos: checkpoint.pos, state: cloneState(checkpoint.state) }];
    this.state = linkState(checkpoint.state);
    inZones(() => this.#foldFrom(checkpoint.pos));
  }

  get last() {
    return this.order[this.order.length - 1] ?? null;
  }

  // Takes in events. Returns the parts of the state that may have changed.
  add(events) {
    return inZones(() => this.#add(events));
  }

  #add(events) {
    const fresh = [];
    for (const ev of events) {
      const uid = uidOf(ev);
      if (this.seen.has(uid)) continue;
      this.seen.add(uid);
      fresh.push(ev);
    }
    if (!fresh.length) return new Set();
    fresh.sort(compare);

    // Numbers given late to something already folded mean folding again from it.
    let back = null;
    for (const ev of fresh) {
      if (ev.k !== 'hub.number') continue;
      for (const [target, given] of Object.entries(ev.p?.for ?? {})) {
        if (JSON.stringify(this.numbers[target]) === JSON.stringify(given)) continue;
        this.numbers[target] = given;
        const at = this.order.findIndex((e) => uidOf(e) === target);
        if (at >= 0 && (back === null || at < back)) back = at;
      }
    }

    const last = this.last;
    if (back === null && (!last || compare(fresh[0], last) > 0)) {
      const touched = new Set();
      for (const ev of fresh) {
        this.order.push(ev);
        for (const name of this.#apply(ev)) touched.add(name);
        this.#snapshot();
      }
      return touched;
    }
    // Merge in order, then fold again from the first change.
    let from = back ?? this.order.length;
    for (const ev of fresh) {
      let i = this.order.length;
      while (i > 0 && compare(this.order[i - 1], ev) > 0) i -= 1;
      this.order.splice(i, 0, ev);
      if (i < from) from = i;
    }
    this.#refold(from);
    return new Set(DOMAINS);
  }

  // Adopts an event applied live on a copy of the state (see history.js).
  adopt(ev, state) {
    this.seen.add(uidOf(ev));
    this.order.push(ev);
    this.state = state;
    this.#snapshot();
  }

  #apply(ev) {
    return applyEvent(this.state, ev, { numbers: this.numbers }).touched;
  }

  // The hub's numbers for what other devices made provisionally, as the payload of
  // a hub.number event: each event, in order, takes the next numbers of each type
  // it made. Null when there is nothing to number.
  numbering() {
    const waiting = this.state.meta.unnumbered;
    if (!Object.keys(waiting).length) return null;
    const next = counters(this.state);
    const given = {};
    for (const ev of this.order) {
      const made = waiting[uidOf(ev)];
      if (!made) continue;
      given[uidOf(ev)] = {};
      for (const [t, n] of Object.entries(made)) {
        given[uidOf(ev)][t] = next[t];
        next[t] += n;
      }
    }
    return { for: given };
  }

  #snapshot() {
    if (this.order.length % this.every) return;
    this.snapshots.push({ pos: this.order.length, state: cloneState(this.state) });
    if (this.snapshots.length > this.keep) this.snapshots.shift();
  }

  #refold(from) {
    inZones(() => this.#refoldFrom(from));
  }

  #refoldFrom(from) {
    this.snapshots = this.snapshots.filter((s) => s.pos <= from);
    const snap = this.snapshots[this.snapshots.length - 1];
    this.state = !snap ? emptyState() : snap.read ? linkState(snap.read()) : cloneState(snap.state);
    this.#foldFrom(snap ? snap.pos : 0);
  }

  #foldFrom(start) {
    // Only the last few snapshots are kept, so only those are taken.
    const keepFrom = this.order.length - this.every * this.keep;
    for (let i = start; i < this.order.length; i += 1) {
      this.#apply(this.order[i]);
      if ((i + 1) % this.every === 0 && i + 1 > keepFrom) this.snapshots.push({ pos: i + 1, state: cloneState(this.state) });
    }
    while (this.snapshots.length > this.keep) this.snapshots.shift();
  }
}

// The state as canonical JSON: keys sorted, no spaces. Two implementations that
// folded the same events must produce exactly these bytes.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
