// The app's line to todosd, the service that owns the list (src/todosd.js): one
// request at a time over the local socket, the live events todosd sends the app,
// and starting todosd when nothing answers. Kept free of Electron so it reads
// plainly; main.js supplies what it needs. Node built-ins only.
//
// How todosd is started, when it isn't running:
//   - with the launchd agent installed (src/launchd.js), launchd is asked to start it;
//   - otherwise the app starts a copy itself, which stops when the app quits, as
//     the server did when it ran inside the app.

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { COOKIE } from '../src/auth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ServiceUnreachable extends Error {}

//   socketPath   where todosd answers
//   root         the app's folder, where src/todosd.js is
//   agent        { installed(), kickstart() } for the launchd agent, or null where it can't be used
//   log          (line) => void, for the app's own log
export function createService({ socketPath, root, agent = null, log = () => {} }) {
  let cookie = null;
  let child = null;

  // One request. Resolves to { status, body }; rejects with ServiceUnreachable when nothing answers.
  function request(method, pathname, body, { timeout = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
      if (!socketPath) return reject(new ServiceUnreachable('There is no place for the local socket.'));
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const headers = { host: 'todos', ...(cookie ? { cookie: `${COOKIE}=${cookie}` } : {}), ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) };
      const req = http.request({ socketPath, method, path: pathname, headers, agent: false, timeout }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = { text };
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => reject(new ServiceUnreachable(e.message)));
      req.end(payload);
    });
  }

  const healthy = () => request('GET', '/health', undefined, { timeout: 2000 }).then((r) => r.status === 200, () => false);
  async function until(ms) {
    for (const start = Date.now(); Date.now() - start < ms; await sleep(150)) if (await healthy()) return true;
    return healthy();
  }

  // Makes sure todosd answers. Resolves to how: 'running' (it already was),
  // 'agent' (launchd started it) or 'child' (this app did). Rejects with the reason it can't.
  async function ensure() {
    if (await healthy()) return 'running';
    if (agent?.installed()) {
      log('service: asking launchd to start todosd');
      await agent.kickstart();
      if (await until(10_000)) return 'agent';
      log('service: launchd did not start todosd; starting it here');
    }
    if (child && child.exitCode === null) {
      if (await until(10_000)) return 'child';
    }
    child = spawn(process.execPath, [path.join(root, 'src', 'todosd.js')], {
      // Its stdin is a pipe from this app: when the app is gone, however it went, so is todosd.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TODOS_STOP_WITH_PARENT: '1' },
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    const started = child;
    started.on('exit', (code) => {
      log(`service: todosd stopped (${code})`);
      if (child === started) child = null;
    });
    if (await until(10_000)) return 'child';
    throw new ServiceUnreachable('todosd did not start. Its messages are in the app’s log.');
  }

  // Follows todosd's events for the app (src/local-api.js), calling onEvent(name, data),
  // and onDown() when the line drops. Reconnects by itself, starting todosd again if
  // it has stopped. Returns a function that stops following.
  function follow(onEvent, onDown = () => {}) {
    let stopped = false;
    let current = null;
    let wait = 500;
    async function again() {
      current = null;
      if (stopped) return;
      onDown();
      await sleep(wait);
      wait = Math.min(wait * 2, 10_000);
      try {
        await ensure();
      } catch (e) {
        log(`service: ${e.message}`);
      }
      connect();
    }
    function connect() {
      if (stopped) return;
      let over = false;
      const done = () => {
        if (over) return;
        over = true;
        again();
      };
      current = http.request({ socketPath, method: 'GET', path: '/api/v1/local/events', headers: { host: 'todos', accept: 'text/event-stream' }, agent: false });
      current.on('response', (res) => {
        res.on('close', done);
        if (res.statusCode !== 200) return res.resume();
        wait = 500;
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          for (let i; (i = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(i + 2)) {
            const block = buffer.slice(0, i);
            const name = block.match(/^event: (.+)$/m)?.[1];
            const data = block.match(/^data: (.+)$/m)?.[1];
            if (!name) continue;
            try {
              onEvent(name, data ? JSON.parse(data) : {});
            } catch (e) {
              log(`service: event ${name}: ${e.message}`);
            }
          }
        });
        res.on('error', () => {});
      });
      current.on('error', done);
      current.end();
    }
    connect();
    return () => {
      stopped = true;
      current?.destroy();
    };
  }

  return {
    request,
    healthy,
    ensure,
    follow,
    setCookie(value) {
      cookie = value;
    },
    // Whether todosd is this app's own copy, which stops with it.
    get ours() {
      return !!child && child.exitCode === null;
    },
    // Stops this app's own copy, if it started one. Resolves once it has gone.
    stop() {
      const c = child;
      if (!c || c.exitCode !== null) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          c.kill('SIGKILL');
          resolve();
        }, 3000);
        c.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        c.kill('SIGTERM');
      });
    },
  };
}
