// The launchd agent for todosd, and the one-time step that puts it in place of
// the old keepalive agent (src/launchd.js). launchctl is never run here: a stand-in
// records what would be run, against a home folder of the test's own.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tmp } from './support/helpers.js';

const launchd = await import('../src/launchd.js');

const BUNDLE = '/Applications/Todos.app';
let n = 0;
function home({ keepalive = false } = {}) {
  const dir = path.join(tmp, `home-${(n += 1)}`);
  fs.mkdirSync(path.join(dir, 'Library', 'LaunchAgents'), { recursive: true });
  if (keepalive) fs.writeFileSync(launchd.keepalivePath(dir), '<plist>the old one</plist>');
  return dir;
}
const recorder = (fail = () => false) => {
  const ran = [];
  const run = async (args) => {
    ran.push(args.join(' '));
    return fail(args) ? { ok: false, output: 'Bootstrap failed: 5: Input/output error' } : { ok: true, output: '' };
  };
  return { ran, run };
};

test('the agent runs todosd on the app\'s own binary in node mode, and restarts it only if it stops by accident', { skip: process.platform !== 'darwin' && 'plutil is macOS only' }, () => {
  const dir = home();
  const text = launchd.plist({ bundle: BUNDLE, home: dir });
  const file = path.join(dir, 'agent.plist');
  fs.writeFileSync(file, text);
  assert.match(execFileSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' }), /OK/);
  const agent = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
  assert.equal(agent.Label, 'com.abhishekpratapa.todosd');
  assert.deepEqual(agent.ProgramArguments, [
    `${BUNDLE}/Contents/MacOS/Todos`, `${BUNDLE}/Contents/Resources/app/src/todosd.js`, '--open-app', BUNDLE,
  ]);
  assert.deepEqual(agent.EnvironmentVariables, { ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(agent.RunAtLoad, true);
  assert.deepEqual(agent.KeepAlive, { SuccessfulExit: false }, 'a second todosd exits 0 and is left be');
  assert.equal(agent.StandardOutPath, path.join(dir, 'Library', 'Logs', 'Todos', 'todosd.log'));
});

test('installing: the agent is loaded and answers before the keepalive agent is taken out and its plist put aside', async () => {
  const dir = home({ keepalive: true });
  const { ran, run } = recorder();
  const order = [];
  const result = await launchd.install({ bundle: BUNDLE, home: dir, uid: 501, run: (args) => { order.push(args[0]); return run(args); }, healthy: async () => { order.push('health'); return true; } });
  assert.equal(result.ok, true);
  assert.deepEqual(ran, [
    `bootstrap gui/501 ${launchd.plistPath(dir)}`,
    'bootout gui/501/com.abhishekpratapa.todos-keepalive',
  ]);
  assert.deepEqual(order, ['bootstrap', 'health', 'bootout'], 'the old agent goes only once the new one answers');
  assert.equal(fs.existsSync(launchd.plistPath(dir)), true);
  assert.equal(fs.existsSync(launchd.keepalivePath(dir)), false);
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'LaunchAgents', 'disabled', 'com.abhishekpratapa.todos-keepalive.plist'), 'utf8'), '<plist>the old one</plist>', 'moved, not deleted');
  assert.equal(launchd.isInstalled(dir), true);
});

test('installing where there never was a keepalive agent leaves nothing else touched', async () => {
  const dir = home();
  const { ran, run } = recorder();
  const result = await launchd.install({ bundle: BUNDLE, home: dir, uid: 501, run, healthy: async () => true });
  assert.equal(result.ok, true);
  assert.deepEqual(ran, [`bootstrap gui/501 ${launchd.plistPath(dir)}`]);
  assert.equal(fs.existsSync(path.join(dir, 'Library', 'LaunchAgents', 'disabled')), false);
});

test('if todosd doesn\'t answer, the new agent is taken out again and the keepalive agent is left as it was', async () => {
  for (const [why, fail, healthy] of [['not answering', () => false, false], ['not loading', (args) => args[0] === 'bootstrap', true]]) {
    const dir = home({ keepalive: true });
    const { ran, run } = recorder(fail);
    const result = await launchd.install({ bundle: BUNDLE, home: dir, uid: 501, run, healthy: async () => healthy });
    assert.equal(result.ok, false, why);
    assert.ok(result.why, why);
    assert.equal(ran.at(-1), 'bootout gui/501/com.abhishekpratapa.todosd', why);
    assert.equal(launchd.isInstalled(dir), false, why);
    assert.equal(fs.readFileSync(launchd.keepalivePath(dir), 'utf8'), '<plist>the old one</plist>', why);
  }
});

test('uninstalling unloads the agent and removes its plist; kickstart names it', async () => {
  const dir = home();
  const { ran, run } = recorder();
  await launchd.install({ bundle: BUNDLE, home: dir, uid: 501, run, healthy: async () => true });
  await launchd.uninstall({ home: dir, uid: 501, run });
  assert.equal(ran.at(-1), 'bootout gui/501/com.abhishekpratapa.todosd');
  assert.equal(launchd.isInstalled(dir), false);
  await launchd.kickstart({ uid: 501, run });
  await launchd.kickstart({ uid: 501, run, restart: true });
  assert.deepEqual(ran.slice(-2), ['kickstart gui/501/com.abhishekpratapa.todosd', 'kickstart -k gui/501/com.abhishekpratapa.todosd']);
});
