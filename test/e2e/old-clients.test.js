// End to end: clients from before sync, against the new hub (docs/SYNC.md,
// sections 10 and 16). The hub is todosd on port 7497, with folders of its own.
//   - `main`'s `todos` command, built from git, over the hub's socket: API v1 as it was;
//   - `main`'s MCP server, which writes todos.json and habits.json directly, as a
//     Claude session started before the update still does. What it writes is
//     noticed and taken in as events from "Claude session (older Todos)", with the
//     numbers it gave, and nothing the hub did meanwhile is lost.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, before } from 'node:test';
import { mac, until } from '../support/macs.js';
import { buildOldCli, cli, fromMain, skip } from './support.js';

let hub;
let oldCli;
let mcp;
const todos = (...args) => cli(oldCli, path.join(hub.dir, 'home'), hub.sock, args);

before(async () => {
  if (skip) return;
  oldCli = buildOldCli();
  hub = mac('hub-for-old', { port: 7497 });
  await hub.start();
  await hub.req('POST', '/api/v1/tasks', { title: 'Renew passport', priority: 'high' });
  await hub.req('POST', '/api/v1/habits', { name: 'Stretch', schedule: { kind: 'daily', slots: [{ name: '' }] } });
});
after(async () => {
  mcp?.kill();
  await hub?.stop();
});

// main's MCP server, on the hub's data folder, as a Claude session runs it.
function startOldMcp() {
  const app = fromMain('main-mcp', ['src', 'package.json']);
  const proc = spawn(process.execPath, [path.join(app, 'src', 'mcp.js')], {
    env: { ...process.env, TODO_DATA_FILE: path.join(hub.dataDir, 'todos.json'), TODOS_USER_DATA: hub.userData },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  let n = 0;
  proc.call = (method, params) => new Promise((resolve) => {
    n += 1;
    waiting.set(n, resolve);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  proc.tool = async (name, args) => {
    const r = await proc.call('tools/call', { name, arguments: args });
    const text = r.result.content.map((c) => c.text).join('\n');
    if (r.result.isError) throw new Error(text);
    return text;
  };
  return proc;
}

test('main\'s todos command works against the new hub as it did', { skip }, async () => {
  const added = await todos('add', 'Buy paint !high #home', '--json');
  assert.equal(added.status, 0, added.err + added.out);
  const id = added.json.task.id;
  assert.equal(id, 2);
  assert.equal(added.json.task.priority, 'high');
  assert.equal((await todos('comment', String(id), 'White, not green')).status, 0);
  assert.equal((await todos('edit', String(id), '--due', 'tomorrow')).status, 0);
  assert.equal((await todos('sub', 'add', String(id), 'Brushes')).status, 0);
  assert.equal((await todos('habit', 'done', 'stretch')).status, 0);
  assert.equal((await todos('done', '1')).status, 0);

  const ls = await todos('ls', '--status', 'all', '--json');
  assert.equal(ls.status, 0, ls.err);
  assert.deepEqual(ls.json.tasks.map((t) => [t.id, t.title, t.status]), [[2, 'Buy paint', 'todo'], [1, 'Renew passport', 'done']].sort((a, b) => (a[2] === 'done') - (b[2] === 'done')));
  const shown = (await hub.req('GET', `/api/v1/tasks/${id}`)).body.task;
  assert.ok(shown.due);
  assert.deepEqual(shown.subtasks.map((s) => s.title), ['Brushes']);
  assert.ok(shown.activity.some((a) => a.kind === 'comment' && a.text === 'White, not green'));
  assert.equal(shown.ref, undefined, 'the hub\'s answers are as they always were');
  assert.ok((await hub.req('GET', '/api/v1/habits')).body.habits[0].today.done);
  const status = await todos('status');
  assert.equal(status.status, 0, status.err + status.out);
});

test('main\'s MCP server writes the files directly; the hub takes it all in, with its numbers', { skip }, async () => {
  mcp = startOldMcp();
  const init = await mcp.call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1' }, capabilities: {} });
  assert.ok(init.result.serverInfo);

  const text = await mcp.tool('todo_add', { title: 'Written by an older session', priority: 'low' });
  const num = Number(text.match(/#(\d+)/)[1]);
  assert.equal(num, 3, 'the next number, as the old session sees the file');
  // The hub notices the file changed, and takes it in.
  const seen = await until(async () => {
    const r = await hub.req('GET', `/api/v1/tasks/${num}`);
    return r.status === 200 && r.body.task;
  });
  assert.equal(seen.title, 'Written by an older session');
  assert.equal(seen.priority, 'low');

  // The hub changes something meanwhile; the old session then edits and completes:
  // both are kept.
  const rev = seen.rev;
  assert.equal((await hub.req('PATCH', `/api/v1/tasks/${num}`, { notes: 'From the hub', rev })).status, 200);
  await mcp.tool('todo_update', { id: num, title: 'Written by an older session, renamed' });
  await mcp.tool('habit_log', { id: 1, day: 'yesterday' });
  await mcp.tool('todo_complete', { ids: [2] });
  const after = await until(async () => {
    const t = (await hub.req('GET', `/api/v1/tasks/${num}`)).body.task;
    return t.title.endsWith('renamed') && t;
  });
  assert.equal(after.notes, 'From the hub', 'the hub\'s change was not undone');
  assert.equal((await hub.req('GET', '/api/v1/tasks/2')).body.task.status, 'done');

  // Recorded as events of the device that stands for older sessions.
  const logs = fs.readdirSync(path.join(hub.dataDir, 'sync', 'logs'));
  const files = logs.find((f) => f.endsWith('-files.jsonl'));
  assert.ok(files, logs.join(', '));
  const lines = fs.readFileSync(path.join(hub.dataDir, 'sync', 'logs', files), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].p.name, 'Claude session (older Todos)');
  assert.ok(lines.some((e) => e.k === 'import.task' && e.p.task.id === num));
  assert.ok(lines.some((e) => e.k === 'task.set' && e.p.task === num));
  // Both habit check-ins count: the command's today and the session's yesterday.
  const events = await until(async () => {
    const list = (await hub.req('GET', '/api/v1/habits/1/history')).body.events?.filter((e) => e.kind === 'done') ?? [];
    return list.length >= 2 && list;
  });
  assert.ok(events, JSON.stringify((await hub.req('GET', '/api/v1/habits/1/history')).body));

  // And main's command still reads it all.
  const ls = await todos('ls', '--status', 'all', '--json');
  assert.ok(ls.json.tasks.some((t) => t.id === num && t.title.endsWith('renamed')));
});
