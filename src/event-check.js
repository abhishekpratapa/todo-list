// Checks an event another device sent against spec/conformance/kinds.json: its
// envelope, its kind and every field of its payload, as every implementation
// checks them (docs/SYNC.md, section 11). The hub takes nothing it can't read.
// The same file is what the conformance suite checks every case against, so
// the app ships it (package.json, "files").

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'spec', 'conformance', 'kinds.json');
export const KINDS_SPEC = JSON.parse(fs.readFileSync(FILE, 'utf8'));

// Kinds only the hub writes, or its files device: a device that sends one is
// refused, since numbers and the migration are the hub's alone.
const HUB_ONLY = (k) => k === 'hub.number' || k.startsWith('import.');

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
function fits(spec, v) {
  const types = [spec.type].flat();
  return types.includes('any') || types.includes(typeOf(v)) || (types.includes('number') && typeof v === 'number');
}

// Returns null when the event is one a device may send, else why not.
export function eventProblem(ev, { fromDevice = true } = {}) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return 'it is not a JSON object';
  for (const [field, spec] of Object.entries(KINDS_SPEC.envelope)) {
    if (spec.required && !(field in ev)) return `it has no "${field}"`;
    if (field in ev && !fits(spec, ev[field])) return `its "${field}" is ${typeOf(ev[field])}, not ${spec.type}`;
  }
  for (const field of Object.keys(ev)) if (!(field in KINDS_SPEC.envelope)) return `the envelope has no field "${field}"`;
  if (!(ev.s >= 1) || !(ev.t >= 0) || !(ev.c >= 0)) return 'its s, t or c is out of range';
  if (Number.isNaN(Date.parse(ev.at))) return 'its "at" is not a time';
  const kind = KINDS_SPEC.kinds[ev.k];
  if (!kind) return `there is no kind "${ev.k}"`;
  if (fromDevice && HUB_ONLY(ev.k)) return `only the hub writes "${ev.k}"`;
  const fields = { ...KINDS_SPEC.anyKind, ...kind.payload };
  for (const [field, spec] of Object.entries(kind.payload)) {
    if (spec.required && !(field in ev.p)) return `it has no p.${field}`;
  }
  for (const [field, v] of Object.entries(ev.p)) {
    if (!(field in fields)) return `${ev.k} has no field p.${field}`;
    if (!fits(fields[field], v)) return `its p.${field} is ${typeOf(v)}, not ${fields[field].type}`;
  }
  if (fromDevice && 'num' in ev.p) return 'only the hub gives numbers (p.num)';
  return null;
}
