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
    for (const line of text.slice(0, end).split('\n')) {
      this.#take(line, fresh);
    }
    this.bytes += Buffer.byteLength(text.slice(0, end + 1));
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
    if (!events.length) return;
    this.trim();
    let text = '';
    const lines = [];
    for (const [i, ev] of events.entries()) {
      if (ev.d !== this.device || ev.s !== this.events.length + 1 + i) throw new LogError(`Event ${ev.d}:${ev.s} doesn't carry on ${this.device}'s log at ${this.events.length}.`);
      const line = JSON.stringify(ev);
      lines.push(line);
      text += `${line}\n`;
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
    for (const [i, line] of lines.entries()) {
      this.hashes.push(chain(this.hash, line));
      this.events.push(events[i]);
    }
    this.bytes += Buffer.byteLength(text);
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
