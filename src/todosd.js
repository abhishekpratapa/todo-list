#!/usr/bin/env node
// todosd, the Todos service on the Mac (docs/SYNC.md, section 19). It owns the
// list and everything that must run without a window:
//   - the HTTP server on 127.0.0.1 (the dashboard and API v1) and the local socket;
//   - remote access: its setting, Tailscale's state, the token;
//   - another Mac's list, while one is in use ("Use Another Mac's List");
//   - Start with Claude (the folder is asked for in the app);
//   - deciding when to remind: task reminders, the 9 AM summary, habit reminders,
//     pre-habit notices, Claude's updates; and applying tuning proposals once a day.
// The Todos app is a window and a menu bar item onto it. It talks to todosd over
// the socket (local-api.js) and shows the notices todosd decides on.
//
// launchd keeps it running (com.abhishekpratapa.todosd, see launchd.js). Run from
// the app's own binary in node mode, as the MCP server is:
//   ELECTRON_RUN_AS_NODE=1 Todos.app/Contents/MacOS/Todos …/src/todosd.js [--open-app Todos.app]
// or from source, in the foreground, with `node src/todosd.js`. Where there is no
// launchd agent, the app starts one itself and stops it when it quits.

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.js';
import { DATA_FILE, PORT, load, markReminded, watchStore } from './store.js';
import { listHabits, watchHabits } from './habits.js';
import { listAspirations, watchAspirations } from './aspirations.js';
import { applyProposals } from './feedback.js';
import { createRemote } from './remote.js';
import * as tailscale from './tailscale.js';
import { socketPath as defaultSocketPath } from './socket.js';
import { recordHere } from './claude-session.js';
import { recordOnHost } from './host.js';
import { createHandoff } from './handoff.js';
import { loadServiceSettings, SWITCHES } from './service-settings.js';
import { createAccess } from './access.js';
import { createHostList } from './host-list.js';
import { createNotices } from './notices.js';
import { createLocalApi } from './local-api.js';
import { glance } from './glance.js';
import { SYNC_DIR, USER_DATA } from './paths.js';
import { health } from './api-v1.js';
import { unread } from './history.js';
import { createSyncHub } from './sync-hub.js';
import { createDeviceSync } from './device-sync.js';

const CHECK_EVERY = 20_000;
const FIRST_CHECK = 3_000;
const OPEN_APP_EVERY = 60_000; // at most this often, however many notices come while the app is closed

// Why todosd did not start. `code` is 'running' when another todosd already
// serves this data folder or this socket: not a failure, and launchd is told so.
export class ServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------- one per data folder ----------

const PID_FILE = path.join(SYNC_DIR, 'todosd.pid');

function isTodosd(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return /todosd/.test(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }));
  } catch {
    return true; // alive, and we can't tell what it is: better not to run beside it
  }
}

// Takes the data folder for this process, or throws if another todosd has it.
function claimFolder() {
  fs.mkdirSync(SYNC_DIR, { recursive: true });
  try {
    const other = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (other && other !== process.pid && isTodosd(other)) {
      throw new ServiceError('running', `todosd is already running for ${path.dirname(DATA_FILE)} (pid ${other}).`);
    }
  } catch (e) {
    if (e instanceof ServiceError) throw e;
  }
  fs.writeFileSync(PID_FILE, `${process.pid}\n`);
  return () => {
    try {
      if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.rmSync(PID_FILE);
    } catch {
      // already gone
    }
  };
}

// Opens the app in the background, to show a notice while it isn't running.
export function appOpener(bundle) {
  if (!bundle) return null;
  let last = 0;
  return () => {
    if (Date.now() - last < OPEN_APP_EVERY) return;
    last = Date.now();
    execFile('/usr/bin/open', ['-g', '-a', bundle, '--args', '--background'], (err) => {
      if (err) console.error(`Could not open ${bundle}: ${err.message}`);
    });
  };
}

// Starts the service. Resolves to it: { url, port, socket, socketProblem, close(), … }.
//   userData   the settings folder shared with the app (settings, tokens, launchers)
//   port       the port to ask for; another is taken if it is in use
//   socketPath where the socket goes (null for none)
//   openApp    () => opens the app in the background, when a notice comes while it isn't connected
//   now        the clock, for the tests
//   reach      for the tests: { request, headers } the second Mac's sync reaches its hub with
export async function startService({ userData = USER_DATA, port = PORT, socketPath = defaultSocketPath(), openApp = null, now = Date.now, reach = {} } = {}) {
  const release = claimFolder();
  const { settings, save } = loadServiceSettings(userData);
  const timers = [];
  const stops = [];

  let local = null;
  let server = null;
  let notices = null;
  let access = null;
  const changed = () => local?.send('state', {});

  // The second Mac as a device of its own (device-sync.js): its sync with the hub.
  const deviceSync = createDeviceSync({
    userData,
    ...reach,
    onSync(status) {
      server?.synced(status);
      changed();
    },
  });

  const remote = createRemote({ tokenFile: path.join(userData, 'remote-access-token'), enabled: false, requireOwner: settings.remoteOwnerOnly });
  remote.deviceName = tailscale.deviceName;

  // The list in use: another Mac's (as last fetched), or this Mac's own.
  const hostList = createHostList({
    dir: userData,
    settings,
    save,
    remote,
    ownTodos: () => load().todos,
    onSwitch(conn) {
      remote.setEnabled(settings.remoteAccess && !conn);
      server?.setHost(conn);
      notices?.forget(); // Claude's updates: start again from what the new list holds
      warnedAboutToken = false;
      if (settings.remoteAccess && !conn) access?.refresh();
    },
    onChange(why) {
      if (why === 'list') listChanged();
      else hostStateChanged();
    },
  });
  hostList.start();
  remote.setEnabled(settings.remoteAccess && !hostList.conn);

  let warnedAboutToken = false;
  function hostStateChanged() {
    const conn = hostList.conn;
    if (conn?.state === 'unauthorized' && !warnedAboutToken) {
      warnedAboutToken = true;
      notices?.offer({ kind: 'host', title: `${conn.name} no longer accepts this Mac`, body: `Its access token has changed. Choose Todos → Reconnect to ${conn.name}… to enter the new one.`, open: { connect: settings.host?.url } });
    }
    if (conn?.state === 'ok') warnedAboutToken = false;
    changed();
  }

  function unreadNow() {
    try {
      return unread();
    } catch {
      return [];
    }
  }

  function current() {
    if (hostList.conn) {
      const { todos, habits, aspirations, fetched } = hostList.copy;
      return { host: true, fetched, todos, habits, aspirations };
    }
    const todos = load().todos;
    let habits;
    let aspirations;
    try {
      const { habits: list, zone } = listHabits();
      habits = { habits: list, zone };
    } catch {
      habits = { habits: [], zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    }
    try {
      aspirations = listAspirations().aspirations;
    } catch {
      aspirations = [];
    }
    return { host: false, fetched: true, todos, habits, aspirations };
  }

  // Start with Claude: run here, with the folder asked for in the app.
  const handoff = createHandoff({
    settings,
    saveSettings: save,
    workDir: () => path.join(userData, 'handoff'),
    record: (todo, change) => (hostList.conn ? recordOnHost(hostList.conn)(todo, change) : recordHere(todo, change)),
    pickFolder: (todo, startAt) => local.ask('folder', { task: todo.id, title: todo.title, startAt }),
  });

  let tunedOn = null;
  notices = createNotices({
    file: path.join(userData, 'notices.json'),
    settings,
    save,
    current,
    markReminded,
    now,
    // Once a day, applies the proposed setting changes when "Apply small changes
    // automatically" is on (feedback.js decides, and does nothing when it's off).
    // Answering a question does this too; this catches proposals from behaviour alone.
    tune(t0) {
      if (tunedOn === t0) return;
      tunedOn = t0;
      try {
        applyProposals('me');
      } catch {
        // aspirations unreadable right now; tomorrow's look will try again
      }
    },
  });

  // The hub's sync status, for the app's menu: its devices and when each last synced.
  const syncHub = createSyncHub({ devices: remote.devices, now });
  const syncStatus = () => {
    try {
      return deviceSync.isDevice() ? { ...deviceSync.status(), offer: deviceSync.offer() } : syncHub.status();
    } catch {
      return null;
    }
  };

  const service = {
    settings,
    save,
    remote,
    syncStatus,
    hostList,
    deviceSync,
    notices,
    changed,
    check: () => notices.check(),
    glance: () => {
      try {
        return glance(current(), now());
      } catch {
        return { attention: 0, tasks: [], habits: [], unreadable: true };
      }
    },
    appState: () => ({
      // The files an older Claude session left unreadable (src/history.js), which the menu names.
      unread: unreadNow(),
      pid: process.pid,
      version: health().appVersion,
      url: server.url,
      port: server.port,
      socket: server.socket,
      socketProblem: server.socketProblem?.message || null,
      dataFile: DATA_FILE,
      cookie: remote.appCookie(),
      settings: Object.fromEntries(SWITCHES.map((k) => [k, settings[k]])),
      remote: access.state(),
      host: hostList.state(),
      sync: syncStatus(),
    }),
  };
  local = createLocalApi(service);

  let onDefaultPort = true;
  access = createAccess({ remote, settings, save, port, onDefaultPort: () => onDefaultPort, onChange: changed });
  const options = { handoff, remote, socketPath, host: hostList.conn, local: local.route, deviceSync };
  try {
    server = await startServer({ port, ...options });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') {
      hostList.stop();
      local.close();
      release();
      throw e;
    }
    onDefaultPort = false; // `tailscale serve` points at the port asked for, so other devices can't reach this one
    server = await startServer({ port: 0, ...options });
  }
  if (server.socketProblem?.code === 'in_use') {
    server.close();
    hostList.stop();
    local.close();
    release();
    throw new ServiceError('running', server.socketProblem.message);
  }

  if (settings.remoteAccess && !hostList.conn) access.refresh(); // not awaited: Tailscale may be slow
  timers.push(setInterval(() => settings.remoteAccess && !hostList.conn && access.refresh(), 60_000));

  // A notice decided while no app is listening opens the app, in the background.
  stops.push(notices.onNotice((n) => {
    local.send('notice', n);
    if (!local.apps && openApp) openApp();
  }));

  // The list changed: the app redraws its menu, and Claude's updates are looked for.
  let lastUnread = '[]';
  function listChanged() {
    local.send('change', {});
    try {
      deviceSync.changed();
    } catch {
      // the history unreadable right now; the next change will try again
    }
    const now = JSON.stringify(unreadNow());
    if (now !== lastUnread) {
      lastUnread = now;
      changed();
    }
    try {
      notices.claudeUpdates(current().todos);
    } catch {
      // unreadable right now; the next change will catch up
    }
  }
  const own = (fn) => () => !hostList.conn && fn();
  stops.push(watchStore(own(listChanged)), watchHabits(own(listChanged)));
  // A promotion is announced as it happens.
  stops.push(watchAspirations(own(() => {
    listChanged();
    notices.check();
  })));
  listChanged(); // what Claude's updates are counted from

  timers.push(setTimeout(() => notices.check(), FIRST_CHECK));
  timers.push(setInterval(() => notices.check(), CHECK_EVERY));
  // Another Mac's list is fetched again now and then, in case a change went unannounced.
  timers.push(setInterval(() => hostList.conn && hostList.refresh(), 60_000));
  // A Mac that was using another Mac's list becomes a device of that Mac, keeping
  // its own log, once that Mac's Todos can sync (revision 10). Until then it goes
  // on using that list as before, and tries again each hour, and at each start.
  async function leaveHostMode() {
    const conn = hostList.conn;
    const token = hostList.token();
    if (!conn || !token || deviceSync.isDevice()) return false;
    try {
      await deviceSync.fromHost(settings.host.url, token);
    } catch (e) {
      if (process.env.TODOS_DEBUG) console.log(`todosd: still using ${conn.name}'s list: ${e.message}`);
      return false;
    }
    await hostList.disconnect();
    console.log(`todosd: this Mac is now a device of ${conn.name}, with its own copy of the list`);
    return true;
  }
  service.leaveHostMode = leaveHostMode;
  if (hostList.conn) leaveHostMode();
  timers.push(setInterval(() => hostList.conn && leaveHostMode(), 60 * 60_000));
  deviceSync.start();
  for (const t of timers) t.unref?.();

  let closed = false;
  return {
    url: server.url,
    port: server.port,
    socket: server.socket,
    socketProblem: server.socketProblem,
    onDefaultPort,
    service,
    local,
    close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearInterval(t);
      for (const stop of stops) stop();
      access.stop();
      deviceSync.stop();
      local.close();
      hostList.stop();
      server.close(); // also removes the socket's file
      release();
    },
  };
}

// ---------- run directly ----------

const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const args = process.argv.slice(2);
  const after = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  // --foreground is what it always does; the flag is accepted so the command reads the same on every device.
  const openApp = appOpener(after('--open-app') || process.env.TODOS_OPEN_APP || null);
  startService({ openApp }).then(
    (running) => {
      console.log(`todosd: started pid=${process.pid} port=${running.port} socket=${running.socket || 'none'} data=${DATA_FILE}`);
      if (running.socketProblem) console.error(`todosd: no local socket: ${running.socketProblem.message}`);
      if (!running.onDefaultPort) console.error(`todosd: port ${PORT} is in use, so this copy is on ${running.port} and other devices can’t reach it`);
      const stop = () => {
        running.close();
        process.exit(0);
      };
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
      // The app that started this copy watches it through this pipe: when the app is gone, so is this.
      if (process.env.TODOS_STOP_WITH_PARENT) process.stdin.on('end', stop).on('error', stop).resume();
    },
    (e) => {
      if (e instanceof ServiceError && e.code === 'running') {
        // Exit 0: launchd's KeepAlive (SuccessfulExit false) then leaves it be.
        console.log(`todosd: ${e.message}`);
        process.exit(0);
      }
      console.error(`todosd: could not start: ${e.stack || e.message}`);
      process.exit(1);
    },
  );
}
