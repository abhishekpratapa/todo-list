// The kinds of event the history holds, and what each one does to the state.
//
// Each module that owns part of the list (store.js for tasks, habits.js,
// aspirations.js, tuning.js, feedback.js) says here, as it loads, how each of its
// kinds is applied. The fold (fold.js) looks them up; it knows nothing about tasks
// or habits itself. This module imports nothing, so every module can register its
// kinds while the others are still loading.
//
// An `apply(state, payload, ctx)` changes `state` and returns what the change
// returns to whoever asked for it. It runs twice in an event's life, and must do
// the same both times:
//   - live, when the change is asked for (ctx.live): it may refuse by throwing,
//     and nothing is written. Whatever it decides by reading the clock, the
//     device or the list as it is then (the slot a check-in goes to, the question
//     an answer is for) it records in the payload, which is written after it.
//   - folding, on every device, in the order of the history: it reads what was
//     recorded, and a throw means the event no longer fits (it is "inert"). It
//     must check before it changes anything, so that an inert event changes nothing.

export const KINDS = new Map();

// spec: { domains: ['todos' | 'habits' | 'aspirations', ...], apply }
// A rule that reads local dates and times from the process (Date's getDate,
// setDate, getHours) does so inside inZone(ctx.zone) (clock.js), so that every
// device reaches the same dates.
export function defineKind(kind, spec) {
  KINDS.set(kind, spec);
}

// What a change returns when there turned out to be nothing to do: the value is
// handed back and nothing is written, so no change is announced.
export class Unchanged {
  constructor(value) {
    this.value = value;
  }
}

// The event being applied, while one is. Modules read it for its device (to read a
// provisional number that device wrote) and its time zone.
let applying = null;
export const current = () => applying;
// Folding, rather than making a change: what a rule returns is not used, so the
// views it would return (a habit's streak) needn't be worked out.
export const folding = () => !!applying && !applying.live;
export function during(ctx, fn) {
  const before = applying;
  applying = ctx;
  try {
    return fn();
  } finally {
    applying = before;
  }
}

// The number an event means by `n`. Numbers given by the hub are the same
// everywhere. A device that made something before the hub numbered it wrote a
// provisional number (negative, its own); once the hub has numbered it, that
// device's later events still say the provisional one, and this finds the real one.
export function ref(type, n) {
  const num = Number(n);
  if (!(num < 0) || !applying) return num;
  return applying.state.meta.aliases[`${applying.device}:${type}:${num}`] ?? num;
}

// The part of the state a domain's db belongs to, for a rule that needs another
// part (aspirations read the zone habits were last told). Set by the fold.
const owners = new WeakMap();
export const linkState = (state) => {
  for (const name of ['todos', 'habits', 'aspirations']) owners.set(state[name], state);
  return state;
};
export const stateOf = (db) => owners.get(db) ?? null;
