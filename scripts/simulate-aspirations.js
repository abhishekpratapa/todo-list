#!/usr/bin/env node
// Simulated people living a year with aspirations, to measure which settings
// really move the outcomes (docs/ASPIRATIONS-TUNING.md is written from its
// output). Also a test helper: test/simulate.test.js runs a few people through
// the real store and through the model here, and checks the two agree.
//
//   node scripts/simulate-aspirations.js              the sweep, as Markdown
//   node scripts/simulate-aspirations.js --people 60  fewer people, faster
//
// A person has topics they would like to take up, each said now and then in
// different words (paraphrases, near-misses like "type up notes" beside "type
// faster", and one-off wishes said once). Some topics are real intentions,
// others passing fancies. Once a topic is a pre-habit, each attempt succeeds
// with a chance that depends on how able they are, on a condition (slept well),
// on the place and the time of day (each person has anchors planted: a place
// and one or two times where it goes better), on how much is asked, and on a
// slow learning trend. Some days they forget to log. At each round's end they
// graduate if the bar is met, else take the suggested revision, and after three
// rounds give up. After graduating, the habit is kept up with a chance that
// grows with the days practised (habits take about two months to become
// automatic: Lally et al., 2010, median 66 days). That last part is an
// assumption of the model, not something the simulation finds.
//
// Everything the rules decide goes through the real functions: bestMatch,
// saidDays and analyzeRound (the rate, the checklist, the anchors and the
// suggestion) from trials.js, the plan and the snapshot from tuning.js, and
// cleanPlan from aspirations.js. ModelStore below keeps the aspirations in memory
// the way aspirations.js keeps them in its file, which makes a year of 200
// people take a second rather than an hour; the test checks it decides as the
// real store does.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The store's modules read where the data lives as they load. The model never
// writes, but point them at a throwaway folder anyway, never at the real list.
if (!process.env.TODO_DATA_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-sim-'));
  process.env.TODO_DATA_FILE = path.join(dir, 'todos.json');
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
}

const { addDays } = await import('../src/streaks.js');
const { analyzeRound, asks, bestMatch, perWeek, roundEnd, saidDays, wordsOf } = await import('../src/trials.js');
const { DEFAULTS, PARAMS, planFrom, roundSnapshot } = await import('../src/tuning.js');
const { cleanPlan } = await import('../src/aspirations.js');

// ---------- chance ----------

// A small seeded generator, so a run can be repeated exactly.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.pick = (list) => list[Math.floor(next() * list.length)];
  next.between = (lo, hi) => lo + next() * (hi - lo);
  next.normal = () => Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next());
  return next;
}

// ---------- people ----------

// What people would like to take up, each in the words they might use. Some
// pairs are near-misses that must stay apart (typing / notes, walk the dog /
// walk to work, read books / read the news).
export const TOPICS = [
  { key: 'typing', texts: ["I'd like to type faster", 'type faster', 'typing practice', 'practise typing every day', 'get faster at typing'] },
  { key: 'notes', texts: ['type up my notes', 'type up notes after class', 'write up my notes'] },
  { key: 'run', texts: ['go running', 'run more', 'start running in the morning', 'running habit'] },
  { key: 'dog', texts: ['walk the dog', 'walk the dog every evening', 'take the dog for a walk'] },
  { key: 'walkwork', texts: ['walk to work', 'walk to the office'] },
  { key: 'meditate', texts: ['meditate', 'meditate in the morning', 'I should meditate', 'meditation'] },
  { key: 'read', texts: ['read more books', 'read before bed', 'read books every night', 'reading habit'] },
  { key: 'news', texts: ['read the news', 'keep up with the news'] },
  { key: 'spanish', texts: ['learn spanish', 'practise spanish', 'spanish lessons on duolingo'] },
  { key: 'piano', texts: ['learn piano', 'practise piano', 'play the piano'] },
  { key: 'floss', texts: ['floss', 'floss every night', 'flossing'] },
  { key: 'journal', texts: ['journal every night', 'journaling at night', 'write in my journal'] },
  { key: 'stretch', texts: ['stretch', 'stretch in the morning', 'do some stretching'] },
  { key: 'water', texts: ['drink more water', 'drink water'] },
];
const ONE_OFFS = ['bake sourdough', 'learn to juggle', 'visit grandma more', 'try climbing', 'learn chess openings', 'grow tomatoes', 'call old friends', 'learn knots', 'sketch daily', 'cold showers', 'learn to whistle', 'build a birdhouse'];
const PLACES = ['home', 'office', 'gym', 'cafe'];

export function makePerson(seed) {
  const r = rng(seed);
  const topics = [...TOPICS].sort(() => r() - 0.5).slice(0, 8).map((t, i) => {
    const real = i < 4;
    return {
      ...t,
      real,
      rate: real ? r.between(0.7, 3) : r.between(0.1, 0.8), // times a week it comes up
      base: real ? r.between(0.45, 0.85) : r.between(0.2, 0.6), // how able, at first
    };
  });
  const times = r() < 0.7 ? [Math.round(r.between(7 * 60, 21 * 60))] : [];
  if (times.length && r() < 0.3) times.push((times[0] + 12 * 60 + Math.round(r.between(-120, 120))) % (24 * 60));
  return {
    seed,
    topics,
    oneOffs: Array.from({ length: 10 }, () => ({ text: r.pick(ONE_OFFS), day: Math.floor(r() * 365) })),
    place: r() < 0.6 ? 'home' : null, // the place it goes better, if any
    times: times.map((m) => Math.min(Math.max(m, 6 * 60 + 30), 22 * 60 + 30)), // the times it goes better
    forget: r.between(0.05, 0.25), // the chance of not logging a day
    sleep: 0.65, // the chance of having slept well
  };
}

const clamp = (p) => Math.min(0.98, Math.max(0.02, p));
const near = (m, times, width = 30) => times.some((t) => Math.abs(m - t) <= width);
const LEARN = (practised) => Math.min(0.2, practised * 0.004);
const SCALE = (n) => 0.03 * (7 - n); // asking less makes each attempt likelier
// Each other trial running at the same time makes this one harder: attention and
// willpower are shared. An assumption, and the only reason a queue can help; the
// sweep runs queue.max with and without it.
const LOAD = 0.06;
let load = LOAD;

// One attempt: when, where, how they slept, and whether it was done.
function attempt(person, topic, practised, n, running, r) {
  const anchored = person.times.length && r() < 0.75;
  const minute = Math.round(anchored ? r.pick(person.times) + r.normal() * 12 : r.between(7 * 60, 22 * 60));
  const place = person.place && r() < 0.7 ? person.place : r.pick(PLACES);
  const slept = r() < person.sleep;
  let p = topic.base + LEARN(practised) + SCALE(n) - load * (running - 1) + (slept ? 0.12 : -0.2);
  if (person.place) p += place === person.place ? 0.08 : -0.12;
  if (person.times.length) p += near(minute, person.times) ? 0.08 : -0.1;
  return { minute: Math.min(Math.max(minute, 6 * 60), 23 * 60 + 30), place, slept, done: r() < clamp(p) };
}

// How often it would really be done, over the person's usual days: the chance
// above, averaged over how they sleep, where and when they do it.
export function trueRate(person, topic, practised, n, running = 1) {
  let p = topic.base + LEARN(practised) + SCALE(n) - load * (running - 1) + person.sleep * 0.12 - (1 - person.sleep) * 0.2;
  if (person.place) {
    const at = 0.7 + 0.3 / PLACES.length;
    p += at * 0.08 - (1 - at) * 0.12;
  }
  if (person.times.length) p += 0.75 * 0.08 + 0.25 * (2 * 30 * person.times.length / (15 * 60)) * 0.08 - 0.25 * (1 - (2 * 30 * person.times.length) / (15 * 60)) * 0.1;
  return clamp(p);
}

// ---------- the aspirations, kept in memory ----------

const sameWords = (a, b) => a.trim().toLowerCase().replace(/[.!?]+$/, '') === b.trim().toLowerCase().replace(/[.!?]+$/, '');

// The decisions of aspirations.js, over the aspirations kept in memory: said
// (matched, counted, promoted or queued), logged, worked out, revised,
// graduated, dropped, and the queue started.
export class ModelStore {
  constructor(settings) {
    this.s = settings;
    this.list = [];
    this.nextId = 1;
    this.nextEvent = 1;
  }

  running() {
    return this.list.filter((a) => a.stage === 'prehabit');
  }

  get(id) {
    return this.list.find((a) => a.id === id);
  }

  express(text, day) {
    if (!wordsOf(text).size) return null;
    const found = bestMatch(text, this.list.map((a) => ({ id: a.id, stage: a.stage, texts: a.sets })), this.s['match.similarity']);
    let a = found ? this.get(found.id) : null;
    const created = !a;
    if (!a) {
      a = { id: this.nextId++, title: text, texts: [text], sets: [wordsOf(text)], stage: 'wish', said: [], since: null, queued: null, plan: null, rounds: [], events: [] };
      this.list.push(a);
    } else if (!a.texts.some((t) => sameWords(t, text))) {
      a.texts.push(text);
      a.sets.push(wordsOf(text));
    }
    if (a.stage === 'dropped') {
      a.stage = 'wish';
      a.since = day;
    }
    a.said.push({ day });
    let promoted = false;
    let queued = false;
    if (a.stage === 'wish' && !a.queued) {
      const days = saidDays(a.said, day, a.since, this.s['promote.window']).length;
      if (days >= this.s['promote.days']) {
        if (this.running().length >= this.s['queue.max']) {
          a.queued = day;
          queued = true;
        } else {
          this.start(a, a.plan ?? planFrom(this.s), day);
          promoted = true;
        }
      }
    }
    return { id: a.id, created, promoted, queued };
  }

  start(a, plan, day) {
    const n = (a.rounds.at(-1)?.n ?? 0) + 1;
    a.plan = plan;
    a.queued = null;
    a.stage = 'prehabit';
    a.rounds.push({ n, plan, start: day, end: roundEnd(day, plan), outcome: null, closedOn: null, stopped: null, why: null, tuning: roundSnapshot(this.s) });
  }

  startQueued(day) {
    const waiting = this.list.filter((a) => a.stage === 'wish' && a.queued).sort((x, y) => x.queued.localeCompare(y.queued) || x.id - y.id);
    for (const a of waiting) {
      if (this.running().length >= this.s['queue.max']) break;
      this.start(a, a.plan ?? planFrom(this.s), day);
    }
  }

  close(a, outcome, day, last) {
    const round = a.rounds.at(-1);
    round.outcome = outcome;
    round.closedOn = day;
    round.stopped = last < round.end ? last : null;
  }

  log(id, { outcome, day, minute, place, slept }) {
    const a = this.get(id);
    const round = a.rounds.at(-1);
    a.events.push({ id: this.nextEvent++, kind: 'attempt', round: round.n, outcome, day, at: atOf(day, minute), zone: 'UTC', place, conditions: { 'slept well': slept } });
  }

  analyze(id, today) {
    const a = this.get(id);
    const round = a.rounds.at(-1);
    return analyzeRound(round, a.events.filter((e) => e.round === round.n), today, a.title);
  }

  revise(id, plan, day) {
    const a = this.get(id);
    this.close(a, 'revised', day, addDays(day, -1));
    this.start(a, cleanPlan(plan, a.plan), day);
  }

  graduate(id, day) {
    const a = this.get(id);
    this.close(a, 'graduated', day, day);
    a.stage = 'habit';
    this.startQueued(day);
  }

  drop(id, day) {
    const a = this.get(id);
    if (a.stage === 'prehabit') this.close(a, 'dropped', day, day);
    a.stage = 'dropped';
    a.queued = null;
    this.startQueued(day);
  }
}

const pad = (n) => String(n).padStart(2, '0');
export const clockOf = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const atOf = (day, minute) => `${day}T${clockOf(minute)}:00.000Z`;

// What a revision passes on: the suggested plan, less its bar (kept from before).
const revision = (plan) => ({ schedule: plan.schedule, length: plan.length, time: plan.time, place: plan.place, conditions: plan.conditions });

// ---------- a year ----------

const START = '2026-01-01';

// One person's year, through `store` (a ModelStore, or the real store in the
// test). Returns what happened to each topic.
export function live(person, store, { days = 365, start = START } = {}) {
  const r = rng(person.seed * 7919 + 1);
  const owner = new Map(); // aspiration id -> the topic it was made for
  const track = new Map(person.topics.map((t) => [t.key, { topic: t, first: null, promoted: null, rounds: 0, cycle: 0, practised: 0, outcome: null, week: null }]));
  const misattributed = { said: 0, wrong: 0 };
  let runningDays = 0;
  let maxRunning = 0;
  const tracked = (id) => track.get(owner.get(id));

  for (let i = 0; i < days; i++) {
    const day = addDays(start, i);
    // Decisions: a round that has ended, and first-week drops of passing fancies.
    const running = store.running();
    for (const a of running) {
      const t = tracked(a.id);
      if (!t) {
        store.drop(a.id, day); // a one-off wish that got this far is not followed up
        continue;
      }
      if (t.promoted === null) t.promoted = day;
      const round = a.rounds.at(-1);
      const n = perWeek(round.plan.schedule);
      if (round.n === 1 && !t.topic.real && day <= addDays(round.start, 6) && r() < 0.05) {
        t.outcome = { kind: 'dropped', early: true, rate: trueRate(person, t.topic, t.practised, n, running.length) };
        t.cycle = 0;
        store.drop(a.id, day);
        continue;
      }
      if (day <= round.end) continue;
      t.rounds += 1;
      t.cycle += 1;
      const res = store.analyze(a.id, day);
      // How often it would really be done from now on, as a habit: no longer one
      // of several trials, so without their load.
      const rate = trueRate(person, t.topic, t.practised, n);
      t.last = { analysis: res, rate, bar: round.plan.bar.minRate };
      if (res.check.met) {
        t.outcome = { kind: 'graduated', day, rate, bar: round.plan.bar.minRate, practised: t.practised, rounds: t.rounds, analysis: res };
        store.graduate(a.id, day);
      } else if (t.cycle >= 3) {
        // Three rounds without making it: they give up, until it comes up again.
        t.outcome = { kind: 'dropped', rate, bar: round.plan.bar.minRate };
        t.cycle = 0;
        store.drop(a.id, day);
      } else {
        store.revise(a.id, revision(res.suggestion?.plan ?? round.plan), day);
      }
    }

    // Saying it: wishes and put-away ones come up; one-offs once.
    for (const t of track.values()) {
      const id = [...owner].find(([, k]) => k === t.topic.key)?.[0];
      const stage = id ? store.get(id)?.stage : null;
      if (stage === 'prehabit' || stage === 'habit') continue;
      const rate = stage === 'dropped' ? t.topic.rate * 0.2 : t.topic.rate;
      if (r() >= rate / 7) continue;
      const res = store.express(r.pick(t.topic.texts), day);
      if (t.first === null) t.first = day;
      if (!owner.has(res.id)) owner.set(res.id, t.topic.key);
      misattributed.said += 1;
      if (owner.get(res.id) !== t.topic.key) misattributed.wrong += 1;
      if (res.promoted && owner.get(res.id) === t.topic.key && t.promoted === null) t.promoted = day;
    }
    for (const o of person.oneOffs) if (o.day === i) store.express(o.text, day);

    // Attempts at what is running.
    const now = store.running();
    runningDays += now.length;
    maxRunning = Math.max(maxRunning, now.length);
    for (const a of now) {
      const t = tracked(a.id);
      if (!t) continue;
      const round = a.rounds.at(-1);
      if (day < round.start || day > round.end) continue;
      const plan = round.plan;
      let today = asks(plan, day);
      if (plan.schedule.kind === 'weekly') {
        const offset = Math.round((Date.parse(day) - Date.parse(round.start)) / 864e5) % 7;
        const doneThisWeek = t.week?.start === addDays(day, -offset) ? t.week.count : 0;
        today = r() < (plan.schedule.target - doneThisWeek) / (7 - offset);
        if (today) t.week = { start: addDays(day, -offset), count: doneThisWeek + 1 };
      }
      if (!today) continue;
      const at = attempt(person, t.topic, t.practised, perWeek(plan.schedule), now.length, r);
      if (at.done) t.practised += 1;
      if (r() < person.forget) continue;
      store.log(a.id, { outcome: at.done ? 'done' : 'missed', day, ...at });
    }
  }
  return { track: [...track.values()], misattributed, runningDays, maxRunning, days };
}

// After graduating: is the habit kept up 30 and 60 days on? Its rate then is the
// true rate times how automatic it has become, which grows with practice.
function kept(rate, practised, days, r) {
  const automatic = 1 - 0.45 * Math.exp(-(practised + days / 2) / 66);
  const p = clamp(rate * automatic - (days > 30 ? 0.05 : 0));
  let done = 0;
  for (let i = 0; i < 30; i++) if (r() < p) done += 1;
  return done / 30 >= 0.5;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

// Runs `people` people for a year with `settings` and sums up the outcomes.
export function simulate(settings = DEFAULTS, { people = 200, seed = 1, days = 365, model = {} } = {}) {
  load = model.load ?? LOAD;
  const out = { promoted: 0, real: 0, fancy: 0, fancyPromoted: 0, wait: [], runningDays: 0, personDays: 0, maxRunning: 0, graduated: 0, rounds: [], falseGrad: 0, missedGrad: 0, judged: 0, kept30: 0, kept60: 0, realKept60: 0, said: 0, wrong: 0, timeFound: 0, timePlanted: 0, timeWindows: 0, timeRight: 0, placeFound: 0, placePlanted: 0 };
  for (let k = 0; k < people; k++) {
    const person = makePerson(seed * 100003 + k);
    const year = live(person, new ModelStore(settings), { days });
    const r = rng(person.seed * 31 + 7);
    out.said += year.misattributed.said;
    out.wrong += year.misattributed.wrong;
    out.runningDays += year.runningDays;
    out.personDays += year.days;
    out.maxRunning = Math.max(out.maxRunning, year.maxRunning);
    for (const t of year.track) {
      if (t.topic.real) out.real += 1;
      else out.fancy += 1;
      if (t.promoted !== null) {
        out.promoted += 1;
        if (!t.topic.real) out.fancyPromoted += 1;
        if (t.first !== null) out.wait.push(daysBetween(t.first, t.promoted));
      }
      const o = t.outcome;
      if (o?.kind === 'graduated') {
        out.graduated += 1;
        out.rounds.push(o.rounds);
        if (o.rate < o.bar) out.falseGrad += 1;
        const k30 = kept(o.rate, o.practised, 30, r);
        const k60 = k30 && kept(o.rate, o.practised, 60, r);
        if (k30) out.kept30 += 1;
        if (k60) out.kept60 += 1;
        if (k60 && t.topic.real) out.realKept60 += 1;
      }
      // A topic that was tried: judged, and missed if it was able but didn't graduate.
      if (t.last) {
        out.judged += 1;
        if (o?.kind !== 'graduated' && t.last.rate >= t.last.bar) out.missedGrad += 1;
        const res = o?.analysis ?? t.last.analysis;
        for (const planted of person.times) {
          out.timePlanted += 1;
          if (res.times.windows.some((w) => w.count >= 3 && near(minutesOf(w.centre), [planted], 30))) out.timeFound += 1;
        }
        for (const w of res.times.windows.filter((x) => x.count >= 3)) {
          out.timeWindows += 1;
          if (near(minutesOf(w.centre), person.times, 30)) out.timeRight += 1;
        }
        if (person.place) {
          out.placePlanted += 1;
          if (res.places.top?.name === person.place && res.places.top.share >= 0.5) out.placeFound += 1;
        }
      }
    }
  }
  const per = (x) => x / people;
  const share = (x, of) => (of ? x / of : null);
  return {
    promoted: per(out.promoted),
    fancyPromoted: share(out.fancyPromoted, out.fancy),
    wait: median(out.wait),
    running: out.runningDays / out.personDays,
    maxRunning: out.maxRunning,
    graduated: per(out.graduated),
    rounds: mean(out.rounds),
    falseGrad: share(out.falseGrad, out.graduated),
    missedGrad: share(out.missedGrad, out.judged),
    kept30: share(out.kept30, out.graduated),
    kept60: share(out.kept60, out.graduated),
    success: share(out.realKept60, out.real),
    misattributed: share(out.wrong, out.said),
    timeRecall: share(out.timeFound, out.timePlanted),
    timePrecision: share(out.timeRight, out.timeWindows),
    placeRecall: share(out.placeFound, out.placePlanted),
  };
}

const minutesOf = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

// ---------- the sweep ----------

// Each setting across its range, the others at their defaults. The second-order
// anchor settings only act once an anchor is required, so they are swept with a
// time anchor on.
export const SWEEPS = [
  { key: 'promote.days', values: [1, 2, 3, 4, 5, 6] },
  { key: 'promote.window', values: [15, 30, 60, 90, 180] },
  { key: 'queue.max', values: [1, 2, 3, 5] },
  { key: 'queue.max', values: [1, 2, 3, 5], model: { load: 0 }, note: 'with no load from other trials' },
  { key: 'round.length', values: [7, 14, 21, 28, 42] },
  { key: 'round.perWeek', values: [3, 4, 5, 7] },
  { key: 'bar.minRate', values: [0.6, 0.7, 0.8, 0.9] },
  { key: 'bar.minAttempts', values: [3, 5, 10, 15, 20] },
  { key: 'bar.minAttempts', values: [3, 5, 10, 14], with: { 'count.unlogged': 'skipped' } },
  { key: 'count.unlogged', values: ['missed', 'skipped'], with: { 'bar.minRate': 0.85 } },
  { key: 'round.length', values: [14, 21, 28], with: { 'count.unlogged': 'skipped' } },
  { key: 'count.unlogged', values: ['missed', 'skipped'] },
  { key: 'match.similarity', values: [0.3, 0.4, 0.5, 0.6, 0.7, 0.8] },
  { key: 'bar.anchor', values: ['none', 'place', 'time', 'either'] },
  { key: 'bar.anchorShare', values: [0.5, 0.7, 0.9], with: { 'bar.anchor': 'time' } },
  { key: 'bar.windowMinutes', values: [15, 30, 60], with: { 'bar.anchor': 'time' } },
  { key: 'bar.maxWindows', values: [1, 2, 3, 6], with: { 'bar.anchor': 'time' } },
  { key: 'wish.fade', values: [0, 60, 180] },
];

export const METRICS = [
  ['promoted', 'promoted / person', (v) => v.toFixed(2)],
  ['fancyPromoted', 'fancies promoted', pctOf],
  ['wait', 'days to pre-habit (median)', (v) => String(v ?? '–')],
  ['running', 'pre-habits at once', (v) => v.toFixed(2)],
  ['graduated', 'graduated / person', (v) => v.toFixed(2)],
  ['rounds', 'rounds to graduate', (v) => (v === null ? '–' : v.toFixed(2))],
  ['falseGrad', 'false graduations', pctOf],
  ['missedGrad', 'missed graduations', pctOf],
  ['kept60', 'graduates kept at 60 days', pctOf],
  ['success', 'real wishes kept at 60 days', pctOf],
  ['misattributed', 'wordings misattributed', pctOf],
  ['timeRecall', 'planted times found', pctOf],
  ['timePrecision', 'time windows that are real', pctOf],
  ['placeRecall', 'planted places found', pctOf],
];
function pctOf(v) {
  return v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`;
}

// How far each outcome moves across a sweep: max − min (in points for shares).
export function spreadOf(rows) {
  const out = {};
  for (const [m] of METRICS) {
    const vals = rows.map((r) => r.metrics[m]).filter((v) => v !== null && v !== undefined);
    out[m] = vals.length ? Math.max(...vals) - Math.min(...vals) : 0;
  }
  return out;
}

export function sweep({ people = 200, seed = 1, only } = {}) {
  return SWEEPS.filter((s) => !only || only.includes(s.key)).map((s) => ({
    ...s,
    rows: s.values.map((value) => ({ value, metrics: simulate({ ...DEFAULTS, ...(s.with ?? {}), [s.key]: value }, { people, seed, model: s.model }) })),
  }));
}

export function report(sweeps, { people }) {
  const lines = [`Simulated: ${people} people × 365 days per setting value, seed 1. Shares are of the people's topics, graduations or judged topics as named.`, ''];
  const base = simulate(DEFAULTS, { people, seed: 1 });
  lines.push('### At the defaults', '', '| outcome | value |', '| --- | --- |');
  for (const [m, label, fmt] of METRICS) lines.push(`| ${label} | ${fmt(base[m])} |`);
  for (const s of sweeps) {
    const p = PARAMS.find((x) => x.key === s.key);
    const also = [...Object.entries(s.with ?? {}).map(([k, v]) => `${k} = ${v}`), ...(s.note ? [s.note] : [])];
    lines.push('', `### ${s.key}${also.length ? ` (${also.join('; ')})` : ''}`, '', `${p.what}`, '');
    lines.push(`| outcome | ${s.rows.map((r) => r.value).join(' | ')} | moves by |`, `| --- | ${s.rows.map(() => '---').join(' | ')} | --- |`);
    const spread = spreadOf(s.rows);
    for (const [m, label, fmt] of METRICS) {
      const by = ['promoted', 'running', 'graduated', 'rounds', 'wait'].includes(m) ? spread[m].toFixed(2) : `${Math.round(spread[m] * 100)} pts`;
      lines.push(`| ${label} | ${s.rows.map((r) => fmt(r.metrics[m])).join(' | ')} | ${by} |`);
    }
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const i = process.argv.indexOf('--people');
  const people = i > 0 ? Number(process.argv[i + 1]) : 200;
  const started = Date.now();
  console.log(report(sweep({ people }), { people }));
  console.error(`(${((Date.now() - started) / 1000).toFixed(1)} s)`);
}
