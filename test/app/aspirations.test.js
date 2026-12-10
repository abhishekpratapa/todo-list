// Aspirations, in the real app: a wish said for the third time becomes a
// pre-habit and the app says so, once; a wish on its own is never announced; and
// "Pre-habit Notifications on This Mac" turns the notices off. What is due is
// worked out in src/aspiration-notices.js (tested in aspiration-notices.test.js);
// here, that the app shows it and remembers it showed it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { ask, sandbox, skip, sleep, until } from './support.js';

let app;
after(() => app?.cleanup());

// todosd's settings: the switches, and what it has already offered the app to show.
const settings = () => JSON.parse(fs.readFileSync(path.join(app.userData, 'service.json'), 'utf8'));
const ago = (days) => new Date(Date.now() - days * 864e5).toISOString();
const say = (text) => ask(app.socketPath, 'POST', '/api/v1/aspirations', { text });

test('a wish is never announced; the day it becomes a pre-habit is, once', { skip }, async () => {
  app = sandbox();
  process.env.TODO_DATA_FILE = app.dataFile; // seeded before the app starts
  const aspirations = await import('../../src/aspirations.js');
  aspirations.express('type faster', 'me', { at: ago(2) });
  aspirations.express('type faster', 'me', { at: ago(1) });

  app.open(['-g'], ['--background']);
  await app.started();
  await sleep(3500); // the app's first look comes three seconds after it starts
  assert.equal(settings().aspirationNoticed?.length ?? 0, 0, 'a wish said twice: nothing to say');
  assert.notEqual(settings().prehabitNotifications, false, 'on to begin with');

  const said = await say('I want to type faster');
  assert.deepEqual([said.status, said.body.promoted], [200, true]);
  assert.ok(await until(() => settings().aspirationNoticed?.includes('aspiration-1-promoted-1'), 5000), 'announced as it happens');
  await sleep(1500);
  assert.equal(settings().aspirationNoticed.length, 1, 'and only once');
});

test('"Pre-habit Notifications on This Mac" turns the notices off', { skip }, async () => {
  await app.click('prehabit-notifications');
  assert.ok(await until(() => settings().prehabitNotifications === false, 5000));
  for (const days of [2, 1]) await ask(app.socketPath, 'POST', '/api/v1/aspirations', { text: 'stretch', at: ago(days) });
  assert.equal((await say('stretch')).body.promoted, true);
  await sleep(2000);
  assert.deepEqual(settings().aspirationNoticed, ['aspiration-1-promoted-1'], 'the second promotion went unannounced');
  assert.equal((await app.state()).window, 'none', 'and none of this opened a window');
});
