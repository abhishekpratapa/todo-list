// What the Aspirations parts of the dashboard work out for themselves: a plan as
// its form shows it and back, which lines are wishes, and when on the clock a
// round's successes happened. Everything about a round's numbers comes from the
// server (src/trials.js); these only reshape it for the page. No DOM here, so
// test/aspirations-dashboard.test.js imports this file as it is.

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const ANCHOR_LABELS = {
  none: 'None',
  place: 'One place',
  time: 'A time of day (or a few)',
  cue: 'Its cue',
  either: 'A place, a time or the cue',
  both: 'A place and a time',
};
const DAY_START = 3 * 60; // the day starts at 03:00, as for habits (RULES.dayStart)

// Whether a line in the add bar or quick capture is a wish, so it goes to
// /api/aspirations. The server parses it (parseWish in src/quickadd.js); this
// only decides where to send it. "\~" keeps the ~ and is a task.
export const isWishLine = (text) => /^\s*(?:~|wish:)/i.test(String(text ?? ''));

// A plan (as the API gives it) as the plan form's fields.
export function formFromPlan(plan) {
  const s = plan.schedule;
  const weekly = s.kind === 'weekly';
  return {
    how: s.kind,
    days: s.kind === 'days' ? [...s.days] : [],
    target: weekly ? s.target : 4,
    length: weekly ? plan.length / 7 : plan.length,
    time: plan.time ?? '',
    place: plan.place ?? '',
    cue: plan.cue ?? '',
    minimum: plan.minimum ?? '',
    // The cue is noted on each attempt as a condition; the form shows it once, as the cue.
    conditions: (plan.conditions ?? []).filter((c) => c !== plan.cue).join(', '),
    rate: Math.round(plan.bar.minRate * 100),
    attempts: plan.bar.minAttempts ?? 0,
    anchor: plan.bar.anchor,
    share: Math.round(plan.bar.anchorShare * 100),
    window: plan.bar.windowMinutes,
    windows: plan.bar.maxWindows,
  };
}

const text = (v) => String(v ?? '').trim();
const number = (v) => (text(v) === '' ? null : Number(v));

// The plan form's fields as the plan the API takes. Anything wrong is the
// server's to say (cleanPlan in src/aspirations.js), in the words habits use.
export function planFromForm(v) {
  const schedule = v.how === 'daily' ? 'daily' : v.how === 'days' ? { kind: 'days', days: v.days } : { kind: 'weekly', target: number(v.target) };
  return {
    schedule,
    ...(v.how === 'weekly' ? { weeks: number(v.length) } : { length: number(v.length) }),
    time: text(v.time) || null,
    place: text(v.place) || null,
    cue: text(v.cue) || null,
    minimum: text(v.minimum) || null,
    conditions: text(v.conditions).split(',').map((c) => c.trim()).filter(Boolean),
    bar: {
      minRate: number(v.rate) === null ? null : number(v.rate) / 100,
      minAttempts: number(v.attempts),
      anchor: v.anchor,
      anchorShare: number(v.share) === null ? null : number(v.share) / 100,
      windowMinutes: number(v.window),
      maxWindows: number(v.windows),
    },
  };
}

const parts = (iso, zone, options) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone || undefined, ...options }).formatToParts(new Date(iso)).map((p) => [p.type, p.value]));

// "07:30": the time on the clock in `zone` at `iso`.
export function clockIn(iso, zone) {
  const p = parts(iso, zone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${p.hour}:${p.minute}`;
}

// The day (from 03:00 to 03:00) that `iso` falls on in `zone`.
function dayIn(iso, zone) {
  const p = parts(new Date(Date.parse(iso) - DAY_START * 60e3).toISOString(), zone, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

export const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

// When a round's successes happened: the attempt that counts for each day (the
// latest standing one) where it was done, with its time on the clock where it
// was logged. A success logged on a later day than it counts for says nothing
// about when it was done, so it is left out, as the server leaves it out of the
// time windows. [{ day, time, place }], in day order.
export function successTimes(attempts, n) {
  const latest = new Map();
  const order = (a, b) => a.at.localeCompare(b.at) || a.id - b.id;
  for (const a of attempts.filter((x) => x.round === n && !x.undone).sort(order)) latest.set(a.day, a);
  return [...latest.values()]
    .filter((a) => a.outcome === 'done' && dayIn(a.at, a.zone) === a.day)
    .map((a) => ({ day: a.day, time: clockIn(a.at, a.zone), place: a.place ?? null }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

// A time window on a strip from 00:00 to 24:00, as percentages: one piece, or
// two where it runs across midnight. [{ left, width }]
export function windowSpans(from, until) {
  const a = minutesOf(from);
  const b = minutesOf(until);
  const pctOf = (m) => Math.round((m / 1440) * 10000) / 100;
  if (a <= b) return [{ left: pctOf(a), width: pctOf(b - a) }];
  return [{ left: pctOf(a), width: pctOf(1440 - a) }, { left: 0, width: pctOf(b) }].filter((s) => s.width > 0);
}
