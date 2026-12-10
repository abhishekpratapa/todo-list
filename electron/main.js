// The Todos app: a window and a menu bar item onto todosd, the service that owns
// the list (src/todosd.js, docs/SYNC.md section 19). It shows the dashboard from
// todosd's server in a native window, keeps the Dock badge and the menu bar item
// up to date, shows the notifications todosd decides on, and provides quick
// capture: a global shortcut that opens a small floating panel for adding a task
// from any app. It talks to todosd over the local socket (electron/service.js).
//
// The app no longer has to be running for anything but what is on screen: launchd
// keeps todosd running, and todosd opens the app in the background when there is
// a notice to show. Where the launchd agent isn't installed, the app starts todosd
// itself, and it stops when the app quits.
//
// The bundled MCP server (src/mcp.js) is launched separately by Claude, using
// this app's binary in node mode (ELECTRON_RUN_AS_NODE=1). So is todosd.

import {
  app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, powerMonitor, screen, session, shell,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { COOKIE } from '../src/auth.js';
import { ago } from '../src/sync-status.js';
import { socketPath } from '../src/socket.js';
import * as launchd from '../src/launchd.js';
import { showPairing } from './pairing.js';
import { bundledCli, cliLink, install as linkCli, linkState, onShellPath, uninstall as unlinkCli } from './cli-install.js';
import { connectWindowState, showConnect } from './connect.js';
import { createService } from './service.js';

// TODOS_USER_DATA keeps a second copy (one run from source, or by the tests) apart
// from the installed app: its own settings, and its own "already running" lock,
// which lives in this folder. It has to be set before the lock is asked for.
if (process.env.TODOS_USER_DATA) app.setPath('userData', process.env.TODOS_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

const ROOT = path.resolve(import.meta.dirname, '..');
const HOME = app.getPath('home');

// `open -g -a Todos --args --background` starts the app with everything running
// (menu bar item, notifications) but opens no window and leaves whatever app was
// in front where it is. The command-line client does this when it needs the app
// and finds it not running, and todosd does when it has a notice to show.
const startedInBackground = process.argv.includes('--background');
const debug = (line) => process.env.TODOS_DEBUG && console.log(line);

let win = null;
let captureWin = null;
let tray = null;
let trayMenu = null; // what the menu bar item shows, kept so the tests can choose from it
let dashboardUrl = null;
let quitting = false;

// ---------- the service ----------

// The launchd agent is only for the installed app: a copy run from source or by the
// tests starts todosd itself, and never touches launchd.
const useAgent = app.isPackaged && !process.env.TODOS_USER_DATA;
const uid = process.getuid();
const service = createService({
  socketPath: socketPath(),
  root: ROOT,
  agent: useAgent ? { installed: () => launchd.isInstalled(HOME), kickstart: () => launchd.kickstart({ uid }) } : null,
  log: debug,
});

// What todosd last said about itself (GET /api/v1/local/app): its address, the
// app's cookie, the notification switches, remote access, another Mac's list.
let svc = {
  url: null, port: null, socket: null, socketProblem: null, dataFile: null, cookie: null, version: null,
  settings: {}, remote: { enabled: false, ownerOnly: true, status: 'Off', generation: 0 }, host: null,
};
const generationWatchers = new Set(); // the pairing window, which closes when the token or the setting changes

// Asks todosd. Resolves to { status, body }; a request it can't answer is logged
// and resolves to null, so a menu click never throws.
async function ask(method, pathname, body) {
  try {
    return await service.request(method, pathname, body);
  } catch (e) {
    console.error(`todosd: ${method} ${pathname}: ${e.message}`);
    return null;
  }
}

// Reads todosd's state again, and follows it: a new address or cookie (todosd
// restarted) reloads the windows, and the menus are built again.
async function refreshState() {
  const answer = await ask('GET', '/api/v1/local/app');
  if (answer?.status !== 200) return false;
  const before = svc;
  svc = answer.body;
  service.setCookie(svc.cookie);
  if (svc.url !== dashboardUrl) {
    const moved = dashboardUrl !== null;
    dashboardUrl = svc.url;
    await giveWindowsTheirCookie();
    if (moved) reloadWindows();
  } else if (before.pid !== svc.pid) {
    await giveWindowsTheirCookie(); // a new todosd signs with a new key
    reloadWindows();
  }
  if (before.remote.generation !== svc.remote.generation) for (const fn of generationWatchers) fn();
  buildMenu();
  return true;
}

function reloadWindows() {
  if (win && !win.isDestroyed()) win.loadURL(dashboardUrl);
  if (captureWin && !captureWin.isDestroyed()) captureWin.loadURL(`${dashboardUrl}/capture.html`);
}

// The app's own windows get the session cookie todosd signed for the app, so they
// keep working, with no sign-in, once everything else needs one.
function giveWindowsTheirCookie() {
  if (!dashboardUrl || !svc.cookie) return Promise.resolve();
  return session.defaultSession.cookies
    .set({ url: dashboardUrl, name: COOKIE, value: svc.cookie, httpOnly: true, sameSite: 'strict' })
    .catch((e) => console.error(`Could not set the window session cookie: ${e.message}`));
}

// What todosd tells the app as it happens.
function onServiceEvent(name, data) {
  // The menu bar item says whose list this is and whether it can be reached, so it is drawn again too.
  if (name === 'hello' || name === 'state') refreshState().then(refreshIndicators);
  else if (name === 'change') refreshIndicators();
  else if (name === 'notice') showNotice(data);
  else if (name === 'ask') answerAsk(data);
}

// Why the `todos` command can't reach this Mac's todosd, or null if it can.
function socketTrouble() {
  if (!svc.url || svc.socket) return null;
  return svc.socketProblem || 'No place for the socket has a short enough path. Set TODOS_SOCKET to one.';
}

// ---------- window ----------

const boundsFile = () => path.join(app.getPath('userData'), 'window-state.json');

function savedBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'));
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
    return visible ? b : { width: b.width, height: b.height };
  } catch {
    return {};
  }
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
  try {
    fs.writeFileSync(boundsFile(), JSON.stringify(win.getNormalBounds()));
  } catch {
    // non-fatal
  }
}

function isSafeExternal(url) {
  return /^(https?|mailto):/i.test(url);
}

function createWindow() {
  const b = savedBounds();
  win = new BrowserWindow({
    width: b.width || 1280,
    height: b.height || 840,
    x: b.x,
    y: b.y,
    minWidth: 420,
    minHeight: 480,
    title: 'Todos',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131312' : '#f5f5f2',
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once('ready-to-show', () => {
    win.show();
    debug('window: shown');
  });
  win.on('page-title-updated', (e) => e.preventDefault());
  win.on('close', saveBounds);
  win.on('closed', () => {
    win = null;
  });

  // Links open in the default browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(dashboardUrl)) return;
    e.preventDefault();
    if (isSafeExternal(url)) shell.openExternal(url);
  });

  win.loadURL(dashboardUrl);
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Runs a snippet in the dashboard page (used by menu shortcuts).
function runInPage(js) {
  showWindow();
  const wc = win.webContents;
  if (wc.isLoading()) wc.once('did-finish-load', () => wc.executeJavaScript(js));
  else wc.executeJavaScript(js);
}

// ---------- settings ----------

// The app's own settings. The notification switches, remote access, another Mac's
// list and Start with Claude's folders are todosd's, in service.json beside this
// file; todosd took them from here once, the first time it started.
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const settings = {
  captureShortcut: 'Control+Alt+T',
  showTray: true,
  serviceOffered: false, // the offer to keep todosd running with launchd has been made
};

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    for (const key of Object.keys(settings)) if (key in saved) settings[key] = saved[key];
  } catch {
    // first run: keep defaults
  }
}

// Writes the app's settings, keeping whatever else the file holds (what 1.10 kept
// there, which an older copy of the app would still read).
function saveSettings() {
  try {
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    } catch {
      // nothing yet
    }
    fs.writeFileSync(settingsFile(), JSON.stringify({ ...saved, ...settings }, null, 2));
  } catch {
    // non-fatal
  }
}

// A notification switch, kept by todosd.
async function setSwitch(key, on) {
  const answer = await ask('PATCH', '/api/v1/local/settings', { [key]: on });
  if (answer?.status === 200) {
    svc = answer.body;
    buildMenu();
  }
}

// ---------- dialogs ----------

// With TODOS_DEBUG_DIALOGS set (the app's own tests do), a dialog is written to
// the log and answered with its default button instead of being shown.
function box(options) {
  if (process.env.TODOS_DEBUG_DIALOGS) {
    console.log(`dialog: ${JSON.stringify({ message: options.message, detail: options.detail, buttons: options.buttons })}`);
    return Promise.resolve({ response: options.defaultId ?? 0 });
  }
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}
const tell = (message, detail) => box({ type: 'info', buttons: ['OK'], message, detail });
const clip = (text, max = 52) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const tildify = (p) => (p && (p === HOME || p.startsWith(HOME + path.sep)) ? `~${p.slice(HOME.length)}` : p);

// ---------- Start with Claude ----------

// todosd starts the session; the folder is asked for here, where there is a window.
async function answerAsk({ id, kind, title, startAt }) {
  let answer = null;
  if (kind === 'folder') {
    showWindow();
    const picked = await dialog.showOpenDialog(win, {
      title: 'Start with Claude',
      message: `Choose the folder Claude should work in for “${clip(title || '', 60)}”`,
      buttonLabel: 'Start Here',
      defaultPath: startAt || HOME,
      properties: ['openDirectory', 'createDirectory'],
    });
    answer = picked.canceled ? null : picked.filePaths[0] || null;
  }
  await ask('POST', `/api/v1/local/asks/${id}`, { answer });
}

// ---------- remote access ----------

async function setRemoteAccess(on) {
  const answer = await ask('PATCH', '/api/v1/local/remote', { enabled: on });
  if (answer?.status !== 200) return;
  svc = answer.body;
  buildMenu();
  if (on && svc.remote.running && !svc.remote.mapped) setUpServe();
}

// The "Set Up Tailscale Serve" button: shows the one command, and has todosd run it only on confirmation.
async function setUpServe() {
  const plan = (await ask('GET', '/api/v1/local/remote/serve'))?.body;
  if (!plan) return;
  if (plan.problem === 'not_installed') return tell('Tailscale isn’t installed', 'Install Tailscale on this Mac and sign in, then choose Set Up Tailscale Serve again.');
  if (plan.problem === 'not_running') return tell('Tailscale isn’t running', 'Open Tailscale on this Mac and connect, then choose Set Up Tailscale Serve again.');
  if (plan.already) return tell('Tailscale Serve is already set up', `Your other devices can open ${plan.address}`);
  if (plan.problem === 'no_port') return tell('No free port', 'Tailscale Serve is already using ports 443, 8443 and 10000 for other things. Free one up and try again.');

  const { response } = await box({
    type: 'question',
    buttons: ['Set Up', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'Set up Tailscale Serve?',
    detail: `Todos will run this command once:\n\n${plan.command}\n\nIt makes Todos on this Mac available at ${plan.address}, to devices on your tailnet only. Tailscale keeps this setting until you remove it.`,
  });
  if (response !== 0) return;

  const result = (await ask('POST', '/api/v1/local/remote/serve'))?.body;
  await refreshState();
  if (!result?.ok) return tell('Tailscale Serve could not be set up', result?.error || 'The tailscale command failed.');
  const done = await box({
    type: 'info',
    buttons: ['Copy Address', 'OK'],
    defaultId: 0,
    message: 'Tailscale Serve is set up',
    detail: `On another device, open ${plan.address} and enter your access token (Todos → Remote Access → Copy Access Token).`
      + (result.reachable === false ? '\n\nThe address isn’t answering yet. The first time, Tailscale can take up to a minute to get its certificate. The Remote Access menu will say “On at …” when it’s ready.' : ''),
  });
  if (done.response === 0) clipboard.writeText(plan.address);
}

async function removeServe() {
  const { response } = await box({
    type: 'question',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Remove the Tailscale Serve mapping?',
    detail: 'Your other devices will no longer reach Todos on this Mac. Other Tailscale Serve mappings are left alone.',
  });
  if (response !== 0) return;
  const result = (await ask('DELETE', '/api/v1/local/remote/serve'))?.body;
  await refreshState();
  if (!result?.ok) tell('The mapping could not be removed', result?.error || 'The tailscale command failed.');
}

const accessToken = async () => (await ask('GET', '/api/v1/local/remote/token'))?.body?.token ?? null;

async function copyToken() {
  const token = await accessToken();
  if (token) clipboard.writeText(token);
}

async function showToken() {
  const token = await accessToken();
  if (!token) return;
  const { response } = await box({
    type: 'info',
    buttons: ['Copy', 'Done'],
    defaultId: 1,
    message: 'Access token',
    detail: `${token}\n\nEnter it once on each device, or send it as a bearer token from scripts. Anyone on your tailnet with this token can read and change your todos.`,
  });
  if (response === 0) clipboard.writeText(token);
}

async function rotateToken() {
  const { response } = await box({
    type: 'warning',
    buttons: ['Rotate', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Create a new access token?',
    detail: 'Every other device and script is signed out and needs the new token. This Mac’s own Todos window is not affected.',
  });
  if (response !== 0) return;
  await ask('POST', '/api/v1/local/remote/token');
  await refreshState();
  tell('New access token created', 'Use Todos → Remote Access → Copy Access Token to get it.');
}

async function pairIphone() {
  const token = await accessToken();
  if (!token || !svc.remote.url) return;
  showPairing({
    url: svc.remote.url,
    token,
    dark: nativeTheme.shouldUseDarkColors,
    parent: win,
    onChange(fn) {
      generationWatchers.add(fn);
      return () => generationWatchers.delete(fn);
    },
  });
}

// ---------- devices that sync (docs/SYNC.md, section 12) ----------

// "Add a Device…": a token for one device of its own, shown once. The device is
// named by what it calls itself when it first syncs.
async function addDevice() {
  const answer = await ask('POST', '/api/v1/local/devices', {});
  if (answer?.status !== 201) return tell('No token was made', answer?.body?.error?.message || 'Todos couldn’t make a token for the device.');
  await refreshState();
  const { response } = await box({
    type: 'info',
    buttons: ['Copy Token', 'Show Code for iPhone', 'Done'],
    defaultId: 0,
    cancelId: 2,
    message: 'A token for one device',
    detail: `${answer.body.token}\n\nOn the laptop, run: todos sync setup ${svc.remote.url || '<this Mac’s address>'}\nand paste the token when it asks. For an iPhone, show its code and scan it in Todos on the iPhone. It is shown only this once, and syncs one device: make one for each.`,
  });
  if (response === 0) clipboard.writeText(answer.body.token);
  // The same "Pair iPhone" window, with the device token in place of the shared one (a v=2 code).
  if (response === 1 && svc.remote.url) {
    showPairing({
      url: svc.remote.url,
      token: answer.body.token,
      dark: nativeTheme.shouldUseDarkColors,
      parent: win,
      onChange(fn) {
        generationWatchers.add(fn);
        return () => generationWatchers.delete(fn);
      },
    });
  }
}

async function revokeDevice(d) {
  const { response } = await box({
    type: 'warning',
    buttons: ['Revoke', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `Revoke ${d.name || 'this device'}’s token?`,
    detail: 'It can no longer sync with or reach this Mac. What it already synced stays in the list, and its own list stays on it.',
  });
  if (response !== 0) return;
  await ask('DELETE', `/api/v1/local/devices/${d.key}`);
  await refreshState();
}

function devicesMenu() {
  const list = svc.sync?.devices ?? [];
  return {
    label: 'Devices',
    submenu: [
      { label: svc.sync?.line || '⇅ hub', enabled: false },
      { type: 'separator' },
      ...(list.length ? list.map((d) => ({
        label: `${d.name || 'A device not yet synced'} · ${d.lastSync ? `synced ${ago(d.lastSync)}` : 'never synced'}`,
        submenu: [{ label: 'Revoke…', click: () => revokeDevice(d) }],
      })) : [{ label: 'No devices yet', enabled: false }]),
    ],
  };
}

function remoteMenu() {
  if (svc.host) {
    // Other devices go to the Mac whose list this is, not through this one.
    return { label: 'Remote Access', submenu: [{ label: `Off while this Mac uses the list on ${svc.host.name}`, enabled: false }] };
  }
  const { enabled: on, mapped, url, ownerOnly, ownerLogin, status } = svc.remote;
  return {
    label: 'Remote Access',
    submenu: [
      { label: 'Allow Access from My Other Devices', type: 'checkbox', checked: on, click: (item) => setRemoteAccess(item.checked) },
      { label: status, enabled: false },
      { label: 'Copy Address', enabled: !!url, click: () => clipboard.writeText(url) },
      mapped
        ? { label: 'Remove Tailscale Serve Mapping…', click: removeServe }
        : { label: 'Set Up Tailscale Serve…', enabled: on, click: setUpServe },
      { type: 'separator' },
      { label: 'Pair iPhone…', enabled: on && !!url, click: pairIphone },
      // A device of another Mac syncs with that one; other devices sync with that one too.
      ...(svc.sync?.role === 'device' ? [] : [{ label: 'Add a Device…', enabled: on, click: addDevice }, devicesMenu()]),
      { label: 'Copy Access Token', enabled: on, click: copyToken },
      { label: 'Show Access Token…', enabled: on, click: showToken },
      { label: 'Rotate Access Token…', enabled: on, click: rotateToken },
      { type: 'separator' },
      {
        label: `Only My Tailscale Account${ownerLogin ? ` (${ownerLogin})` : ''}`,
        type: 'checkbox',
        checked: ownerOnly,
        click: async (item) => {
          const answer = await ask('PATCH', '/api/v1/local/remote', { ownerOnly: item.checked });
          if (answer?.status === 200) svc = answer.body;
        },
      },
    ],
  };
}

// ---------- command line tool ----------

// The `todos` command ships inside the app. "Install Command Line Tool" links it
// into a folder on the PATH, and "Uninstall" removes that link (see cli-install.js).
const cliPaths = () => ({ link: cliLink(), binary: bundledCli({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, root: ROOT }) });

function cliState() {
  const { link, binary } = cliPaths();
  try {
    return linkState(link, binary);
  } catch {
    return 'foreign'; // can't even look at it: not ours to touch
  }
}

// The line that puts `dir` on the PATH, and the file a login shell reads it from.
function pathAdvice(dir) {
  const entry = dir.startsWith(`${HOME}/`) ? `$HOME${dir.slice(HOME.length)}` : dir;
  const shellName = path.basename(process.env.SHELL || 'zsh');
  const file = { zsh: '~/.zprofile', bash: '~/.bash_profile' }[shellName] || 'your shell’s startup file';
  return { line: `export PATH="${entry}:$PATH"`, file };
}

async function installCommandLineTool() {
  const { link, binary } = cliPaths();
  try {
    linkCli(link, binary);
  } catch (e) {
    const detail = e.code === 'in_the_way'
      ? `${tildify(link)} already exists and wasn’t put there by Todos, so it has been left alone. Move or remove it, then choose Install Command Line Tool again.`
      : e.message;
    return box({ type: 'warning', buttons: ['OK'], message: 'The todos command was not installed', detail });
  }
  buildMenu();
  debug('command line tool: installed');

  // Would a new terminal window find it? The shell's startup files say, without running anything.
  const installed = `${tildify(link)} now runs the copy of the command inside Todos.`;
  if (onShellPath(path.dirname(link))) {
    await tell('The todos command is installed', `${installed}\n\nOpen a new terminal window and type: todos`);
    return;
  }
  const { line, file } = pathAdvice(path.dirname(link));
  const { response } = await box({
    type: 'info',
    buttons: ['Copy Line', 'OK'],
    defaultId: 1,
    message: 'The todos command is installed',
    detail: `${installed}\n\n${tildify(path.dirname(link))} doesn’t seem to be on your PATH. If a new terminal window can’t find todos, add this line to ${file} and open another:\n\n${line}`,
  });
  if (response === 0) clipboard.writeText(line);
}

async function uninstallCommandLineTool() {
  const { link, binary } = cliPaths();
  try {
    unlinkCli(link, binary);
  } catch (e) {
    return box({ type: 'warning', buttons: ['OK'], message: 'The todos command was not removed', detail: e.message });
  }
  buildMenu();
  debug('command line tool: removed');
  await tell('The todos command was removed', `${tildify(link)} is gone. The copy inside Todos is untouched, and you can install it again at any time.`);
}

function commandLineMenu() {
  const state = cliState();
  const items = [
    { id: 'install-cli', label: 'Install Command Line Tool', enabled: state !== 'ours' && fs.existsSync(cliPaths().binary), click: installCommandLineTool },
    { id: 'uninstall-cli', label: 'Uninstall Command Line Tool', enabled: state === 'ours' || state === 'stale', click: uninstallCommandLineTool },
  ];
  // Only when something is wrong: the command reaches todosd through the local socket.
  if (socketTrouble()) {
    items.push({ id: 'cli-trouble', label: 'Why the todos Command Can’t Connect…', click: () => tell('The todos command can’t reach Todos on this Mac', socketTrouble()) });
  }
  return items;
}

// ---------- keeping todosd running ----------

// The installed app offers, once, to have launchd keep todosd running, in place of
// the old keepalive agent (src/launchd.js, README "Updating to the service").
async function installAgent() {
  const { response } = await box({
    type: 'question',
    buttons: ['Keep Running', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
    message: 'Keep Todos running in the background?',
    detail: 'Your list, the todos command, Claude sessions and your other devices are then served by a small background service that macOS keeps running, even while this app is closed. The app opens by itself when there is a reminder to show.'
      + (fs.existsSync(launchd.keepalivePath(HOME)) ? '\n\nThe agent that used to reopen Todos every 30 seconds is no longer needed: it is turned off and moved to ~/Library/LaunchAgents/disabled.' : ''),
  });
  if (response !== 0) return;
  await service.stop(); // this app's own copy, if it was running one, gives way to launchd's
  // Up to 15 seconds for launchd's todosd to answer: only then is the old agent taken out.
  const healthy = async () => {
    for (const start = Date.now(); Date.now() - start < 15_000; await new Promise((r) => setTimeout(r, 250))) if (await service.healthy()) return true;
    return false;
  };
  const result = await launchd.install({ bundle: path.resolve(process.execPath, '..', '..', '..'), home: HOME, uid, healthy });
  debug(`service agent: ${result.steps.join('; ')}`);
  if (!result.ok) {
    await service.ensure().catch(() => {});
    await tell('Todos could not be set to keep running', `${result.why}\n\nThe app runs it itself while it is open, as before.`);
  }
  buildMenu();
}

async function uninstallAgent() {
  const { response } = await box({
    type: 'question',
    buttons: ['Stop', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Stop keeping Todos running in the background?',
    detail: 'Your list is then only served while this app is open: the todos command, Claude sessions and your other devices can’t reach it while it is closed.',
  });
  if (response !== 0) return;
  await launchd.uninstall({ home: HOME, uid });
  await service.ensure().catch(() => {});
  buildMenu();
}

function offerAgent() {
  if (!useAgent || settings.serviceOffered || launchd.isInstalled(HOME)) return;
  settings.serviceOffered = true;
  saveSettings();
  installAgent();
}

// ---------- another Mac's list ----------

// Tries an address and a token, from the window or the tests. Resolves to { error }
// to show, or to nothing once this Mac uses that list.
async function connectTo(address, token) {
  const answer = await ask('POST', '/api/v1/local/host', { address, token });
  if (!answer) return { error: 'Todos on this Mac isn’t answering.' };
  if (answer.status !== 200) return { error: answer.body?.error?.message || 'Couldn’t connect.' };
  svc = answer.body;
  await refreshState();
  reloadWindows();
  refreshIndicators();
  offerToCopy(); // after the window has closed
  return null;
}

function openConnect(address) {
  showConnect({ url: dashboardUrl, address, root: ROOT, dark: nativeTheme.shouldUseDarkColors, parent: win, onConnect: connectTo });
}

// The first time this Mac uses another Mac's list, it offers to copy its own open
// tasks there. Its own list keeps them either way.
async function offerToCopy() {
  const offer = (await ask('POST', '/api/v1/local/host/offer'))?.body;
  if (!offer?.count) return;
  const { count, name } = offer;
  const tasks = count === 1 ? '1 open task' : `${count} open tasks`;
  const { response } = await box({
    type: 'question',
    buttons: [count === 1 ? 'Copy It' : `Copy ${count} Tasks`, 'Don’t Copy'],
    defaultId: 0,
    cancelId: 1,
    message: `Copy this Mac’s ${tasks} to ${name}?`,
    detail: svc.sync?.role === 'device'
      ? 'They are added to the list this Mac now shares with the other Mac, as new tasks, with their notes, checklists, dates, tags and projects. Their comments and history stay in the backup of this Mac’s own list. You are only asked once.'
      : `They are added to the list on ${name} as new tasks, with their notes, checklists, dates, tags and projects. Their comments and history stay here, and so does this Mac’s own list, which comes back if you switch to it again. You are only asked once.`,
  });
  if (response !== 0) return;
  const done = (await ask('POST', '/api/v1/local/host/copy'))?.body;
  if (!done) return;
  const { copied, failed, total } = done;
  debug(`copied: ${copied}, failed: ${failed.length}`);
  refreshIndicators();
  if (failed.length) {
    await tell(`Copied ${copied} of ${total} tasks to ${name}`, `These weren’t copied:\n\n${failed.map((f) => `• ${f.title}: ${f.reason}`).join('\n')}`);
  } else {
    await tell(`Copied ${copied === 1 ? '1 task' : `${copied} tasks`} to ${name}`, svc.sync?.role === 'device' ? 'They are in the list now, and reach the other Mac at the next sync.' : 'They are in its list now. This Mac’s own list still has them too.');
  }
}

async function useOwnList() {
  const name = svc.host?.name;
  const { response } = await box({
    type: 'question',
    buttons: ['Use This Mac’s List', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'Use this Mac’s own list again?',
    detail: `This Mac stops using the list on ${name} and shows its own again. Nothing on ${name} changes. To use its list again later, you’ll need its access token.`,
  });
  if (response !== 0) return;
  const answer = await ask('DELETE', '/api/v1/local/host');
  if (answer?.status === 200) svc = answer.body;
  await refreshState();
  reloadWindows();
  refreshIndicators();
}

function listMenu() {
  // A device of another Mac, with its own copy of the list (docs/SYNC.md, section 20).
  if (svc.sync?.role === 'device') {
    const { line, problem, state } = svc.sync;
    return [
      { id: 'sync-status', label: line || '⇅ syncing with another Mac', enabled: false },
      ...(problem ? [{ label: `${problem.message} — ${problem.action}`, enabled: false }] : []),
      { id: 'sync-now', label: 'Sync Now', enabled: state !== 'off', click: syncNow },
      ...(problem ? [{ id: 'sync-repair', label: 'Repair…', click: repairSync }] : []),
      state === 'off'
        ? { id: 'use-host', label: 'Sync with Another Mac…', click: () => openConnect() }
        : { id: 'stop-sync', label: 'Stop Syncing…', click: stopSyncing },
    ];
  }
  if (!svc.host) return [{ id: 'use-host', label: 'Sync with Another Mac…', click: () => openConnect() }];
  const { name, state, url } = svc.host;
  const status = { unreachable: `Can’t Reach ${name} Right Now`, unauthorized: `${name} Needs Its New Access Token` }[state];
  return [
    { id: 'host-status', label: `Using the List on ${name}`, enabled: false },
    ...(status ? [{ label: status, enabled: false }] : []),
    { id: 'reconnect-host', label: `Reconnect to ${name}…`, click: () => openConnect(url) },
    { id: 'use-own-list', label: 'Use This Mac’s Own List', click: useOwnList },
  ];
}

async function syncNow() {
  await ask('POST', '/api/v1/sync');
  await refreshState();
  refreshIndicators();
}

// What repair would do, asked about first, then done (docs/SYNC.md, section 14).
async function repairSync() {
  const plan = (await ask('GET', '/api/v1/sync/repair'))?.body;
  if (!plan) return;
  if (!plan.problem && plan.plan?.[0] === 'Nothing to repair.') {
    await tell('Nothing to repair', 'Sync with the other Mac is working.');
    return;
  }
  const { response } = await box({
    type: 'question',
    buttons: ['Repair', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'Repair sync with the other Mac?',
    detail: `${(plan.plan || []).join('\n')}\n\nThis Mac’s data folder is copied to a backup first.`,
  });
  if (response !== 0) return;
  const done = (await ask('POST', '/api/v1/sync/repair', { yes: true }))?.body;
  await refreshState();
  reloadWindows();
  refreshIndicators();
  if (done?.status?.problem) await tell('Sync still has a problem', `${done.status.problem.message}: ${done.status.problem.action}`);
}

async function stopSyncing() {
  const { response } = await box({
    type: 'question',
    buttons: ['Stop Syncing', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'Stop syncing with the other Mac?',
    detail: 'This Mac keeps the list as it is now and goes on working with it, but no longer sends or receives changes. Its token for the other Mac is forgotten: to sync again, you’ll need a new one (Remote Access → Add a Device… on that Mac).',
  });
  if (response !== 0) return;
  const answer = await ask('DELETE', '/api/v1/local/host');
  if (answer?.status === 200) svc = answer.body;
  await refreshState();
  refreshIndicators();
}

// A file an older Claude session left unreadable: that part of the list answers
// with an error until it is put right (src/history.js keeps a copy in sync/unread/).
function unreadMenu() {
  return (svc.unread || []).map(({ file, message, kept }) => ({
    label: `${path.basename(file)} Can’t Be Read…`,
    click: async () => {
      const { response } = await box({
        type: 'warning',
        buttons: ['Show in Finder', 'OK'],
        defaultId: 1,
        message: `${path.basename(file)} can’t be read`,
        detail: `${message}\n\nA copy of it as it is now is kept in ${tildify(kept)}. Put the file right (or remove it, and Todos writes it again from the list), and this goes away.`,
      });
      if (response === 0) shell.showItemInFolder(kept);
    },
  }));
}

// ---------- quick capture ----------

const CAPTURE_SIZE = { width: 680, height: 126 };
const SHORTCUTS = [
  { accelerator: 'Control+Alt+T', keys: '⌃⌥T' },
  { accelerator: 'Alt+Shift+Space', keys: '⌥⇧Space' },
  { accelerator: 'Control+Alt+N', keys: '⌃⌥N' },
];
let shortcutRegistered = false;

function createCaptureWindow() {
  captureWin = new BrowserWindow({
    ...CAPTURE_SIZE,
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // A panel takes keyboard focus without activating Todos, so the app you were
    // working in stays frontmost and gets focus back when the panel closes.
    type: 'panel',
    title: 'Quick Capture',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d1d1b' : '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(ROOT, 'electron', 'capture-preload.cjs'),
    },
  });
  captureWin.setAlwaysOnTop(true, 'floating');
  captureWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  captureWin.on('blur', hideCapture);
  captureWin.on('close', (e) => {
    if (quitting) return;
    e.preventDefault(); // keep it loaded so it reopens instantly
    hideCapture();
  });
  captureWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  captureWin.webContents.on('will-navigate', (e) => e.preventDefault());
  captureWin.loadURL(`${dashboardUrl}/capture.html`);
}

function showCapture() {
  if (!captureWin || captureWin.isDestroyed()) createCaptureWindow();
  // Upper middle of whichever screen the pointer is on.
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  captureWin.setPosition(
    Math.round(workArea.x + (workArea.width - CAPTURE_SIZE.width) / 2),
    Math.round(workArea.y + workArea.height * 0.22),
  );
  captureWin.show();
  captureWin.focus();
  captureWin.webContents.executeJavaScript('window.resetCapture?.()').catch(() => {});
}

function hideCapture() {
  if (captureWin && !captureWin.isDestroyed() && captureWin.isVisible()) captureWin.hide();
}

function toggleCapture() {
  if (captureWin && !captureWin.isDestroyed() && captureWin.isVisible()) hideCapture();
  else showCapture();
}

ipcMain.on('capture:hide', (event) => {
  if (captureWin && !captureWin.isDestroyed() && event.sender === captureWin.webContents) hideCapture();
});

// (Re)registers the global shortcut from settings. Registration fails if another app owns the keys.
function registerShortcut() {
  globalShortcut.unregisterAll();
  shortcutRegistered = false;
  if (settings.captureShortcut) {
    try {
      shortcutRegistered = globalShortcut.register(settings.captureShortcut, toggleCapture);
    } catch {
      shortcutRegistered = false;
    }
  }
  if (process.env.TODOS_DEBUG) console.log(`capture shortcut ${settings.captureShortcut || 'off'}: ${shortcutRegistered ? 'registered' : 'not registered'}`);
}

// ---------- Dock badge and menu bar item ----------

let lastGlance = null;

// A habit checked in from the menu, through todosd, as the owner on this Mac.
const checkIn = (checkins) => async () => {
  for (const { habit, slot, day } of checkins) {
    const done = await ask('POST', `/api/v1/habits/${habit}/checkins`, { slot, day });
    if (done && done.status >= 300) console.error(`Could not check in habit ${habit}: ${done.body?.error?.message || done.status}`);
  }
  refreshIndicators();
};

// One item of what todosd's glance lists (src/glance.js) as a menu item.
function menuItem(item) {
  if (item.separator) return { type: 'separator' };
  if (item.task) return { label: item.label, click: () => runInPage(`window.todos.open(${item.task})`) };
  if (item.more) return { label: item.label, click: showWindow };
  if (item.checkins) return { id: item.id, label: item.label, click: checkIn(item.checkins) };
  return { label: item.label, enabled: false };
}

function updateTray(g) {
  if (!settings.showTray) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    const icon = nativeImage.createFromPath(path.join(ROOT, 'electron', 'assets', 'trayTemplate.png'));
    icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip('Todos');
  }
  tray.setTitle(g.attention ? ` ${g.attention}` : '');
  // Whose list this is, while it isn't this Mac's own.
  const host = svc.host;
  const where = host
    ? [{ label: { unreachable: `Can’t reach ${host.name}`, unauthorized: `${host.name} needs its new access token` }[host.state] || `List on ${host.name}`, enabled: false }, { type: 'separator' }]
    : [];
  const template = [
    { label: 'New Task…', accelerator: shortcutRegistered ? settings.captureShortcut : undefined, registerAccelerator: false, click: showCapture },
    { type: 'separator' },
    ...where,
    ...g.tasks.map(menuItem),
    ...g.habits.map(menuItem),
    { label: 'Open Todos', click: showWindow },
    { label: 'Quit Todos', click: () => app.quit() },
  ];
  trayMenu = Menu.buildFromTemplate(template);
  tray.setContextMenu(trayMenu);
  if (process.env.TODOS_DEBUG) console.log(`tray: title="${tray.getTitle()}" menu=${JSON.stringify(template.map((item) => item.label || '---'))}`);
}

// Dock badge and menu bar count both show overdue + due today, as todosd works them out.
let refreshing = null;
function refreshIndicators() {
  // One look at a time; a change during it is looked at once more afterwards.
  if (refreshing) {
    refreshing.again = true;
    return;
  }
  refreshing = { again: false };
  ask('GET', '/api/v1/local/glance').then((answer) => {
    if (answer?.status === 200 && !answer.body.unreadable) {
      lastGlance = answer.body;
      app.dock?.setBadge(lastGlance.attention ? String(lastGlance.attention) : '');
      updateTray(lastGlance);
    }
    const again = refreshing.again;
    refreshing = null;
    if (again) refreshIndicators();
  });
}

// ---------- notifications ----------

const notifications = new Set(); // holds notifications until dismissed so their click handlers stay alive
const handled = new Set(); // the notices already shown: todosd offers them again on every reconnect until told

function notify({ title, body, onClick }) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  notifications.add(n);
  n.on('show', () => {
    if (process.env.TODOS_DEBUG) console.log(`notification shown: ${title}`);
  });
  n.on('click', () => {
    notifications.delete(n);
    onClick?.();
  });
  n.on('close', () => notifications.delete(n));
  n.on('failed', (_event, error) => {
    notifications.delete(n);
    console.error(`Notification failed: ${error}`);
  });
  n.show();
}

// What a click on a notice opens.
function opener(open = {}) {
  if (open.task) return () => runInPage(`window.todos.open(${open.task})`);
  if (open.habit) return () => runInPage(`window.todos.openHabit(${open.habit})`);
  if (open.aspiration) return () => runInPage(`window.todos.openAspiration(${open.aspiration})`);
  if (open.connect) return () => openConnect(open.connect);
  return showWindow;
}

// Shows one notice todosd decided on (src/notices.js), then tells it so.
function showNotice(n) {
  if (!n?.id || handled.has(n.id)) return;
  handled.add(n.id);
  const focused = win && !win.isDestroyed() && win.isFocused();
  // Claude's updates: you're already looking at the board, where the card flashes.
  if (!(n.unlessFocused && focused)) {
    if (n.show !== false) notify({ title: n.title, body: n.body, onClick: opener(n.open) });
    // Also show it in the window, in case system notifications are turned off.
    if (n.page && win && !win.isDestroyed()) win.webContents.executeJavaScript(`window.todos?.remind(${n.page.task}, ${JSON.stringify(n.page.title)})`).catch(() => {});
    if (n.bounce) app.dock?.bounce('informational');
  }
  debug(`notice: ${n.kind} ${n.title}`);
  ask('POST', `/api/v1/local/notices/${n.id}/shown`);
}

// ---------- menu ----------

function mcpCommand() {
  const script = path.join(ROOT, 'src', 'mcp.js');
  return `claude mcp add todolist --scope user -e ELECTRON_RUN_AS_NODE=1 -- "${process.execPath}" "${script}"`;
}

function setCaptureShortcut(accelerator) {
  settings.captureShortcut = accelerator;
  saveSettings();
  registerShortcut();
  buildMenu(); // both menus show the shortcut
  refreshIndicators();
}

const switchItem = (id, label, key) => ({
  id,
  label,
  type: 'checkbox',
  checked: !!svc.settings[key],
  click: (item) => setSwitch(key, item.checked),
});

function buildMenu() {
  const focusSearch = "document.getElementById('search').focus(); document.getElementById('search').select();";
  const template = [
    {
      role: 'appMenu',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Launch at Login',
          type: 'checkbox',
          checked: app.getLoginItemSettings().openAtLogin,
          click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
        },
        ...(useAgent ? [{
          id: 'service-agent',
          label: 'Keep Todos Running in the Background',
          type: 'checkbox',
          checked: launchd.isInstalled(HOME),
          click: (item) => (item.checked ? installAgent() : uninstallAgent()).finally(buildMenu),
        }] : []),
        switchItem('reminder-notifications', 'Reminder Notifications on This Mac', 'reminderNotifications'),
        switchItem('habit-reminders', 'Habit Reminders on This Mac', 'habitNotifications'),
        switchItem('prehabit-notifications', 'Pre-habit Notifications on This Mac', 'prehabitNotifications'),
        switchItem('daily-summary', 'Daily Summary at 9 AM', 'dailySummary'),
        switchItem('claude-notifications', 'Notify About Claude’s Updates', 'claudeNotifications'),
        {
          label: 'Send Test Notification',
          click: () => notify({ title: 'Todos notifications are working', body: 'Reminders and the daily summary will look like this.', onClick: showWindow }),
        },
        { type: 'separator' },
        {
          label: 'Show in Menu Bar',
          type: 'checkbox',
          checked: settings.showTray,
          click: (item) => {
            settings.showTray = item.checked;
            saveSettings();
            refreshIndicators();
          },
        },
        {
          label: 'Quick Capture Shortcut',
          submenu: [
            ...SHORTCUTS.map(({ accelerator, keys }) => ({
              label: keys + (settings.captureShortcut === accelerator && !shortcutRegistered ? '  (in use by another app)' : ''),
              type: 'radio',
              checked: settings.captureShortcut === accelerator,
              click: () => setCaptureShortcut(accelerator),
            })),
            { label: 'Off', type: 'radio', checked: !settings.captureShortcut, click: () => setCaptureShortcut(null) },
          ],
        },
        remoteMenu(),
        ...listMenu(),
        ...unreadMenu(),
        ...commandLineMenu(),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Task', accelerator: 'CmdOrCtrl+N', click: () => runInPage("document.getElementById('qa-title').focus()") },
        // The accelerator is shown for reference; the global shortcut itself is registered separately.
        { label: 'Quick Capture', accelerator: shortcutRegistered ? settings.captureShortcut : undefined, registerAccelerator: false, click: showCapture },
        { type: 'separator' },
        { label: 'Open in Browser', accelerator: 'CmdOrCtrl+Shift+O', click: () => shell.openExternal(dashboardUrl) },
        { label: 'Show Data File in Finder', enabled: !svc.host && !!svc.dataFile, click: () => shell.showItemInFolder(svc.dataFile) },
        { label: 'Copy Claude Code Setup Command', click: () => clipboard.writeText(mcpCommand()) },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find', accelerator: 'CmdOrCtrl+F', click: () => runInPage(focusSearch) },
      ],
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- lifecycle ----------

// With TODOS_DEBUG set, SIGUSR2 prints what is open and whether the app is in
// front. The app's own tests ask this instead of guessing from the outside.
if (process.env.TODOS_DEBUG) {
  const windowState = (w) => (!w || w.isDestroyed() ? 'none' : w.isVisible() ? 'visible' : 'hidden');
  const enabled = (id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.enabled ?? null;
  process.on('SIGUSR2', async () => {
    // A menu item named in <settings folder>/debug-click is chosen first, as if from
    // the menu (the application's, or the menu bar item's).
    const request = path.join(app.getPath('userData'), 'debug-click');
    if (fs.existsSync(request)) {
      const id = fs.readFileSync(request, 'utf8').trim();
      fs.rmSync(request);
      (Menu.getApplicationMenu()?.getMenuItemById(id) ?? trayMenu?.getMenuItemById(id))?.click();
      console.log(`clicked: ${id}`);
    }
    // An address and a token in <settings folder>/debug-connect are tried as if typed
    // into the "Use Another Mac's List" window.
    const connecting = path.join(app.getPath('userData'), 'debug-connect');
    if (fs.existsSync(connecting)) {
      const { address, token } = JSON.parse(fs.readFileSync(connecting, 'utf8'));
      fs.rmSync(connecting);
      connectTo(address, token).then((answer) => console.log(`connect: ${answer?.error ? `error ${answer.error}` : 'ok'}`));
    }
    await refreshState(); // what todosd says now, for the state below
    const host = svc.host;
    console.log(`state: ${JSON.stringify({
      active: app.isActive(), window: windowState(win), capture: windowState(captureWin), tray: !!tray, socket: svc.socket || null,
      menu: { install: enabled('install-cli'), uninstall: enabled('uninstall-cli') },
      listMenu: { useHost: enabled('use-host'), useOwn: enabled('use-own-list'), stopSync: enabled('stop-sync') },
      sync: svc.sync ? { role: svc.sync.role, state: svc.sync.state, line: svc.sync.line } : null,
      host: host ? { name: host.name, state: host.state, todos: host.todos, reached: host.reached } : null,
      service: { pid: svc.pid, ours: service.ours },
      connect: connectWindowState(),
      trayLabels: trayMenu ? trayMenu.items.map((i) => i.label).filter(Boolean) : [],
    })}`);
  });
}

app.setAboutPanelOptions({
  applicationName: 'Todos',
  applicationVersion: app.getVersion(),
  credits: 'A todo list shared between you and your Claude sessions.',
});

// `open -a Todos --args --capture` opens quick capture, so other launchers can trigger it too.
// A second copy started with --background wanted the app running, and it is.
app.on('second-instance', (_event, argv) => {
  if (argv.includes('--capture')) showCapture();
  else if (!argv.includes('--background')) showWindow();
});
app.on('before-quit', () => {
  quitting = true;
  globalShortcut.unregisterAll();
});
// A todosd this app started stops with it, which also removes the local socket's
// file. One launchd runs goes on serving the list.
let stopping = false;
app.on('will-quit', (e) => {
  stopFollowing?.();
  if (!service.ours || stopping) return;
  e.preventDefault();
  stopping = true;
  service.stop().then(() => app.quit());
});
// The command line items say what is on disk now, which can change while the app is in the background.
app.on('did-become-active', () => dashboardUrl && buildMenu());

// macOS sends this when the app is opened while it is already running: a Dock
// click, Spotlight, `open -a Todos`. It sends the very same thing for `open -g`,
// which asks for nothing to come to the front, and by then any --args are gone
// (they only reach a copy that is being started). What tells the two apart is
// whether the app was made active: an ordinary open activates it just before
// this arrives, and `open -g` never does. So the window is shown only once the
// app is active, with a moment's grace in case activation is still on its way.
let reopening = null;
app.on('activate', () => {
  if (!dashboardUrl) return;
  if (app.isActive()) return showWindow();
  if (reopening) return;
  const onActive = () => {
    clearTimeout(reopening.timer);
    reopening = null;
    showWindow();
  };
  reopening = {
    timer: setTimeout(() => {
      app.removeListener('did-become-active', onActive);
      reopening = null;
      debug('reopen: ignored, the app was opened in the background');
    }, 500),
  };
  app.once('did-become-active', onActive);
});
app.on('window-all-closed', () => {
  // macOS convention: stay running (menu bar item and Dock badge stay live) until Quit.
  if (process.platform !== 'darwin') app.quit();
});

let stopFollowing = null;

app.whenReady().then(async () => {
  loadSettings();
  let how;
  try {
    how = await service.ensure();
  } catch (e) {
    dialog.showErrorBox('Todos could not start', `The Todos service (todosd) did not start:\n\n${e.message}`);
    app.quit();
    return;
  }
  if (!(await refreshState())) {
    // Most likely an older copy of the app, which ran the server itself, still holds the socket.
    dialog.showErrorBox('Todos could not start', `Something else is answering on ${svc.socket || socketPath()}, but not as todosd does: most likely an older copy of Todos that is still running. Quit it, then open Todos again.`);
    app.quit();
    return;
  }
  // A launchd agent still running an older todosd (the app was just updated) is restarted on this app's code.
  if (how === 'running' && useAgent && launchd.isInstalled(HOME) && svc.version && svc.version !== app.getVersion()) {
    debug(`service: todosd is ${svc.version}, the app ${app.getVersion()}: restarting it`);
    await launchd.kickstart({ uid, restart: true });
    await service.ensure().catch(() => {});
    await refreshState();
  }
  if (socketTrouble()) console.error(`No local socket for the todos command: ${socketTrouble()}`);
  debug(`started: pid=${process.pid} background=${startedInBackground} port=${svc.port} socket=${svc.socket || 'none'} service=${how}`);
  registerShortcut();
  buildMenu();
  if (!startedInBackground) createWindow(); // otherwise the window waits until the app is opened in the usual way
  createCaptureWindow();
  stopFollowing = service.follow(onServiceEvent);
  refreshIndicators();
  // "Due today" rolls over at midnight; another Mac's list is fetched again by todosd too.
  setInterval(refreshIndicators, 60_000);
  if (process.argv.includes('--capture')) showCapture();
  powerMonitor.on('resume', refreshIndicators);
  offerAgent();
});
