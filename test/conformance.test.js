// The conformance suite (spec/conformance/, docs/SYNC.md section 22), run by the
// reference implementation. Every case and every checked-in random scenario is
// folded in every way a device might come to hold its events: one at a time as
// listed, log by log in every order, from a checkpoint taken part way, and with
// every event delivered twice. All must reach the same state, which must match
// the case's expectations and its hash. Every event must fit kinds.json.
//
// CONFORMANCE_WRITE=1 writes each case's hash into it (after a change to the
// rules that is meant to change the answers; check the diff).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'todos-conformance-')));
process.env.TODO_DATA_FILE = path.join(tmp, 'data', 'todos.json'); // before anything loads
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC = path.join(REPO, 'spec', 'conformance');
const { Folder, canonical, compare, uidOf } = await import('../src/fold.js');
const projection = await import('../src/projection.js');
const G = await import('../spec/conformance/generate.js');
const { ask } = await import('../spec/conformance/reads.js');
const { checkEvent } = await import('./support/kinds.js');
const WRITE = process.env.CONFORMANCE_WRITE === '1';

// ---------- reading a case ----------

function casesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return casesIn(full);
    return e.name.endsWith('.json') ? [full] : [];
  }).sort();
}

// The logs with their defaults filled in: `s` counts from 1 in each log, `c` is
// 0, `at` is `t` as ISO time (or `t` is `at` in milliseconds), and `defaults`
// gives the rest.
function expand(c) {
  const out = {};
  for (const [d, list] of Object.entries(c.logs)) {
    out[d] = list.map((e, i) => {
      const ev = { v: 1, z: 'UTC', ...c.defaults, ...e, d, s: e.s ?? i + 1, c: e.c ?? 0 };
      if (ev.t === undefined) ev.t = Date.parse(ev.at);
      if (ev.at === undefined) ev.at = new Date(ev.t).toISOString();
      return ev;
    });
  }
  return out;
}

const hashOf = G.hashOf;
const all = (logs) => Object.values(logs).flat();

function scratch(events) {
  const f = new Folder();
  f.load(events);
  return f.state;
}

// ---------- every way of coming to hold the events ----------

function permutations(list) {
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

// Each yields [name, state].
function* deliveries(logs, r) {
  const events = all(logs);
  {
    const f = new Folder({ every: 3 });
    for (const ev of events) f.add([ev]);
    yield ['one at a time, as listed', f.state];
  }
  const ids = Object.keys(logs);
  for (const order of ids.length <= 4 ? permutations(ids) : [ids, [...ids].reverse()]) {
    const f = new Folder({ every: 4 });
    for (const id of order) f.add(logs[id]);
    yield [`log by log: ${order.join(', ')}`, f.state];
  }
  {
    const f = new Folder({ every: 2 });
    for (const ev of [...events].reverse()) {
      f.add([ev]);
      f.add([ev]);
    }
    f.add(events);
    yield ['every event twice, newest first', f.state];
  }
  // Each log split in two, the first halves folded, and a checkpoint of that
  // (as it would be written to disk) the start of folding the whole.
  {
    const firsts = Object.values(logs).flatMap((l) => l.slice(0, Math.ceil(l.length / 2)));
    const sorted = [...firsts].sort(compare);
    const prefix = new Folder();
    prefix.load(sorted);
    const fits = [...events].sort(compare).slice(0, sorted.length).every((e, i) => uidOf(e) === uidOf(sorted[i]));
    if (fits) {
      const f = new Folder();
      f.load(events, { pos: sorted.length, state: JSON.parse(JSON.stringify(prefix.state)) });
      yield ['from a checkpoint after the first half of each log', f.state];
    }
    // Or the first halves held, and the rest arriving.
    const g = new Folder({ every: 3 });
    g.add(firsts);
    g.add(events.filter((e) => !firsts.includes(e)));
    yield ['first halves, then the rest', g.state];
  }
  // Checkpoints at points through the total order.
  {
    const sorted = [...events].sort(compare);
    const points = sorted.length <= 30 ? sorted.map((_, i) => i + 1) : [1, 2, 3, 4, 5].map((i) => Math.floor((sorted.length * i) / 6));
    for (const pos of points) {
      const prefix = new Folder();
      prefix.load(sorted.slice(0, pos));
      const f = new Folder();
      f.load(events, { pos, state: JSON.parse(JSON.stringify(prefix.state)) });
      if (canonical(f.state) !== canonical(scratch(events))) {
        yield [`from a checkpoint at ${pos}`, f.state];
        break;
      }
    }
  }
  // Random delivery, with duplicates, in batches.
  if (r) {
    for (let round = 0; round < 3; round += 1) {
      const shuffled = [...events, ...events.filter(() => r.chance(0.3))];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = r.int(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const f = new Folder({ every: 1 + r.int(20) });
      for (let i = 0; i < shuffled.length;) {
        const n = 1 + r.int(8);
        f.add(shuffled.slice(i, i + n));
        i += n;
      }
      yield [`random delivery ${round + 1}`, f.state];
    }
  }
}

function sameEverywhere(logs, r) {
  const want = canonical(scratch(all(logs)));
  for (const [how, state] of deliveries(logs, r)) {
    if (canonical(state) !== want) {
      assert.fail(`Folding ${how} gives another state: ${projection.firstDifference(JSON.parse(want), JSON.parse(canonical(state)))}`);
    }
  }
}

// ---------- the schema ----------

function checkLogs(logs) {
  for (const [d, list] of Object.entries(logs)) {
    list.forEach((ev, i) => {
      assert.equal(ev.d, d, `${uidOf(ev)} is in the log of ${d}`);
      assert.equal(ev.s, i + 1, `${d}'s log has ${uidOf(ev)} at ${i + 1}`);
      checkEvent(ev);
    });
  }
}

// ---------- expectations ----------

// An object is matched on the fields it gives (an empty one expects an empty
// one); a list in order and in full.
function match(actual, expected, where) {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${where} is not a list`);
    assert.equal(actual.length, expected.length, `${where} has ${actual.length} entries, not ${expected.length}`);
    expected.forEach((x, i) => match(actual[i], x, `${where}[${i}]`));
  } else if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object', `${where} is ${JSON.stringify(actual)}, not an object`);
    if (!Object.keys(expected).length) assert.deepEqual(Object.keys(actual), [], `${where} is empty`);
    for (const [k, x] of Object.entries(expected)) match(actual[k], x, `${where}.${k}`);
  } else {
    assert.deepEqual(actual ?? null, expected, `${where}`);
  }
}

const at = (value, dotted) => dotted.split('.').reduce((v, k) => (v === undefined || v === null ? undefined : v[k]), value);

function checkExpect(state, expect = {}) {
  if (expect.tasks) match(state.todos.todos, expect.tasks, 'tasks');
  if (expect.habits) match(state.habits.habits, expect.habits, 'habits');
  if (expect.aspirations) match(state.aspirations.aspirations, expect.aspirations, 'aspirations');
  for (const { id, activity } of expect.activity ?? []) {
    const task = state.todos.todos.find((t) => t.id === id);
    assert.ok(task, `no task #${id}`);
    match(task.activity, activity, `#${id}'s activity`);
  }
  for (const [dotted, value] of Object.entries(expect.state ?? {})) match(at(state, dotted), value, dotted);
  for (const [uid, outcome] of Object.entries(expect.outcomes ?? {})) {
    assert.equal(state.meta.outcomes[uid]?.outcome ?? 'applied', outcome, `the outcome of ${uid}`);
  }
}

// What a reader is shown, as of the case's `now`, in its `zone`.
function checkQueries(state, c) {
  (c.queries ?? []).forEach(({ expect, ...query }, i) => {
    const answer = ask(state, query, { now: query.now ?? c.now, zone: query.zone ?? c.zone ?? 'UTC' });
    match(answer, expect, `query ${i + 1} (${query.read})`);
  });
}

function writeHash(file, hash) {
  const text = fs.readFileSync(file, 'utf8');
  const next = /\n {2}"hash": "[0-9a-f]*",\n/.test(text)
    ? text.replace(/\n {2}"hash": "[0-9a-f]*",\n/, `\n  "hash": "${hash}",\n`)
    : text.replace(/^\{\n/, `{\n  "hash": "${hash}",\n`);
  fs.writeFileSync(file, next);
}

// ---------- the cases ----------

for (const file of casesIn(path.join(SPEC, 'cases'))) {
  const name = path.relative(path.join(SPEC, 'cases'), file).replace(/\.json$/, '');
  test(`conformance: ${name}`, () => {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(c.about, 'a case says what it is about');
    const logs = expand(c);
    checkLogs(logs);
    if (c.files) checkMigration(c, logs);
    sameEverywhere(logs);
    const state = scratch(all(logs));
    checkExpect(state, c.expect);
    checkQueries(state, c);
    const hash = hashOf(state);
    if (WRITE && c.hash !== hash) writeHash(file, hash);
    else assert.equal(c.hash, hash, 'the hash of the canonical state (CONFORMANCE_WRITE=1 writes it)');
  });
}

// A migration case: the files, the hub's first events made from them, and the
// fold of those, which must write the files back.
function checkMigration(c, logs) {
  const parsed = {};
  for (const [file, db] of Object.entries(c.files)) {
    const name = path.basename(file, '.json');
    const read = projection.parse(name, JSON.stringify(db));
    assert.ok(!read.error, read.error);
    parsed[name] = { db: read.db, raw: db };
  }
  const made = projection.importEvents(parsed);
  const [hub] = Object.values(logs);
  assert.deepEqual(hub.slice(1).map((e) => ({ k: e.k, p: e.p })), made.map((d) => ({ k: d.k, p: d.p })), 'the events are the files, thing by thing');
  const state = scratch(all(logs));
  for (const name of Object.keys(parsed)) {
    const back = JSON.parse(projection.render(name, state));
    const diff = projection.firstDifference(projection.normalize(name, parsed[name].db), back);
    assert.equal(diff, null, `${name}.json written back from the fold is the file`);
  }
}

// ---------- the random scenarios ----------

test('conformance: the random scenarios checked in are the ones generate.js makes', () => {
  const files = fs.readdirSync(G.RANDOM_DIR).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, G.SEEDS.length);
  for (const seed of G.SEEDS) {
    const text = fs.readFileSync(G.fileOf(seed), 'utf8');
    assert.equal(G.format(G.record(seed)), text, `random/${path.basename(G.fileOf(seed))} is what seed ${seed} makes`);
  }
});

for (const seed of G.SEEDS) {
  test(`conformance: random scenario ${seed}`, () => {
    const rec = JSON.parse(fs.readFileSync(G.fileOf(seed), 'utf8'));
    checkLogs(rec.logs);
    assert.equal(hashOf(scratch(all(rec.logs))), rec.hash);
    sameEverywhere(rec.logs, G.random(seed * 7919));
  });
}

test('conformance: fresh random scenarios', () => {
  // Different seeds every run; a failure names its seed, to be added to SEEDS.
  const first = 1000 + Math.floor(Math.random() * 1e6);
  for (const seed of [first, first + 1, first + 2]) {
    try {
      const sc = G.scenario(seed);
      checkLogs(sc.logs);
      sameEverywhere(sc.logs, G.random(seed));
      assert.deepEqual(sc.state.meta.unnumbered, {}, 'everything made is numbered once everyone has synced');
    } catch (e) {
      e.message = `seed ${seed}: ${e.message}`;
      throw e;
    }
  }
});
