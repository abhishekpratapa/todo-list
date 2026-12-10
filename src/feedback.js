// The feedback loop: short questions asked at the moments they are about, the
// answers kept beside what actually happened, and proposals to change a setting
// (see tuning.js) worked out from both.
//
// A question is one line with two to four answers, plus "Not now" and "Stop
// asking this". It is never stored as pending: which questions are open is
// worked out from the aspirations and what has been answered, as everything else
// here is, so every client asks the same thing and nothing has to be cleaned up.
// Answers, dismissals and decisions about proposals are append-only events in
// aspirations.json (`feedback`), each with the values in force at that moment.
//
// Proposals are worked out the same way, never stored: a pure function of the
// answers since the setting last changed and the behaviour signals (pre-habits
// dropped in their first week, rounds missed narrowly, graduated habits that
// collapsed). A proposal moves a setting one step, within its bounds, and is
// applied only when the owner accepts it, unless "Apply small changes
// automatically" is on.

import { addDays, summarize } from './streaks.js';
import { NotFoundError, TodoError } from './errors.js';
import { nowMs } from './clock.js';
import { Unchanged, defineKind, stateOf } from './kinds.js';
import { commit, part } from './history.js';
import { analyzeRound, perWeek, planLine, unloggedRule } from './trials.js';
import {
  logInto, roundEventsIn, splitPhrasing, todayIn, viewIn,
} from './aspirations.js';
import { PARAMS, changeParam, formatValue, paramOf, settingsOf, settingsView, stepFrom } from './tuning.js';

// Fixed, not settings: how the loop itself behaves.
export const LOOP = {
  snoozeAfter: 2, // dismissals of one question before it waits...
  snoozeDays: 7, // ...this long
  cooldownDays: 14, // a declined proposal is not made again for this long
  lastAnswers: 4, // the answers looked at for a setting
  answersNeeded: 3, // of them, in one direction
  casesNeeded: 3, // behaviour cases in one direction
  bothNeeded: 2, // each, when answers and behaviour agree
  narrow: 0.1, // a round "missed narrowly" ended within this of its bar
  collapse: 0.5, // a graduated habit below this 30-day rate has collapsed
  ambiguous: [0.4, 0.75], // "Still doing it?" is asked only for a 30-day rate in here
  promoteDays: 7, // how long after a promotion its question stays open
  mergeDays: 14, // ...after a merge
  endDays: 14, // ...after a round ends
  stillDays: 14, // ...after the 30 days from graduating
  noticeDays: 7, // how long an automatic change is announced
};

const pct = (r) => `${Math.round(r * 100)}%`;
const dayOf = (iso) => String(iso).slice(0, 10);

export class FeedbackError extends TodoError {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------- the questions ----------

// Each question: the setting its answers speak to, and each answer's vote: +1
// for a step up, -1 for a step down, 0 for "as it is".
export const QUESTIONS = {
  empty: {
    param: 'count.unlogged',
    what: 'A day asked for was left empty',
    choices: [
      { id: 'done', label: 'Did it, forgot to log', vote: 1 },
      { id: 'missed', label: 'Didn’t do it', vote: -1 },
      { id: 'unsure', label: 'Can’t remember', vote: 0 },
    ],
  },
  merge: {
    param: 'match.similarity',
    what: 'A new wording was counted as a wish already on the list',
    choices: [{ id: 'yes', label: 'Yes', vote: 0 }, { id: 'split', label: 'No, split them', vote: 1 }],
  },
  promote: {
    param: 'promote.days',
    what: 'A wish became a pre-habit, or was queued to',
    choices: [{ id: 'soon', label: 'Too soon', vote: 1 }, { id: 'right', label: 'About right', vote: 0 }, { id: 'late', label: 'Should have been sooner', vote: -1 }],
  },
  feel: {
    param: 'round.length',
    what: 'Graduating is offered',
    choices: [{ id: 'yes', label: 'Yes', vote: 0 }, { id: 'notyet', label: 'Not yet', vote: 1 }],
  },
  missed: {
    param: 'bar.minRate',
    what: 'A round ended below its bar',
    choices: [{ id: 'high', label: 'The bar was too high', vote: -1 }, { id: 'plan', label: 'The plan was wrong', vote: 0 }, { id: 'neither', label: 'Neither', vote: 0 }],
  },
  length: {
    param: 'round.length',
    what: 'A round ended',
    choices: [{ id: 'short', label: 'Too short', vote: 1 }, { id: 'right', label: 'About right', vote: 0 }, { id: 'long', label: 'Too long', vote: -1 }],
  },
  half: {
    param: 'round.perWeek',
    what: 'A round is halfway through',
    choices: [{ id: 'much', label: 'Too much', vote: -1 }, { id: 'right', label: 'About right', vote: 0 }, { id: 'easy', label: 'Too easy', vote: 1 }],
  },
  still: {
    param: 'round.length',
    what: '30 days after graduating, when the habit’s numbers are unclear',
    choices: [{ id: 'yes', label: 'Yes', vote: 0 }, { id: 'sometimes', label: 'Now and then', vote: 0 }, { id: 'no', label: 'No', vote: 1 }],
  },
};
export const ASKS = Object.keys(QUESTIONS); // in the order they are asked

// What a setting was for a round: what it started with.
function inRound(param, round) {
  if (!round) return undefined;
  if (param === 'round.length') return round.plan.length;
  if (param === 'round.perWeek') return perWeek(round.plan.schedule);
  if (param === 'bar.minRate') return round.plan.bar.minRate;
  if (param === 'count.unlogged') return unloggedRule(round);
  return round.tuning?.[param];
}

function question(ask, asp, text, { round = null, day, extra = {}, settings }) {
  const q = QUESTIONS[ask];
  const id = [ask, asp.id, ...(extra.idParts ?? [round?.n].filter((x) => x !== undefined && x !== null))].join(':');
  const values = { setting: settings[q.param], ...(round ? { round: inRound(q.param, round) } : {}) };
  const { idParts, ...rest } = extra;
  return {
    id, ask, text, param: q.param, aspiration: asp.id, title: asp.title, round: round?.n ?? null, day,
    choices: q.choices.map(({ id: c, label }) => ({ id: c, label })), values, ...rest,
  };
}

// The habit a graduation made, and how it was kept up 30 and 60 days on (its own
// 30-day rate from streaks.js, as of each), from the habits file as read.
export function survival(asp, graduation, habitsDb, today) {
  const habit = habitsDb?.habits?.find((h) => h.id === asp.habitId);
  const graduated = graduation.day ?? dayOf(graduation.at);
  if (!habit) return { aspiration: asp.id, habit: asp.habitId, graduated, deleted: true, d30: null, d60: null };
  const events = habitsDb.events.filter((e) => e.habit === habit.id);
  const rateOn = (day) => (today >= day ? summarize(habit, events, day, habitsDb.zone?.name ?? 'UTC').rates.d30 : null);
  return { aspiration: asp.id, habit: habit.id, title: asp.title, graduated, d30: rateOn(addDays(graduated, 30)), d60: rateOn(addDays(graduated, 60)) };
}

// What questions and proposals are worked out against: today, and how the
// graduated habits have held up.
export function contextIn(db, habitsDb = readHabits(db)) {
  const today = todayIn(db);
  const kept = [];
  for (const asp of db.aspirations) {
    if (!asp.habitId) continue;
    const grad = db.events.filter((e) => e.aspiration === asp.id && e.kind === 'graduate').at(-1);
    if (grad) kept.push(survival(asp, grad, habitsDb, today));
  }
  return { today, survival: kept };
}

function readHabits(db) {
  try {
    return stateOf(db)?.habits ?? part('habits');
  } catch {
    return { habits: [], events: [] }; // an unreadable habits file says nothing about how they are going
  }
}

// Every question the moments so far raise, answered or not, before any limit.
export function openQuestions(db, ctx) {
  const settings = settingsOf(db);
  const t = ctx.today;
  const out = [];
  for (const asp of db.aspirations) {
    const events = db.events.filter((e) => e.aspiration === asp.id);
    const title = `“${asp.title}”`;

    // A wish became a pre-habit by itself, or was queued to.
    for (const e of events) {
      if (!((e.kind === 'promote' && e.auto && !e.fromQueue) || e.kind === 'queue')) continue;
      const round = e.kind === 'promote' ? asp.rounds.find((r) => r.n === e.round) : null;
      const day = e.kind === 'queue' ? e.day : round?.start ?? dayOf(e.at);
      if (day > t || addDays(day, LOOP.promoteDays) < t) continue;
      // Worded from where the wish stands now: once a queued wish has started,
      // "next in line" would no longer be true.
      const waiting = e.kind === 'queue' && asp.stage === 'wish' && asp.queued;
      const text = waiting ? `${title} is next in line to be tested. Right time to start testing it?` : `Right time to start testing ${title}?`;
      out.push(question('promote', asp, text, { day, settings, extra: { idParts: [e.id] } }));
    }

    // A new wording was taken as this wish.
    if (asp.stage === 'wish' || asp.stage === 'prehabit') {
      for (const e of events) {
        if (e.kind !== 'express' || !e.merged || addDays(e.day, LOOP.mergeDays) < t) continue;
        if (!asp.phrasings.includes(e.text)) continue;
        out.push(question('merge', asp, `Counted “${e.text}” as the same wish as ${title}. Right?`, { day: e.day, settings, extra: { idParts: [e.id], wording: e.text } }));
      }
    }

    for (const round of asp.rounds) {
      const a = analyzeRound(round, roundEventsIn(db, asp, round), t, asp.title);
      const running = asp.stage === 'prehabit' && !round.outcome;
      // Yesterday left empty, the round's last day included: it can still be
      // logged today, and that day may decide the round.
      if (running) {
        const yesterday = addDays(t, -1);
        const row = a.days.find((d) => d.day === yesterday);
        if (row?.state === 'unlogged') {
          out.push(question('empty', asp, `Yesterday, ${title}: did it, didn’t, or forgot to log?`, { round, day: yesterday, settings, extra: { idParts: [round.n, yesterday] } }));
        }
      }
      if (running && !a.complete) {
        if (a.day >= Math.ceil(round.plan.length / 2)) {
          out.push(question('half', asp, `How is the plan for ${title}: ${planLine(round.plan)}?`, { round, day: addDays(round.start, Math.ceil(round.plan.length / 2) - 1), settings }));
        }
      }
      if (running && a.check.met) out.push(question('feel', asp, `Does ${title} feel like a habit yet?`, { round, day: t, settings }));
      // A round that ran to its end, until a fortnight after.
      const ranOut = a.complete && !round.stopped && round.outcome !== 'dropped' && addDays(round.end, LOOP.endDays) >= t;
      if (ranOut) {
        out.push(question('length', asp, `Was ${round.plan.length} days the right length for ${title}?`, { round, day: addDays(round.end, 1), settings }));
        if (!a.check.met && a.rate !== null) {
          out.push(question('missed', asp, `${title} ended at ${pct(a.rate)}, under its ${pct(round.plan.bar.minRate)}. Was the bar too high, or the plan wrong?`, { round, day: addDays(round.end, 1), settings, extra: { rate: a.rate } }));
        }
      }
    }

    // Thirty days after graduating, when the habit's own numbers don't say.
    if (asp.stage === 'habit') {
      const s = ctx.survival.find((x) => x.aspiration === asp.id);
      const [low, high] = LOOP.ambiguous;
      if (s && !s.deleted && s.d30 !== null && s.d30 >= low && s.d30 < high && addDays(s.graduated, 30 + LOOP.stillDays) >= t) {
        out.push(question('still', asp, `Still doing ${title}?`, { day: addDays(s.graduated, 30), settings, extra: { idParts: [s.habit], rate: s.d30 } }));
      }
    }
  }
  return out.sort((x, y) => ASKS.indexOf(x.ask) - ASKS.indexOf(y.ask) || x.day.localeCompare(y.day) || x.aspiration - y.aspiration);
}

// The kinds of question the owner has said to stop asking, latest word wins.
export function stoppedAsks(feedback) {
  const stopped = new Set();
  for (const f of feedback) {
    if (f.kind === 'stop') stopped.add(f.ask);
    if (f.kind === 'resume') stopped.delete(f.ask);
  }
  return stopped;
}

// Whether a question is resting: dismissed today, or dismissed twice and not
// yet a week since.
function snoozed(q, feedback, today) {
  const dismissals = feedback.filter((f) => f.kind === 'dismiss' && f.question === q.id);
  if (!dismissals.length) return false;
  const last = dismissals[dismissals.length - 1].day;
  if (last === today) return true;
  return dismissals.length >= LOOP.snoozeAfter && today < addDays(last, LOOP.snoozeDays);
}

// The questions to show now: at most `questions.perDay` a day (a question
// counts once answered or dismissed), none while paused, none of a kind the
// owner stopped, none resting. Returns { due, waiting, ... }.
export function schedule(db, ctx) {
  const settings = settingsOf(db);
  const feedback = db.feedback ?? [];
  const answered = new Set(feedback.filter((f) => f.kind === 'answer').map((f) => f.question));
  const stopped = stoppedAsks(feedback);
  const open = openQuestions(db, ctx).filter((q) => !answered.has(q.id) && !stopped.has(q.ask) && !snoozed(q, feedback, ctx.today));
  const shownToday = feedback.filter((f) => (f.kind === 'answer' || f.kind === 'dismiss') && f.day === ctx.today).length;
  const paused = settings['questions.paused'];
  const room = paused ? 0 : Math.max(0, settings['questions.perDay'] - shownToday);
  const due = open.slice(0, room);
  return { due, waiting: open.length - due.length, shownToday, perDay: settings['questions.perDay'], paused, stopped: [...stopped] };
}

// ---------- proposals ----------

// When a setting last changed, or null.
const lastChange = (db, key) => (db.tuning?.history ?? []).filter((h) => h.key === key).at(-1)?.at ?? null;

// What actually happened, as cases for or against a step in a setting: each
// { signal, vote, at, aspiration }. A vote of 0 is a case that went fine, and
// counts in "n of m".
export function behaviour(db, ctx, key) {
  const cases = [];
  for (const asp of db.aspirations) {
    const events = db.events.filter((e) => e.aspiration === asp.id);
    if (key === 'promote.days') {
      for (const e of events.filter((x) => x.kind === 'promote')) {
        const round = asp.rounds.find((r) => r.n === e.round);
        if (e.auto && round) {
          // Promotion too eager: dropped within its first week.
          if (round.outcome === 'dropped' && round.closedOn <= addDays(round.start, 6)) cases.push({ signal: 'earlyDrop', vote: 1, at: e.at, aspiration: asp.id });
          else if (round.outcome || addDays(round.start, 6) < ctx.today) cases.push({ signal: 'earlyDrop', vote: 0, at: e.at, aspiration: asp.id });
        }
        // Too slow: made a pre-habit by hand, having been said more often than the threshold.
        if (!e.auto && e.from === 'wish' && e.said && e.said.days < e.said.needed && e.said.times > e.said.needed) {
          cases.push({ signal: 'slowHand', vote: -1, at: e.at, aspiration: asp.id });
        }
      }
    }
    if (key === 'match.similarity') {
      for (const e of events) if (e.kind === 'express' && e.corrected) cases.push({ signal: 'corrected', vote: -1, at: e.at, aspiration: asp.id });
    }
    if (key === 'bar.minRate') {
      for (const round of asp.rounds) {
        if (round.stopped || round.outcome === 'dropped') continue;
        const a = analyzeRound(round, roundEventsIn(db, asp, round), ctx.today, asp.title);
        if (!a.complete || a.rate === null) continue;
        const bar = round.plan.bar.minRate;
        const narrow = !a.check.met && a.rate >= bar - LOOP.narrow && a.rate < bar && a.asked >= (round.plan.bar.minAttempts ?? 0);
        if (narrow) cases.push({ signal: 'narrow', vote: -1, at: `${addDays(round.end, 1)}T12:00:00.000Z`, aspiration: asp.id });
      }
    }
    if (key === 'round.length') {
      const s = ctx.survival.find((x) => x.aspiration === asp.id);
      if (s && !s.deleted && s.d30 !== null) {
        const fell = s.d30 < LOOP.collapse || (s.d60 !== null && s.d60 < LOOP.collapse);
        cases.push({ signal: 'collapse', vote: fell ? 1 : 0, at: `${s.graduated}T12:00:00.000Z`, aspiration: asp.id, d30: s.d30, d60: s.d60 });
      }
    }
  }
  return cases;
}

const CHANGE_LINES = {
  'promote.days': (f, t) => `Start testing a wish once it has been said on ${t} days instead of ${f}`,
  'round.length': (f, t) => `Make rounds ${t} days instead of ${f}`,
  'round.perWeek': (f, t) => `Ask for ${formatValue('round.perWeek', t)} instead of ${formatValue('round.perWeek', f)}`,
  'bar.minRate': (f, t) => `Set the graduation bar at ${pct(t)} instead of ${pct(f)}`,
  'match.similarity': (f, t) => `Match wishes ${t > f ? 'more strictly' : 'more loosely'}: ${pct(t)} of words alike instead of ${pct(f)}`,
  'count.unlogged': (f, t) => (t === 'skipped' ? 'Leave days with nothing logged out of the rate, instead of counting them as missed' : 'Count days with nothing logged as missed, instead of leaving them out'),
};
export const changeLine = (key, from, to) => (CHANGE_LINES[key] ?? ((f, t) => `${paramOf(key).label}: ${formatValue(key, t)} instead of ${formatValue(key, f)}`))(from, to);

const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

function signalLine(signal, hits, all) {
  if (signal === 'earlyDrop') return `${hits} of your last ${all} pre-habits ${hits === 1 ? 'was' : 'were'} dropped in their first week`;
  if (signal === 'slowHand') return `you made ${hits} ${hits === 1 ? 'wish' : 'wishes'} a pre-habit by hand after saying ${hits === 1 ? 'it' : 'them'} more often than the threshold`;
  if (signal === 'corrected') return `you put ${hits} ${hits === 1 ? 'wording' : 'wordings'} with a wish the matching kept apart`;
  if (signal === 'narrow') return `${hits} ${hits === 1 ? 'round' : 'rounds'} missed the bar by less than ${Math.round(LOOP.narrow * 100)} points`;
  if (signal === 'collapse') return `${hits} of your ${all} graduated habits fell below ${pct(LOOP.collapse)} within ${hits === 1 ? '30 or 60 days' : '60 days'}`;
  return `${hits} cases`;
}

function answersLine(forAnswers, all) {
  const labels = [...new Set(forAnswers.map((a) => a.label))];
  if (labels.length === 1) return `you said “${labels[0]}” ${forAnswers.length} of the last ${all} times`;
  return `${forAnswers.length} of your last ${all} answers said so (${labels.map((l) => `“${l}”`).join(', ')})`;
}

// The changes the evidence asks for: at most one per setting, one step, within
// its bounds, each with its evidence in a sentence. Evidence counts only since
// the setting last changed. A proposal needs `answersNeeded` of the last
// `lastAnswers` answers one way, or `casesNeeded` behaviour cases one way, or
// `bothNeeded` of each; it is dropped when answers pull the other way as much,
// and for `cooldownDays` after the owner declines it.
export function proposals(db, ctx) {
  const settings = settingsOf(db);
  const feedback = db.feedback ?? [];
  const out = [];
  for (const p of PARAMS.filter((x) => x.tune !== 'hand')) {
    const since = lastChange(db, p.key);
    const after = (at) => !since || at > since;
    const answers = feedback.filter((f) => f.kind === 'answer' && f.param === p.key && after(f.at)).slice(-LOOP.lastAnswers)
      .map((f) => ({ ...f, label: QUESTIONS[f.ask]?.choices.find((c) => c.id === f.choice)?.label ?? f.choice }));
    const cases = behaviour(db, ctx, p.key).filter((c) => after(c.at));
    for (const dir of [1, -1]) {
      const to = stepFrom(p.key, settings[p.key], dir);
      if (to === null) continue;
      const aFor = answers.filter((a) => a.vote === dir);
      const aAgainst = answers.filter((a) => a.vote === -dir);
      const bFor = cases.filter((c) => c.vote === dir);
      const bAgainst = cases.filter((c) => c.vote === -dir);
      const strong = aFor.length >= LOOP.answersNeeded || bFor.length >= LOOP.casesNeeded || (aFor.length >= LOOP.bothNeeded && bFor.length >= LOOP.bothNeeded);
      if (!strong || aAgainst.length >= Math.max(1, aFor.length) || bAgainst.length >= Math.max(1, bFor.length)) continue;
      const id = `${p.key}:${dir > 0 ? 'up' : 'down'}`;
      const declined = feedback.some((f) => f.kind === 'decline' && f.proposal === id && f.day > addDays(ctx.today, -LOOP.cooldownDays) && after(f.at));
      if (declined) continue;
      const parts = [];
      if (aFor.length) parts.push(answersLine(aFor, answers.length));
      for (const signal of [...new Set(bFor.map((c) => c.signal))]) {
        const all = cases.filter((c) => c.signal === signal);
        parts.push(signalLine(signal, all.filter((c) => c.vote === dir).length, all.length));
      }
      const from = settings[p.key];
      out.push({
        id, key: p.key, label: p.label, from, to, direction: dir,
        shownFrom: formatValue(p.key, from), shownTo: formatValue(p.key, to),
        change: changeLine(p.key, from, to),
        evidence: `${changeLine(p.key, from, to)}: ${parts.join(', and ')}.`,
        apply: 'Apply', keep: `Keep ${formatValue(p.key, from)}`,
        answers: aFor.map((a) => a.id), cases: bFor.length,
      });
    }
  }
  return out;
}

// ---------- answering ----------

const iso = (ms) => new Date(ms).toISOString();

function record(db, kind, fields, by, via, key) {
  db.feedback ??= [];
  const event = { id: db.nextEventId++, kind, ...fields, day: todayIn(db), at: iso(nowMs()), by, ...(via ? { via } : {}), ...(key ? { key } : {}) };
  db.feedback.push(event);
  return event;
}

const findOpen = (db, ctx, id) => {
  const q = openQuestions(db, ctx).find((x) => x.id === id);
  if (!q) throw new FeedbackError('not_open', `No open question "${id}". It may have been answered, or its moment has passed.`);
  return q;
};

// The proposals "Apply small changes automatically" would apply now, as they are
// recorded with the change that applies them.
function automatic(db, ctx) {
  if (!settingsOf(db)['tuning.auto']) return [];
  return proposals(db, ctx).map((p) => ({ key: p.key, to: p.to, reason: p.evidence, evidence: { proposal: p.id, answers: p.answers, cases: p.cases } }));
}

function applyEach(db, list, by, via) {
  return list.map((a) => changeParam(db, a.key, a.to, { reason: a.reason, source: 'feedback', by, via, evidence: a.evidence, auto: true })).filter(Boolean);
}

// Answers a question. Some answers also fix the data: "No, split them" takes the
// wording out into a wish of its own, and "Did it" or "Didn't" for an empty day
// logs that day. The answer keeps the setting's value as it was, and the
// aspiration and round it was about. Returns { answer, effect, applied, next }.
// The question, and what it applies automatically, are decided where it is
// answered, and recorded with it.
export function answer(id, choice, by = 'me', { via, key, habitsDb } = {}) {
  return commit('feedback.answer', { question: String(id), choice: String(choice) }, { by, via, key, habitsDb });
}

defineKind('feedback.answer', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const { by, via, key, habitsDb } = ctx;
    const repeated = key && (db.feedback ?? []).find((f) => f.key === key);
    if (repeated) return new Unchanged({ answer: repeated, effect: null, applied: [], next: null });
    if (ctx.live) p.q = findOpen(db, contextIn(db, habitsDb), p.question);
    const { q } = p;
    if ((db.feedback ?? []).some((f) => f.kind === 'answer' && f.question === q.id)) throw new FeedbackError('answered', 'That question has been answered already.');
    const spec = QUESTIONS[q.ask];
    const picked = spec.choices.find((c) => c.id === p.choice);
    if (!picked) throw new FeedbackError('bad_choice', `Answer one of: ${spec.choices.map((c) => c.id).join(', ')}.`);
    const asp = db.aspirations.find((a) => a.id === q.aspiration);
    let effect = null;
    if (q.ask === 'merge' && picked.id === 'split') {
      if (!asp) throw new NotFoundError(`No aspiration with id #${q.aspiration}`);
      const wish = splitPhrasing(db, asp, q.wording, by, via);
      effect = { split: viewIn(db, wish) };
    }
    if (q.ask === 'empty' && (picked.id === 'done' || picked.id === 'missed')) {
      if (!asp) throw new NotFoundError(`No aspiration with id #${q.aspiration}`);
      const logged = logInto(db, asp, { input: { outcome: picked.id, date: q.day } }, by, { via });
      effect = { attempt: logged.attempt };
    }
    const event = record(db, 'answer', {
      question: q.id, ask: q.ask, choice: picked.id, param: q.param, vote: picked.vote, values: q.values,
      aspiration: q.aspiration, round: q.round,
    }, by, via, key);
    if (ctx.live) p.auto = automatic(db, contextIn(db, habitsDb));
    const applied = applyEach(db, p.auto, by, via);
    return { answer: event, effect, applied, next: schedule(db, contextIn(db, habitsDb)).due[0] ?? null };
  },
});

// "Not now" (Esc, a swipe): it comes back another day; dismissed twice, in a week.
export function dismiss(id, by = 'me', { via, key, habitsDb } = {}) {
  return commit('feedback.notnow', { question: String(id) }, { by, via, key, habitsDb });
}

defineKind('feedback.notnow', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    if (ctx.live) p.q = findOpen(db, contextIn(db, ctx.habitsDb), p.question);
    const { q } = p;
    const event = record(db, 'dismiss', { question: q.id, ask: q.ask, aspiration: q.aspiration }, ctx.by, ctx.via, ctx.key);
    return { dismissed: event, next: schedule(db, contextIn(db, ctx.habitsDb)).due[0] ?? null };
  },
});

function checkAsk(ask) {
  if (!QUESTIONS[ask]) throw new FeedbackError('bad_question', `No question "${ask}". Questions: ${ASKS.join(', ')}.`);
}

// "Stop asking this": no more questions of this kind, until resumed from the settings.
export function stopAsking(ask, by = 'me', { via } = {}) {
  checkAsk(ask);
  return commit('feedback.ask', { ask, asking: false }, { by, via });
}

export function resumeAsking(ask, by = 'me', { via } = {}) {
  checkAsk(ask);
  return commit('feedback.ask', { ask, asking: true }, { by, via });
}

defineKind('feedback.ask', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    const stopped = stoppedAsks(db.feedback ?? []).has(p.ask);
    if (stopped !== p.asking) return new Unchanged({ stopped: [...stoppedAsks(db.feedback ?? [])] });
    record(db, p.asking ? 'resume' : 'stop', { ask: p.ask }, ctx.by, ctx.via);
    return { stopped: [...stoppedAsks(db.feedback)] };
  },
});

// Applies a proposal ("Apply" on its card). The change carries its evidence.
export function acceptProposal(id, by = 'me', { via, source = 'feedback', habitsDb } = {}) {
  return commit('feedback.accept', { proposal: String(id), source }, { by, via, habitsDb });
}

defineKind('feedback.accept', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    if (ctx.live) {
      const found = proposals(db, contextIn(db, ctx.habitsDb)).find((x) => x.id === p.proposal);
      if (!found) throw new NotFoundError(`No proposal "${p.proposal}" now. The evidence may have changed.`);
      p.p = { id: found.id, key: found.key, from: found.from, to: found.to, evidence: found.evidence, answers: found.answers, cases: found.cases };
    }
    const found = p.p;
    const change = changeParam(db, found.key, found.to, { reason: found.evidence, source: p.source, by: ctx.by, via: ctx.via, evidence: { proposal: found.id, answers: found.answers, cases: found.cases } });
    record(db, 'accept', { proposal: found.id, key: found.key, from: found.from, to: found.to, change: change.id }, ctx.by, ctx.via);
    return { change, settings: settingsOf(db) };
  },
});

// Keeps the setting as it is ("Keep 14 days"): the proposal rests for a fortnight.
export function declineProposal(id, by = 'me', { via, habitsDb } = {}) {
  return commit('feedback.decline', { proposal: String(id) }, { by, via, habitsDb });
}

defineKind('feedback.decline', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    if (ctx.live) {
      const found = proposals(db, contextIn(db, ctx.habitsDb)).find((x) => x.id === p.proposal);
      if (!found) throw new NotFoundError(`No proposal "${p.proposal}" now.`);
      p.p = { id: found.id, key: found.key, from: found.from, to: found.to };
    }
    const event = record(db, 'decline', { proposal: p.p.id, key: p.p.key, from: p.p.from, to: p.p.to }, ctx.by, ctx.via);
    return { declined: event };
  },
});

// Applies what is proposed, when "Apply small changes automatically" is on. For
// a daily tick, on the hub only (two devices doing it would each record it);
// answering a question does it too. Returns the changes.
export function applyProposals(by = 'me', { via, habitsDb } = {}) {
  return commit('feedback.apply', {}, { by, via, habitsDb });
}

defineKind('feedback.apply', {
  domains: ['aspirations'],
  apply(state, p, ctx) {
    const db = state.aspirations;
    if (ctx.live) p.auto = automatic(db, contextIn(db, ctx.habitsDb));
    const changes = applyEach(db, p.auto, ctx.by, ctx.via);
    return changes.length ? { changes } : new Unchanged({ changes });
  },
});

// ---------- what clients show ----------

// Everything a Tuning screen shows: each setting with its value, default, what
// it controls, its history and any proposal waiting; the questions due and the
// switches; recent answers; and changes made automatically lately (a notice with
// an undo).
export function tuningView({ habitsDb } = {}) {
  const db = part('aspirations');
  const ctx = contextIn(db, habitsDb);
  const waiting = proposals(db, ctx);
  const history = db.tuning?.history ?? [];
  const undone = new Set(history.map((h) => h.undoes).filter(Boolean));
  const feedback = db.feedback ?? [];
  return structuredClone({
    settings: settingsView(db).map((s) => ({ ...s, proposal: waiting.find((p) => p.key === s.key) ?? null })),
    proposals: waiting,
    questions: { ...schedule(db, ctx), kinds: ASKS.map((ask) => ({ ask, what: QUESTIONS[ask].what, param: QUESTIONS[ask].param, stopped: stoppedAsks(feedback).has(ask) })) },
    feedback: feedback.slice(-50),
    notices: history.filter((h) => h.auto && !undone.has(h.id) && dayOf(h.at) >= addDays(ctx.today, -LOOP.noticeDays)),
    history,
    survival: ctx.survival,
    today: ctx.today,
  });
}

// The questions to show now, for a card in the Aspirations area.
export function questionsDue({ habitsDb } = {}) {
  const db = part('aspirations');
  return structuredClone(schedule(db, contextIn(db, habitsDb)));
}
