// Support for the end-to-end checks (docs/SYNC.md, section 23, phase 8): the
// programs they run, built into the test's own temp folder.
//   - this branch's `todos` command and Go `todosd`, from cli/;
//   - the `todos` command as `main` has it, and `main`'s app sources (its MCP
//     server and its server), from git, never from an install.
// Go is needed; without it these checks are skipped and say so.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { socketDir, tmp } from '../support/helpers.js';
import { until } from '../support/macs.js';

export const REPO = path.resolve(import.meta.dirname, '..', '..');
const BIN = path.join(tmp, 'bin');

const hasGo = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
export const skip = hasGo ? false : 'needs Go (cli/)';

// No network: everything the module needs is already in Go's cache, as for cli/'s own tests.
const goEnv = { ...process.env, GOPROXY: 'off', GOFLAGS: '-mod=readonly', CGO_ENABLED: '0' };

function goBuild(dir, out, pkg) {
  fs.mkdirSync(BIN, { recursive: true });
  execFileSync('go', ['build', '-o', out, pkg], { cwd: dir, env: goEnv, stdio: ['ignore', 'ignore', 'inherit'], timeout: 300_000 });
  return out;
}

// This branch's programs. Returns { todos, todosd }.
export function buildHere() {
  const cli = path.join(REPO, 'cli');
  return { todos: goBuild(cli, path.join(BIN, 'todos'), '.'), todosd: goBuild(cli, path.join(BIN, 'todosd'), './cmd/todosd') };
}

// The last release before sync, the "old" clients and app these tests run: Todos
// 1.10.1. Pinned to its commit rather than the main branch, since once sync is
// merged main is this code itself. TODOS_OLD_RELEASE names another.
export const OLD_RELEASE = process.env.TODOS_OLD_RELEASE || 'b38f1d1';

// A folder of the last release's files, as git has them.
export function fromMain(name, parts) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const tar = execFileSync('git', ['archive', OLD_RELEASE, ...parts], { cwd: REPO, maxBuffer: 256 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
  return dir;
}

// The `todos` command as it was in the last release.
export function buildOldCli() {
  const dir = fromMain('main-cli', ['cli']);
  return goBuild(path.join(dir, 'cli'), path.join(BIN, 'todos-main'), '.');
}

// Runs a `todos` command with a home and config of its own, reaching the socket
// `sock`. Resolves to { status, out, err }; with --json, `json` is the parsed
// output. Never synchronously: the hub may be answering in this very process.
export function cli(bin, home, sock, args, { input, env = {} } = {}) {
  fs.mkdirSync(home, { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), TODOS_SOCKET: sock, NO_COLOR: '1', TZ: process.env.TZ ?? 'America/Los_Angeles', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.stdin.end(input ?? '');
    child.on('close', (status) => {
      clearTimeout(timer);
      let json;
      if (args.includes('--json')) {
        try {
          json = JSON.parse(out);
        } catch {
          // not JSON: the test says so
        }
      }
      resolve({ status, out, err, json });
    });
  });
}

// The Go todosd as the laptop runs it, in the foreground, on a folder and socket
// of its own. Plain HTTP to 127.0.0.1 is let through, as it is in cli/'s tests:
// the stand-in for `tailscale serve` is there.
export function laptop(todosd, name = 'laptop') {
  const dir = path.join(tmp, name);
  const sock = path.join(socketDir, `${name}.sock`);
  fs.mkdirSync(dir, { recursive: true });
  let proc = null;
  let out = '';
  return {
    dir,
    sock,
    data: path.join(dir, 'data'),
    home: path.join(dir, 'home'),
    get output() {
      return out;
    },
    async start() {
      proc = spawn(todosd, ['--foreground', '--data', path.join(dir, 'data'), '--socket', sock, '--name', name, '--allow-loopback'], {
        env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), TZ: process.env.TZ ?? 'America/Los_Angeles' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      proc.stdout.on('data', (c) => { out += c; });
      proc.stderr.on('data', (c) => { out += c; });
      if (!(await until(() => fs.existsSync(sock), 15_000))) throw new Error(`todosd ${name} didn't start:\n${out}`);
    },
    async stop() {
      if (!proc || proc.exitCode !== null) return;
      const done = new Promise((r) => proc.once('exit', r));
      proc.kill('SIGTERM');
      await done;
    },
  };
}
