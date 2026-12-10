// What the menu bar item and the Dock badge show, worked out by todosd from the
// list in use, so the app only has to draw it: the count beside the icon, the
// tasks overdue, due today, in the next 7 days and undated, and the habits left
// today (and yesterday's, where a streak hangs on it). Until phase 3 the app
// worked this out itself, from the files.

import { dueGroups, summarize } from './store.js';
import * as habitText from './habit-text.js';
import { localParts } from './streaks.js';

const clip = (text, max = 52) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// A slot's name for a menu item. One with no name adds nothing to the habit's own.
const slotLabel = (habit, id) => habit.schedule.slots?.find((s) => s.id === id)?.name || '';

// The menu's items, each { label } (a heading), { label, task } (opens it),
// { label, more: true } (opens the window), or { separator: true }.
function taskItems(todos) {
  const due = dueGroups(todos);
  const dayName = (day) => new Date(day + 'T00:00').toLocaleDateString(undefined, { weekday: 'short' });
  const groups = [['Overdue', due.overdue], ['Due today', due.today], ['Next 7 days', due.upcoming], ['No due date', due.undated]];

  const items = [];
  let room = 12; // keep the menu a glanceable length
  for (const [label, list] of groups) {
    if (!list.length || room <= 0) continue;
    items.push({ label });
    for (const t of list.slice(0, room)) {
      const suffix = label === 'Next 7 days' ? `  (${dayName(t.due)})` : '';
      items.push({ label: clip(t.title) + suffix, task: t.id });
    }
    if (list.length > room) items.push({ label: `${list.length - room} more…`, more: true });
    room -= Math.min(list.length, room);
    items.push({ separator: true });
  }
  if (!items.length) items.push({ label: 'Nothing to do' }, { separator: true });
  return items;
}

// Habits still to do today, each checked in with a click, and yesterday's where a
// streak hangs on it. An item names the slot it shows, so the click and the label
// always agree: { id, label, checkins: [{ habit, slot, day }] }.
function habitItems({ habits, zone }, now) {
  const { due, done } = habitText.forToday(habits);
  const risky = habitText.atRiskHabits(habits);
  if (!due.length && !done.length && !risky.length) return [];
  const left = habitText.leftToday(habits);
  const items = [{ label: left ? `Habits · ${left} left today` : 'Habits · all done today' }];
  const { time } = localParts(now, zone);
  for (const h of due.slice(0, 8)) {
    const slot = habitText.nextSlot(h, time);
    const what = slot ? slotLabel(h, slot) : habitText.progress(h);
    items.push({ id: `habit-${h.id}`, label: [clip(h.name, 36), what].filter(Boolean).join(' · '), checkins: [{ habit: h.id, slot }] });
  }
  if (due.length > 8) items.push({ label: `${due.length - 8} more…`, more: true });
  if (risky.length) {
    items.push({ label: 'Still time for yesterday' });
    for (const h of risky.slice(0, 4)) {
      const missing = h.streak.atRisk.missing;
      items.push({
        id: `habit-${h.id}-yesterday`,
        label: [clip(h.name, 36), missing.map((id) => slotLabel(h, id)).filter(Boolean).join(', ')].filter(Boolean).join(' · '),
        checkins: (missing.length ? missing : [undefined]).map((slot) => ({ habit: h.id, slot, day: 'yesterday' })),
      });
    }
  }
  items.push({ separator: true });
  return items;
}

// `list` is { todos, habits: { habits, zone } }. The badge and the count beside
// the icon are overdue + due today. Habits are listed but not counted: an evening
// habit is not something to do all day.
export function glance(list, now = Date.now()) {
  const s = summarize(list.todos);
  return { attention: s.overdue + s.due_today, tasks: taskItems(list.todos), habits: habitItems(list.habits, now) };
}
