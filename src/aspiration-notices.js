// What the Mac tells you about pre-habits: a notice when a wish becomes one, when
// a round ends (met its bar, or not), a reminder at a pre-habit's intended time,
// and its line in the 9 AM summary. Worked out here, from the list as
// listAspirations() (or GET /api/v1/aspirations) gives it, so the app shell only
// shows the result and remembers the keys it showed.
//
// Wishes are never announced: the list these read holds pre-habits and habits
// only, and nothing here asks for more.
//
// Times are this Mac's own clock, as for habit reminders (see habit-reminders.js):
// 07:30 is 07:30 wherever the Mac is.

import { addDays } from './streaks.js';
import { RULES } from './trials.js';

const DAY_MS = 864e5;
const FRESH_DAYS = 2; // a promotion or a round's end older than this went by while the app was closed: the panel says it, a notice doesn't
const GRACE_MS = 2 * 3600e3; // how long after its time a reminder is still worth showing
const pct = (r) => `${Math.round(r * 100)}%`;

// Each notice's name, so it is shown once.
export const noticeKey = {
  promoted: (id, n) => `aspiration-${id}-promoted-${n}`,
  ended: (id, n) => `aspiration-${id}-round-${n}`,
  remind: (id, day) => `prehabit-${id}-${day}`,
};

// When `time` falls on day `day` (whose start is RULES.dayStart), on this Mac's
// clock. A time before the day start belongs to the calendar day after.
function moment(day, time) {
  const [y, m, d] = (time < RULES.dayStart ? addDays(day, 1) : day).split('-').map(Number);
  return new Date(y, m - 1, d, Number(time.slice(0, 2)), Number(time.slice(3, 5))).getTime();
}

const prehabits = (list) => (list ?? []).filter((a) => a.stage === 'prehabit' && a.round);

// What a pre-habit's reminder says: the round, and the smallest version that counts.
function remindBody(a) {
  const { plan } = a.round;
  return [`Pre-habit · ${a.round.line}`, plan.minimum ? `At least: ${plan.minimum}` : null, plan.place ? `At ${plan.place}` : null].filter(Boolean).join(' · ');
}

// The notices due at `now` whose keys are not in `shown`:
// [{ key, kind, aspiration, title, body }]. With `reminders` false, only the
// promotions and round ends.
export function dueNotices(list, now = Date.now(), shown = [], { reminders = true } = {}) {
  const seen = new Set(shown);
  const due = [];
  const add = (key, kind, a, title, body) => {
    if (!seen.has(key)) due.push({ key, kind, aspiration: a.id, title, body });
  };
  for (const a of prehabits(list)) {
    const { round } = a;
    const today = a.today?.day ?? null;

    if (round.began === 'promote' && round.startedAt && now - Date.parse(round.startedAt) < FRESH_DAYS * DAY_MS) {
      const at = round.plan.minimum ? ` At least: ${round.plan.minimum}.` : '';
      add(noticeKey.promoted(a.id, round.n), 'promoted', a, `${a.title} is now a pre-habit`, `A trial: ${a.planLine}. Log each day it asks for as done or missed.${at}`);
    }

    if (round.complete && round.outcome === 'ended' && today && round.end >= addDays(today, -FRESH_DAYS)) {
      const rate = round.rate === null ? null : pct(round.rate);
      if (round.check?.met) {
        add(noticeKey.ended(a.id, round.n), 'met', a, `${a.title}: round ${round.n} met its bar`, `${round.done} of ${round.asked}, ${rate}. Ready to graduate into a habit.`);
      } else {
        const how = rate === null ? 'with nothing counted' : `at ${rate}`;
        add(noticeKey.ended(a.id, round.n), 'ended', a, a.title, `The round ended ${how}. Revise or drop?`);
      }
    }

    if (reminders && a.remind && today && a.today.asked && !a.today.outcome && !round.complete) {
      const from = moment(today, a.remind);
      const dayEnd = moment(addDays(today, 1), RULES.dayStart);
      if (now >= from && now < Math.min(from + GRACE_MS, dayEnd)) add(noticeKey.remind(a.id, today), 'remind', a, a.title, remindBody(a));
    }
  }
  return due;
}

// The pre-habits' part of the 9 AM summary: those today asks for and that are
// not logged yet, as habits have theirs. Null when there are none.
export function dailySummary(list) {
  const asked = prehabits(list).filter((a) => a.today?.asked && !a.today.outcome && !a.round.complete);
  if (!asked.length) return null;
  const names = asked.slice(0, 4).map((a) => a.title).join(', ') + (asked.length > 4 ? `, and ${asked.length - 4} more` : '');
  return { title: `${asked.length} pre-habit${asked.length === 1 ? '' : 's'} today`, body: `Pre-habits: ${names}` };
}
