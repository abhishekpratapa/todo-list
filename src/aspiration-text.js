// How aspirations read in text: for Claude (the MCP tools) and anything else that
// describes one in words. Pure functions of an aspiration as the API gives it
// (see view() in aspirations.js); nothing here reads a file or the clock.

const pct = (r) => `${Math.round(r * 100)}%`;
const STAGE_NAMES = { wish: 'wish', prehabit: 'pre-habit', habit: 'habit', dropped: 'dropped' };

// How today stands for a pre-habit: "done", "missed", "not logged yet", "not asked for today".
export function todayText(a) {
  const t = a.today;
  if (!t) return null;
  if (!t.asked) return 'not asked for today';
  return t.outcome ?? 'not logged yet';
}

// One line: "#3 Typing — pre-habit · Round 2 · day 6 of 14 · 83% · every day for 14 days · today: not logged yet".
export function line(a) {
  const parts = [STAGE_NAMES[a.stage] ?? a.stage];
  if (a.stage === 'prehabit' && a.round) {
    parts.push(a.round.line, a.planLine);
    if (a.round.asked) parts.push(`${a.round.done} of ${a.round.asked} done`);
    parts.push(`today: ${todayText(a)}`);
    if (a.round.complete) parts.push(a.round.met ? 'met its bar: ready to graduate' : 'ended below its bar');
    else if (a.round.met) parts.push('meeting its bar so far');
  }
  if (a.stage === 'wish') {
    parts.push(`said on ${a.said.days} of the ${a.said.needed} days it takes${a.said.lastDay ? ` (last ${a.said.lastDay})` : ''}`);
    if (a.queued) parts.push(`waiting its turn since ${a.queued}`);
    if (a.faded) parts.push('faded');
  }
  if (a.stage === 'habit' && a.habitId) parts.push(`became habit #${a.habitId}`);
  return `#${a.id} ${a.title} — ${parts.join(' · ')}`;
}

// The graduation checklist, one requirement a line: "[x] A rate of 80%: 9 of 11, 82%."
export const checklist = (check) => check.requirements.map((r) => `[${r.met ? 'x' : ' '}] ${r.text}`);

// One aspiration in full: its plan, the round's checklist, what helped, where and
// when it worked, earlier rounds, and any suggestion. `a` is the detailed view
// (GET /aspirations/{id}), whose `rounds` are worked out in full.
export function detail(a) {
  const out = [line(a)];
  if (a.phrasings.length > 1) out.push(`Said as: ${a.phrasings.map((p) => `“${p}”`).join(', ')}`);
  if (a.note) out.push(`Note: ${a.note}`);
  const current = a.stage === 'prehabit' ? a.rounds?.[a.rounds.length - 1] : null;
  if (current) {
    const p = current.plan;
    const plan = [a.planLine, p.time ? `at ${p.time}` : null, p.place ? `at ${p.place}` : null, p.cue ? `after “${p.cue}”` : null, p.minimum ? `at least: ${p.minimum}` : null].filter(Boolean);
    out.push(`Plan: ${plan.join(', ')}. The bar: ${pct(p.bar.minRate)}${p.bar.anchor !== 'none' ? `, anchored by ${p.bar.anchor}` : ''}.`);
    out.push('', 'To graduate:', ...checklist(current.check));
    if (current.conditions?.length) out.push('', 'What made a difference:', ...current.conditions.slice(0, 5).map((c) => `- ${c.text}`));
    if (current.places?.top) out.push('', `Where: ${current.places.places.map((x) => `${x.name} ${x.count} of ${current.places.total}`).join(', ')}.`);
    const windows = current.times?.windows ?? [];
    if (windows.length) out.push(`When: ${windows.map((w) => `${w.count} of ${current.times.total} between ${w.from} and ${w.until}`).join('; ')}.`);
    if (current.suggestion) out.push('', `Suggestion: ${current.suggestion.text}`);
  }
  const past = (a.rounds ?? []).filter((r) => r !== current);
  if (past.length) {
    out.push('', 'Earlier rounds:');
    for (const r of past) out.push(`- Round ${r.n}, ${r.start} to ${r.end}: ${r.done} of ${r.asked}${r.rate !== null ? ` (${pct(r.rate)})` : ''}, ${r.outcome}${r.why ? `: ${r.why}` : ''}`);
  }
  return out.join('\n');
}

// The list as Claude reads it: pre-habits first, then the rest, and how many
// wishes there are without naming them (they are listed only when asked for).
export function list({ aspirations, wishes }, stage) {
  const out = aspirations.map(line);
  const askedForWishes = stage === 'wish' || stage === 'all';
  if (!askedForWishes && wishes) out.push('', `${wishes} wish${wishes === 1 ? '' : 'es'} kept out of sight; list them with stage "wish" if the user asks.`);
  return out.length ? out.join('\n') : stage === 'wish' ? '(no wishes)' : '(no pre-habits or graduated habits yet)';
}
