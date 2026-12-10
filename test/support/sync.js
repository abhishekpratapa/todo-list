// Test support for sync: a device whose history is kept on disk, as a device's
// is, and a stand-in for `tailscale serve` that can lose answers on the way.
//
// A device here makes changes the way the conformance generator's Device does
// (spec/conformance/generate.js): applied live to its own fold, refused if the
// rules refuse them, numbered provisionally until the hub numbers them. Its log
// is a file in its own data folder, and every other log there is what sync
// brought; it is read again from disk before every change, so it sees exactly
// what the sync client wrote.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { OWNER, PHONE_IP, TAILNET, tmp } from './helpers.js';

const { Device, hashOf } = await import('../../spec/conformance/generate.js');
const { Log, listLogs, withLock } = await import('../../src/log.js');
const { LAYOUT } = await import('../../src/fold.js');

export { hashOf };

export class DiskDevice {
  // A new device: its folder, and device.json.
  static create(name, id, { zone = 'America/New_York' } = {}) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(path.join(dir, 'sync', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sync', 'device.json'), JSON.stringify({ id, name, role: 'device', layout: LAYOUT, zone, created: new Date().toISOString() }));
    return new DiskDevice(dir);
  }

  constructor(dir) {
    this.dir = dir;
  }

  get info() {
    return JSON.parse(fs.readFileSync(path.join(this.dir, 'sync', 'device.json'), 'utf8'));
  }

  get id() {
    return this.info.id;
  }

  get logsDir() {
    return path.join(this.dir, 'sync', 'logs');
  }

  // Every log on disk, as read now: { id: [events] }.
  logs() {
    return Object.fromEntries(listLogs(this.logsDir).map((id) => {
      const log = new Log(this.logsDir, id);
      return [id, log.readMore()];
    }));
  }

  // The device as it stands: a fold of everything on its disk.
  load() {
    const { id, name, zone } = this.info;
    const dev = new Device(id, name, zone ?? 'UTC');
    const all = Object.values(this.logs()).flat();
    dev.log = all.filter((e) => e.d === id).sort((a, b) => a.s - b.s);
    dev.prov = Math.max(0, ...dev.log.map((e) => e.p?.prov ?? 0));
    dev.hear(all);
    return dev;
  }

  get state() {
    return this.load().state;
  }

  hash() {
    return hashOf(this.state);
  }

  // Makes a change as this device would, at `now`. Returns the event, or null if
  // the rules refused it.
  make(k, p, { now = Date.now(), ...options } = {}) {
    const dev = this.load();
    const ev = dev.make(now, k, p, options);
    if (!ev) return null;
    withLock(path.join(this.dir, 'sync', 'lock'), () => {
      const log = new Log(this.logsDir, ev.d);
      log.readMore();
      log.append([ev]);
    });
    return ev;
  }

  // Copies the whole folder to another, as a restore or `cp -R ~/.todos` would.
  copyTo(name) {
    const dir = path.join(tmp, name);
    fs.cpSync(this.dir, dir, { recursive: true });
    return new DiskDevice(dir);
  }
}

// A stand-in for `tailscale serve`: listens on `port` and passes requests to the
// hub on `target` with the headers Tailscale adds. Rules make it fail on purpose:
//   'down'  the connection is refused at once: the hub is unreachable
//   'drop'  the request reaches the hub, and its answer is lost on the way back
//   'once'  as 'drop', for one request, then passes again
export async function createRelay(port, target) {
  const rules = new Map(); // path prefix -> rule
  let seen = [];
  const server = http.createServer((req, res) => {
    const prefix = [...rules.keys()].find((p) => req.url.startsWith(p));
    const rule = prefix ? rules.get(prefix) : null;
    seen.push(`${req.method} ${req.url.split('?')[0]}`);
    if (rule === 'down') return req.socket.destroy();
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const up = http.request({
        host: '127.0.0.1',
        port: target,
        method: req.method,
        path: req.url,
        agent: false,
        headers: {
          ...req.headers,
          host: TAILNET,
          'x-forwarded-host': TAILNET,
          'x-forwarded-proto': 'https',
          'x-forwarded-for': PHONE_IP,
          'tailscale-user-login': OWNER,
          'tailscale-user-name': 'Owner Name',
        },
      }, (answer) => {
        const body = [];
        answer.on('data', (c) => body.push(c));
        answer.on('end', () => {
          if (rule === 'drop' || rule === 'once') {
            if (rule === 'once') rules.delete(prefix);
            return req.socket.destroy(); // the hub did it; the device never hears
          }
          res.writeHead(answer.statusCode, answer.headers);
          res.end(Buffer.concat(body));
        });
      });
      up.on('error', () => req.socket.destroy());
      up.end(Buffer.concat(chunks));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    address: `http://127.0.0.1:${port}`,
    rule(prefix, what) {
      if (what) rules.set(prefix, what);
      else rules.delete(prefix);
    },
    clear: () => rules.clear(),
    seen: () => {
      const out = seen;
      seen = [];
      return out;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}
