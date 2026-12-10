// One device's log: a file of events, one JSON object to a line, that only that
// device ever appends to. A sync copies other devices' logs here the same way.
//
// Readers notice lines another process appended (the app, an MCP server and the
// command all write the hub's log, each under sync/lock) by the file growing. A
// last line without its newline is a write a crash cut short: readers leave it,
// and the owner cuts it off before it next appends. It was never acknowledged to
// anyone, and it is the only thing ever removed from a log.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// The hash of a log up to each line: h(i) = sha256(h(i-1) ‖ line i). Two copies of
// a log agree up to n lines exactly when their hashes at n do.
const chain = (prev, line) => crypto.createHash('sha256').update(prev).update(line).digest('hex');

export class LogError extends Error {}

export class Log {
  constructor(dir, device) {
    this.device = device;
    this.file = path.join(dir, `${device}.jsonl`);
    this.events = [];
    this.hashes = []; // hashes[i] is the hash up to and including event i
    this.ends = []; // ends[i] is where line i ends in the file, its newline included
    this.bytes = 0; // how much of the file has been read, in whole lines
    this.ino = null;
  }

  get count() {
    return this.events.length;
  }

  get hash() {
    return this.hashes[this.hashes.length - 1] ?? '';
  }

  // Reads what was appended since last time. Returns the new events, or null when
  // the file is no longer the one read before (replaced, cut short, or gone): the
  // caller then reads every log again from the start.
  readMore() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch (e) {
      if (e.code === 'ENOENT') return this.bytes ? null : [];
      throw e;
    }
    if (this.ino !== null && st.ino !== this.ino) return null;
    if (st.size < this.bytes) return null;
    this.ino = st.ino;
    if (st.size === this.bytes) return [];
    const fd = fs.openSync(this.file, 'r');
    let text;
    try {
      const buf = Buffer.alloc(st.size - this.bytes);
      fs.readSync(fd, buf, 0, buf.length, this.bytes);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const end = text.lastIndexOf('\n');
    if (end < 0) return [];
    const fresh = [];
    let at = this.bytes;
    for (const line of text.slice(0, end).split('\n')) {
      this.#take(line, fresh);
      at += Buffer.byteLength(line) + 1;
      this.ends.push(at);
    }
    this.bytes = at;
    return fresh;
  }

  #take(line, out) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      throw new LogError(`Line ${this.events.length + 1} of ${this.file} is not an event.`);
    }
    if (ev.d !== this.device) throw new LogError(`Line ${this.events.length + 1} of ${this.file} is from device ${ev.d}, not ${this.device}.`);
    if (ev.s !== this.events.length + 1) throw new LogError(`Line ${this.events.length + 1} of ${this.file} has sequence number ${ev.s}.`);
    this.hashes.push(chain(this.hash, line));
    this.events.push(ev);
    out.push(ev);
  }

  // Cuts off a last line a crash left without its newline. Only for the device's
  // own log, under its lock, before appending.
  trim() {
    let size;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size === this.bytes) return;
    const fd = fs.openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(size - this.bytes);
      fs.readSync(fd, buf, 0, buf.length, this.bytes);
      if (!buf.includes(10)) fs.truncateSync(this.file, this.bytes);
    } finally {
      fs.closeSync(fd);
    }
  }

  // Appends events, which must carry on from the last one, in one write. Under the
  // caller's lock, after readMore() has caught up with the file.
  append(events) {
    this.appendLines(events.map((ev) => JSON.stringify(ev)), events);
  }

  // The same, for lines another device wrote, kept exactly as it wrote them: the
  // hash of a log is of its lines, so every copy of it must hold the same bytes.
  // `events` are the lines parsed.
  appendLines(lines, events) {
    if (!events.length) return;
    this.trim();
    let text = '';
    for (const [i, ev] of events.entries()) {
      if (ev.d !== this.device || ev.s !== this.events.length + 1 + i) throw new LogError(`Event ${ev.d}:${ev.s} doesn't carry on ${this.device}'s log at ${this.events.length}.`);
      if (/[\n\r]/.test(lines[i])) throw new LogError(`Event ${ev.d}:${ev.s} is not one line.`);
      text += `${lines[i]}\n`;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const fd = fs.openSync(this.file, 'a', 0o600);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.ino ??= fs.statSync(this.file).ino;
    let at = this.bytes;
    for (const [i, ev] of events.entries()) {
      this.hashes.push(chain(this.hash, lines[i]));
      this.events.push(ev);
      at += Buffer.byteLength(lines[i]) + 1;
      this.ends.push(at);
    }
    this.bytes = at;
  }

  // The hash of the first n events ('' for none).
  hashAt(n) {
    return n > 0 ? this.hashes[n - 1] ?? null : '';
  }

  // Lines from+1 to to (counting from 1), exactly as they are in the file.
  lines(from, to) {
    if (to <= from) return [];
    const start = from ? this.ends[from - 1] : 0;
    const buf = Buffer.alloc(this.ends[to - 1] - start);
    const fd = fs.openSync(this.file, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8').split('\n').slice(0, to - from);
  }

  // Cuts the log back to its first n events. Only repair does this, and only to
  // events of this device's own that never left it (docs/SYNC.md, section 14).
  // The cut log is a new file put in the old one's place, not the old one made
  // shorter: repair then appends events of the same length again, and a reader
  // that held the old file (todosd's history, on the second Mac) would see the
  // same size and take nothing new. A new file tells it to read the log again.
  cut(n) {
    if (n >= this.events.length) return;
    const keep = n ? this.ends[n - 1] : 0;
    const buf = Buffer.alloc(keep);
    const from = fs.openSync(this.file, 'r');
    try {
      fs.readSync(from, buf, 0, keep, 0);
    } finally {
      fs.closeSync(from);
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    this.ino = fs.statSync(this.file).ino;
    this.events.length = n;
    this.hashes.length = n;
    this.ends.length = n;
    this.bytes = n ? this.ends[n - 1] : 0;
  }
}

// ---------- the lock ----------

// A lock is a folder, as store.js has always made them: made to take it, removed
// to give it back, and taken over when it is ten seconds old (a writer that died).
const sleeper = new Int32Array(new SharedArrayBuffer(4));
export function acquire(lockDir, { onTimeout = () => new Error('Timed out waiting for the todo store lock') } = {}) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    try {
      if (Date.now() - fs.statSync(lockDir).mtimeMs > 10_000) {
        fs.rmdirSync(lockDir);
        continue;
      }
    } catch {
      continue;
    }
    if (Date.now() > deadline) throw onTimeout();
    Atomics.wait(sleeper, 0, 0, 15);
  }
}

export const release = (lockDir) => fs.rmSync(lockDir, { recursive: true, force: true });

// Runs fn() holding one lock folder.
export function withLock(lockDir, fn) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  acquire(lockDir);
  try {
    return fn();
  } finally {
    release(lockDir);
  }
}

// The logs in a folder, by device id.
export function listLogs(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -'.jsonl'.length));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}
