// Seeded random scenarios for the conformance suite (docs/SYNC.md, section 22).
//
// Three devices (the hub, a laptop and a phone) make random changes against their
// own folds, each as the change would be made there: applied live to the device's
// own state, refused or not by the rules, and recorded with what it decided. They
// sync with the hub at random moments, as devices do, and a device that isn't the
// hub numbers what it makes provisionally until the hub numbers it. At the end
// everyone syncs, every device must have reached the same state, and that state's
// hash is the scenario's answer.
//
//   node spec/conformance/generate.js            writes random/<seed>.json for the checked-in seeds
//   node spec/conformance/generate.js 41 42      prints those seeds' hashes
//
// Node is the reference: other implementations fold the logs and must reach the hash.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The fold reads and writes no file, but the modules it loads work out where the
// list is kept as they load: they are pointed away from the real one.
process.env.TODO_DATA_FILE ??= path.join(os.tmpdir(), 'todos-conformance', 'todos.json');
const { Folder, LAYOUT, applyEvent, canonical, cloneState, uidOf } = await import('../../src/fold.js');
const { habitFields } = await import('../../src/habits.js');
await import('../../src/aspirations.js');
const { settingsOf, stepFrom } = await import('../../src/tuning.js');
const { ASKS, QUESTIONS, contextIn, openQuestions, proposals } = await import('../../src/feedback.js');
const { withClock } = await import('../../src/clock.js');
const { during } = await import('../../src/kinds.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RANDOM_DIR = path.join(HERE, 'random');
// The seeds checked in under random/.
export const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

export const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
export const hashOf = (state) => sha(canonical(state));

// mulberry32: small, and the same everywhere.
export function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (list) => list[int(list.length)], chance: (p) => next() < p };
}

const WORDS = ['paint', 'fence', 'call', 'mom', 'renew', 'passport', 'book', 'dentist', 'fix', 'bike', 'plan', 'trip', 'water', 'plants', 'pay', 'rent', 'read', 'more', 'run', 'early'];
const WISHES = ['read more', 'run in the morning', 'type faster', 'learn piano', 'cook at home', 'read more books', 'run more'];
const ZONES = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Tokyo'];
const PLACES = ['home', 'Home', 'the gym', 'office'];
// The settings a scenario changes, one step at a time.
const TUNED = ['promote.days', 'queue.max', 'wish.fade', 'match.similarity', 'round.length', 'round.perWeek', 'bar.minRate', 'bar.minAttempts', 'count.unlogged', 'bar.anchor', 'questions.perDay', 'questions.paused', 'tuning.auto'];

// A device as the scenario sees it: its own log and its own fold.
export class Device {
  constructor(id, name, zone, { hub = false, skew = 0 } = {}) {
    Object.assign(this, { id, name, zone, hub, skew });
    this.folder = new Folder({ every: 50 });
    this.log = [];
    this.last = { t: 0, c: 0 };
    this.prov = 0; // the last provisional number this device gave
  }

  get state() {
    return this.folder.state;
  }

  hear(events) {
    for (const e of events) if (e.t > this.last.t || (e.t === this.last.t && e.c > this.last.c)) this.last = { t: e.t, c: e.c };
    this.folder.add(events);
  }

  stamp(now, k, p, { by, via, key } = {}) {
    const wall = now + this.skew;
    const [t, c] = wall > this.last.t ? [wall, 0] : [this.last.t, this.last.c + 1];
    this.last = { t, c };
    return {
      v: LAYOUT, d: this.id, s: this.log.length + 1, t, c, at: new Date(wall).toISOString(), z: this.zone, k,
      ...(by && by !== 'me' ? { by } : {}), ...(via ? { via } : {}), ...(key ? { key } : {}), p,
    };
  }

  // fn() as of `now` on this device, where it is: what it would show its owner.
  asOf(now, fn) {
    return withClock(now + this.skew, () => during({ live: true, zone: this.zone, state: this.state, device: this.id }, fn));
  }

  // Makes a change as this device would: refused (null) if the rules refuse it.
  make(now, k, draft, options = {}) {
    const attempt = (prov) => {
      const p = structuredClone(draft);
      if (prov) p.prov = prov;
      const ev = this.stamp(now, k, p, options);
      const trial = cloneState(this.state);
      const out = applyEvent(trial, ev, { live: true, numbers: this.folder.numbers });
      return { ev, trial, out };
    };
    const saved = this.last;
    let tried;
    try {
      tried = attempt(this.hub ? 0 : this.prov + 1);
      if (!this.hub) {
        const made = tried.trial.meta.unnumbered[uidOf(tried.ev)];
        const most = made ? Math.max(...Object.values(made).map((n) => (n > 1 ? n : 1))) : 0;
        if (!made) delete tried.ev.p.prov;
        else if (most > 1) {
          this.last = saved;
          tried = attempt(this.prov + most);
        }
        if (made) this.prov = tried.ev.p.prov;
      }
    } catch {
      this.last = saved;
      return null;
    }
    if (tried.out.outcome !== 'applied') {
      this.last = saved;
      return null;
    }
    this.log.push(tried.ev);
    this.folder.adopt(tried.ev, tried.trial);
    return tried.ev;
  }
}

// A device syncs at `now`: what it wrote goes to the hub, the hub numbers it,
// and the device takes everything it hasn't seen, the hub's log first. The hub
// is the device in `devices` that is one.
export function syncWith(devices, d, now) {
  const hub = devices.find((x) => x.hub);
  if (d.hub) return;
  hub.hear(d.log);
  const numbering = hub.folder.numbering();
  if (numbering) {
    // Not a change to the list: it is appended and folded, which folds again
    // whatever it numbers.
    const ev = hub.stamp(now, 'hub.number', numbering);
    hub.log.push(ev);
    hub.folder.add([ev]);
  }
  const known = new Set(d.folder.order.map(uidOf));
  const fresh = (dev) => dev.log.filter((e) => !known.has(uidOf(e)));
  d.hear([...fresh(hub), ...devices.filter((x) => x !== hub && x !== d).flatMap((x) => x.log.filter((e) => hub.folder.seen.has(uidOf(e)) && !known.has(uidOf(e))))]);
}

// One scenario: returns { seed, devices, logs, events, state, hash }.
export function scenario(seed, { steps = 160 } = {}) {
  const r = random(seed);
  const hub = new Device('mac-hub1', 'Mac', 'America/Los_Angeles', { hub: true });
  const laptop = new Device('lap-two2', 'laptop', 'America/New_York', { skew: r.int(5) * 60_000 });
  // Some phones' clocks are a day ahead.
  const phone = new Device('iph-thr3', 'iPhone', 'Europe/London', { skew: seed % 4 === 0 ? 86_400_000 : -r.int(3) * 60_000 });
  const devices = [hub, laptop, phone];
  let now = Date.parse('2026-11-30T16:00:00Z') + r.int(48) * 3_600_000;

  for (const d of devices) d.make(now, 'device.name', { name: d.name, ...(d.hub ? { role: 'hub' } : {}) });
  hub.hear(laptop.log.concat(phone.log));

  const sync = (d) => syncWith(devices, d, now);

  for (let i = 0; i < steps; i += 1) {
    now += (1 + r.int(360)) * 60_000;
    const d = r.pick(devices);
    if (r.chance(0.2)) {
      sync(d);
      continue;
    }
    act(r, d, now);
  }
  // Everyone syncs, twice round, so every device has every event and its numbers.
  for (let round = 0; round < 2; round += 1) for (const d of devices) sync(d);

  const hashes = devices.map((d) => hashOf(d.state));
  if (new Set(hashes).size !== 1) {
    const e = new Error(`Seed ${seed}: the devices disagree after syncing (${devices.map((d, i) => `${d.id} ${hashes[i].slice(0, 8)}`).join(', ')})`);
    e.devices = devices;
    throw e;
  }
  const logs = Object.fromEntries(devices.map((d) => [d.id, d.log]));
  const all = Object.values(logs).flat();
  const whole = new Folder();
  whole.load(all);
  if (hashOf(whole.state) !== hashes[0]) throw new Error(`Seed ${seed}: folding the logs from scratch gives another state than the devices reached`);
  return { seed, logs, events: all.length, state: whole.state, hash: hashes[0] };
}

// One random change by device d, of a kind that fits its state.
function act(r, d, now) {
  const state = d.state;
  const todos = state.todos.todos;
  const habits = state.habits.habits;
  const aspirations = state.aspirations.aspirations;
  const aspIn = (stages) => {
    const list = aspirations.filter((a) => !stages || stages.includes(a.stage));
    return list.length ? r.pick(list).id : null;
  };
  const words = (n) => Array.from({ length: n }, () => r.pick(WORDS)).join(' ');
  const task = () => (todos.length ? r.pick(todos).id : null);
  const opts = r.chance(0.15) ? { by: 'claude', via: 'Claude Code' } : {};
  const key = r.chance(0.1) ? `k${r.int(4)}` : undefined; // repeated keys on purpose

  const choices = [
    [4, () => {
      const fields = { title: words(2 + r.int(2)) };
      if (r.chance(0.3)) fields.priority = r.pick(['low', 'high']);
      if (r.chance(0.3)) fields.due = day(now, r.int(10) - 2);
      if (r.chance(0.2)) fields.repeat = r.pick(['daily', 'weekly']);
      if (r.chance(0.2) && todos.length) fields.dependsOn = [task()];
      const subtasks = r.chance(0.2) ? [words(2), words(2)] : undefined;
      return d.make(now, 'task.create', { fields, ...(subtasks ? { subtasks } : {}) }, { ...opts, key });
    }],
    [6, () => {
      const n = task();
      if (n === null) return null;
      const fields = {};
      const which = r.int(7);
      if (which === 0) fields.title = words(2);
      if (which === 1) fields.notes = words(4);
      if (which === 2) fields.status = r.pick(['todo', 'in_progress', 'done', 'done']);
      if (which === 3) fields.due = r.chance(0.2) ? null : day(now, r.int(14) - 3);
      if (which === 4) fields.startDate = r.chance(0.2) ? null : day(now, r.int(14) - 3);
      if (which === 5) fields.priority = r.pick(['low', 'medium', 'high']);
      const p = { task: n, fields };
      if (which === 6) {
        if (r.chance(0.5)) p.ops = { add: [task()] };
        else p.subs = { add_subtasks: [words(2)] };
      }
      if (r.chance(0.15)) p.comment = words(3);
      return d.make(now, 'task.set', p, { ...opts, key });
    }],
    [1, () => (todos.length ? d.make(now, 'task.delete', { task: task() }, opts) : null)],
    [1, () => {
      const gone = Object.keys(state.meta.deleted);
      return gone.length ? d.make(now, 'task.restore', { task: Number(r.pick(gone)) }, opts) : null;
    }],
    [1, () => {
      const withCopies = Object.keys(state.meta.conflicts);
      if (!withCopies.length) return null;
      const n = Number(r.pick(withCopies));
      const copy = r.pick(state.meta.conflicts[n]);
      return d.make(now, 'task.settle', r.chance(0.5) ? { task: n, keep: copy.id } : { task: n, drop: [copy.id] }, opts);
    }],
    [1, () => {
      const schedule = r.pick([
        { kind: 'daily', slots: [{ name: 'Morning' }, { name: 'Evening' }] },
        { kind: 'daily', slots: [{ name: 'Morning', from: '05:00', until: '11:00' }] },
        { kind: 'days', days: ['mon', 'wed', 'fri'] },
        { kind: 'weekly', target: 3 },
      ]);
      return d.make(now, 'habit.create', { fields: habitFields({ name: r.pick(['Floss', 'Stretch', 'Walk']), schedule }) }, { ...opts, key });
    }],
    [4, () => {
      if (!habits.length) return null;
      const input = r.chance(0.2) ? { day: 'yesterday' } : {};
      if (r.chance(0.1)) input.zone = r.pick(ZONES);
      return d.make(now, 'habit.checkin', { habit: r.pick(habits).id, input }, { ...opts, key });
    }],
    [1, () => (habits.length ? d.make(now, 'habit.skip', { habit: r.pick(habits).id, input: { day: r.pick(['today', 'yesterday']) } }, opts) : null)],
    [1, () => (habits.length ? d.make(now, 'habit.undo', { habit: r.pick(habits).id, input: r.chance(0.5) ? {} : { day: 'yesterday' } }, opts) : null)],
    [1, () => {
      if (!habits.length) return null;
      const h = r.pick(habits);
      const which = r.int(5);
      const fields = which === 0 ? { name: r.pick(['Floss', 'Stretch daily', 'Long walk']) }
        : which === 1 ? { paused: !h.pauses.some((x) => !x.to) }
          : which === 2 ? { archived: !h.archivedAt }
            : which === 3 ? { color: r.pick(['red', 'teal', 'blue']) }
              : { schedule: h.schedule.kind === 'weekly' ? { kind: 'weekly', target: 1 + r.int(5) } : habitFields({ name: 'x', schedule: r.pick([{ kind: 'daily' }, { kind: 'days', days: ['tue', 'thu'] }]) }).schedule };
      return d.make(now, 'habit.set', { habit: h.id, fields }, { key });
    }],
    [1, () => (habits.length > 2 && r.chance(0.3) ? d.make(now, 'habit.delete', { habit: r.pick(habits).id }) : null)],
    [1, () => d.make(now, 'zone.set', { zone: r.pick(ZONES) })],
    [4, () => {
      const p = { text: r.pick(WISHES) };
      if (r.chance(0.1) && aspirations.length) p.id = r.pick(aspirations).id;
      if (r.chance(0.1)) p.zone = r.pick(ZONES);
      return d.make(now, 'asp.express', p, { ...opts, key });
    }],
    [1, () => {
      const n = aspIn(['wish', 'dropped']);
      if (n === null) return null;
      const plan = r.chance(0.5) ? undefined : r.pick([{ length: 7 }, { schedule: { kind: 'weekly', target: 3 }, weeks: 2 }, { place: 'home', bar: { anchor: 'place', minAttempts: 3 } }, { time: '07:30', cue: 'after coffee' }]);
      return d.make(now, 'asp.promote', { aspiration: n, ...(plan ? { plan } : {}) }, { ...opts, key });
    }],
    [6, () => {
      const n = aspIn(['prehabit']);
      if (n === null) return null;
      const input = { outcome: r.pick(['done', 'done', 'missed']) };
      if (r.chance(0.3)) input.date = 'yesterday';
      if (r.chance(0.5)) input.place = r.pick(PLACES);
      if (r.chance(0.5)) input.conditions = { 'slept well': r.chance(0.5), ...(r.chance(0.5) ? { 'after coffee': r.chance(0.7) } : {}) };
      if (r.chance(0.3)) input.tags = [r.pick(['tired', 'rushed', 'fun'])];
      if (r.chance(0.1)) input.zone = r.pick(ZONES);
      return d.make(now, 'asp.attempt', { aspiration: n, input }, { ...opts, key });
    }],
    [1, () => {
      const n = aspIn(['prehabit']);
      if (n === null) return null;
      const mine = state.aspirations.events.filter((e) => e.aspiration === n && e.kind === 'attempt');
      const input = r.chance(0.5) || !mine.length ? { date: r.pick(['today', 'yesterday']) } : { attempts: [r.pick(mine).id] };
      return d.make(now, 'asp.undo', { aspiration: n, input }, { ...opts, key });
    }],
    [1, () => {
      const n = aspIn(['prehabit']);
      if (n === null) return null;
      const plan = r.chance(0.3) ? undefined : r.pick([{ length: 7 }, { schedule: 'daily', length: 10 }, { conditions: ['slept well'] }]);
      return d.make(now, 'asp.revise', { aspiration: n, ...(plan ? { plan } : {}), ...(r.chance(0.5) ? { why: 'Too much at once' } : {}) }, { ...opts, key });
    }],
    [1, () => {
      const n = aspIn(['prehabit']);
      if (n === null) return null;
      const habit = r.chance(0.3) ? { name: 'Practice' } : {};
      return d.make(now, 'asp.graduate', { aspiration: n, habit, ...(r.chance(0.7) ? { force: true } : {}) }, { ...opts, key });
    }],
    [1, () => {
      const n = aspIn(['wish', 'prehabit', 'habit']);
      return n === null ? null : d.make(now, 'asp.drop', { aspiration: n, ...(r.chance(0.5) ? { why: 'Not now' } : {}) }, { ...opts, key });
    }],
    [1, () => {
      const n = aspIn();
      if (n === null) return null;
      if (r.chance(0.1)) return d.make(now, 'asp.delete', { aspiration: n }, opts);
      const p = { aspiration: n, fields: r.chance(0.5) ? { title: r.pick(['Read more', 'Type fast', 'Run']) } : { note: r.chance(0.3) ? null : words(3) } };
      if (r.chance(0.3)) p.bar = { minRate: r.pick([0.6, 0.7, 0.8]) };
      return d.make(now, 'asp.set', p, { key });
    }],
    [2, () => {
      const k = r.pick(TUNED);
      const value = stepFrom(k, settingsOf(state.aspirations)[k], r.chance(0.5) ? 1 : -1) ?? (typeof settingsOf(state.aspirations)[k] === 'boolean' ? !settingsOf(state.aspirations)[k] : null);
      if (value === null) return null;
      return d.make(now, 'setting.set', { key: k, value, ...(r.chance(0.5) ? { reason: 'Trying it' } : {}), source: r.pick(['owner', 'owner', 'claude']) }, { ...opts, key });
    }],
    [1, () => {
      const changes = state.aspirations.tuning?.history ?? [];
      if (r.chance(0.1)) return d.make(now, 'setting.reset', { source: 'owner' }, opts);
      return changes.length ? d.make(now, 'setting.undo', { change: r.pick(changes).id }, opts) : null;
    }],
    [3, () => {
      const open = d.asOf(now, () => openQuestions(state.aspirations, contextIn(state.aspirations)));
      if (!open.length) return null;
      const q = r.pick(open);
      if (r.chance(0.2)) return d.make(now, 'feedback.notnow', { question: q.id }, opts);
      return d.make(now, 'feedback.answer', { question: q.id, choice: r.pick(QUESTIONS[q.ask].choices).id }, { ...opts, key });
    }],
    [1, () => d.make(now, 'feedback.ask', { ask: r.pick(ASKS), asking: r.chance(0.5) }, opts)],
    [1, () => {
      const waiting = d.asOf(now, () => proposals(state.aspirations, contextIn(state.aspirations)));
      if (!waiting.length) return d.hub ? d.make(now, 'feedback.apply', {}, opts) : null;
      const p = r.pick(waiting);
      return r.chance(0.6) ? d.make(now, 'feedback.accept', { proposal: p.id, source: 'feedback' }, opts) : d.make(now, 'feedback.decline', { proposal: p.id }, opts);
    }],
  ];
  const total = choices.reduce((a, [w]) => a + w, 0);
  let roll = r.int(total);
  for (const [w, fn] of choices) {
    if (roll < w) return fn();
    roll -= w;
  }
  return null;
}

// The date `offset` days from `now`, as the device's owner would type it.
const day = (now, offset) => new Date(now + offset * 86_400_000).toISOString().slice(0, 10);

// What is checked in for a seed: the logs, sorted by device, and the hash.
export function record(seed) {
  const { logs, events, hash } = scenario(seed);
  return { about: `Random scenario ${seed}: three devices editing against their own folds, syncing with the hub at random moments.`, seed, layout: LAYOUT, events, hash, logs };
}

export const fileOf = (seed) => path.join(RANDOM_DIR, `${String(seed).padStart(3, '0')}.json`);

// Written one event per line, so a diff of a regenerated scenario reads.
export function format(rec) {
  const { logs, ...head } = rec;
  const lines = Object.entries(logs).map(([d, evs]) => `    ${JSON.stringify(d)}: [\n${evs.map((e) => `      ${JSON.stringify(e)}`).join(',\n')}\n    ]`);
  const top = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  return `{\n${top.join(',\n')},\n  "logs": {\n${lines.join(',\n')}\n  }\n}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const asked = process.argv.slice(2).map(Number);
  if (asked.length) {
    for (const seed of asked) {
      const { events, hash } = scenario(seed);
      console.log(`${seed}\t${events} events\t${hash}`);
    }
  } else {
    fs.mkdirSync(RANDOM_DIR, { recursive: true });
    for (const seed of SEEDS) {
      const rec = record(seed);
      fs.writeFileSync(fileOf(seed), format(rec));
      console.log(`${fileOf(seed)}\t${rec.events} events\t${rec.hash}`);
    }
  }
}

