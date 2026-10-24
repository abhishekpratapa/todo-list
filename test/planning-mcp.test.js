// Dependencies, start dates, estimates, waiting and links through Claude: the new
// arguments of todo_add, todo_update and todo_list, and what todo_get, todo_today,
// todo_complete and todo_delete say about them, from a Claude session's own MCP
// process on the same data file. The rules are tested in query.test.js and
// planning.test.js; another Mac's list in client-mode.test.js.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, before } from 'node:test';
import { store, tmp } from './support/helpers.js';

const REPO = path.resolve(import.meta.dirname, '..');
const { addDays } = await import('../src/query.js');

// A Claude session's MCP server: its own process, on the same data file.
function claude() {
  const cwd = path.join(tmp, 'my-repo');
  fs.mkdirSync(cwd, { recursive: true });
  const child = spawn(process.execPath, [path.join(REPO, 'src', 'mcp.js')], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    request,
    // A tool's answer: { text, error }.
    async call(name, args = {}) {
      const { result } = await request('tools/call', { name, arguments: args });
      return { text: result.content[0].text, error: !!result.isError };
    },
    close: () => child.kill(),
  };
}

const day = (n) => addDays(store.today(), n);
const idIn = (text) => Number(text.match(/#(\d+)/)[1]);
const listed = (text) => [...text.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));

let mcp;
before(async () => {
  mcp = claude();
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0.0' } });
});
after(() => mcp.close());

// Adds a todo through Claude and returns its id.
async function add(args) {
  const res = await mcp.call('todo_add', args);
  assert.equal(res.error, false, res.text);
  return idIn(res.text);
}

test('Claude is told about the new fields, and every tool that takes them says so', async () => {
  const { result } = await mcp.request('tools/list', {});
  const tool = (name) => result.tools.find((t) => t.name === name);
  for (const name of ['todo_add', 'todo_update']) {
    for (const arg of ['depends_on', 'start_date', 'estimate', 'waiting_on', 'links']) assert.ok(tool(name).inputSchema.properties[arg], `${name} ${arg}`);
  }
  for (const arg of ['add_depends_on', 'remove_depends_on']) assert.ok(tool('todo_update').inputSchema.properties[arg], arg);
  for (const arg of ['ready', 'blocked_by_deps', 'waiting', 'has_start', 'start']) assert.ok(tool('todo_list').inputSchema.properties[arg], arg);
  assert.deepEqual(tool('todo_list').inputSchema.properties.ready.type, 'boolean');
  assert.deepEqual(tool('todo_add').inputSchema.properties.depends_on.type, ['array', 'null']);
  assert.match(tool('todo_today').description, /ready/);
  assert.match(tool('todo_get').description, /what it depends on and what depends on it/);
  const { result: hello } = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0.0' } });
  assert.match(hello.instructions, /waiting_on/);
  assert.match(hello.instructions, /depends_on/);
});

test('todo_add takes all five fields, and the line says what matters about them', async () => {
  const paint = await add({ title: 'Buy paint' });
  const fence = await add({
    title: 'Paint fence', depends_on: [paint], start_date: 'today', estimate: '1h30m', waiting_on: 'Dry weather', links: ['https://example.com/fence', '~/Notes/fence.md'], due: '+3d',
  });
  const t = store.getTodo(fence);
  assert.deepEqual([t.dependsOn, t.startDate, t.estimateMinutes, t.waitingOn, t.links], [[paint], day(0), 90, 'Dry weather', ['https://example.com/fence', '~/Notes/fence.md']]);
  const line = (await mcp.call('todo_list', { query: 'paint fence' })).text.split('\n').find((l) => l.startsWith(`#${fence} `));
  assert.equal(line, `#${fence} [To do] Paint fence — due ${day(3)} (in 3d) · starts ${day(0)} · est 1h30m · blocked by #${paint} · waiting on Dry weather (since today)`);
  const later = await add({ title: 'Varnish fence', start_date: 'tomorrow', estimate: 45 });
  assert.match((await mcp.call('todo_get', { id: later })).text, new RegExp(`^#${later} \\[To do\\] Varnish fence — starts ${day(1)} \\(in 1d\\) · est 45m`));
});

test('todo_get shows what a todo depends on, what depends on it, its links, and why it isn\'t ready', async () => {
  const wood = await add({ title: 'Buy wood' });
  const nails = await add({ title: 'Buy nails', status: 'done' });
  const shed = await add({ title: 'Build shed', depends_on: [wood, nails], links: ['https://example.com/plans'], waiting_on: 'Permit' });
  const paintShed = await add({ title: 'Paint shed', depends_on: [shed] });
  const text = (await mcp.call('todo_get', { id: shed })).text;
  assert.match(text, new RegExp(`\\nNot ready: waits on #${wood} "Buy wood"; waiting on Permit since today\\.\\n`));
  assert.match(text, new RegExp(`\\nDepends on \\(it is ready once each of these is done\\):\\n  #${wood} \\[To do\\] Buy wood\\n  #${nails} \\[Done\\] Buy nails\\n`));
  assert.match(text, new RegExp(`\\nDependents \\(these wait for it\\):\\n  #${paintShed} \\[To do\\] Paint shed\\n`));
  assert.match(text, /\nLinks:\n {2}https:\/\/example\.com\/plans\n/);
  assert.match((await mcp.call('todo_get', { id: wood })).text, new RegExp(`\\nReady to work on\\.\\n\\nDependents \\(these wait for it\\):\\n  #${shed} \\[To do\\] Build shed`));
  // A todo with none of it reads as it always did.
  const plain = await add({ title: 'Plain todo' });
  assert.doesNotMatch((await mcp.call('todo_get', { id: plain })).text, /ready|Depends|Dependents|Links/i);
});

test('todo_update adds and removes single dependencies, clears with null or [], and refuses a loop clearly', async () => {
  const a = await add({ title: 'Step A' });
  const b = await add({ title: 'Step B', depends_on: [a] });
  const c = await add({ title: 'Step C' });
  const added = await mcp.call('todo_update', { id: c, add_depends_on: [b] });
  assert.equal(added.error, false, added.text);
  assert.deepEqual(store.getTodo(c).dependsOn, [b]);
  assert.match(added.text, new RegExp(`blocked by #${b}`));

  const loop = await mcp.call('todo_update', { id: a, add_depends_on: [c] });
  assert.equal(loop.error, true);
  assert.equal(loop.text, `Error: Can't make #${a} depend on #${c}: #${c} already depends on #${a} (#${c} → #${b} → #${a}), so that would be a loop.`);
  assert.deepEqual(store.getTodo(a).dependsOn, []);
  const missing = await mcp.call('todo_update', { id: a, depends_on: [987654] });
  assert.deepEqual(missing, { text: 'Error: Can\'t depend on #987654: there is no todo #987654.', error: true });

  assert.equal((await mcp.call('todo_update', { id: c, remove_depends_on: [b] })).error, false);
  assert.deepEqual(store.getTodo(c).dependsOn, []);
  await mcp.call('todo_update', { id: c, depends_on: [a, b] });
  assert.deepEqual(store.getTodo(c).dependsOn, [a, b]);
  await mcp.call('todo_update', { id: c, depends_on: [] });
  assert.deepEqual(store.getTodo(c).dependsOn, []);

  // null clears each of the others.
  await mcp.call('todo_update', { id: c, start_date: 'tomorrow', estimate: '2h', waiting_on: 'Bob', links: ['https://example.com'] });
  const set = store.getTodo(c);
  assert.deepEqual([set.startDate, set.estimateMinutes, set.waitingOn, set.links], [day(1), 120, 'Bob', ['https://example.com']]);
  assert.equal((await mcp.call('todo_update', { id: c, start_date: null, estimate: null, waiting_on: null, links: null })).error, false);
  const cleared = store.getTodo(c);
  assert.deepEqual([cleared.startDate, cleared.estimateMinutes, cleared.waitingOn, cleared.waitingSince, cleared.links], [null, null, null, null, []]);

  assert.match((await mcp.call('todo_update', { id: c, estimate: '90' })).text, /^Error: Invalid estimate "90"/);
  assert.match((await mcp.call('todo_update', { id: c, start_date: day(9), due: day(8) })).text, /^Error: The start date .* is after the due date/);
});

test('todo_list filters by ready, blocked by dependencies, waiting and start date, and the summary counts them', async () => {
  const tag = 'filters';
  const first = await add({ title: 'Filter first', tags: [tag] });
  const second = await add({ title: 'Filter second', tags: [tag], depends_on: [first] });
  const waits = await add({ title: 'Filter waits', tags: [tag], waiting_on: 'Courier' });
  const later = await add({ title: 'Filter later', tags: [tag], start_date: '+2d' });
  const started = await add({ title: 'Filter started', tags: [tag], start_date: 'today' });
  const mine = async (args) => {
    const res = await mcp.call('todo_list', { tag, sort: 'id', ...args });
    assert.equal(res.error, false, res.text);
    return listed(res.text);
  };
  assert.deepEqual(await mine({ ready: true }), [first, started]);
  assert.deepEqual(await mine({ ready: false }), [second, waits, later]);
  assert.deepEqual(await mine({ blocked_by_deps: true }), [second]);
  assert.deepEqual(await mine({ blocked_by_deps: false }), [first, waits, later, started]);
  assert.deepEqual(await mine({ waiting: true }), [waits]);
  assert.deepEqual(await mine({ has_start: true }), [later, started]);
  assert.deepEqual(await mine({ has_start: false }), [first, second, waits]);
  assert.deepEqual(await mine({ start: `after:${day(0)}` }), [later]);
  assert.deepEqual(await mine({ start: 'today' }), [started]);
  assert.deepEqual(await mine({ start: `before:${day(3)}` }), [later, started]);
  assert.deepEqual(await mine({ sort: '-start' }), [later, started, first, second, waits]);
  assert.match((await mcp.call('todo_list', { start: 'overdue' })).text, /^Error: Invalid start "overdue"/);

  const s = store.summarize(store.load().todos);
  const summary = (await mcp.call('todo_list', { tag })).text.split('\n')[0];
  assert.ok(summary.includes(` · ${s.ready} ready · ${s.blocked_by_deps} blocked by dependencies · ${s.waiting} waiting · `), summary);
});

test('todo_today lists only what is ready, then what is waiting, longest first, and names what it left out', async () => {
  const blocker = await add({ title: 'Today: order parts', due: 'today' });
  const held = await add({ title: 'Today: fit parts', due: 'today', depends_on: [blocker] });
  const markedBlocked = await add({ title: 'Today: call plumber', due: day(-1), status: 'blocked' });
  const waitedLong = await add({ title: 'Today: refund', waiting_on: 'Airline refund' });
  const waitedShort = await add({ title: 'Today: reply', waiting_on: 'Raguram\'s reply', due: day(-2) });
  // When each started waiting, as if days ago.
  store.mutate((db) => {
    db.todos.find((t) => t.id === waitedLong).waitingSince = new Date(Date.now() - 9 * 864e5).toISOString();
    db.todos.find((t) => t.id === waitedShort).waitingSince = new Date(Date.now() - 2 * 864e5).toISOString();
  });
  const { text } = await mcp.call('todo_today');
  const [head, ...rest] = text.split('\n\n');
  const view = store.dueGroups(store.load().todos);
  assert.match(head, new RegExp(`^${view.overdue.length} overdue · ${view.today.length} due today · \\d+ waiting  \\(today is ${day(0)}\\)$`));
  const section = (label) => rest.find((s) => s.startsWith(label)) || '';
  assert.ok(listed(section('Due today:')).includes(blocker));
  for (const id of [held, markedBlocked, waitedShort]) assert.ok(!listed(section('Overdue:')).concat(listed(section('Due today:'))).includes(id), `#${id} isn't listed as ready`);
  const waiting = listed(section('Waiting on, longest first:'));
  assert.ok(waiting.indexOf(waitedLong) < waiting.indexOf(waitedShort), 'longest wait first');
  assert.match(section('Waiting on'), new RegExp(`#${waitedLong} \\[To do\\] Today: refund — waiting on Airline refund \\(9d\\)`));
  const note = section('Due now but not ready');
  assert.match(note, new RegExp(`#${held} Today: fit parts \\(waits on #${blocker}\\)`));
  assert.match(note, new RegExp(`#${markedBlocked} Today: call plumber \\(marked blocked\\)`));
  assert.doesNotMatch(note, new RegExp(`#${waitedShort} `), 'what is waiting is in its own section, not here');
  const since = store.localStamp(store.getTodo(waitedLong).waitingSince).slice(0, 10);
  assert.match((await mcp.call('todo_get', { id: waitedLong })).text, new RegExp(`\\nNot ready: waiting on Airline refund for 9d, since ${since}\\.\\n`));
});

test('completing a todo says which of the todos waiting for it are now ready, and which still aren\'t', async () => {
  const base = await add({ title: 'Pour concrete' });
  const frame = await add({ title: 'Build frame', depends_on: [base] });
  const roof = await add({ title: 'Order roof', depends_on: [base], start_date: '+5d' });
  const both = await add({ title: 'Inspect', depends_on: [base, frame] });
  const { text } = await mcp.call('todo_complete', { ids: [base] });
  assert.match(text, new RegExp(`^Completed #${base} \\[Done\\] Pour concrete\\nNow ready: #${frame} Build frame\\n#${roof} Order roof no longer waits on other todos, but isn't ready yet: starts ${day(5)}\\.$`));
  assert.doesNotMatch(text, new RegExp(`#${both} `));
  // Through todo_update too.
  assert.match((await mcp.call('todo_update', { id: frame, status: 'done' })).text, new RegExp(`\\nNow ready: #${both} Inspect$`));
  // Nothing waited for this one: nothing more is said.
  assert.equal((await mcp.call('todo_complete', { ids: [both] })).text, `Completed #${both} [Done] Inspect`);
});

test('deleting a todo through Claude says which todos no longer depend on it', async () => {
  const dup = await add({ title: 'Duplicate step' });
  const x = await add({ title: 'Needs it, X', depends_on: [dup] });
  const y = await add({ title: 'Needs it, Y', depends_on: [dup] });
  const { text } = await mcp.call('todo_delete', { id: dup });
  assert.equal(text, `Deleted #${dup} Duplicate step\n#${x}, #${y} no longer depend on it.`);
  assert.deepEqual([store.getTodo(x).dependsOn, store.getTodo(y).dependsOn], [[], []]);
  assert.equal(store.getTodo(x).activity.at(-1).by, 'Claude Code · my-repo', 'credited to the session that deleted it');
});
