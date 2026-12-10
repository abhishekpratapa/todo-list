// What the Mac should tell its owner, and when: task reminders, the 9 AM summary,
// habit reminders, pre-habit notices, and Claude's updates. todosd decides; the
// Todos app shows them, since only an app bundle can post a macOS notification
// (docs/SYNC.md, section 18).
//
// Each notice is queued until the app says it has shown it, and the queue is kept
// on disk, so one decided while the app wasn't running is shown when it next is,
// and none is lost to a restart. What was decided is recorded before it is
// queued (a reminder is marked delivered, a key is kept in service.json), so a
// crash can never offer the same thing twice. Node built-ins only.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { dailySummary, pendingReminders, today } from './store.js';
import * as habitText from './habit-text.js';
import { dueReminders } from './habit-reminders.js';
import * as aspirationNotices from './aspiration-notices.js';

const SUMMARY_HOUR = 9;
// On another Mac's list a reminder is that Mac's to mark as delivered. This one
// shows each once, and only within a few hours of its time: one long past was
// shown wherever the list was in use then.
const HOST_REMINDER_HOURS = 12;
// A notice the app never came to show is dropped after a day: by then it says nothing useful.
const KEEP_MS = 24 * 3600_000;
const MAX_QUEUED = 100;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function dueLabel(due, t0) {
  if (!due) return '';
  if (due < t0) return ' · overdue';
  if (due === t0) return ' · due today';
  return ` · due ${new Date(due + 'T00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`;
}

// The notices, for one todosd.
//   file          where the queue is kept (notices.json in the settings folder)
//   settings      todosd's settings (service-settings.js), with save()
//   current()     the list as it is now: { host: bool, fetched, todos, habits: { habits, zone }, aspirations }
//                 (another Mac's list while one is in use, else this Mac's own)
//   markReminded  records reminders as delivered on this Mac's own list
//   tune(t0)      runs once a day from the checks (applying tuning proposals)
//   now           the clock, for the tests
export function createNotices({ file, settings, save, current, markReminded, tune = () => {}, now = Date.now }) {
  const listeners = new Set();
  let queue = [];
  try {
    queue = JSON.parse(fs.readFileSync(file, 'utf8')).filter((n) => n && n.id && now() - Date.parse(n.at) < KEEP_MS);
  } catch {
    // none yet
  }

  const write = () => {
    try {
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(queue, null, 2), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch (e) {
      console.error(`Could not save the notices: ${e.message}`);
    }
  };

  // Queues one notice and tells whoever listens (the app, over the socket).
  //   kind    reminder, reminders, summary, habit, prehabit, claude, host, test
  //   open    what a click opens: { task }, { habit }, { aspiration }, or { window: true }
  //   show    false: no notification, only the in-window part (the switch is off)
  //   page    { task, title }: also show it in the window, in case notifications are off
  //   bounce  bounce the Dock icon
  //   unlessFocused   not worth showing while the window is in front
  function offer(notice) {
    const n = { id: crypto.randomBytes(6).toString('hex'), at: new Date(now()).toISOString(), show: true, ...notice };
    queue.push(n);
    if (queue.length > MAX_QUEUED) queue = queue.slice(-MAX_QUEUED);
    write();
    for (const fn of listeners) fn(n);
    return n;
  }

  const remember = (key, keys, keep) => {
    settings[key] = [...settings[key], ...keys].slice(-keep); // first, so none can be shown twice
    save();
  };

  function aspirationCheck(list) {
    if (!settings.prehabitNotifications) return;
    const due = aspirationNotices.dueNotices(list.aspirations, now(), settings.aspirationNoticed);
    if (!due.length) return;
    remember('aspirationNoticed', due.map((n) => n.key), 100);
    for (const n of due) offer({ kind: 'prehabit', title: n.title, body: n.body, open: { aspiration: n.aspiration } });
  }

  function habitCheck(list) {
    if (!settings.habitNotifications) return;
    const due = dueReminders(list.habits.habits, now(), settings.habitReminded);
    if (!due.length) return;
    remember('habitReminded', due.map((r) => r.key), 60);
    for (const r of due) offer({ kind: 'habit', title: r.title, body: r.body, open: { habit: r.habit } });
  }

  function announceReminders(due, t0) {
    if (!due.length) return;
    // With "Reminder Notifications on This Mac" off, the reminder is still marked as
    // delivered and still shows in the window, but nothing pops up or bounces here.
    const announce = settings.reminderNotifications;
    if (due.length <= 3) {
      for (const t of due) {
        offer({ kind: 'reminder', title: t.title, body: `Reminder${dueLabel(t.due, t0)}`, open: { task: t.id }, show: announce, bounce: announce, page: { task: t.id, title: t.title } });
      }
    } else if (announce) {
      offer({ kind: 'reminders', title: `${due.length} reminders`, body: due.map((t) => t.title).join(', '), open: { window: true }, bounce: true });
    }
  }

  function summaryCheck(list, t0) {
    if (!settings.dailySummary || settings.lastSummaryDate === t0 || new Date(now()).getHours() < SUMMARY_HOUR) return;
    settings.lastSummaryDate = t0;
    save();
    const parts = [dailySummary(list.todos), habitText.dailyHabitSummary(list.habits.habits), aspirationNotices.dailySummary(list.aspirations)].filter(Boolean);
    if (parts.length) offer({ kind: 'summary', title: parts.map((s) => s.title).join(' · '), body: parts.map((s) => s.body).join('\n'), open: { window: true } });
  }

  function hostReminders(list, t0) {
    const at = now();
    const shownHere = new Set(settings.hostReminded);
    const due = list.todos.filter((t) => t.status !== 'done' && t.remindAt && Date.parse(t.remindAt) <= at
      && at - Date.parse(t.remindAt) < HOST_REMINDER_HOURS * 3600_000 && !shownHere.has(`${t.id}@${t.remindAt}`));
    if (due.length) remember('hostReminded', due.map((t) => `${t.id}@${t.remindAt}`), 200);
    announceReminders(due, t0);
  }

  // Looks at what has come due (including what came due while nothing was running).
  // todosd calls this every 20 seconds, on waking, and when a switch is turned on.
  function check() {
    let list;
    try {
      list = current();
    } catch {
      return; // the list can't be read right now; the next look will retry
    }
    if (list.host && !list.fetched) return;
    const t0 = today();
    habitCheck(list);
    aspirationCheck(list);
    if (list.host) {
      hostReminders(list, t0);
    } else {
      tune(t0);
      const due = pendingReminders(list.todos);
      if (due.length) markReminded(due.map((t) => t.id)); // first, so a crash can't deliver the same reminder twice
      announceReminders(due, t0);
    }
    summaryCheck(list, t0);
  }

  // Claude's updates: a comment, a task finished or blocked by a Claude session.
  // What was already seen of each task (status and number of activity entries) is
  // kept in memory, so only what is new since todosd started notifies.
  let seen = null;
  function claudeUpdates(todos) {
    const before = seen;
    seen = new Map(todos.map((t) => [t.id, { status: t.status, activity: t.activity.length }]));
    if (!before || !settings.claudeNotifications) return;
    const updates = [];
    for (const t of todos) {
      const prev = before.get(t.id);
      if (!prev) continue; // a task Claude just added: no need to announce it
      const fresh = t.activity.slice(prev.activity).filter((a) => a.by !== 'me');
      if (!fresh.length) continue;
      const who = fresh[fresh.length - 1].by.split(' · ')[0]; // "Claude Code · repo" -> "Claude Code"
      const comment = fresh.filter((a) => a.kind === 'comment').pop()?.text;
      const moved = (label) => prev.status !== t.status && fresh.some((a) => a.kind === 'event' && a.text.includes(`→ ${label}`));
      if (moved('Done')) updates.push({ t, title: `${who} finished: ${t.title}`, body: comment || 'Marked done.' });
      else if (moved('Blocked')) updates.push({ t, title: `${who} is blocked: ${t.title}`, body: comment || 'Marked blocked.' });
      else if (comment) updates.push({ t, title: `${who} commented: ${t.title}`, body: comment });
    }
    // You're already looking at the board if the window is in front, where the card flashes.
    if (updates.length > 3) {
      offer({ kind: 'claude', title: `Claude updated ${updates.length} tasks`, body: updates.map((u) => u.t.title).join(', '), open: { window: true }, unlessFocused: true });
    } else {
      for (const u of updates) offer({ kind: 'claude', title: u.title, body: clip(u.body, 180), open: { task: u.t.id }, unlessFocused: true });
    }
  }

  return {
    check,
    claudeUpdates,
    // Starts again from the list as it now is (another Mac's list, or back to this one's).
    forget() {
      seen = null;
    },
    offer,
    pending: () => [...queue],
    // The app showed it (or chose not to). Returns whether it was still queued.
    shown(id) {
      const before = queue.length;
      queue = queue.filter((n) => n.id !== id);
      if (queue.length === before) return false;
      write();
      return true;
    },
    onNotice(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
