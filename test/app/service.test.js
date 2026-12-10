// The app as a client of todosd, in the real app. Where todosd is already running
// (as launchd runs it), the app uses it and leaves it running when it quits. A
// notice todosd decides on is shown by the app and acknowledged. If todosd stops
// while the app is open, the app starts one of its own, which stops with it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after } from 'node:test';
import { ask, sandbox, skip, until } from './support.js';

let app;
let todosd;
after(async () => {
  todosd?.kill();
  await app?.cleanup();
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('with todosd already running, the app uses it, and leaves it running when it quits', { skip }, async () => {
  app = sandbox();
  todosd = await app.service();
  app.open(['-g'], ['--background']);
  assert.match(await app.started(), /service=running/);
  const state = await app.state();
  assert.deepEqual(state.service, { pid: todosd.pid, ours: false });
  assert.equal(state.socket, app.socketPath);

  // A reminder todosd decides on is shown by the app (here, only in the window: the
  // test's switches keep notifications off) and then acknowledged.
  const remindAt = new Date(Date.now() - 60_000).toISOString();
  const { task } = (await ask(app.socketPath, 'POST', '/api/v1/tasks', { title: 'Water the plants', remindAt })).body;
  assert.ok(await until(() => app.lines().includes('notice: reminder Water the plants'), 30_000), 'the app was given it');
  assert.ok((await ask(app.socketPath, 'GET', `/api/v1/tasks/${task.id}`)).body.task.remindedAt);
  assert.ok(await until(async () => (await ask(app.socketPath, 'GET', '/api/v1/local/notices')).body.notices.length === 0, 5000), 'and told todosd it had');

  assert.equal(await app.quit(), true);
  assert.equal(alive(todosd.pid), true, 'todosd goes on');
  assert.equal((await ask(app.socketPath, 'GET', '/health')).status, 200, 'and goes on answering the todos command');
});

test('if todosd stops while the app is open, the app starts one of its own, which stops with it', { skip }, async () => {
  app.open(['-g'], ['--background']);
  assert.match(await app.started(), /service=running/);
  todosd.kill('SIGTERM');
  const taken = await until(async () => {
    const s = await app.state();
    return s.service.ours && s.service.pid !== todosd.pid && s;
  }, 20_000);
  assert.ok(taken, 'the app started its own');
  assert.equal((await ask(app.socketPath, 'GET', '/api/v1/tasks')).status, 200, 'and the list is served again');
  const own = taken.service.pid;

  assert.equal(await app.quit(), true);
  assert.ok(await until(() => !alive(own), 5000), 'the app\'s own todosd stops with it');
  assert.equal(fs.existsSync(app.socketPath), false, 'and takes its socket with it');
});
