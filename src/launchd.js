// The launchd agent that keeps todosd running on the Mac, and the one-time step
// that installs it in place of the old keepalive agent (docs/SYNC.md, section 19).
// The app runs install() once, after asking. Everything that touches launchd goes
// through `run`, so the tests can watch what would be done without doing it.
// Node built-ins only.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const LABEL = 'com.abhishekpratapa.todosd';
// What kept the app itself running before: reopened it every 30 s if it wasn't.
export const KEEPALIVE_LABEL = 'com.abhishekpratapa.todos-keepalive';

export const agentsDir = (home) => path.join(home, 'Library', 'LaunchAgents');
export const plistPath = (home) => path.join(agentsDir(home), `${LABEL}.plist`);
export const keepalivePath = (home) => path.join(agentsDir(home), `${KEEPALIVE_LABEL}.plist`);
export const logPath = (home) => path.join(home, 'Library', 'Logs', 'Todos', 'todosd.log');

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const string = (s) => `<string>${esc(s)}</string>`;

// The agent, for the app bundle at `bundle` (/Applications/Todos.app). todosd runs
// on the app's own binary in node mode, and opens the app in the background when
// there is a notice to show and the app isn't running.
//   KeepAlive.SuccessfulExit false: started again if it stops by accident, but not
//   when it exits on purpose (as it does, with 0, finding another todosd running).
export function plist({ bundle, home }) {
  const args = [path.join(bundle, 'Contents', 'MacOS', 'Todos'), path.join(bundle, 'Contents', 'Resources', 'app', 'src', 'todosd.js'), '--open-app', bundle];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(LABEL)}
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    ${string(a)}`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key>
    ${string('1')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  ${string('Interactive')}
  <key>StandardOutPath</key>
  ${string(logPath(home))}
  <key>StandardErrorPath</key>
  ${string(logPath(home))}
</dict>
</plist>
`;
}

// Runs launchctl. Resolves to { ok, output }.
export function launchctl(args) {
  return new Promise((resolve) => {
    execFile('/bin/launchctl', args, (err, stdout, stderr) => resolve({ ok: !err, output: `${stdout}${stderr}`.trim() }));
  });
}

export const isInstalled = (home) => fs.existsSync(plistPath(home));

// Asks launchd to start todosd now (or restart it, with `restart`), when it is installed.
export const kickstart = ({ uid, run = launchctl, restart = false }) => run(['kickstart', ...(restart ? ['-k'] : []), `gui/${uid}/${LABEL}`]);

// The one-time step, in this order (README, "Updating to the service"):
//   1. write the agent's plist, and load it;
//   2. wait for todosd to answer its health check on the socket; only then go on;
//   3. unload the keepalive agent, if there is one, and move its plist to
//      LaunchAgents/disabled/. Its log is left.
// If todosd doesn't answer, the new agent is unloaded and removed again, the
// keepalive agent is left as it was, and the app runs todosd itself.
// Resolves to { ok, steps, why }.
//   healthy()   resolves to whether todosd answers on the socket
export async function install({ bundle, home, uid, healthy, run = launchctl }) {
  const steps = [];
  const file = plistPath(home);
  fs.mkdirSync(agentsDir(home), { recursive: true });
  fs.mkdirSync(path.dirname(logPath(home)), { recursive: true });
  fs.writeFileSync(file, plist({ bundle, home }));
  steps.push(`wrote ${file}`);
  const loaded = await run(['bootstrap', `gui/${uid}`, file]);
  steps.push(`launchctl bootstrap gui/${uid} ${file}: ${loaded.ok ? 'ok' : loaded.output}`);

  if (!loaded.ok || !(await healthy())) {
    await run(['bootout', `gui/${uid}/${LABEL}`]);
    fs.rmSync(file, { force: true });
    steps.push('todosd did not answer: the agent was unloaded and removed again');
    return { ok: false, steps, why: loaded.ok ? 'todosd did not answer after it was started.' : `launchctl could not load it: ${loaded.output}` };
  }

  const old = keepalivePath(home);
  if (fs.existsSync(old)) {
    const out = await run(['bootout', `gui/${uid}/${KEEPALIVE_LABEL}`]);
    steps.push(`launchctl bootout gui/${uid}/${KEEPALIVE_LABEL}: ${out.ok ? 'ok' : out.output}`);
    const disabled = path.join(agentsDir(home), 'disabled');
    fs.mkdirSync(disabled, { recursive: true });
    fs.renameSync(old, path.join(disabled, path.basename(old)));
    steps.push(`moved ${old} to ${disabled}/`);
  }
  return { ok: true, steps };
}

// Takes it out again: unloaded, and the plist removed. The app then runs todosd
// itself while it is open, as before the agent.
export async function uninstall({ home, uid, run = launchctl }) {
  await run(['bootout', `gui/${uid}/${LABEL}`]);
  fs.rmSync(plistPath(home), { force: true });
}
