// todosd, the service on the Mac (src/todosd.js), run as its own process and
// driven the way the Todos app drives it: through electron/service.js, over the
// local socket. It starts when nothing answers, takes its settings from the app's
// once, steps aside for one already running, serves the app's routes on the
// socket only, counts the app's changes as the owner's own, offers reminders
// until the app has shown them, asks the app for a folder to Start with Claude
// in, and is started again when it stops. Port 7480 and folders of its own.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { send, socketDir, tmp } from './support/helpers.js';

const REPO = path.resolve(import.meta.dirname, '..');
const PORT = 7480;
const userData = path.join(tmp, 'user');
const sock = path.join(socketDir, 'todosd.sock');
const work = path.join(tmp, 'work');
const stub = path.join(tmp, 'claude-stub');
fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(stub, '#!/bin/sh\n', { mode: 0o755 });
// What the app kept before todosd: its window's settings and todosd's, in one file.
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ captureShortcut: null, showTray: true, reminderNotifications: false, dailySummary: false, claudeNotifications: false, handoffTarget: 'terminal' }));
Object.assign(process.env, {
  TODOS_USER_DATA: userData, TODO_PORT: String(PORT), TODOS_SOCKET: sock, TODOS_CLAUDE_BIN: stub, TODOS_HANDOFF_DRY_RUN: '1',
});

const { createService } = await import('../electron/service.js');
const lines = [];
const service = createService({ socketPath: sock, root: REPO, log: (l) => lines.push(l) });
const events = [];
let unfollow = null;
after(async () => {
  unfollow?.();
  await service.stop();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 10_000) {
  for (const start = Date.now(); Date.now() - start < ms; await sleep(50)) {
    const value = await check();
    if (value) return value;
  }
  return check();
}
const local = (method, p, body) => service.request(method, `/api/v1/local${p}`, body);

test('started when nothing answers, it takes its settings from the app\'s once, and a second one steps aside', async () => {
  assert.equal(await service.healthy(), false);
  assert.equal(await service.ensure(), 'child');
  assert.equal(service.ours, true);
  const { body: app } = await local('GET', '/app');
  service.setCookie(app.cookie);
  assert.equal(app.url, `http://127.0.0.1:${PORT}`);
  assert.equal(app.socket, sock);
  assert.deepEqual(app.settings, { reminderNotifications: false, habitNotifications: false, prehabitNotifications: true, dailySummary: false, claudeNotifications: false });
  assert.equal(app.host, null);
  assert.equal(app.remote.enabled, false);
  const kept = JSON.parse(fs.readFileSync(path.join(userData, 'service.json'), 'utf8'));
  assert.equal(kept.handoffTarget, 'terminal');
  assert.equal('captureShortcut' in kept, false, 'the window\'s settings stay the app\'s');
  assert.equal((await send(PORT, 'GET', '/health', { headers: { host: `127.0.0.1:${PORT}` } })).status, 200);

  // One per data folder, whatever port and socket it is given.
  const second = spawnSync(process.execPath, [path.join(REPO, 'src', 'todosd.js')], {
    env: { ...process.env, TODO_PORT: String(PORT + 1), TODOS_SOCKET: path.join(socketDir, 'other.sock') }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(second.status, 0, 'exits 0, so launchd leaves it be');
  assert.match(second.stdout, /already running/);
  assert.equal(await service.ensure(), 'running', 'and the first is still the one');
});

test('the app\'s routes are on the socket only', async () => {
  const onPort = await send(PORT, 'GET', '/api/v1/local/app', { headers: { host: `127.0.0.1:${PORT}` } });
  assert.equal(onPort.status, 404);
  assert.equal(JSON.stringify(onPort.body).includes('cookie'), false);
  assert.equal((await local('GET', '/nothing')).status, 404);
});

test('a change the app makes on the socket is the owner\'s own on this Mac; the command line\'s is labelled', async () => {
  const mine = (await service.request('POST', '/api/v1/tasks', { title: 'From the menu' })).body.task;
  assert.equal(mine.activity[0].via, undefined);
  const cli = (await send(sock, 'POST', '/api/v1/tasks', { headers: { host: 'todos' }, body: { title: 'From the command' } })).body.task;
  assert.equal(cli.activity[0].via, 'command line');
});

test('only the notification switches can be changed from the app', async () => {
  const { body } = await local('PATCH', '/settings', { habitNotifications: true, remoteAccess: true, host: { url: 'https://elsewhere' } });
  assert.equal(body.settings.habitNotifications, true);
  assert.equal(body.remote.enabled, false);
  assert.equal(body.host, null);
  const kept = JSON.parse(fs.readFileSync(path.join(userData, 'service.json'), 'utf8'));
  assert.deepEqual([kept.habitNotifications, kept.remoteAccess, kept.host], [true, false, null]);
});

test('Start with Claude asks the app for the folder, and says so when no app is there to ask', async () => {
  const { task } = (await service.request('POST', '/api/v1/tasks', { title: 'Hand me off' })).body;
  const pressed = () => send(PORT, 'POST', `/api/todos/${task.id}/handoff`, { headers: { host: `127.0.0.1:${PORT}` }, body: { target: 'terminal' } });
  const alone = await pressed();
  assert.equal(alone.status, 400);
  assert.match(alone.body.error, /Open the Todos app/);

  unfollow = service.follow((name, data) => {
    events.push({ name, data });
    if (name === 'ask') local('POST', `/asks/${data.id}`, { answer: work });
  });
  assert.ok(await until(() => events.some((e) => e.name === 'hello')));
  const started = await pressed();
  assert.equal(started.status, 200);
  assert.equal(started.body.started, true);
  const asked = events.find((e) => e.name === 'ask');
  assert.deepEqual([asked.data.kind, asked.data.task, asked.data.title], ['folder', task.id, 'Hand me off']);
  assert.ok(fs.existsSync(path.join(userData, 'handoff', `todo-${task.id}.command`)), 'the launcher is written where it always was');
  assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'service.json'), 'utf8')).lastFolder, work);
});

test('a reminder is marked delivered, offered to the app, and kept until the app has shown it, across a restart', async () => {
  const remindAt = new Date(Date.now() - 60_000).toISOString();
  const { task } = (await service.request('POST', '/api/v1/tasks', { title: 'Call the bank', remindAt })).body;
  await local('PATCH', '/settings', { reminderNotifications: true }); // turning a switch on looks at once
  const offered = await until(() => events.find((e) => e.name === 'notice' && e.data.page?.task === task.id));
  assert.ok(offered, 'offered over the events');
  assert.deepEqual([offered.data.kind, offered.data.title, offered.data.show], ['reminder', 'Call the bank', true]);
  assert.ok((await service.request('GET', `/api/v1/tasks/${task.id}`)).body.task.remindedAt, 'marked delivered first');
  assert.deepEqual((await local('GET', '/notices')).body.notices.map((n) => n.id), [offered.data.id]);

  // todosd stops before the app says it showed it; the app's line starts it again.
  const pid = (await local('GET', '/app')).body.pid;
  process.kill(pid, 'SIGTERM');
  const replayed = await until(() => events.filter((e) => e.name === 'notice' && e.data.id === offered.data.id).length === 2, 20_000);
  assert.ok(replayed, 'offered again once it was back');
  const back = (await local('GET', '/app')).body;
  assert.notEqual(back.pid, pid, 'a new todosd');
  assert.equal(service.ours, true, 'started by the app\'s line');
  assert.ok(lines.some((l) => /todosd stopped/.test(l)));

  assert.deepEqual((await local('POST', `/notices/${offered.data.id}/shown`)).body, { shown: true });
  assert.deepEqual((await local('GET', '/notices')).body.notices, []);
});

test('a file an older session left unreadable is named to the app, until it is put right', async () => {
  const file = path.join(path.dirname(process.env.TODO_DATA_FILE), 'habits.json');
  assert.equal((await service.request('POST', '/api/v1/habits', { name: 'Stretch', schedule: { kind: 'daily', slots: [{ name: '' }] } })).status, 201);
  const good = fs.readFileSync(file, 'utf8');
  const before = events.filter((e) => e.name === 'state').length;
  fs.writeFileSync(file, '{ not json');
  assert.ok(await until(() => events.filter((e) => e.name === 'state').length > before), 'the app is told');
  const [named] = (await local('GET', '/app')).body.unread;
  assert.equal(named.file, file);
  assert.match(named.kept, /sync\/unread\//);
  fs.writeFileSync(file, good);
  assert.ok(await until(async () => (await local('GET', '/app')).body.unread.length === 0));
});

test('stopped, it takes its socket and its claim on the data folder with it', async () => {
  unfollow();
  unfollow = null;
  await service.stop();
  assert.equal(fs.existsSync(sock), false);
  assert.equal(fs.existsSync(path.join(path.dirname(process.env.TODO_DATA_FILE), 'sync', 'todosd.pid')), false);
  assert.equal(await service.healthy(), false);
});
