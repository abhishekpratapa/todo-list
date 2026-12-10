// The devices that sync with this hub, and their tokens (docs/SYNC.md, section
// 12). Kept in devices.json in the settings folder, beside remote-access-token,
// readable by the owner only.
//
// A device token is 32 random bytes, shown once when it is made. Only its SHA-256
// is kept. It can do everything the shared access token can, and it is the only
// kind that may sync. It is bound to a device id at that device's first hello,
// and from then on it speaks for that device alone. Revoking removes the hash,
// and takes effect at the next request.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeEqual } from './auth.js';

// At most this many devices, far above any real use (docs/SYNC.md, section 11).
export const MAX_DEVICES = 16;
// Device tokens start with this, so a client can tell one from the shared token.
export const PREFIX = 'tdv1_';

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

export class DeviceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function createDevices({ file }) {
  let cache = null;
  let cachedSig = null;

  const sig = () => {
    try {
      const st = fs.statSync(file);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return 'none';
    }
  };
  // Read again whenever the file changed, so a revoke made by another process
  // (or by hand) holds at once.
  function read() {
    const now = sig();
    if (cache && now === cachedSig) return cache;
    try {
      cache = JSON.parse(fs.readFileSync(file, 'utf8'));
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
    } catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      cache = { devices: [] };
    }
    cache.devices ??= [];
    cachedSig = now;
    return cache;
  }
  function write(db) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(db, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    cache = db;
    cachedSig = sig();
  }

  // What is shown of an entry: never the hash.
  const shown = ({ hash, ...entry }) => entry;

  const devices = {
    list: () => read().devices.map(shown),

    // A new token, for a device yet to say hello. Returns { token, entry }; the
    // token is not kept and can't be shown again. `parent` is the key of the
    // device token that asked for it (repair making a copy a device of its own),
    // so that revoking that device revokes what it made too.
    add(name = null, { parent = null } = {}) {
      const db = structuredClone(read());
      if (db.devices.length >= MAX_DEVICES) throw new DeviceError('too_many_devices', `This Mac already has ${MAX_DEVICES} devices. Revoke one in Todos → Remote Access → Devices first.`);
      const token = `${PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
      const entry = {
        key: `tok-${crypto.randomBytes(4).toString('hex')}`,
        hash: sha(token),
        device: null,
        name: name ? String(name).slice(0, 40) : null,
        paired: new Date().toISOString(),
        lastSeen: null,
        lastSync: null,
        ...(parent ? { parent } : {}),
      };
      db.devices.push(entry);
      write(db);
      return { token, entry: shown(entry) };
    },

    // The entry a token belongs to, or null. Every entry is compared, in constant time.
    check(token) {
      if (typeof token !== 'string' || !token.startsWith(PREFIX)) return null;
      const hash = sha(token);
      let found = null;
      for (const entry of read().devices) if (safeEqual(entry.hash, hash)) found = entry;
      return found ? shown(found) : null;
    },

    // Changes the entry with this key: fn(entry) edits it.
    update(key, fn) {
      const db = structuredClone(read());
      const entry = db.devices.find((d) => d.key === key);
      if (!entry) return null;
      fn(entry);
      write(db);
      return shown(entry);
    },

    // Binds a token to a device id, at that device's first hello. A device id
    // another token already speaks for can't be taken: that would be two devices
    // writing one log.
    bind(key, device, name) {
      const taken = read().devices.find((d) => d.device === device && d.key !== key);
      if (taken) throw new DeviceError('device_taken', `Another token already syncs as ${device}.`);
      return devices.update(key, (e) => {
        e.device = device;
        if (name) e.name = String(name).slice(0, 40);
      });
    },

    byDevice: (device) => read().devices.map(shown).find((d) => d.device === device) ?? null,

    // Revokes a token, by its key or its device id, and every token it asked
    // for, so a stolen device token can't leave one behind that outlives it.
    revoke(key) {
      const db = structuredClone(read());
      const before = db.devices.length;
      const gone = new Set(db.devices.filter((d) => d.key === key || d.device === key).map((d) => d.key));
      for (let more = true; more;) {
        more = false;
        for (const d of db.devices) if (d.parent && gone.has(d.parent) && !gone.has(d.key)) more = gone.add(d.key);
      }
      db.devices = db.devices.filter((d) => !gone.has(d.key));
      if (db.devices.length === before) return false;
      write(db);
      return true;
    },
  };
  return devices;
}
