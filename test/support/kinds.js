// Checks an event against spec/conformance/kinds.json: its envelope, its kind,
// and every field of its payload. Used by the conformance suite and by the
// history's tests, on the events the real API writes.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'spec', 'conformance', 'kinds.json');
export const KINDS = JSON.parse(fs.readFileSync(FILE, 'utf8'));

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
function fits(spec, v) {
  const types = [spec.type].flat();
  return types.includes('any') || types.includes(typeOf(v)) || (types.includes('number') && typeof v === 'number');
}

export function checkEvent(ev) {
  const where = `${ev.d}:${ev.s} (${ev.k})`;
  for (const [field, spec] of Object.entries(KINDS.envelope)) {
    if (spec.required) assert.ok(field in ev, `${where} has no ${field}`);
    if (field in ev) assert.ok(fits(spec, ev[field]), `${where}: ${field} is ${typeOf(ev[field])}, not ${spec.type}`);
  }
  for (const field of Object.keys(ev)) assert.ok(field in KINDS.envelope, `${where}: the envelope has no field "${field}"`);
  const kind = KINDS.kinds[ev.k];
  assert.ok(kind, `${where}: kinds.json has no kind "${ev.k}"`);
  const fields = { ...KINDS.anyKind, ...kind.payload };
  for (const [field, spec] of Object.entries(kind.payload)) {
    if (spec.required) assert.ok(field in ev.p, `${where} has no p.${field}`);
  }
  for (const [field, v] of Object.entries(ev.p)) {
    assert.ok(field in fields, `${where}: kinds.json has no field p.${field}`);
    assert.ok(fits(fields[field], v), `${where}: p.${field} is ${typeOf(v)}, not ${fields[field].type}`);
  }
}
