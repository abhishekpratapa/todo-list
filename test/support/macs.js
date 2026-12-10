// Test support: a Mac running todosd (src/todosd.js) as its own process, with a
// data folder, settings folder, port and socket of its own, the way the second
// Mac runs it. Never the installed app, its port, its socket or its data.
//
// Tailscale is a stand-in that fails, so todosd never asks the real one anything.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { send, socketDir, tmp } from './helpers.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(check, ms = 15_000, every = 100) {
  for (const start = Date.now(); Date.now() - start < ms; await sleep(every)) {
    const value = await check();
    if (value) return value;
  }
  return check();
}

//   name      the folder under the test's temp folder
//   port      todosd's port (7480–7499)
//   settings  todosd's service.json, written before it starts
//   files     { name: text } put in the settings folder first (a token file, say)
//   data      { name: text } put in the data folder first (today's files, say)
export function mac(name, { port, settings = null, files = {}, data = {} } = {}) {
  const dir = path.join(tmp, name);
  const userData = path.join(dir, 'user');
  const dataDir = path.join(dir, 'data');
  const sock = path.join(socketDir, `${name}.sock`);
  const stub = path.join(tmp, 'no-tailscale');
  if (!fs.existsSync(stub)) fs.writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  if (settings) fs.writeFileSync(path.join(userData, 'service.json'), JSON.stringify(settings));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(userData, f), text, { mode: 0o600 });
  for (const [f, text] of Object.entries(data)) fs.writeFileSync(path.join(dataDir, f), text);
  const env = {
    ...process.env,
    TODO_DATA_FILE: path.join(dataDir, 'todos.json'),
    TODOS_USER_DATA: userData,
    TODO_PORT: String(port),
    TODOS_SOCKET: sock,
    TODOS_TAILSCALE_BIN: stub,
  };
  delete env.TODOS_OPEN_APP;
  let proc = null;
  let out = '';

  const self = {
    dir, dataDir, userData, sock, env,
    get output() {
      return out;
    },
    // Runs a script with this Mac's folders, as another process on it would (a
    // Claude session's MCP server, say). `code` is an async function body with
    // `store`, `history`, `habits` and `aspirations` in scope. Returns what it prints.
    run(code) {
      const script = `const store = await import(${JSON.stringify(path.join(REPO, 'src', 'store.js'))});
const history = await import(${JSON.stringify(path.join(REPO, 'src', 'history.js'))});
const habits = await import(${JSON.stringify(path.join(REPO, 'src', 'habits.js'))});
const aspirations = await import(${JSON.stringify(path.join(REPO, 'src', 'aspirations.js'))});
${code}`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`script on ${name} failed: ${r.stderr}`);
      return r.stdout.trim();
    },
    async start() {
      proc = spawn(process.execPath, [path.join(REPO, 'src', 'todosd.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      proc.stdout.on('data', (c) => { out += c; });
      proc.stderr.on('data', (c) => { out += c; });
      const up = await until(async () => (await self.req('GET', '/api/v1/health').catch(() => null))?.status === 200, 15_000);
      if (!up) throw new Error(`todosd on ${name} didn't start:\n${out}`);
      return self;
    },
    // A request on its socket, as the command and the app make them.
    req: (method, p, body, headers = {}) => send(sock, method, p, { headers: { host: 'todos', ...headers }, body }),
    local: (method, p, body) => send(sock, method, `/api/v1/local${p}`, { headers: { host: 'todos' }, body }),
    async stop() {
      if (!proc || proc.exitCode !== null) return;
      const done = new Promise((r) => proc.once('exit', r));
      proc.kill('SIGTERM');
      await done;
      proc = null;
    },
  };
  return self;
}
