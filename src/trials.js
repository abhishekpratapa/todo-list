// Aspirations worked out: whether a wish matches one already said, and how a
// pre-habit's rounds are going. The store is aspirations.js.
//
// Everything here is a pure function of an aspiration's rounds, its events and
// which day is "today", as streaks.js is for habits: every client that asks gets
// the same numbers, and a test can pick any day it likes. Nothing here reads the
// clock or a file, and nothing worked out here is stored.
//
// Words used throughout:
//   - A round is one try at a plan: "every day for 14 days". It starts on a day
//     and ends on the last day its plan runs, and is named by its number.
//   - A day the plan asks for is done or missed, by what was logged for it (the
//     latest logged outcome wins). One that has ended with nothing logged counts
//     as missed too, "unlogged". Today, with nothing logged yet, is open: it
//     counts neither way.
//   - Days are habit days (see streaks.js), starting at 03:00.

import { addDays, habitDay, localParts, weekday } from './streaks.js';

// The decisions this feature takes by default, in one place. Most are settings
// the owner can change (see tuning.js, which takes its defaults from here); the
// functions below take the values in use as arguments, and fall back to these.
export const RULES = {
  // A wish becomes a pre-habit once it has been said on this many different days
  // within this many days.
  promote: { days: 3, window: 60 },
  // The plan a new pre-habit starts with.
  plan: { schedule: { kind: 'daily' }, length: 14, time: null, place: null, conditions: [] },
  // What a round must reach to graduate: a rate over at least minAttempts days
  // counted (80% of 5 tries is noise). An anchor, when asked for, is a place, a
  // time of day (± windowMinutes, in at most maxWindows windows) or a cue (a
  // condition, "after coffee") that at least anchorShare of the successes share.
  bar: { minRate: 0.8, minAttempts: 10, anchor: 'none', anchorShare: 0.7, windowMinutes: 30, maxWindows: 3 },
  // Whether a day asked for that ends with nothing logged counts as missed, or is
  // left out of the rate ("skipped"). Forgetting to log is not failing to do.
  unlogged: 'missed',
  // At most this many pre-habits run at once; a wish promoted beyond that waits.
  queue: 2,
  // A wish not said again for this many days fades from the list (0: never).
  fade: 60,
  // Two wordings are the same wish when their words overlap this much (Jaccard),
  // or one's words, two or more of them, are all in the other's.
  similarity: 0.5,
  // A rate under a condition is only reported with at least this many days on
  // each side. A statistical safeguard, not a preference: fixed.
  floor: 3,
  // How near (metres) a phone must be to a named place to call it that. Fixed.
  placeRadius: 200,
  dayStart: '03:00',
};

export const ANCHORS = ['none', 'place', 'time', 'cue', 'either', 'both'];
export const UNLOGGED = ['missed', 'skipped'];
export const STAGES = ['wish', 'prehabit', 'habit', 'dropped'];
export const OUTCOMES = ['done', 'missed'];

const DAY_MINUTES = 24 * 60;
const pct = (rate) => `${Math.round(rate * 100)}%`;
const ratio = (num, den) => (den ? Math.round((num / den) * 1e4) / 1e4 : null);
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const clockOf = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const wrap = (m) => ((m % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5);

// ---------- matching what was said ----------

// Words that say how a wish was put rather than what it is.
const FILLER = new Set([
  'i', 'id', 'im', 'ive', 'me', 'my', 'myself', 'we', 'would', 'like', 'love', 'want', 'wanna', 'should', 'could', 'ought', 'must',
  'need', 'mean', 'wish', 'hope', 'gonna', 'going', 'will', 'really', 'maybe', 'just', 'actually', 'try', 'trying', 'to', 'be',
  'start', 'starting', 'begin', 'get', 'getting', 'go', 'into', 'do', 'doing', 'add', 'make', 'some', 'more', 'again', 'regularly',
  'often', 'every', 'each', 'daily', 'habit', 'habits', 'a', 'an', 'the', 'of', 'in', 'on', 'at', 'for', 'with', 'and', 'it', 'that',
]);

// A light stemmer: enough that "typing", "types" and "type" are one word, and
// "faster" is "fast". It doesn't need to be right, only consistent.
export function stem(word) {
  let w = word;
  const was = w;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 6 && w.endsWith('ation')) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 5 && (w.endsWith('er') || w.endsWith('ly'))) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w !== was && w.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1); // jogging -> jogg -> jog
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

// The words of a wish that say what it is, stemmed, as a set.
export function wordsOf(text) {
  const plain = String(text ?? '').toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ');
  return new Set(plain.split(' ').filter((w) => w && !FILLER.has(w)).map(stem));
}

// How alike two wordings are: { score (Jaccard), match }, matching at `threshold`.
export function similarity(a, b, threshold = RULES.similarity) {
  const x = a instanceof Set ? a : wordsOf(a);
  const y = b instanceof Set ? b : wordsOf(b);
  if (!x.size || !y.size) return { score: 0, match: false };
  const shared = [...x].filter((w) => y.has(w)).length;
  const score = shared / (x.size + y.size - shared);
  // One word inside another wording is too little to go on ("typing" is in
  // "type up notes"); it still matches a two-word wording by the score alone.
  const contained = Math.min(x.size, y.size) >= 2 && shared === Math.min(x.size, y.size);
  return { score: Math.round(score * 1e4) / 1e4, match: score >= threshold - 1e-9 || contained };
}

const STAGE_ORDER = { wish: 0, prehabit: 0, habit: 1, dropped: 2 };

// The aspiration a wording is best taken as, among `candidates` ({ id, stage,
// texts }), or null. The closest wins; on a tie, one still in play beats one
// that graduated, which beats one put away, and then the oldest.
export function bestMatch(text, candidates, threshold = RULES.similarity) {
  const words = wordsOf(text);
  let best = null;
  for (const c of candidates) {
    for (const t of c.texts) {
      const s = similarity(words, t, threshold);
      if (!s.match) continue;
      const better = !best || s.score > best.score
        || (s.score === best.score && (STAGE_ORDER[c.stage] ?? 3) < (STAGE_ORDER[best.stage] ?? 3))
        || (s.score === best.score && STAGE_ORDER[c.stage] === STAGE_ORDER[best.stage] && c.id < best.id);
      if (better) best = { id: c.id, stage: c.stage, score: s.score, text: t };
    }
  }
  return best;
}

// How a wish reads as a title: what was said, less "I'd like to" in front.
export function titleOf(text) {
  const t = String(text ?? '').trim().replace(/\s+/g, ' ')
    .replace(/^(i[’']?d (really )?(like|love) to|i would (really )?(like|love) to|i (really )?(want|need|mean|ought|have) to|i wanna|i should|i wish i (could|did)?|i must|i[’']?m going to|i[’']?m gonna)\s+/i, '')
    .replace(/[.!]+$/, '');
  return capital(t);
}

// The different days something was said on, within the window that ends today,
// counting from `since` (the day it last became a wish) if given.
export function saidDays(expressions, today, since = null, window = RULES.promote.window) {
  const first = addDays(today, -(window - 1));
  const from = since && since > first ? since : first;
  return [...new Set(expressions.map((e) => e.day))].filter((d) => d >= from && d <= today).sort();
}

// ---------- rounds ----------

// The attempts of a round that still stand (an undo names the ones it removes),
// one per day: the latest logged, by when it happened and then by when it arrived.
export function indexAttempts(events) {
  const undone = new Set(events.flatMap((e) => (e.kind === 'undo' ? e.targets : [])));
  const byDay = new Map();
  for (const e of events) {
    if (e.kind !== 'attempt' || undone.has(e.id)) continue;
    const was = byDay.get(e.day);
    if (!was || e.at > was.at || (e.at === was.at && e.id > was.id)) byDay.set(e.day, e);
  }
  return byDay;
}

// How many days a week a plan asks for.
export const perWeek = (schedule) => (schedule.kind === 'daily' ? 7 : schedule.kind === 'days' ? schedule.days.length : schedule.target);
export const roundEnd = (start, plan) => addDays(start, plan.length - 1);

// Whether a plan counted in days asks for a day. A plan counted in weeks asks for
// none in particular.
export function asks(plan, day) {
  if (plan.schedule.kind === 'daily') return true;
  if (plan.schedule.kind === 'days') return plan.schedule.days.includes(weekday(day));
  return false;
}

// Each day of a round, with what it counts as. A day plan's states:
//   done  missed (logged)  unlogged (ended with nothing; counts as missed)
//   open (today, nothing yet)  future  off (not asked for)
// A week plan's days are done, missed, or "." (nothing logged); its weeks count.
function dayRows(round, byDay, today, last) {
  const rows = [];
  const weekly = round.plan.schedule.kind === 'weekly';
  for (let day = round.start; day <= last; day = addDays(day, 1)) {
    const attempt = byDay.get(day) ?? null;
    let state;
    if (attempt) state = attempt.outcome;
    else if (!weekly && !asks(round.plan, day)) state = 'off';
    else if (day > today) state = 'future';
    else if (weekly) state = day === today ? 'open' : 'none';
    else state = day === today ? 'open' : 'unlogged';
    rows.push({ day, state, attempt });
  }
  return rows;
}

const CODES = { done: 'd', missed: 'x', unlogged: 'u', open: 'o', future: '_', off: '.', none: '.' };

// How a round counts a day asked for that ended with nothing logged: the rule in
// force when it started (rounds from before there was a choice count it missed).
export const unloggedRule = (round) => round.tuning?.['count.unlogged'] ?? 'missed';

// The fewest days a round must count to graduate: the bar's floor, but never
// more than the days the round asks for, or a short or sparse round could never
// graduate at all (the simulation found exactly that; see
// docs/ASPIRATIONS-TUNING.md).
export const floorOf = (bar, total) => Math.min(bar.minAttempts ?? 0, total);

// The counts of a round as of today, and whether its bar can still be met.
function tally(round, rows, today) {
  const { plan } = round;
  const minRate = plan.bar.minRate;
  const skip = unloggedRule(round) === 'skipped';
  const yesterday = addDays(today, -1);
  let done = 0, missed = 0, unlogged = 0, total = 0, possible = 0;
  if (plan.schedule.kind === 'weekly') {
    const n = plan.schedule.target;
    for (let i = 0; i < rows.length; i += 7) {
      const week = rows.slice(i, i + 7);
      const d = Math.min(n, week.filter((r) => r.state === 'done').length);
      const x = week.filter((r) => r.state === 'missed').length;
      const last = week[week.length - 1].day;
      total += n;
      if (last < today) {
        // A week that is over asked for n days, however many were logged.
        done += d;
        missed += Math.min(x, n - d);
        unlogged += Math.max(0, n - d - x);
        possible += d + (last === yesterday ? Math.min(n - d, week.filter((r) => r.day === yesterday && r.state === 'none').length) : 0);
      } else {
        done += d;
        missed += Math.min(x, n - d);
        const free = week.filter((r) => (r.day >= today && !r.attempt) || (r.day === yesterday && !r.attempt)).length;
        possible += d + Math.min(n - d, free);
      }
    }
  } else {
    for (const r of rows) {
      if (r.state === 'off') continue;
      total += 1;
      if (r.state === 'done') done += 1;
      else if (r.state === 'missed') missed += 1;
      else if (r.state === 'unlogged') unlogged += 1;
      // What could still be done: today, the days to come, and yesterday, which can be logged late.
      if (r.state === 'done' || r.state === 'open' || r.state === 'future' || (r.state === 'unlogged' && r.day === yesterday)) possible += 1;
    }
  }
  // With unlogged days left out, what is still open counts on both sides: the
  // best that can happen is that every day left is done and logged.
  const asked = done + missed + (skip ? 0 : unlogged);
  const open = possible - done;
  const best = skip ? ratio(done + open, done + missed + open) ?? 0 : (total ? possible / total : 0);
  const most = skip ? done + missed + open : total;
  const floor = floorOf(plan.bar, total);
  return {
    asked, done, missed: missed + (skip ? 0 : unlogged), missedLogged: missed, unlogged, total,
    rate: ratio(done, asked),
    canMeet: total > 0 && best >= minRate - 1e-9 && most >= floor,
  };
}

// ---------- what helped ----------

const share = (count, of) => ratio(count, of);
const side = (rows) => ({ done: rows.filter((r) => r.state === 'done').length, of: rows.length, rate: ratio(rows.filter((r) => r.state === 'done').length, rows.length) });

const WEEKDAY_NAMES = { sun: 'Sundays', mon: 'Mondays', tue: 'Tuesdays', wed: 'Wednesdays', thu: 'Thursdays', fri: 'Fridays', sat: 'Saturdays' };

function sentence(kind, name, w, wo) {
  const a = `${w.done} of ${w.of}`;
  const b = `${wo.done} of ${wo.of}`;
  if (kind === 'condition') return `When “${name}”: ${a}. Otherwise: ${b}.`;
  if (kind === 'tag') return `Tagged ${name}: ${a}. Otherwise: ${b}.`;
  if (kind === 'place') return `At ${name}: ${a}. Elsewhere: ${b}.`;
  return `On ${WEEKDAY_NAMES[name]}: ${a}. Other days: ${b}.`;
}

// The rate when something was so and when it wasn't, for each condition, tag,
// place and weekday: only where each side has RULES.floor days or more, biggest
// difference first. Conditions, tags and places come from what was logged, so
// they use logged days only; a weekday is known for every day asked for.
export function conditionalRates(round, rows) {
  const logged = rows.filter((r) => r.attempt);
  // An empty day counts on a weekday only where it counts in the rate: under
  // "left out", Mondays with nothing logged are not Mondays missed.
  const counted = unloggedRule(round) === 'skipped' ? ['done', 'missed'] : ['done', 'missed', 'unlogged'];
  const decided = rows.filter((r) => counted.includes(r.state));
  const found = [];
  const consider = (kind, name, pool, has, known = () => true) => {
    const w = pool.filter((r) => known(r) && has(r));
    const wo = pool.filter((r) => known(r) && !has(r));
    if (w.length < RULES.floor || wo.length < RULES.floor) return;
    const withSide = side(w);
    const withoutSide = side(wo);
    found.push({ kind, name, with: withSide, without: withoutSide, diff: Math.round((withSide.rate - withoutSide.rate) * 1e4) / 1e4, text: sentence(kind, name, withSide, withoutSide) });
  };
  const conditions = new Set(round.plan.conditions);
  for (const r of logged) for (const name of Object.keys(r.attempt.conditions ?? {})) conditions.add(name);
  for (const name of conditions) {
    consider('condition', name, logged, (r) => r.attempt.conditions?.[name] === true, (r) => typeof r.attempt.conditions?.[name] === 'boolean');
  }
  const tags = new Set(logged.flatMap((r) => r.attempt.tags ?? []));
  for (const tag of tags) consider('tag', tag, logged, (r) => (r.attempt.tags ?? []).includes(tag));
  for (const place of placeNames(logged.map((r) => r.attempt))) {
    consider('place', place, logged, (r) => samePlace(r.attempt.place, place));
  }
  const pool = round.plan.schedule.kind === 'weekly' ? logged : decided;
  for (const day of new Set(pool.map((r) => weekday(r.day)))) consider('weekday', day, pool, (r) => weekday(r.day) === day);
  const order = ['condition', 'tag', 'place', 'weekday'];
  // With two places (or two weekdays) each is the other's "otherwise": say it once.
  const mirror = (x, y) => x.kind === y.kind && x.with.done === y.without.done && x.with.of === y.without.of && x.without.done === y.with.done && x.without.of === y.with.of;
  const fuller = [...found].sort((x, y) => y.with.of - x.with.of || y.diff - x.diff);
  const kept = fuller.filter((x, i) => !fuller.slice(0, i).some((y) => mirror(x, y)));
  return kept.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name));
}

// ---------- where and when it worked ----------

const samePlace = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
// Place names as first written, one per place whatever the capitals.
function placeNames(attempts) {
  const seen = new Map();
  for (const a of attempts) if (a.place && !seen.has(a.place.toLowerCase())) seen.set(a.place.toLowerCase(), a.place);
  return [...seen.values()];
}

// The share of successes at each place, most first.
export function placeConsistency(successes) {
  const places = placeNames(successes).map((name) => {
    const count = successes.filter((a) => samePlace(a.place, name)).length;
    return { name, count, share: share(count, successes.length) };
  }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { total: successes.length, placed: successes.filter((a) => a.place).length, places, top: places[0] ?? null };
}

const distance = (a, b) => {
  const d = Math.abs(a - b) % DAY_MINUTES;
  return Math.min(d, DAY_MINUTES - d);
};

// The mean of times on the clock face, and how tightly they gather (0 to 1).
function circularMean(points) {
  let x = 0, y = 0;
  for (const p of points) {
    const a = (2 * Math.PI * p) / DAY_MINUTES;
    x += Math.cos(a);
    y += Math.sin(a);
  }
  const r = Math.hypot(x, y) / points.length;
  return { mean: wrap(Math.round(snap((Math.atan2(y, x) * DAY_MINUTES) / (2 * Math.PI)))), r };
}

// To a millionth of a minute, before rounding to a minute: sin, cos and atan2
// differ in their last bits between JavaScript, Go and Swift, which at half a
// minute would round two ways.
const snap = (m) => Math.round(m * 1e6) / 1e6;

// The spread of times of day in minutes: the circular standard deviation.
export function spread(points) {
  if (points.length < 2) return points.length ? 0 : null;
  const { r } = circularMean(points);
  if (r <= 1e-9) return null;
  return Math.round(snap((Math.sqrt(-2 * Math.log(Math.min(1, r))) * DAY_MINUTES) / (2 * Math.PI)));
}

// Groups times of day (minutes from the day start, so the circle is the day)
// into at most `max` windows of ±`width` minutes: grow a window round the point
// with the most others near it, centre it on what it holds, take those out, and
// repeat. Each: { centre, from, until (minutes), members }.
export function clusterTimes(points, width, max) {
  let left = [...points];
  const windows = [];
  while (left.length && windows.length < max) {
    let best = null;
    for (const c of left) {
      const members = left.filter((p) => distance(p, c) <= width);
      const cost = members.reduce((s, p) => s + distance(p, c), 0);
      if (!best || members.length > best.members.length || (members.length === best.members.length && cost < best.cost)) best = { centre: c, members, cost };
    }
    const { mean } = circularMean(best.members);
    const again = left.filter((p) => distance(p, mean) <= width);
    if (again.length >= best.members.length) best = { centre: mean, members: again };
    windows.push({ centre: best.centre, from: wrap(best.centre - width), until: wrap(best.centre + width), members: best.members });
    left = without(left, best.members);
  }
  return windows;
}

// `points` less `taken`, counting repeats: two successes at 09:00 are two points.
function without(points, taken) {
  const count = new Map();
  for (const p of taken) count.set(p, (count.get(p) ?? 0) + 1);
  return points.filter((p) => {
    const n = count.get(p) ?? 0;
    if (!n) return true;
    count.set(p, n - 1);
    return false;
  });
}

// When an attempt happened, as minutes from the start of its day; null when it
// was logged on another day than the one it counts for, so its time says nothing.
function minuteOf(attempt) {
  const zone = attempt.zone;
  const ms = Date.parse(attempt.at);
  if (!zone || Number.isNaN(ms) || habitDay(ms, zone, RULES.dayStart) !== attempt.day) return null;
  return wrap(minutesOf(localParts(ms, zone).time) - minutesOf(RULES.dayStart));
}

const atClock = (m) => clockOf(wrap(m + minutesOf(RULES.dayStart)));

// The times of day of the successes, gathered into windows, and their spread.
export function timeConsistency(successes, bar) {
  const points = successes.map(minuteOf).filter((m) => m !== null);
  const windows = clusterTimes(points, bar.windowMinutes, bar.maxWindows).map((w) => {
    // A centre on a five-minute mark, so a reminder made from it reads 08:35, not 08:33.
    const centre = Math.round(w.centre / 5) * 5;
    const offsets = w.members.map((p) => {
      const d = wrap(p - w.centre);
      return d > DAY_MINUTES / 2 ? d - DAY_MINUTES : d;
    });
    return {
      centre: atClock(centre),
      from: atClock(centre - bar.windowMinutes),
      until: atClock(centre + bar.windowMinutes),
      first: atClock(w.centre + Math.min(...offsets)),
      last: atClock(w.centre + Math.max(...offsets)),
      count: w.members.length,
      share: share(w.members.length, points.length),
    };
  });
  return { total: points.length, untimed: successes.length - points.length, windows, spread: spread(points), anchor: timeAnchor(windows, points.length, bar) };
}

// The fewest windows (up to the bar's maxWindows) that hold anchorShare of the
// timed successes, or how close the most of them come.
function timeAnchor(windows, total, bar) {
  let count = 0;
  for (let k = 1; k <= windows.length; k++) {
    count += windows[k - 1].count;
    if (total && count / total >= bar.anchorShare) return { met: true, windows: k, count, share: share(count, total) };
  }
  return { met: false, windows: windows.length, count, share: share(count, total) };
}

// How many successes came after the plan's cue ("after coffee"): a condition
// noted true on the attempt.
export function cueConsistency(successes, name) {
  if (!name) return { name: null, count: 0, of: successes.length, share: null };
  const count = successes.filter((a) => a.conditions?.[name] === true).length;
  return { name, count, of: successes.length, share: share(count, successes.length) };
}

// ---------- the graduation check ----------

const listed = (items) => (items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

// Each thing the bar asks for, met or not, with its numbers, so every client
// shows the same checklist.
export function graduationCheck(a) {
  const { bar } = a.plan;
  const list = [];
  list.push({
    id: 'complete', met: a.complete, day: a.day, length: a.plan.length,
    text: a.complete ? `The round is complete (${a.plan.length} days).` : `The round is complete: day ${a.day} of ${a.plan.length}.`,
  });
  list.push({
    id: 'rate', met: a.rate !== null && a.rate >= bar.minRate, rate: a.rate, minRate: bar.minRate, done: a.done, asked: a.asked,
    text: a.rate === null ? `A rate of ${pct(bar.minRate)}: nothing counted yet.` : `A rate of ${pct(bar.minRate)}: ${a.done} of ${a.asked}, ${pct(a.rate)}.`,
  });
  const floor = floorOf(bar, a.total);
  if (floor > 0) {
    list.push({
      id: 'attempts', met: a.asked >= floor, asked: a.asked, need: floor,
      text: `At least ${floor} days counted: ${a.asked}${a.asked >= floor ? '' : ' so far'}.`,
    });
  }
  const place = () => {
    const top = a.places.top;
    const met = !!top && top.share >= bar.anchorShare;
    return {
      id: 'place', met, place: top?.name ?? null, count: top?.count ?? 0, of: a.places.total, share: top?.share ?? null, need: bar.anchorShare,
      text: top ? `One place for ${pct(bar.anchorShare)} of successes: ${top.count} of ${a.places.total} at ${top.name}.` : `One place for ${pct(bar.anchorShare)} of successes: no place logged yet.`,
    };
  };
  const time = () => {
    const t = a.times.anchor;
    const used = a.times.windows.slice(0, t.windows).map((w) => w.centre);
    const within = bar.maxWindows === 1 ? `within ±${bar.windowMinutes} minutes of one time` : `within ±${bar.windowMinutes} minutes of at most ${bar.maxWindows} times`;
    return {
      id: 'time', met: t.met, windows: t.windows, times: used, count: t.count, of: a.times.total, share: t.share, need: bar.anchorShare,
      text: a.times.total ? `${capital(within)} for ${pct(bar.anchorShare)} of successes: ${t.count} of ${a.times.total}${used.length ? ` around ${listed(used)}` : ''}.` : `${capital(within)} for ${pct(bar.anchorShare)} of successes: no times yet.`,
    };
  };
  const cue = () => {
    const c = a.cue;
    const met = !!c.name && c.of > 0 && c.share >= bar.anchorShare;
    return {
      id: 'cue', met, cue: c.name, count: c.count, of: c.of, share: c.share, need: bar.anchorShare,
      text: !c.name ? `A cue for ${pct(bar.anchorShare)} of successes: the plan names no cue.`
        : c.of ? `After “${c.name}” for ${pct(bar.anchorShare)} of successes: ${c.count} of ${c.of}.` : `After “${c.name}” for ${pct(bar.anchorShare)} of successes: no successes yet.`,
    };
  };
  if (bar.anchor === 'place' || bar.anchor === 'both') list.push(place());
  if (bar.anchor === 'time' || bar.anchor === 'both') list.push(time());
  if (bar.anchor === 'cue') list.push(cue());
  if (bar.anchor === 'either') {
    const kinds = [place(), time(), ...(a.cue.name ? [cue()] : [])];
    const hit = kinds.find((k) => k.met);
    const what = a.cue.name ? 'A place, a time or a cue' : 'A place or a time';
    list.push({ id: 'anchor', met: !!hit, place: kinds[0], time: kinds[1], ...(kinds[2] ? { cue: kinds[2] } : {}), text: `${what}: ${hit ? hit.text : kinds.map((k) => k.text).join(' ')}` });
  }
  return { met: list.every((r) => r.met), metNow: list.filter((r) => r.id !== 'complete').every((r) => r.met), requirements: list };
}

// ---------- suggestions ----------

const PARTS = [[5 * 60, 'Morning'], [12 * 60, 'Afternoon'], [17 * 60, 'Evening'], [21 * 60, 'Night']];
// The part of the day a time of day is in.
export function partOfDay(time) {
  const m = minutesOf(time);
  let name = 'Night';
  for (const [from, part] of PARTS) if (m >= from) name = part;
  return name;
}

// The habit a round would graduate into: slots from the time windows that hold
// its successes, each reminding at its window's start; or, with no such times,
// the plan's number of days a week. The place and the bar go in the note.
export function suggestHabit(title, a) {
  const { plan } = a;
  const { bar } = plan;
  const notes = [];
  let schedule;
  if (a.times.anchor.met) {
    const names = new Map();
    const slots = a.times.windows.slice(0, a.times.anchor.windows).sort((x, y) => minutesOf(x.from) - minutesOf(y.from)).map((w) => {
      const part = partOfDay(w.centre);
      const n = (names.get(part) ?? 0) + 1;
      names.set(part, n);
      return { name: n > 1 ? `${part} ${n}` : part, remind: w.from, from: w.from, until: w.until };
    });
    schedule = plan.schedule.kind === 'days' ? { kind: 'days', days: plan.schedule.days, slots } : { kind: 'daily', slots };
    if (plan.schedule.kind === 'weekly') schedule = { kind: 'weekly', target: plan.schedule.target, remind: null };
  } else {
    schedule = { kind: 'weekly', target: perWeek(plan.schedule), remind: null };
  }
  if (a.places.top && a.places.top.share >= bar.anchorShare) notes.push(`At ${a.places.top.name}.`);
  if (a.cue.name && a.cue.of && a.cue.share >= bar.anchorShare) notes.push(`After “${a.cue.name}”.`);
  if (plan.minimum) notes.push(`At least: ${plan.minimum}.`);
  if (a.rate !== null) notes.push(`Round ${a.n}: ${a.done} of ${a.asked}, ${pct(a.rate)}; the bar was ${pct(bar.minRate)}.`);
  return { name: title, schedule, note: notes.join(' ') };
}

const DOWNSIZE = (s) => {
  if (s.kind === 'daily') return { kind: 'weekly', target: 4 };
  if (s.kind === 'days') return s.days.length > 1 ? { kind: 'weekly', target: s.days.length - 1 } : null;
  return s.target > 1 ? { kind: 'weekly', target: s.target - 1 } : null;
};
const lengthFor = (schedule, length) => (schedule.kind === 'weekly' ? Math.max(7, Math.ceil(length / 7) * 7) : length);

// What to try next after a round that missed its bar, from its numbers: the
// condition, tag or place where it went best, else the time that worked, else
// smaller. A suggestion, with the plan it would make; never applied by itself.
export function suggestRevision(a) {
  const { plan } = a;
  const helped = a.conditions.filter((c) => c.diff > 0 && c.kind !== 'weekday' && c.with.rate >= plan.bar.minRate).sort((x, y) => y.with.rate - x.with.rate || y.diff - x.diff)[0];
  if (helped?.kind === 'place') {
    return { kind: 'place', text: `It went best at ${helped.name}: ${helped.with.done} of ${helped.with.of}. Try it there.`, plan: { ...plan, place: helped.name }, basis: helped };
  }
  if (helped) {
    const what = helped.kind === 'tag' ? `tagged ${helped.name}` : `“${helped.name}”`;
    return { kind: helped.kind, text: `It went best when ${what}: ${helped.with.done} of ${helped.with.of}. Plan for that.`, plan: { ...plan, conditions: [...new Set([...plan.conditions, ...(helped.kind === 'condition' ? [helped.name] : [])])] }, basis: helped };
  }
  const top = a.times.windows[0];
  if (top && top.count >= RULES.floor && top.share >= 0.5) {
    return { kind: 'time', text: `${top.count} of ${a.times.total} successes were around ${top.centre}. Try it at ${top.from}.`, plan: { ...plan, time: top.from }, basis: top };
  }
  const smaller = DOWNSIZE(plan.schedule);
  const next = smaller ? { ...plan, schedule: smaller, length: lengthFor(smaller, plan.length) } : { ...plan, length: lengthFor(plan.schedule, Math.max(7, Math.floor(plan.length / 2))) };
  return { kind: 'smaller', text: 'Nothing stands out. Make it smaller: less each time, or fewer days.', plan: next, basis: null };
}

// ---------- a round, worked out ----------

// Everything about one round as of `today`: its days, counts and rate, whether
// its bar is met or can still be, what helped, where and when it worked, the
// graduation checklist and, where it applies, a suggestion.
//
// A round closed early (revised, dropped, or graduated before its end) has
// `stopped`, the last day it ran, and is read as of the day after.
export function analyzeRound(round, events, now, title = '') {
  const last = round.stopped && round.stopped < round.end ? round.stopped : round.end;
  const today = round.stopped && addDays(round.stopped, 1) < now ? addDays(round.stopped, 1) : now;
  const byDay = indexAttempts(events);
  const rows = dayRows(round, byDay, today, last);
  const counts = tally(round, rows, today);
  const complete = today > round.end;
  const day = complete ? round.plan.length : Math.min(round.plan.length, Math.max(0, daysBetween(round.start, today) + 1));
  const successes = rows.filter((r) => r.state === 'done').map((r) => r.attempt);
  const a = {
    n: round.n,
    start: round.start,
    end: round.end,
    plan: round.plan,
    outcome: round.outcome ?? (complete ? 'ended' : null),
    closedOn: round.closedOn ?? null,
    why: round.why ?? null,
    day,
    left: complete ? 0 : Math.max(0, daysBetween(today, round.end) + 1),
    complete,
    ...counts,
    calendar: rows.map((r) => CODES[r.state]).join(''),
    days: rows.map((r) => ({ day: r.day, state: r.state, ...(r.attempt ? { attempt: r.attempt.id } : {}) })),
    conditions: conditionalRates(round, rows),
    places: placeConsistency(successes),
    times: timeConsistency(successes, round.plan.bar),
    cue: cueConsistency(successes, round.plan.cue ?? null),
  };
  const check = graduationCheck(a);
  a.check = check;
  a.met = check.metNow;
  a.suggestedHabit = suggestHabit(title, a);
  // Only a round that has ended, or can no longer make it, needs a revision suggested.
  a.suggestion = (complete && !check.met) || (!complete && !counts.canMeet) ? suggestRevision(a) : null;
  return a;
}

// How a round's status reads in a line: "Round 2 · day 6 of 14 · 83%".
export function roundLine(a) {
  const parts = [`Round ${a.n}`, a.complete ? `ended ${a.end}` : `day ${a.day} of ${a.plan.length}`];
  if (a.rate !== null) parts.push(pct(a.rate));
  return parts.join(' · ');
}

// How a plan reads: "every day for 14 days", "4 times a week for 3 weeks".
export function planLine(plan) {
  const s = plan.schedule;
  const how = s.kind === 'daily' ? 'every day' : s.kind === 'days' ? `on ${listed(s.days.map((d) => capital(d)))}` : `${s.target === 1 ? 'once' : s.target === 2 ? 'twice' : `${s.target} times`} a week`;
  const long = s.kind === 'weekly' ? plural(plan.length / 7, 'week') : plural(plan.length, 'day');
  return `${how} for ${long}`;
}
