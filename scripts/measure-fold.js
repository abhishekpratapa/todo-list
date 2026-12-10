// How long the fold takes on a long history (docs/SYNC.md, section 8): from
// scratch, from a checkpoint near the end, and one more event on top.
//
//   node scripts/measure-fold.js [events]      (100000 by default)
//
// The history is made up: a year of a busy list, three devices in two zones,
// tasks made and changed and finished, habits checked in, wishes said. Nothing
// is read from or written to the data folder.

import os from 'node:os';
import path from 'node:path';

process.env.TODO_DATA_FILE = path.join(os.tmpdir(), 'todos-measure', 'todos.json'); // never read: the fold reads no file
const { Folder, canonical } = await import('../src/fold.js');
await import('../src/history.js'); // every kind

const N = Number(process.argv[2]) || 100_000;
const DEVICES = [['mac-hub1', 'America/Los_Angeles'], ['lap-two2', 'America/Los_Angeles'], ['iph-thr3', 'America/New_York']];
let seed = 7;
const rand = (n) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed % n;
};

function makeHistory(n) {
  const events = [];
  const seq = Object.fromEntries(DEVICES.map(([d]) => [d, 0]));
  let t = Date.parse('2025-12-01T16:00:00Z');
  let tasks = 0;
  const add = (k, p, d = DEVICES[rand(3)]) => {
    t += 1000 + rand(600_000);
    seq[d[0]] += 1;
    events.push({ v: 1, d: d[0], s: seq[d[0]], t, c: 0, at: new Date(t).toISOString(), z: d[1], k, p });
  };
  for (const d of DEVICES) add('device.name', { name: d[0], ...(d[0] === 'mac-hub1' ? { role: 'hub' } : {}) }, d);
  add('habit.create', { fields: { name: 'Floss', schedule: { kind: 'daily', slots: [{ id: 'm', name: 'Morning' }, { id: 'e', name: 'Evening' }] } } }, DEVICES[0]);
  while (events.length < n) {
    const roll = rand(100);
    if (roll < 25 || tasks < 10) {
      tasks += 1;
      add('task.create', { fields: { title: `Task ${tasks}`, ...(rand(10) === 0 ? { repeat: 'weekly', due: new Date(t).toISOString().slice(0, 10) } : {}) } }, DEVICES[0]);
    } else if (roll < 75) {
      const task = 1 + rand(tasks);
      const which = rand(4);
      const fields = which === 0 ? { status: 'done' } : which === 1 ? { notes: `note ${events.length}` } : which === 2 ? { priority: ['low', 'medium', 'high'][rand(3)] } : { title: `Task ${task}, renamed` };
      add('task.set', { task, fields });
    } else if (roll < 92) {
      const at = new Date(t).toISOString();
      add('habit.checkin', { habit: 1, at, zone: 'America/Los_Angeles', day: at.slice(0, 10), source: 'manual', slot: rand(2) ? 'm' : 'e' });
    } else {
      add('asp.express', { text: ['read more', 'run in the morning', 'type faster', 'learn piano'][rand(4)], at: new Date(t).toISOString(), zone: 'America/Los_Angeles' });
    }
  }
  return events;
}

const time = (fn) => {
  const t0 = performance.now();
  const out = fn();
  return [out, performance.now() - t0];
};

const [events, made] = time(() => makeHistory(N));
const bytes = events.reduce((a, e) => a + JSON.stringify(e).length + 1, 0);
console.log(`${events.length} events (${(bytes / 1e6).toFixed(1)} MB of logs), made in ${made.toFixed(0)} ms`);

const [parsed, parse] = time(() => events.map((e) => JSON.parse(JSON.stringify(e))));
console.log(`reading the logs (JSON.parse of every line): ${parse.toFixed(0)} ms`);

const [whole, scratch] = time(() => {
  const f = new Folder();
  f.load(parsed);
  return f;
});
const s = whole.state;
console.log(`folding from scratch: ${scratch.toFixed(0)} ms (${((scratch / events.length) * 1000).toFixed(1)} µs an event)`);
console.log(`  state: ${s.todos.todos.length} tasks, ${s.habits.events.length} habit events, ${s.aspirations.aspirations.length} aspirations; ${(canonical(s).length / 1e6).toFixed(1)} MB as canonical JSON`);

const pos = events.length - 2000;
const prefix = new Folder();
prefix.load(parsed.slice(0, pos));
const [cpText, write] = time(() => JSON.stringify({ pos, state: prefix.state }));
const [cp, readCp] = time(() => JSON.parse(cpText));
const [, fromCp] = time(() => {
  const f = new Folder();
  f.load(parsed, { ...cp, read: () => JSON.parse(cpText).state });
  return f;
});
console.log(`a checkpoint 2000 events from the end: ${(cpText.length / 1e6).toFixed(1)} MB, written as JSON in ${write.toFixed(0)} ms, read in ${readCp.toFixed(0)} ms, then the rest folded in ${fromCp.toFixed(0)} ms`);

const [, one] = time(() => whole.add([{ ...events.at(-1), s: events.at(-1).s + 1, t: events.at(-1).t + 1, k: 'task.set', p: { task: 1, fields: { notes: 'one more' } } }]));
console.log(`one more event, on top: ${one.toFixed(2)} ms`);
const late = { ...events[10], d: 'iph-thr3', s: 999_999, t: events[10].t + 1, k: 'task.set', p: { task: 1, fields: { notes: 'from long ago' } } };
const [, back] = time(() => whole.add([late]));
console.log(`one event from long ago (folding again from the snapshot before it): ${back.toFixed(0)} ms`);
