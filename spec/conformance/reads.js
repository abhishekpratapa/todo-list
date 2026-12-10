// The queries a case may ask (its `queries`), as the reference answers them:
// what a reader is shown of the folded state at a moment, in a time zone. A
// streak, a round's checklist and the questions due are worked out when read,
// never stored, so they are checked here rather than in the hash.
//
// Every implementation answers the same reads of the same state, and must give
// the same answer (the Go runner compares its answers with these, for the cases
// and for fresh random scenarios).

import { withClock } from '../../src/clock.js';
import { during } from '../../src/kinds.js';
import { readingState } from '../../src/history.js';
import { getHabit, habitHistory, listHabits } from '../../src/habits.js';
import { getAspiration, listAspirations, previewExpress } from '../../src/aspirations.js';
import { questionsDue, tuningView } from '../../src/feedback.js';

// Each read, by name, and what it takes from the query.
export const READS = {
  habits: (q) => listHabits({ archived: q.archived ?? false }), // GET /habits
  habit: (q) => getHabit(q.id), // GET /habits/{id}
  'habit.history': (q) => habitHistory(q.id, { from: q.from, to: q.to }), // GET /habits/{id}/history
  aspirations: (q) => listAspirations({ stage: q.stage, faded: q.faded }), // GET /aspirations
  aspiration: (q) => getAspiration(q.id), // GET /aspirations/{id}
  'aspiration.preview': (q) => previewExpress(q.text), // POST /aspirations/preview
  tuning: () => tuningView(), // GET /aspirations/tuning
  questions: () => questionsDue(), // GET /aspirations/feedback
};

// The answer to `query` ({ read, ...what it takes }) of `state`, as of `now`
// (ISO time or milliseconds) on a device in `zone`. A refusal is answered as
// { error, code }.
export function ask(state, query, { now, zone = 'UTC', device = null } = {}) {
  const read = READS[query.read];
  if (!read) throw new Error(`Unknown read "${query.read}". Reads: ${Object.keys(READS).join(', ')}`);
  const ms = typeof now === 'number' ? now : Date.parse(now);
  try {
    return withClock(ms, () => during({ live: true, zone, state, device }, () => readingState(state, () => read(query))));
  } catch (e) {
    return { error: e.message, ...(e.code ? { code: e.code } : {}) };
  }
}
