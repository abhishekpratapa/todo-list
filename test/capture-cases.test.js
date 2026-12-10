// Quick capture and the date words, as of a fixed moment in a fixed zone: the
// cases in test/fixtures/capture-cases.json, which the Go service's port
// (cli/internal/fold) checks too. They were made by running this code; this
// checks that it still gives the same answers, so a change here can't leave
// the other implementations behind unnoticed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-capture-'));
process.env.TODO_DATA_FILE = path.join(tmp, 'todos.json');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const { parseQuickAdd } = await import('../src/quickadd.js');
const { parseDue, parseRemind, nextDue, withClock } = await import('../src/store.js');
const { inZone } = await import('../src/clock.js');

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'capture-cases.json');
const { cases } = JSON.parse(fs.readFileSync(FILE, 'utf8'));

const run = (fn) => {
  try {
    return { ok: fn() };
  } catch (e) {
    return { error: e.message };
  }
};

test('quick capture and the date words give the shared answers', () => {
  assert.ok(cases.length > 200);
  for (const c of cases) {
    const at = (fn) => inZone(c.zone, () => withClock(Date.parse(c.now), fn));
    let got;
    let what;
    if ('quickadd' in c) [what, got] = [`quickadd ${c.quickadd}`, at(() => parseQuickAdd(c.quickadd))];
    else if ('due' in c) [what, got] = [`due ${c.due}`, at(() => run(() => parseDue(c.due)))];
    else if ('remind' in c) [what, got] = [`remind ${c.remind}`, at(() => run(() => parseRemind(c.remind)))];
    else [what, got] = [`nextDue ${c.nextDue}`, at(() => run(() => nextDue(...c.nextDue)))];
    assert.deepEqual(got, c.expect, `${what}, at ${c.now} in ${c.zone}`);
  }
});
