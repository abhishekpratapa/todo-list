// Checks an event against spec/conformance/kinds.json: its envelope, its kind,
// and every field of its payload. Used by the conformance suite and by the
// history's tests, on the events the real API writes. The rules are the ones
// the hub checks pushed events with (src/event-check.js), here allowing the
// kinds only the hub writes.

import assert from 'node:assert/strict';
import { KINDS_SPEC, eventProblem } from '../../src/event-check.js';

export const KINDS = KINDS_SPEC;

export function checkEvent(ev) {
  const problem = eventProblem(ev, { fromDevice: false });
  assert.equal(problem, null, `${ev?.d}:${ev?.s} (${ev?.k}): ${problem}`);
}
