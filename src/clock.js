// "Now", for everything that reads the clock while changing or showing the list.
//
// Two clocks are kept apart:
//   - nowMs() is the moment a change is judged as of. It is the real time unless
//     withClock() has pinned it, which the API does while reading a line that was
//     captured earlier ("tomorrow" then means the day after it was typed), and the
//     tests do to say exactly what day it is.
//   - realNow() is the wall clock, for the times a change is stamped with
//     (createdAt, updatedAt, the activity).
// While an event is folded both are the event's own (see atEvent), so every
// device that folds it reaches the same answer, whenever it does.

let pinned = null;
let real = null;

export const nowMs = () => pinned ?? real ?? Date.now();
export const realNow = () => real ?? Date.now();
// The moment withClock() pinned, if it did: a change records it, to be judged as
// of the same moment wherever it is folded.
export const pinnedMs = () => pinned;

// Runs fn() with "now" pinned to `at` (a Date or milliseconds). fn must not be async.
export function withClock(at, fn) {
  const before = pinned;
  pinned = at instanceof Date ? at.getTime() : at;
  try {
    return fn();
  } finally {
    pinned = before;
  }
}

// Runs fn() as of an event: the wall clock is `realMs`, and "now" is `pinMs` if
// the change was judged as of another moment, else the same.
export function atEvent(realMs, pinMs, fn) {
  const before = [pinned, real];
  pinned = pinMs ?? null;
  real = realMs;
  try {
    return fn();
  } finally {
    [pinned, real] = before;
  }
}

// Where this machine is.
export const SYSTEM_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// Runs fn() with the process's local time in `zone`, for the rules that work in
// local dates (a repeating task's next due date). An event is folded in the zone
// it was written in, so a device elsewhere reaches the same dates. No zone means
// the zone the process was in.
//
// Changing the zone costs a quarter of a millisecond, so while a batch of events
// is folded (inZones) it is changed only when the next event's zone differs, and
// put back once at the end.
let batch = null; // { base }: the zone to put back, while a batch is folded

export function inZone(zone, fn) {
  const now = process.env.TZ || SYSTEM_ZONE;
  const want = zone || (batch ? batch.base : now);
  if (want === now) return fn();
  if (batch) {
    process.env.TZ = want;
    return fn();
  }
  const before = process.env.TZ;
  process.env.TZ = want;
  try {
    return fn();
  } finally {
    process.env.TZ = before === undefined ? SYSTEM_ZONE : before;
  }
}

export function inZones(fn) {
  if (batch) return fn();
  const before = process.env.TZ;
  batch = { base: before || SYSTEM_ZONE };
  try {
    return fn();
  } finally {
    batch = null;
    const back = before === undefined ? SYSTEM_ZONE : before;
    if (process.env.TZ !== back) process.env.TZ = back;
  }
}
