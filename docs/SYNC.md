# Sync: a Todos service on every device

This is the design for running Todos on every device, each with its own copy of the list, and syncing them through the Mac. It is phase 1 of the work in `sync-prompt.md`: nothing here is built yet. Phases 2–8 build it in the order given at the end. The end of the document lists the decisions the owner needs to make, under **For the owner**.

Today the Mac Studio keeps the only list, and everything else is a client of it:
- the `todos` command on the Linux laptop, with a queue for four kinds of change;
- the iPhone app, with a larger queue;
- a second Mac, using the first one's list through "Use Another Mac's List".

None of them can read the list without the Mac. After this work:
- every device has its own install, works fully offline, and syncs with the Mac when it can;
- the always-on part of the Mac app runs as a headless service, `todosd`, kept running by launchd;
- the window and menu bar become a client of `todosd`.

The model is the one `leetcode-offline` uses (its README, "Other devices: the hub" and "Syncing your own installs", and `offline/SPEC.md`, "Several devices: hub, API and sync"):

1. **Each device only ever appends to its own log.** A log is a file of events, one per line.
2. **What is shown is worked out from all the logs together** (the *fold*), so it is the same on every device once they have synced.
3. **One machine is the hub,** the Mac Studio. Devices sync only with it. A sync gives the hub what the device has and the hub lacks, and takes in what the hub has from the other devices.
4. **A sync that breaks off is finished by the next one.** Adding an event twice changes nothing.
5. **It is quiet when offline.** It retries after 30 s, then twice as long each time, up to every 30 minutes, and a status line says where things stand.

## Contents

1. [What runs where](#1-what-runs-where)
2. [Events](#2-events)
3. [Clocks and order](#3-clocks-and-order)
4. [Task numbers](#4-task-numbers)
5. [The fold](#5-the-fold)
6. [Conflict rules](#6-conflict-rules)
7. [Event kinds](#7-event-kinds)
8. [Logs on disk, and keeping the fold fast](#8-logs-on-disk-and-keeping-the-fold-fast)
9. [Migration](#9-migration)
10. [Claude sessions running an old MCP server](#10-claude-sessions-running-an-old-mcp-server)
11. [The sync protocol](#11-the-sync-protocol)
12. [Pairing and tokens](#12-pairing-and-tokens)
13. [Versions](#13-versions)
14. [Backups, copies and repair](#14-backups-copies-and-repair)
15. [Status](#15-status)
16. [API compatibility](#16-api-compatibility)
17. [The laptop's API](#17-the-laptops-api)
18. [Reminders, the summary and notifications](#18-reminders-the-summary-and-notifications)
19. [The Mac's service](#19-the-macs-service)
20. [The second Mac](#20-the-second-mac)
21. [The iPhone](#21-the-iphone)
22. [The conformance suite](#22-the-conformance-suite)
23. [The plan, phases 2–8](#23-the-plan-phases-28)
24. [For the owner](#24-for-the-owner)
25. [After the review](#25-after-the-review)

---

## 1. What runs where

| Device | Service | Its clients | Role |
| --- | --- | --- | --- |
| Mac Studio | `todosd` (Node, the code in `src/`), run by a launchd agent | the Electron app (window, menu bar, quick capture, notifications), `todos` over the socket, Claude sessions (MCP), other devices over Tailscale | **hub** |
| Linux laptop | `todosd` (Go, new), run by a systemd user unit | `todos` over the socket `~/.todos/todos.sock` | device |
| iPhone | none: the log and the fold live in `TodosKit`, inside the app and its extensions | the app, widgets, Shortcuts, the share sheet | device |
| Second Mac | `todosd` (Node), as on the hub | as on the hub | device |

**The rules stay where they are.** Tasks, queries, habits and streaks, aspirations with their trials, tuning and feedback stay in `src/`, which is the reference implementation. They are ported to:
- **Go** for the laptop;
- **Swift** for the iPhone.

The conformance suite ([§22](#22-the-conformance-suite)) is what keeps the three from drifting, and every implementation must pass all of it.

**Where the Go service goes.** It goes inside the existing `cli` Go module:
- the program is `cli/cmd/todosd`;
- its packages are under `cli/internal/` (`store`, `fold`, `server`, `sync`).

The reasons:
- It reuses `cli/internal/query`, the existing port of `src/query.js`, which already passes `test/fixtures/query-cases.json`.
- It reuses `cli/internal/api`, the types the CLI decodes, so the service and the command cannot disagree about a field.
- `cd cli && go test ./...` covers both, and `cli/build.sh` builds both.

The service imports only the standard library and those internal packages, so it adds none of the CLI's terminal libraries. If the owner prefers a top-level `todosd/` folder as a module of its own, the query port has to be copied or moved into a third shared module. See [For the owner](#24-for-the-owner).

## 2. Events

Every change the API can make becomes one or more **events**, appended to the log of the device where the change was made.

The envelope:

```json
{"v":1,"d":"lap-k3x9","s":42,"t":1765290000123,"c":0,"at":"2026-12-09T14:20:00.123Z","z":"America/Los_Angeles",
 "k":"task.set","via":"todos on lap","key":"6f1c…","p":{"task":17,"fields":{"priority":"high"}}}
```

| Field | What it is |
| --- | --- |
| `v` | The layout version the event was written in ([§13](#13-versions)). |
| `d` | The device id: a short name and four random characters (`mac-8qz2`, `lap-k3x9`, `iph-77ad`). It is fixed when the device is set up, kept in `device.json`, and never reused. |
| `s` | The sequence number in that device's log: 1, 2, 3… with no gaps. `d:s` is the event's id, its **uid**, unique everywhere. |
| `t`, `c` | The hybrid logical clock ([§3](#3-clocks-and-order)): milliseconds and a counter. This is what decides "later". |
| `at` | The device's wall clock when the event was written. It is shown in the activity log and is never used for order. |
| `z` | The device's time zone (IANA) when the event was written. Rules that need a local date use it, for example the due date of a repeating task's next occurrence. |
| `k` | The kind ([§7](#7-event-kinds)). |
| `by`, `via` | Who and through what, as today's activity entries have them: `by` is `me`, `claude`, or a session name such as `Claude Code · my-repo`; `via` is the client, such as `iPhone`, `todos on lap` or `Shortcut`. `by` is left out when it is `me`. |
| `key` | The `Idempotency-Key` of the request that made it, if it had one. |
| `pin` | Milliseconds: the moment the change was judged as of, when it isn't `at`. The API pins "now" while it reads a line captured earlier ("tomorrow" then means the day after it was typed); the fold applies the event as of `pin`, and stamps it with `at`. |
| `p` | The payload, which depends on the kind. |

**Numbers for things.** *(Changed in phase 2, from uids.)* Payloads name tasks, habits, aspirations, their events and tuning changes by **number**, the number API v1 shows:
- The hub numbers what it makes as it makes it, and records the numbers each event took in the event (`p.num: { "task": 23 }`), so that folding it again anywhere gives the same numbers.
- A device that makes something before the hub has numbered it numbers it provisionally, with negative numbers of its own (`p.prov`: [§4](#4-task-numbers)). The hub's `hub.number` event gives the real numbers; the fold keeps an alias from the device's `-n` to the real number, so that device's later events that still say `-n` reach the right thing.
- Since a device pulls the hub's log first, every foreign thing it sees already has its real number. Only its own things can be provisional.

The design first gave every object its creating event's uid, and kept numbers as a view. Numbers were chosen instead because every rule, every file and every client already works in numbers: the fold's state is then exactly today's three files, the projection is a plain rendering of it, and the rules in `src/` run unchanged as the fold. The uid of an event (`d:s`) still names events: in `hub.number`, `base`, conflict copies and outcomes.

**Events are facts, not requests.** The device that writes an event has already checked it against its own fold. For example:
- a title can't be empty;
- a start date can't be after the due date;
- a dependency must not make a loop.

So the event records what was decided:
- the slot a check-in went to;
- the check-ins an undo takes back;
- the parsed fields of a quick-capture line, read as of when it was typed.

The fold then needs no clock and no knowledge of the device, and every implementation reaches the same state from the same events. Where the fold finds an event no longer fits (another device got there first), [§5](#5-the-fold) says what happens. An event is never dropped.

## 3. Clocks and order

**Decision: a hybrid logical clock (HLC), with the day-ahead limit leetcode-offline uses.**

leetcode-offline decides "later" by each device's clock alone. That is not enough here, because of this case:
1. The owner edits a task's title on the Mac.
2. A minute later, after a sync, they edit it again on the laptop.
3. The laptop's clock is two minutes slow.

With wall clocks alone, the Mac's older edit wins and the newer one becomes the conflict copy. An HLC prevents this: a device never stamps an event earlier than any event it has already seen, so an edit made after seeing another always counts as later.

**How a device stamps an event.**
- `last` is the highest `(t, c)` it has in any log, its own or taken in.
- `now` is its wall clock in milliseconds.
- If `now > last.t`, the new stamp is `(now, 0)`. Otherwise it is `(last.t, last.c + 1)`.
- Taking in other devices' events raises `last`, so it is never lowered.

**The total order** of all events is by `t`, then `c`, then the device id (as text), then `s`. Every device sorts the same way. Two events can never tie, since `d:s` is unique.

**Clocks that are wrong.**
- The hub refuses events whose `t` is more than **one day** ahead of its own clock, as leetcode-offline does.
  - The sync status says by how much: `⇅ this laptop's clock is 2 days ahead: set it right, then todos sync`.
  - The events stay on the device. They are taken in once that time has nearly come, or at once after `todos sync repair`, which re-stamps the events not yet sent as of now, keeping their order.
  - Re-stamping is allowed because those events have never left the device. A device whose clock jumped ahead keeps stamping events ahead, because the HLC never goes back. So repair is the way out, and the status line names it.
- A device takes in nothing more than a day ahead of its own clock either. That protects it from a wrong hub clock.
- A clock that is off by more than **two minutes** but less than a day is not refused. It is named in the status (`⇅ synced 3m ago · this laptop's clock is 5m slow`), since it can still put two edits the wrong way round when the devices haven't synced in between.

**What depends on the time, and why HLC doesn't touch it.** Reminders, due dates, start dates, habit days and the 9 AM summary are **values** in events (`remindAt`, `due`, a check-in's `at` and `z`), not the order of events. Each device fires reminders by its own clock. A check-in counts for the date where it was made, from its `at` and `z`, as today. Display times come from `at`. So a fast clock can move an event earlier or later in the order, but it never moves a reminder or a date.

## 4. Task numbers

**Decision: numbers come from the hub. A task made where the hub can't be reached gets a provisional number at once, written `~3`, which keeps working on that device after the real number comes.**

The options, and why this one:

| Option | What goes wrong |
| --- | --- |
| A number from the fold, decided the same on every device (by creation order) | Two devices offline both make "the next task". When they sync, one of them is renumbered: a `#19` the owner has seen and typed now means another task. That is exactly what has to be avoided. |
| A range per device (the laptop owns 5000–5999) | Numbers stop being short and stop being in order ("#5012" beside "#23"), and a range can run out offline. |
| Blocks leased from the hub ahead of time | Gaps in the numbers, which drift further apart the more devices there are, and a provisional scheme is still needed for when a lease runs out offline. |
| **From the hub, provisional until then** | A task made offline shows `~3` rather than `#3` until the next sync. |

How it works:
- **The hub is the only writer of numbers.** When it takes in events that make a task (from any device, or its own), it appends one `hub.number` event to its own log, giving each new task the next number (`nextId` as today).
  - Its own creations are numbered in the same write as the event that makes them, so on the hub nothing ever lacks a number.
  - A number is never reused or changed.
- **Pulls carry the hub's log first** ([§11](#11-the-sync-protocol)). So a device always learns a foreign task's number with the task itself: every task that came from the hub already has its number.
- **On a device, a new task is synced at once where possible.**
  - The Go service appends the event, then tries one sync with a 1.5 s deadline before answering. If the hub answers in time, `todos add` prints `Added #23`, exactly as today.
  - If not, the device gives the task the next **provisional** number of its own, a counter kept in its log that is never reused (`~1`, `~2`, …). It answers `Added ~4 (it gets its number when the Mac is reached)`.
  - The provisional number is in the create event (`p.prov: 4`).
- **`~4` keeps working** on that device for as long as the task exists, before and after it has a real number:
  - `todos done ~4` works either way.
  - Once the number has come, the device says so once, wherever the task is shown: `#23 (was ~4)`.
  - The fold keeps the link from `~4` to the task's uid, so nothing has to remember it separately.
- **In API v1 on a device**, a provisional task has `id` set to the negative number (`-4`), so `id` stays an integer for every client. Clients of revision 10 show `-4` as `~4` and accept `~4` in paths (`/tasks/~4`).
  - Old clients never see negative ids: they only talk to the hub, where every task has a number.
- **The same rule covers every other thing API v1 names by a number:**
  - subtasks (numbered per task);
  - habits and aspirations;
  - check-ins, skips, attempts, expressions and undos (one sequence for habit events and one for aspiration events, as in today's files);
  - tuning changes.

  `hub.number` records all of them, compactly: a range per device for events, explicit uids for objects.
- **A number whose task goes away is never reused**, and the fold says why it went:
  - a repeating task's next occurrence that disappears because the task it followed turns out to have been deleted before it was completed ([§6](#6-conflict-rules));
  - a wish merged into another.

  `todos show 30` then answers "#30 no longer exists: it was the next occurrence of #12, which was deleted on the iPhone before it was completed here", or names the task it was merged into.

## 5. The fold

The fold is a pure function:
- **in:** the events of every log, in the total order of [§3](#3-clocks-and-order);
- **out:** the state that every API answer is made from: tasks with their activity, habits with their check-ins, aspirations with their rounds and events, tuning, feedback, numbers and conflict copies.

It reads no clock and no device setting. "Now" is used only by the views worked out from the state at read time:
- readiness and the Today view (`src/query.js`);
- streaks (`src/streaks.js`);
- how a round is going (`src/trials.js`);
- questions and proposals (`src/feedback.js`);
- whether a wish has faded.

These take `now` and the zone as today, so the conformance suite can pin both.

**How each event is applied.** Each event ends in one of three outcomes:
- **applied:** it changes the state;
- **already done:** it carries an idempotency key that an applied event of the same kind on the same object already had. This is how a retried request, a replayed old-CLI queue item and the old iPhone outbox stay harmless.
- **inert:** it no longer fits, for example an edit to a deleted task, or a dependency that would now make a loop. It changes nothing but is kept in the object's history, with the reason: "edited on the laptop after it was deleted here", or "#9 depends on #4 not added: #4 already depends on #9".

An event is never skipped silently and never lost.

**Revisions.**
- A task's `rev` is the number of applied events that changed it, counted from its imported `rev` ([§9](#9-migration)). It is the same on every device once synced.
- If-Match is checked against the device's own fold when a request arrives, as today.
- The per-domain `version` used by `/events` and `/api/todos` is the number of events taken in that touched tasks (or habits, or aspirations), counted from the imported `version`. It only grows.

**The activity log is worked out, not stored.** Each applied or inert event adds an entry:
- `at` comes from the event, and so do `by` and `via`, plus the device's name where the event came from another device (`You · laptop`);
- `kind` is `event` or `comment`;
- `text` is written by the same `describeChange` rules as today.

The text is part of what the conformance suite checks, so the three implementations must word it identically. The rules are short (`describeChange` in `src/store.js`), and the CLI already shows activity this way.

## 6. Conflict rules

**Per field, the later change wins.** Each field of a task takes the value from whichever device changed *that field* last, in the order of [§3](#3-clocks-and-order). Edits to different fields on two devices both survive. Because the fold applies events in order, "last" is simply the last applied event that set the field.

The fields are:
- `title`, `notes`, `status`, `priority`, `due`, `startDate`, `project`, `tags`, `assignee`, `repeat`, `remindAt`, `estimateMinutes`, `waitingOn` and `links`;
- each subtask's `title` and `done`;
- each dependency pair.

How some fields are counted:
- **Tags and links** are each one field, because the API only ever sets the whole list.
- **Dependencies are per pair**, because the API adds and removes them one at a time (`add_depends_on`, `POST /tasks/{id}/dependencies`). A device adding #4 and another adding #5 both count. Setting `dependsOn` to a whole list records each pair added and each removed, relative to what that device saw.
- **Derived fields follow the field they come from.** `completedAt` comes from the event that set `status` to `done`. `waitingSince` comes from the event that started a wait (rewording a wait keeps it, as today). `updatedAt` comes from the last applied event.
- **A start date after the due date** can arise when one device moves the due date and another the start date. The later of the two changes stands, and the other field is cleared, with a line in the activity ("start date 2026-12-20 cleared: it was after the due date set on the iPhone"). A task is then never left in a state the API would refuse.

**Title and notes keep a conflict copy.** An event that sets `title` or `notes` carries `base`: the uid of the event that last set that field in the writer's fold. When the fold applies it:
- if the field was last set by `base`, it is an ordinary edit;
- otherwise another device changed the field from the same earlier value without knowing of this edit. The later edit wins as always, and the value it replaces is **kept as a conflict copy**: `{ id, field, value, by, via, device, at, uid }`.

The copies are on the task (`conflicts`, revision 10), and every device sees the same copies. They are listed, shown and settled as leetcode-offline's drafts are:

| | CLI | Dashboard | iPhone |
| --- | --- | --- | --- |
| Which tasks have one | `todos copies`; a `⚠ 2 copies` mark in `ls` and `show`, and on the board | a mark on the card; a "Kept from another device" box in the details | a mark on the row; a section in the task |
| Show one | `todos copies 19` lists them; `todos copies 19 show 2` prints one | the box shows each, with a word diff against the current value | the same |
| Settle | `todos copies 19 keep 2` makes copy 2 the value and settles the field; `todos copies 19 keep current` drops the copies; `todos copies 19 drop 2` drops one | **Use this**, **Keep current**, **Drop** | the same |

Settling is an event (`task.settle`), so it syncs like any other. If two devices settle the same field differently, the later settle wins. A copy is never removed except by a settle.

*As fixed in the review:* a settle records the value it settled on (`p.value`, decided where it was made). Folding, if the field holds something else by then (another device settled the same copies differently, or edited the field, earlier in the order), the later settle wins and the value it replaces is kept as a copy, so nothing is lost. Settles written before carry no value and fold as they did. The dashboard's box and Recently deleted were built in the review (`public/sync-views.js`, routes `/api/todos/{id}/conflicts`, `/api/todos/deleted`, `/api/todos/{id}/restore`).

The API for this is revision 10:
- `GET /tasks/{id}` includes `conflicts`;
- `POST /tasks/{id}/conflicts/{n}` with `{ "keep": true }` or `{ "drop": true }`;
- `POST /tasks/{id}/conflicts` with `{ "field": "notes", "keep": "current" }`.

**What only adds always counts.** The following are kept from every device, in the order they happened:
- comments;
- subtasks added;
- habit check-ins and rest days;
- pre-habit attempts;
- wish expressions;
- feedback answers;
- tuning changes in the history.

Undos name what they take back by uid, as the iPhone already does with check-in ids and keys. So an undo arriving late can't remove something made elsewhere in the meantime.

Some additions are judged against limits at the moment they are made:
- the skip limit (2 days in any 7);
- at most 2 pre-habits running;
- the latest attempt for a day being the one that counts.

When two offline devices each add within the limit and together go over it:
- **Skips:** both count. A rest day taken is not taken back by a sync, and it was within the rules where it was made.
- **Pre-habits:** the order decides which one starts. The second one waits in line ("next in line to be tested"), as it would have if they had been said on one device, and the device that promoted it says so after the next sync.
- **Attempts:** the later attempt for a day counts, as now.

**A delete is a tombstone.** `task.delete` marks the task deleted, and it stays deleted:
- An event for that task later in the order (an edit, a comment, a completion) is kept in its history as inert ("edited on the laptop after it was deleted on the iPhone").
- Tasks that depended on it no longer do, with a line in their activity, as today.

This is the owner's rule. I found three cases where it is wrong, or at least surprising:

1. **Work done offline on a task deleted elsewhere disappears from view.** A long note written on the laptop, or several comments, end up inert in the history of a task nobody can see. This is the case that matters.

   **Proposed:** a `task.restore` event and a **Recently deleted** list:
   - `todos deleted` and `todos restore 19`, plus a list in the dashboard and on the iPhone;
   - the fold flags a deleted task that has later inert edits, and every device says so once: "#19 was deleted on the iPhone while you edited it here. `todos restore 19` brings it back with your edits."

   Restoring re-applies the inert edits in order. Deleted tasks stay restorable forever, since the log keeps them anyway.
2. **A repeating task deleted on one device and completed on another.**
   - If the completion comes first in the order, the next occurrence is made, and the delete only hits the finished one. The series goes on.
   - If the delete comes first, the completion is inert and no next occurrence is made. The occurrence the completing device showed disappears, and its number stays reserved with the reason ([§4](#4-task-numbers)).

   The result depends on the order, but it is the same on every device, and it is what "deleted stays deleted" means. The restore above covers it.
3. **Deleting no longer erases anything.** Today, deleting a task or habit removes it from the file. With logs, the events stay on every device that has synced. That is what makes restore and sync possible, but something deleted for privacy is still on disk. A compaction that really erases (a `purge` event that every implementation applies by blanking the payloads of that object's events, and a rewrite of the logs that the hub coordinates) is possible later. It is not in this plan. See [For the owner](#24-for-the-owner).

Habits and aspirations deleted on one device and changed on another follow the same rule: deleted stays deleted, and the change is kept inert in their history.

**Settings: the value stated last on any device holds on all.** These are the tuning settings, and anything else that changes what the history adds up to:
- each habit's `dayStart`;
- each aspiration's bar;
- the zone the devices last reported (`zone.set`, the setting `/habits/zone` changes today).

Each is one field, set by the latest event in the order. Tuning's history lists every change from every device, as today.

Some settings are not synced, because they are per device:
- the Mac's menu switches (reminder notifications, the summary, the capture shortcut);
- the iPhone's reminder switches;
- the board's sort.

## 7. Event kinds

Every change the API can make today maps to one of these. "From" names the routes and functions that write it. The routes are those of `/api/v1`, of the dashboard's own `/api/*` (which call the same functions), and the MCP tools.

**As built in phase 2.** [`spec/conformance/kinds.json`](../spec/conformance/kinds.json) is the list of kinds and their payloads, and is checked against every event the API writes. It differs from the tables below in these ways:
- **One request is one event.** `task.set` carries the fields, the dependencies added and removed (`deps`, per pair), the subtask edits (`subs`) and the comment. `task.complete`, `task.deps`, `task.comment` and `sub.*` are not separate kinds: they were the same request's parts, and one event keeps them one change, as today's activity entry is one line. Completing is `task.set` with `status: done`; "already done" is answered from the fold before anything is written.
- **Payloads name things by number** ([§2](#2-events)), not by uid.
- **Each event carries what was decided where it was made** (`decided` in kinds.json): a check-in's `slot`, `day`, `at`, `zone`; an undo's `targets`; a graduation's habit `fields` and `round`; the question an answer was for (`q`); the settings an answer changed by itself (`auto`); the proposal accepted (`p`).
- **More kinds:** `setting.reset` and `setting.undo` (one event for the request, rather than one per key), `feedback.accept` and `feedback.apply`. `asp.split` is part of the `feedback.answer` that asks for it.
- **The next occurrence** of a repeating task is made by the fold, as below, but numbered like anything else made: the completing event's numbers. A second completion of the same task, from another device, finds it done and makes nothing.
- **Local dates** (a next occurrence's due date, a reminder's time in the activity) are worked out in the event's zone `z`; everything else in the rules already takes its zone as an argument.

### Tasks

| Kind | Payload | From | Fold |
| --- | --- | --- | --- |
| `task.create` | `fields` (cleaned, as `cleanFields`), `subtasks: [titles]`, `comment?`, `prov?` | `POST /tasks`, `POST /capture` (parsed on the device, as of `at`), `todo_add`, `copyTasks`, dashboard `POST /api/todos` | Makes the task (uid = event uid), with the defaults of `createTodo`. Subtasks get uids `uid/1…` |
| `task.set` | `task`, `fields` (any of the fields in §6), `base: { title?, notes? }` | `PATCH /tasks/{id}`, `todo_update`, `start`/`block`/`reopen` | Per field, the later wins; a conflict copy for title and notes ([§6](#6-conflict-rules)). Setting `status: done` on a repeating task makes its next occurrence (below) |
| `task.complete` | `task`, `comment?` | `POST /tasks/{id}/complete`, `todo_complete` | As `task.set` with `status: done`, plus the comment. A separate kind so that "already done" can say so, as now |
| `task.deps` | `task`, `add: [uids]`, `remove: [uids]` | `dependsOn`, `add_depends_on`, `remove_depends_on`, `POST`/`DELETE /tasks/{id}/dependencies` | Per pair. An add that would make a loop, or name a deleted task, is inert with the reason |
| `task.comment` | `task`, `text` | `POST /tasks/{id}/comments`, `comment` in a patch, `todo_update` | Appended |
| `task.delete` | `task` | `DELETE /tasks/{id}`, `todo_delete` | Tombstone ([§6](#6-conflict-rules)) |
| `task.restore` | `task` | new: `POST /tasks/{id}/restore`, `todos restore` | Undoes the tombstone, then re-applies the inert events in order |
| `task.settle` | `task`, `field`, `keep: copy id \| "current"`, `drop?: [copy ids]` | new: the conflict routes | Settles conflict copies |
| `task.reminded` | `task`, `remindAt` | the reminder loop ([§18](#18-reminders-the-summary-and-notifications)) | Sets `remindedAt`, if `remindAt` is still the one it names (a changed reminder fires again) |
| `sub.add` | `task`, `titles` | `POST /tasks/{id}/subtasks`, `add_subtasks` | Appended; uids `eventuid/1…` |
| `sub.set` | `task`, `sub`, `done?`, `title?` | `PATCH /tasks/{id}/subtasks/{s}`, `check_`/`uncheck_subtasks`, `rename_subtask` | Per field, the later wins |
| `sub.remove` | `task`, `sub` | `DELETE /tasks/{id}/subtasks/{s}`, `remove_subtasks` | Tombstone; later edits inert |

**The next occurrence** of a repeating task is made by the fold, not by an event. It is made when the fold applies the first change of the task's status to `done` while it has a `repeat`:
- its uid is `uid/next`;
- its due date is `nextDue(due, repeat)`, counted from the completing event's local date (`at` in `z`);
- its reminder moves as far as the due date did, and is dropped if that is before the event's `at`;
- the rest is as in `spawnNext`.

Two devices completing the same task make the same `uid/next`, so their later edits to it meet on one task.

**Starting a Claude session** (`POST /tasks/{id}/claude-session`, the app's button) writes `task.set { assignee: "claude" }` and `task.comment`, as `recordOnHost` does today.

### Habits

| Kind | Payload | From | Fold |
| --- | --- | --- | --- |
| `habit.create` | `fields` (`name`, `icon`, `color`, `dayStart`, `schedule`, `paused`) | `POST /habits`, `habit_add`, graduating | As `createHabit`, its first day from the event's `at` and `z` |
| `habit.set` | `habit`, `fields` (`name`, `icon`, `color`, `dayStart`, `schedule`, `paused`, `archived`) | `PATCH /habits/{id}`, the dashboard's pause | Per field, the later wins. A schedule, pause or archive counts from the event's habit day, as `applySchedule`, `setPaused` and `setArchived` do |
| `habit.delete` | `habit` | `DELETE /habits/{id}`, `habit_delete` | Tombstone |
| `habit.checkin` | `habit`, `slot` (resolved), `day`, `at`, `zone`, `source`, `backfilled?` | `POST /habits/{id}/checkins`, `habit_log`, the menu bar, widgets, notifications | Appended. Two for one slot count once, as now |
| `habit.skip` | `habit`, `day`, `at`, `zone`, `reason?` | `POST /habits/{id}/skips` | Appended |
| `habit.undo` | `habit`, `targets: [uids]` | `POST /habits/{id}/undo`, `habit_undo` | Takes back exactly those |
| `zone.set` | `zone` | `POST /habits/zone`, and any event naming a zone, as `noteZone` does | Setting: the latest wins |

### Aspirations, tuning and feedback

| Kind | Payload | From | Fold |
| --- | --- | --- | --- |
| `asp.express` | `text`, `id?` (uid, when named), `at`, `zone` | `POST /aspirations`, `aspiration_express`, `~` lines | **Matching is done by the fold**, against the aspirations as they are at that point, with the similarity setting as it is then. So two devices saying "type faster" offline end up on one wish. Promotion, queueing and reviving follow from the count, as `express` does. The device's own answer ("said twice before") is its best word offline, and the fold has the last. A wish made by one device and folded into another's is an alias of it ([§4](#4-task-numbers)) |
| `asp.split` | `aspiration`, `text` | "No, split them" (a feedback answer) | As `splitPhrasing` |
| `asp.promote` | `aspiration`, `plan` | `/promote` | As `promote`; refused (inert) if it is not a wish by then |
| `asp.revise` | `aspiration`, `plan`, `why?` | `/revise` | As `revise` |
| `asp.graduate` | `aspiration`, `habit` (uid of the `habit.create` written with it), `force` | `/graduate`, `aspiration_graduate` | As `graduate`. If it is inert because the pre-habit was dropped elsewhere first, the habit made with it stays: a habit the owner made isn't taken away by a sync. The aspiration says so |
| `asp.drop` | `aspiration`, `why?` | `/drop` | As `drop`; a queued wish may start |
| `asp.set` | `aspiration`, `fields` (`title`, `note`, `bar`) | `PATCH /aspirations/{id}` | Per field, the later wins |
| `asp.delete` | `aspiration` | `DELETE /aspirations/{id}` | Tombstone |
| `asp.attempt` | `aspiration`, `outcome`, `day`, `at`, `zone`, `place?`, `conditions?`, `tags?`, `note?` | `/attempts`, `aspiration_log` | Appended. The round is found from the day by the fold |
| `asp.undo` | `aspiration`, `targets: [uids]` | `/undo` | Takes back exactly those |
| `setting.set` | `key`, `value`, `reason?`, `source`, `evidence?`, `auto?`, `undoes?` | `/tuning/settings`, `/reset` (one event per key), `/undo`, accepting a proposal, `aspiration_tune` | Setting: the latest wins. The history lists every one. `queue.max` may start queued wishes, as now |
| `feedback.answer` | `question`, `choice` | `POST /aspirations/feedback` | Appended, as now |
| `feedback.notnow` | `question` | the same, `notnow` | Appended |
| `feedback.ask` | `ask`, `asking` | `/feedback/asks` | Appended |
| `feedback.decline` | `proposal` | `/tuning/proposals` with `decline` | Appended |

**Applying small changes automatically** (`applyProposals`, today once a day in `electron/main.js`) runs only on the hub. Two devices applying the same proposal would otherwise both write it to the history.

### Sync, numbering and migration

| Kind | Written by | Payload |
| --- | --- | --- |
| `device.name` | each device, at setup and on rename | `name`: what attribution shows ("laptop") |
| `hub.number` | the hub only | `for: { uid: { type: first } }`: for each event a device made things in provisionally, the first number of each type it made (`task`, `habit`, `hev` for habit events, `asp`, `aev` for aspiration events, `change`). The fold reads these ahead of the events they number |
| `import.meta` | the hub, once (`from: "migration"`); the files device, when an older session moved a counter or the zone | each file's top-level fields, with empty lists |
| `import.task` | the hub, once per task | the task exactly as in `todos.json`, activity included |
| `import.habit`, `import.habit-event` | the hub, once each | each habit, each check-in, skip and undo as in `habits.json` |
| `import.aspiration`, `import.asp-event`, `import.tuning`, `import.feedback` | the hub, once each | each as in `aspirations.json` |

The `files.*` kinds are not separate. Changes noticed in the projection files ([§10](#10-claude-sessions-running-an-old-mcp-server)) are written as `import.*` and the ordinary kinds above, in the log of the hub's `files` device.

## 8. Logs on disk, and keeping the fold fast

On the Mac the folder is `~/Library/Application Support/Todos/data/`, wherever `DATA_FILE` points as today. On Linux it is `~/.todos/data/`, as `defaultDataFile()` already says. On the iPhone it is the app-group container's `Todos/`.

```
data/
  todos.json  habits.json  aspirations.json    the projection (§10), in today's shape; never authoritative
  before-sync/                                 the three files as they were before migration (§9); never written again
  sync/
    device.json                                { id, name, role: "hub" | "device", layout, created }
    logs/<device>.jsonl                        one per device, this one's included; one event per line
    fold/<n>.json                              checkpoints; worked out, deletable at any time
    projection.json                            what was last written to each projection file, by hash (§10)
    hub.json                                   devices only: the hub's address, the last sync, the backoff, any problem
    token                                      devices only: this device's token, mode 0600
    lock                                       held while appending to this device's log
  backups/<time>-sync-<device>/, <time>-first-sync/
```

On the hub, the device list and token hashes are kept outside `data/`, in the app's settings folder (`devices.json`, mode 0600), beside `remote-access-token`.

**Writing.**
- A device appends to its own log with one `write` of whole lines, under `sync/lock`, followed by an `fsync`.
- After a crash, a last line without its newline is ignored by readers and cut off by the owning process when it next starts. It is the only thing ever removed from a log, and it was never acknowledged to anyone.
- Copies of other devices' logs are written only by sync, in the same way.

**Readers notice lines appended by another process.** They watch the folder and compare file sizes, as the store's `watchFile` does now. This matters on the iPhone, where the widget and the share extension append to the same log as the app, and on a Mac where a second `todosd` must refuse to start (see [§19](#19-the-macs-service)).

**Keeping the fold fast for years of history.**
- The state is kept in memory. A new event that sorts after everything folded so far, which is nearly always the case, is applied on top in microseconds.
- **Checkpoints.** Every 2 000 events, and at each start, the service writes the folded state to `fold/<n>.json` with the order position it covers: the highest `(t, c, d, s)` included, and the count of each log.
  - The last five are kept, plus one per month.
- **An event that sorts before what has been folded** is the usual case after a device that was offline syncs. The fold goes back to the newest checkpoint before that event and replays from there. That is a few thousand events, not years.
- Checkpoints are never authoritative.
  - A checkpoint written by another layout version, or whose log counts don't match the logs, is ignored.
  - Deleting `fold/` costs one full fold. **Measured in phase 2** (`node scripts/measure-fold.js`, an M3 Ultra Mac, Node 22): 100 000 events, 19 MB of logs, fold from scratch in 2.0 s (20 µs an event, after 0.1 s reading the lines). From a checkpoint 2 000 events from the end: 0.1 s to read it and 0.3 s for the rest. An event on top: 0.3 ms. One from long before the last snapshot: a full fold again, 2 s.
  - The conformance runner checks that folding from any checkpoint gives exactly the state that folding from nothing does.
  - *As fixed in the review:* a checkpoint is also passed over when a `hub.number` after it numbers an event before it (an event kept inert with a deleted task, applied again when it is restored). The Go and Swift runners, like Node's, now try a checkpoint at every point of a small case.
- The iPhone keeps the same checkpoints, so a widget can start from the last one and read only the tail.

## 9. Migration

The first time the new hub starts on a folder with `todos.json`, `habits.json` or `aspirations.json` and no `sync/`:

1. Take `sync/lock`, then each file's lock, as today's code does, so no old MCP session writes meanwhile.
2. Copy the three files, and any `todos.backup-before-dependencies.json` and `todos.json.before-habits`, into `before-sync/`. If that folder already exists, stop with an error: it is never overwritten.
3. Make the hub's `device.json` and log. Write `device.name`, then `import.meta`, then one `import.*` event per task, habit, habit event, aspiration, aspiration event, tuning change and feedback entry, carrying each **exactly** as it was in the file.
   - Every number, id, `rev`, `createdAt`, `updatedAt`, `completedAt`, activity entry, check-in id and change id survives, because nothing is re-derived.
   - `import.*` keeps the number each thing had. Migration events change no part's `version` or `updatedAt`: the fold's are the files'.
   - `nextId` and the event counters carry on from the file's values.
4. Fold. Check that the projection written from the fold is **the same as the files**: every task, habit and aspiration, field by field, apart from fields that are only filled in on load (the `??=` defaults in `load()`).
   - If they differ, stop, leave everything as it was (the logs and `before-sync/` made in step 2 and 3 are taken away again), and say what differed.
   - This check runs on every migration, not only in tests.
5. Record the files' hashes in `sync/projection.json`. The files are not rewritten: they already are the projection of the history.
6. Release the locks.

The tests run on fixture files with the shape of the real ones: built by today's code, with years of synthetic history, repeating tasks, dependencies, archived habits, retired slots, every aspiration stage and tuning history. They never read the real data.

Devices are not migrated. A new laptop or iPhone starts with an empty log and takes everything in from the hub at its first sync. What a device has from before is handled at setup:
- **the CLI's queue** (`cli/internal/queue`) is replayed into the local service once the first sync has brought the numbers it refers to. Each item keeps its idempotency key, so one that reached the Mac before is not added twice.
- **the iPhone's outbox** is turned into events ([§21](#21-the-iphone)).
- **the second Mac's own list** is handled as in [§20](#20-the-second-mac).

## 10. Claude sessions running an old MCP server

**Decision: the service keeps `todos.json`, `habits.json` and `aspirations.json` as a projection it writes. It notices any change it didn't make, and records the difference as events, from a device named for them.**

A Claude session started before the update keeps running the old `src/mcp.js` until it ends, sometimes for days. That code reads and writes the three files directly, under their locks.

- **The projection.** After each fold that changes something, the service writes each file in exactly today's shape, under that file's lock (`todos.json.lock`, `habits.json.lock`, `aspirations.json.lock`). It writes it with an atomic rename, as `store.js` does.
  - `todos.json` gets `nextId` set to the hub's next number, so a task an old session adds takes a number the hub will honour.
  - After writing, the service records the file's hash in `sync/projection.json`.
- **Noticing.** The service watches the folder. When a file's hash is not the one it wrote:
  1. It takes the lock and reads the file.
  2. It diffs the file against what it last wrote, which it keeps.
  3. It appends the difference as events to the log of a device of its own, `<hub>-files`, named "Claude session (older Todos)".
  4. It folds, then writes the projection again.
- **What the diff becomes** *(as built in phase 2)*.

  | Change in the file | Becomes |
  | --- | --- |
  | A new task | `import.task`, the task as the session wrote it. If its number was taken meanwhile, it gets the next one and its activity says so |
  | A task gone | `task.delete` (so it can be restored) |
  | A task changed | `task.set` with `files: true`: the fields it changed, its subtasks if they changed, the dependencies it added and took away, and the activity entries it wrote, word for word. A title or notes set over one the session didn't know of keeps a conflict copy, as any device's would |
  | A habit or aspiration new or changed, a habit or aspiration event, feedback | `import.habit`, `import.habit-event`, `import.aspiration`, `import.asp-event`, `import.feedback`: each thing put whole, as the session left it. What an older session writes there is the rules already applied (a check-in's slot, a wish's promotion), so it is taken as it is rather than worked out again |
  | A habit or aspiration gone | `habit.delete`, `asp.delete` |
  | Tuning changed | `import.tuning` |
  | A counter or the zone moved on | `import.meta` |

  - `by` comes from the activity entries the session wrote ("Claude Code · my-repo").
  - The diff is against what the service last wrote, not against the current fold. So a session that wrote on top of a slightly older projection still yields only its own change, and the events from other devices that arrived meanwhile stay.
- **Nothing is lost silently.** If a file can't be read (not JSON, or a newer schema), or a difference can't be mapped to events:
  - the file as found is kept in `sync/unread/<time>-<name>`;
  - an activity notice and the status line say so: `⇅ a change to todos.json couldn't be taken in: see sync/unread`;
  - the projection is not rewritten over it until the owner has seen it, and `todos sync status` names it.
  - *As built in phase 2:* reading or changing that part answers the error an older version gave for such a file ("Habit data file is not valid JSON: …"), as before; the other parts work. Once the file reads again, what it says is taken in. `history.unread()` lists such files for the status line, which comes with the service (phase 3). A difference the rules refuse (a task the file says depends on one deleted meanwhile) is kept in the files device's log as an inert event, with the reason.
- **A file taken away** is only a view: it is written again from the history.
- **The raw edits still in the code** (`mutate()` in `store.js`, `mutateAspirations()`, used by a few older paths and tests) go the same way: the change is made to a copy of the file's contents and taken in as events from the files device.
- **When can it stop?** Once no old session is left. That is not knowable for certain, so the projection stays. It also keeps **File → Show Data File in Finder** and the "plain JSON file that's easy to back up" promise true. On devices, the projection is written too, so a Claude session on the second Mac works the same way.
- **Old sessions on "another Mac's list"** already talk to the app's socket, not the files. The new service answers them through API v1.
- *As built in phase 8, on a device* (the second Mac): only the device's own log is sent to the hub, and only the hub may write `import.*`. So what an older session writes there goes into the device's own log, labelled "Claude session (older Todos)": a new task becomes a `task.create`, numbered provisionally (its fields and its checklist's titles; ticks and comments it wrote are not carried); changes and deletions go as `task.set` and `task.delete`, as on the hub; a raised `nextId` alone is let go. What can't be written by a device (a habit or an aspiration put whole, a zone, tuning) is refused safely: the file as written is kept in `sync/unread/`, listed in `sync/unread/set-aside.json` and named in the Todos menu for a week, and the file is written again from the list. The part keeps working. On the second Mac this is rare: a Mac that was using another Mac's list had its old sessions talking to the socket, not the files.

The new `src/mcp.js` no longer writes files. It talks to the local `todosd` over the socket, as it already does for another Mac's list (`src/app-client.js`). If the service isn't answering, it asks launchd to start it (`launchctl kickstart gui/<uid>/com.abhishekpratapa.todosd`) rather than opening the app.

## 11. The sync protocol

All sync routes are under `/api/v1/sync`, from revision 10. They are on the hub's port (behind `tailscale serve`, with a device token) and nowhere else. `GET /health` stays open; everything else needs a token.

### The exchange

**1. Hello.** `POST /api/v1/sync/hello`

```json
{ "device": "lap-k3x9", "name": "laptop", "layout": 1, "app": "todosd 0.2.0",
  "now": "2026-12-09T14:20:00.123Z",
  "logs": { "lap-k3x9": { "n": 812, "hash": "…" }, "hub-q1a0": { "n": 20511, "hash": "…" }, "iph-77ad": { "n": 940, "hash": "…" } } }
```

For each log it has, the device sends its length and the hash of that log up to there. The hash is a chain, `h(i) = sha256(h(i-1) ‖ line i)`, kept in memory as logs are read.

The hub answers:

```json
{ "hub": "hub-q1a0", "layout": 1, "now": "…", "first": false,
  "logs": { "lap-k3x9": { "n": 790, "hash": "…" }, "hub-q1a0": { "n": 20650, "hash": "…" }, … },
  "problem": null }
```

`hash` is the hub's hash at `min(its n, the device's n)` for each log, so either side can check the shorter prefix.

- **`problem`** is set, and nothing is exchanged, when:
  - the layouts differ ([§13](#13-versions));
  - the token's device is not `device`;
  - the clocks differ by more than a day;
  - any log's prefixes differ ([§14](#14-backups-copies-and-repair));
  - the hub has more of the device's own log than the device does (a restored backup).
- **`first`** is true when the hub has nothing from this device yet. The hub makes its backup before answering ([§14](#14-backups-copies-and-repair)).

**2. Push.** `POST /api/v1/sync/push` with `{ "device", "from": 791, "events": [ … ] }`, at most 500 events and 4 MB per request.

- The hub takes only events of the token's own device.
  - It checks each one: envelope, kind, payload shape, layout, and `t` not more than a day ahead.
  - It checks that they start at `from`, run on without gaps, and that `from - 1` is its count.
- Events the hub already has (a repeated push) are compared with its copy and skipped if identical. If one differs, that is the "two histories" problem.
- The hub appends them, numbers what they make (`hub.number`, in the same write), and folds. It answers `{ "n": 812, "numbered": { "lap-k3x9:801": 24 } }`.
- An event that fails its checks stops the push at that event, with its `s` and the reason. Sync stops there and the status names it. Nothing after it is sent, since the order must hold.

**3. Pull.** `GET /api/v1/sync/pull?have=hub-q1a0:20511,iph-77ad:940&limit=2000`

- The hub answers with events the device lacks, **the hub's own log first**, then the other devices' logs in turn, each in order: `{ "events": [ … ], "more": false, "logs": { … } }`.
- The device appends each event to its copy of that log, checking that each starts where its copy ends. A gap stops that log and the device asks again.
- It never receives its own log back. If the hub has more of it, that was a problem at hello.

**4. Done.** The device records the time, the hub's counts and its own, and clears the backoff.

### Resuming and repeating

Everything is positions in append-only logs, so a sync that breaks off anywhere is finished by the next one, which starts again at hello:
- **A push broken off after the hub appended** is answered by hello with the new count, and the device sends from there.
- **A push broken off before** is sent again.
- **A pull broken off** has appended a prefix, and the next pull asks from there.

Nothing is ever applied twice:
- events are identified by `d:s`, and the fold takes each uid once;
- idempotency keys cover the API requests around it.

### Live and periodic

A device syncs:
- when it starts;
- after each change, within a second, several changes going together;
- every 5 minutes;
- on `todos sync`, "Sync Now" or pull-to-refresh;
- when the hub announces a change.

While it can reach the hub, a device keeps `GET /api/v1/events` open. A new `sync` event says that some log grew, and the device pulls.

When the hub can't be reached, the device goes on working. It retries after 30 s, then 60 s, 2 min and so on, up to every 30 minutes. A change made meanwhile tries once, without resetting the backoff. A success resets it.

*todosd (G-021):* while it waits out a backoff it asks the hub's `GET /api/v1/health` every 30 s, and syncs at once when that answers `{"status":"ok"}`, so a Mac that restarts is synced with within a minute. If that sync still fails, it waits out the rest of the backoff before asking again. It logs one line when the hub stops answering (the address and why, such as `dial tcp …: connection refused`) and one when it syncs again; nothing in between. The last error and its time are kept in hub.json and answered in the status as `lastError` and `lastErrorAt`, which `todos sync status` shows.

### Limits on what a device can send

- Only its own log.
- 500 events and 4 MB per request.
- 64 KB per event.
- Known kinds and valid payloads only. Each kind has a schema in the conformance folder, checked by all three implementations.
- At most 50 000 events a day from one device (far above any real use).
- At most 16 devices.
- The existing write rate limit applies per device token.

The hub keeps everything it accepts. A device that sends something wrong is stopped, not trimmed.

### Who may talk to the hub

- Devices reach the hub over HTTPS through `tailscale serve`, as the iPhone does now. Plain HTTP is allowed only to a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48).
- Devices follow no redirect and use no proxy, as the CLI's remote client already does (`api/client.go`).
- The hub refuses Funnel requests, as `server.js` does now, and "Only My Tailscale Account" applies to sync too.

### As built in phase 4

`src/sync-hub.js` is the hub's side, served by `src/api-v1.js`; `src/sync-client.js` is a device's side in Node, which the tests drive against a real hub (`test/sync.test.js`) and which the second Mac will run. Where it differs from the above, or says more:

- **Events travel as the lines of the logs, byte for byte.** `push` sends `events: ["<line>", …]`, and `pull` answers the same. The hash of a log is of its lines, and implementations write JSON differently (key order, escapes), so a copy that re-encoded an event would no longer hash the same. Every implementation must store the lines it pulls exactly as they came, and the hub keeps a device's lines exactly as it sent them. A line holds no newline.
- **Pull** gives every log the device lacks, the hub's own first and then the others by id, the hub's `-files` log included; never the device's own, except with `own=true` (repair). At most 2 000 events (`limit`, up to 5 000) and about 4 MB a pull, with `more: true` while there is more.
- **Push checks**, in this order, each event: one line of at most 64 KB; JSON; the envelope and payload of `kinds.json` (the same check the conformance suite makes, `src/event-check.js`); not a kind only the hub writes (`hub.number`, `import.*`), and no `p.num`; this device's; the next sequence number; a layout no newer than the hub's; `t` not more than a day ahead of the hub's clock (`clock_ahead`); `(t, c)` after the event before it in the same log. The first that fails stops the push with `422`, naming `s`; what came before it is taken (`n` says how much). Lines the hub already has must be byte for byte the same (`409 diverged` otherwise); events that start after what it has are `409 gap`.
- **Hello's problems** are `layout_hub_newer`, `layout_device_newer`, `wrong_device` (the token is bound to another device), `device_taken` (another token already syncs as this id), `clock_ahead`, `clock_behind`, `diverged` (with the log named) and `restored`. The hub words a message; each device words its own from the code, in the words of §15.
- **One limit counted differently:** the 50 000 events a day are counted by the hub, per token, by the day they arrive.
- **`/sync/status` on the hub** lists the devices (key, id, name, paired, last seen, last sync), the counts of tasks with conflict copies and deleted while edited, an unreadable projection file as its problem, and `line`.
- **Numbers are given in the same hold of the lock** as the events are taken in: `takeIn` in `src/history.js` appends the device's lines, folds them, and appends the `hub.number` that numbers what they made to the hub's own log. The answer's `numbered` maps each event's uid to its numbers.

## 12. Pairing and tokens

**Today** there is one shared access token (`remote-access-token`, plaintext, mode 0600), which the iPhone, Shortcuts and other machines all use.

**From revision 10**, each full device also has a **device token**:
- 32 random bytes, shown once;
- only its SHA-256 hash is kept on the hub, in `devices.json`, with the device's id, its name, when it was paired, and when it was last seen;
- a device token can do everything the shared token can, and is the only kind that may sync. Its device id is bound at the first hello, and its pushes must carry that id.

**Getting one:**
- **On the Mac:** **Remote Access → Add a Device…** names the device and shows the token once. For the iPhone it is shown as a QR code: `todos-pair:?v=2&u=<address>&t=<device token>`, which the current app refuses as `newerFormat`, as it should.
- **An iPhone already paired with the shared token** asks for a device token of its own with `POST /api/v1/sync/devices` (shared token, revision 10). It keeps the new token in the Keychain and goes on. The owner does nothing: the phone stays paired.
- **The laptop:** `todos sync setup <address>` asks for a token at the terminal, never as an argument (`--token-stdin` reads it from standard input, for scripts). It accepts either a device token or the shared access token. Given the shared one, it asks for a device token with it and then forgets it.
  - The token goes to `todosd` over the local socket and is kept in `~/.todos/data/sync/token`, mode 0600.
  - It is never logged, never put in a URL, never in an error message, and never sent anywhere but the hub's address over HTTPS or the tailnet.
- **Revoking:** **Remote Access → Devices…** lists the devices with when each last synced, and **Revoke** takes effect at once while the hub runs (the hash is removed). `todos sync off` on a device forgets its token and stops syncing. Its log and list stay.
- **Rotate Access Token** still rotates the shared token only. Device tokens are revoked one by one.

The existing `src/auth.js` (comparing hashes in constant time, rate limits on bad tokens) and `src/pairing.js` (the QR code) are reused, and `src/pairing.js` gains `v=2`. Cookies for browsers are unchanged.

### As built in phase 4

- **Device tokens** start with `tdv1_`, so a client can tell one from the shared token. They are kept in `devices.json` (`src/devices.js`): the key the Mac lists it by, the hash, the device it is bound to, its name (from its hello), when it was paired, last seen and last synced. Revoking takes the entry away; a revoke made by another process holds at once, since the file is read again whenever it changes.
- **A device token can do what the shared token can, except sign a browser in** (`POST /session`). A cookie is signed with a key derived from the shared token, so it would outlive the device token's revocation.
- **`POST /sync/devices`** takes the shared token or a device token. The second is for repair: an install that becomes a device of its own asks for its own token with the one it had.
- **The app:** Remote Access → **Add a Device…** shows a token once, with the `todos sync setup` line to use it; **Devices** shows the hub's line and each device, with **Revoke…**. These go through socket-only routes (`/api/v1/local/devices`).
- **Not yet:** the `v=2` pairing QR code. The phone that can read it comes in phase 7, and the app it would be shown to today refuses it; until then a phone pairs as before, and will trade its shared token for a device token itself.

## 13. Versions

**The layout** is one number. It covers the envelope, the kinds, the payloads and the fold rules. It starts at `1`, and it goes up whenever any of these changes in a way an older fold would read differently: a new kind, a new field the fold uses, or a changed rule.

- Every event carries the layout it was written in.
- `device.json` and hello carry the layout the device speaks.
- An implementation reads every layout up to its own.

Sync refuses when the two differ and says which side to update:
- **The hub is newer:** `⇅ the Mac has a newer Todos: update todosd on this laptop` (or "update Todos on this iPhone").
- **The device is newer:** `⇅ this laptop's todosd is newer than the Mac's Todos: update Todos on the Mac`.

A refused device keeps working offline, and syncs once both speak the same layout.

The layout is separate from **API v1's revision**, which only ever grows and which old clients use as today. `GET /health` and `/info` add `layout` and `role`. `minClientVersions` gains `todosd`.

*As built in phase 4:* `GET /health` is unchanged. It is open to anyone who can reach the port, and promises to say only that the server is up and which API it speaks; `layout` and `role` are in `GET /api/v1/info` instead, and in every hello. `minClientVersions` has `todosd: "0.1.0"`, and `API_REVISION` is 10.

## 14. Backups, copies and repair

**Backups before a first sync.**
- When the hub meets a device it has no log from, it copies `data/` (logs, projection, `before-sync/`) to `backups/<time>-sync-<device>/` before answering hello.
- The device, before its first push, copies its own `data/` to `backups/<time>-first-sync/`.

These are plain copies. Nothing ever deletes them, and the README says where they are.

**Copied or restored devices.** A device is its `device.json`. Two installs can end up with one device id:
- a laptop's home folder restored from an old backup;
- an iPhone restored to a new phone;
- `~/.todos` copied to another machine.

Hello notices before anything is exchanged:
- **The hub has more of this device's log than the device does**, with the same prefix: a restored backup. Pushing would make a second history under one id.
- **The two copies of any log differ where both have it:** two installs went on from the same point.

Sync then stops, and the status says `⇅ stopped: this laptop's history and the Mac's differ (a copy or a restored backup): todos sync repair`.

**`todos sync repair`** (the iPhone: **Settings → Sync → Repair**) says what it would do, and does it with `--yes`.
- **A restored backup** (the device is behind on its own log, and has nothing the hub lacks): it takes the hub's longer copy of its own log. Nothing is lost.
- **A copy that went on by itself** (the device has events the hub lacks after the point where they differ): it makes this install **a device of its own**.
  1. It takes a new device id.
  2. It leaves the shared part of the old log as the other device's.
  3. It writes its own events since the split into the new log, in the same order, re-stamped as of now. Their uids change. Events that refer to objects made in that stretch are rewritten to the new uids, which is safe because none of them has left this install.
  4. It syncs.
- **A clock that was ahead** ([§3](#3-clocks-and-order)): it re-stamps the events not yet sent as of now, keeping their order.

Before changing anything, repair copies `data/` to `backups/<time>-repair/`, and it says so.

### As built in phase 4

- **The backups** are in the data folder: `data/backups/<time>-sync-<device>/` on the hub, made at the first hello from a device the hub has nothing from, once per token; `data/backups/<time>-first-sync/` on a device, before its first push; `<time>-repair/` before a repair. Each holds the three files, `sync/` (not the checkpoints, the locks or the device's token) and `before-sync/`.
- **Repair is built in the Node client** (`repair()` in `src/sync-client.js`), as the reference for `todos sync repair` in Go (phase 5) and Settings → Sync → Repair on the iPhone (phase 7). It runs a hello, says what it would do, and does it given `yes`:
  - **restored** (the hub has more of this device's own log): it pulls its own log back (`own=true`).
  - **a copy** (`diverged` on its own log, or `device_taken`): it asks for a token of its own, finds where its log and the hub's copy went apart, takes the hub's copy as the old device's, and writes its own events since then to a new log under a new id, after a `device.name`, dated as of now. The old id is kept in `device.json` as `copiedFrom`.
  - **another device's log differs**: it replaces its copy with the hub's.
  - **a clock that was ahead** (events not yet sent dated more than a minute ahead): it dates them as of now, in the same order, cutting its own log back to what the hub has and writing them again. They never left the device.
- **Provisional numbers in a copy's events.** Both installs went on from the same provisional counter, so a copy's `-1` made after the split is not the original's `-1`. Its own things keep their provisional numbers under the new id (an event's `p.prov` goes with it). A reference to something made *before* the split, which the hub has numbered, is rewritten to the hub's number: in the fields that name things (`task`, `habit`, `aspiration`, `id`, `change`, `dependsOn`, `add`, `remove`, `add_depends_on`, `remove_depends_on`, and `targets` of an undo). A feedback answer's question id ("promote:-3:1") is not rewritten; such an answer would be inert, and kept.
- **Found by these tests, and fixed in the fold** (`src/store.js`): a dependency named by a provisional number (`dependsOn: [-1]`, or added by a later change) was not looked up through the device's aliases, so it was dropped with a note once the hub numbered the task it named. It now is, live and folding alike. `spec/conformance/cases/tasks/provisional-dependencies.json` shows it. The twenty random scenarios have the same events and new hashes: in ten of them a device had made such a dependency.

## 15. Status

Every device answers `GET /api/v1/sync/status` (revision 10; on the hub, about the hub itself):

```json
{ "state": "ok" | "syncing" | "offline" | "stopped" | "off",
  "role": "device", "device": "lap-k3x9", "hub": "https://studio.tail1234.ts.net",
  "lastSync": "…", "lastTry": "…", "nextTry": "…",
  "toSend": 12, "conflicts": 1, "deletedWhileEdited": 0,
  "clock": { "skewMs": -300000 },
  "lastError": "The Mac can't be reached: dial tcp …: connection refused", "lastErrorAt": "…",   (todosd only, kept after it syncs again)
  "problem": { "code": "diverged" | "layout_hub_newer" | "layout_device_newer" | "clock_ahead" | "token_refused" | "bad_event" | "unread_file",
               "message": "…", "action": "todos sync repair" } }
```

The **status line** is the same words everywhere:

| State | Line |
| --- | --- |
| synced | `⇅ synced 3m ago` |
| synced, with things to see | `⇅ synced 3m ago · 1 task with a conflict copy` |
| syncing | `⇅ syncing…` |
| offline | `⇅ Mac unreachable · 12 to send` (or `⇅ Mac unreachable · nothing to send`) |
| stopped | `⇅ stopped: <message>: <action>` |
| off | `⇅ sync off` |

The hub's own line lists the devices: `⇅ hub · laptop 3m ago · iPhone 2h ago`.

Where it is shown:
- the CLI shows it in `todos status`, in `todos sync status`, and in the board's status line, where the connection is shown today (`● live · local`);
- the iPhone shows it in the footer that now says "Up to date · updates live";
- the Mac shows it in the menu (**Sync**) and at the foot of the window.

*As built in phase 4:* `src/sync-status.js` words the line, and `test/fixtures/sync-status-lines.json` holds the cases every implementation must word the same: how long ago (`just now`, `3m ago`, `5h ago`, `3d ago`), the extras (conflict copies, deleted while edited, a clock between two minutes and a day out), and each state. `clock.skewMs` is how far this device's clock is ahead of the hub's (negative: behind). The hub's own line names its devices: `⇅ hub · laptop 3m ago · iPhone 2h ago`, with `never` for one that hasn't synced.

## 16. API compatibility

The Mac's API v1 keeps every route and every field. These keep working unchanged:
- older iPhone apps;
- older CLIs, including their queues, which carry idempotency keys;
- Shortcuts;
- Claude sessions on another Mac;
- `curl` scripts.

Their writes become hub events with their `via`. If-Match and `409 conflict` work as today, against the hub's fold. Idempotency keys work across everything, because the fold remembers keys ([§5](#5-the-fold)).

`API_REVISION` becomes **10**, for what is added:
- the sync routes;
- `uid` on tasks, subtasks, habits, aspirations and events;
- `ref` (`"23"` or `"~4"`) and negative provisional ids on devices;
- `conflicts` and the conflict routes;
- `restore` and `deleted`;
- `GET /sync/status`;
- `layout` and `role` in `/health` and `/info`;
- the `sync` live update.

The dashboard's `/api/*` routes, the socket's routes and the MCP tools keep their shapes. The dashboard gains the conflict box, Recently deleted, and the sync line.

## 17. The laptop's API

The Go `todosd` serves API v1 on `~/.todos/todos.sock`, the path the CLI already uses on Linux, with no token, as the Mac's socket does. The CLI then needs no special case: its resolver already picks the socket when it exists. Profiles that point at a remote Mac keep working.

**It must implement, for the CLI to be complete offline** (from every route the CLI calls today):

| Area | Routes |
| --- | --- |
| Health and meta | `GET /health`, `GET /api/v1/info`, `GET /api/v1/meta`, `GET /api/v1/events` (`hello`, `change`, `habits`, `aspirations`, and `sync`) |
| Tasks | `GET`, `POST /tasks`; `GET`, `PATCH`, `DELETE /tasks/{id}`; `POST /tasks/{id}/complete`; `GET /tasks/{id}/activity` |
| Subtasks, comments, dependencies | `POST /tasks/{id}/subtasks`; `PATCH`, `DELETE /tasks/{id}/subtasks/{s}`; `POST /tasks/{id}/comments`; `POST /tasks/{id}/dependencies`; `DELETE /tasks/{id}/dependencies/{d}` |
| Capture and views | `POST /capture` (needs a Go port of `src/quickadd.js` with `parseDue` and `parseRemind`), `POST /capture/preview`, `GET /due`, `GET /today`, `GET /summary` |
| Habits | `GET /habits`, `GET /habits/{id}`, `POST /habits/{id}/checkins`, `/undo`, `/skips`, `POST /habits/zone` |
| Aspirations | `GET /aspirations`, `GET /aspirations/{id}`, `POST /aspirations`, `/preview`; `POST /aspirations/{id}/attempts`, `/undo`, `/promote`, `/revise`, `/graduate`, `/drop`; `DELETE /aspirations/{id}` |
| Tuning and feedback | `GET /aspirations/tuning`; `POST /aspirations/tuning/settings`, `/reset`, `/undo`, `/proposals`; `GET`, `POST /aspirations/feedback`; `POST /aspirations/feedback/asks` |
| New, revision 10 | `GET /sync/status`, `POST /sync` (sync now), `POST /sync/setup`, `GET`/`POST /sync/repair`, `POST /sync/off`, the conflict routes, `POST /tasks/{id}/restore`, `GET /tasks?deleted=true` |
| New, revision 11 | a task's `key` (a name a program gives it, unique among tasks not deleted; set on `POST`, `PATCH`; `GET /tasks?key=`). Synced like any field; uniqueness is checked when the change is made, not when another device's change is applied |

**It doesn't implement:**

| Route | Why |
| --- | --- |
| `/api/v1/session`, cookies, the dashboard's `/api/*`, `/query.js`, static files | there is no dashboard on the laptop |
| The MCP server | no Claude sessions use the laptop's list today. It could come later, speaking to the socket as the new `mcp.js` does |
| Remote access, a TCP port, tokens | the socket only, mode 0600. Nothing else can reach it |
| `GET`/`POST /tasks/{id}/claude-session` | answers `404 not_here`, "Start a Claude session from the Mac". The CLI already offers it only on a local Mac profile, and will check `role` and the platform |
| `/api/v1/sync/hello`, `/push`, `/pull`, `/devices` | the hub's alone |

**What becomes of `cli/internal/queue`.**
- It stays, for **remote profiles only**: a machine with just the command and no service, talking to the Mac as today.
- On a local `todosd` profile it is never used, because the service is always there. If the service isn't running, the CLI starts it (`systemctl --user start todosd`), as it starts the app on a Mac today.
- `todos sync setup` replays any waiting queue items into the local service after the first sync ([§9](#9-migration)), and empties the queue.

The CLI gains these commands:
- `todos sync setup <address>`, `todos sync`, `todos sync status`, `todos sync repair [--yes]` and `todos sync off`;
- `todos copies …`, `todos deleted` and `todos restore`;
- the status line wherever connection state is shown.

**The systemd user unit** is `~/.config/systemd/user/todosd.service`, with `ExecStart=%h/.local/bin/todosd`, `Restart=on-failure`, and `WantedBy=default.target`. `todosd --foreground --data <dir> --socket <path>` runs it in the terminal and in tests, on Linux and macOS alike.

### As built in phase 5

`todosd` in Go is `cli/cmd/todosd`, from these packages:
- `cli/internal/fold`: events, the HLC, the fold of tasks and comments (with the `import.*` kinds of the migration, and `device.name`, `hub.number`), canonical JSON and the state hash. It is a port of `src/fold.js` and the task rules of `src/store.js`, checked by `conformance_test.go` against every case of `spec/conformance/`.
- `cli/internal/store`: the logs on disk, the lock, `device.json`, and making a change (`Commit`) and taking in pulled lines (`Take`).
- `cli/internal/hubsync`: the sync client, its backoff and schedule, the status and its line, setup, off and repair. It is a port of `src/sync-client.js` and `src/sync-status.js`.
- `cli/internal/server`: API v1 on the socket, and the laptop's reminders.

Where it differs from the above, or says more:
- **Habits and aspirations wait for phase 6** (done there: see [below](#as-built-in-phase-6)). Their events are kept, synced and pushed like any others, but the Go fold leaves their parts as the migration made them, and passes their kinds by without an outcome. `/habits` and `/aspirations` answer `501 not_yet`, saying to use the Mac's profile meanwhile. The conformance runner compares only the tasks part for cases that hold such events, and for the random scenarios. For that it runs Node on the same logs, and it skips that comparison where Node isn't installed.
- **No checkpoints on disk yet** (they came in phase 6). `todosd` folds every log when it starts, and keeps the fold in memory; a checkpoint every 2 000 events, as the Mac keeps, comes with phase 6. It writes no `todos.json` projection either: nothing on the laptop reads one.
- **The address may be plain HTTP only to a Tailscale address** (100.64.0.0/10, fd7a:115c:a1e0::/48), where WireGuard already encrypts. Anything else must be HTTPS. The client takes no proxy from the environment, and follows no redirect. The token goes only in the `Authorization` header, and is never logged.
- **`todos sync setup`** sends the address and token to `POST /api/v1/sync/setup` on the socket. `todosd` trades the shared token for a device token (`POST /sync/devices`), keeps only the device token in `sync/token` (mode 0600), and syncs. Then the CLI makes, through the socket, the changes waiting in the queue of any remote profile with the same address, and marks each one sent. One the service turns down is marked turned down there, as when sending to the Mac.
- **A new task waits up to 1.5 s for the hub's number** when sync is set up. The answer then has the hub's number and `was: "~4"`; otherwise it has `id: -4`, `ref: "~4"`. Every task a device answers with has `ref`. A path may name a task by either number (`/tasks/~4`, `/tasks/-4`, or the hub's), and the old one keeps leading to it after numbering.
- **`conflicts` is left out of a task that has none**, on the Mac and on a device, so a task reads exactly as it did before revision 10 (a test holds the Mac's answers to those of 1.6.1). `copies` (a count) is on tasks in lists that have any.
- **The routes of revision 10 on the hub too:** `conflicts` and `copies`, `POST /tasks/{id}/conflicts` and `/conflicts/{n}`, `GET /tasks?deleted=true` and `POST /tasks/{id}/restore` are served by the Mac's API as well, so `todos copies`, `deleted` and `restore` work on a remote profile.
- **`GET /api/v1/events`** sends `hello` and `change`, and `sync` with `{ state, line }` after each sync that reached the Mac. The board shows that line in its status bar; `todos status` shows it as `sync`.
- **Linux, with todosd installed** (its unit in `~/.config/systemd/user/`, or `~/.local/bin/todosd`), makes the local socket the default profile even when a remote profile is saved, and the CLI starts the service with `systemctl --user start todosd` if it isn't running. `--profile <name>` still reaches the Mac directly.
- **The ports of `quickadd.js`, `parseDue`, `parseRemind` and `nextDue`** are checked against `test/fixtures/capture-cases.json`: 288 lines read at four moments in four zones (a DST change, a year's end, a month's end, a half-hour zone). Node is held to the same cases by `test/capture-cases.test.js`.

### As built in phase 6

The Go fold now has every kind the Mac has. `cli/internal/fold` gained:
- `streaks.go` and `habits.go`: habits, check-ins, skips, undo, `zone.set`, and the streaks and rates of each habit, ported from `src/streaks.js` and `src/habits.js`;
- `trials.go`: matching wishes, a round's checklist, its conditional rates, the suggestions, from `src/trials.js`;
- `aspirations.go`, `tuning.go` and `feedback.go`: wishes, pre-habits, rounds, attempts, graduation, the settings and their history, and the questions and proposals, from `src/aspirations.js`, `src/tuning.js` and `src/feedback.js`;
- `asking.go`: what a server checks and sends before such a change (the wrappers around `commit()` in those files).

`deferred()` is gone, and every case and random scenario is checked on its whole state hash.

Where it differs from the above, or says more:
- **Every route of [§17](#17-the-laptops-api) for habits and aspirations is served,** with the five that were to wait (`POST /habits`, `PATCH` and `DELETE /habits/{id}`, `GET /habits/{id}/history`, `PATCH /aspirations/{id}`): they were cheap once the rules were there. `feedback.apply` with `automatic` stays the hub's ([§18](#18-reminders-the-summary-and-notifications)), as do the 9 AM summary and habit reminders. Answers are the Mac's, field for field: refusals carry the same `code`, and graduating early the same `check`.
- **A path may name a habit or an aspiration not yet numbered** as `~2`, as tasks are. The Mac's paths take only numbers, since it has nothing unnumbered.
- **What is worked out when read** (a streak, a round's checklist, the questions due) is answered by `fold.Reader`, as of now and where this device is. It is checked as the state is: a case may ask `queries` (below).
- **`/events` sends `habits` and `aspirations`**, each with `{ version, habits }` or `{ version, aspirations }`, as the Mac does, after a change made here or taken in.
- **Checkpoints on disk**, as the Mac keeps them ([§8](#8-logs-on-disk-and-keeping-the-fold-fast)): `sync/fold/<n>.json` every 2 000 events (`TODO_SYNC_CHECKPOINT_EVERY` in tests), the last five kept and the newest of each month before them. One is read at start only if it fits the logs: the same layout, each log's hash at its count, and nothing before it in order that it doesn't hold. A checkpoint taken before the hub numbered something in it is passed over.
- **Where the user is, before any device has said so,** is where `todosd`'s machine is (`fold.SystemZone`, set when the store opens), as on the Mac.
- **The conformance suite** ([`spec/conformance/README.md`](../spec/conformance/README.md)):
  - cases for every kind in `kinds.json`, in `habits/`, `aspirations/`, `tuning/` and `feedback/`, and more for tasks and migration;
  - a case may give `now` and `zone`, and `queries`: reads (`habits`, `habit`, `habit.history`, `aspirations`, `aspiration`, `aspiration.preview`, `tuning`, `questions`) with the answers expected. `spec/conformance/reads.js` answers them for Node; the Go runner answers them with `fold.Reader`;
  - the generator makes every kind, habits and aspirations included, so the random scenarios (three devices, delivered in random orders, with repeats) cover them. Those scenarios were made again, so their hashes changed;
  - `go test` also runs fresh random scenarios through Node and Go alike and compares the states and the answers to every read, at two moments (`TestAgainstNode`; `CONFORMANCE_SEEDS=from-to` runs more). It is skipped where Node isn't installed.
- **Where JavaScript and Go can still differ,** none of it reached by the cases or 900 random seeds: upper and lower case of a few letters (final sigma, ß), `Date.parse` of local times without a zone, zone names in the wrong case, `localeCompare` beyond lower case first, and the wording of JavaScript's own errors for payloads of the wrong shape. Each is noted where it is ported.

## 18. Reminders, the summary and notifications

| | Mac (hub) | Laptop | iPhone | Second Mac |
| --- | --- | --- | --- | --- |
| Task reminders | yes, as now (switch) | **only while the Mac can't be reached** | as now: off unless switched on | as now: its own switch |
| 9 AM summary | yes, as now (switch) | off (a setting can turn on "only while the Mac can't be reached") | no | its own switch, as now |
| Habit reminders | off unless switched on, as now | no | yes, as now | its own switch |
| Pre-habit notices | yes, as now | no | off unless switched on, as now | its own switch |
| Claude's updates | yes, as now | no | no | yes |

**Two devices must not both remind the owner of the same thing.**
- When a device shows a task reminder, it writes `task.reminded { task, remindAt }`. That syncs, and no other device shows a reminder that is marked reminded for the same `remindAt`.
- The laptop shows a reminder only when all of these hold: the reminder has been due for at least 2 minutes, the last sync attempt since it came due failed, and it isn't marked reminded.
- So while the Mac is reachable, the Mac reminds and the laptop learns of it at the next pull. While it isn't, the laptop reminds, and the Mac learns at the next sync and stays quiet, which also covers "reminders missed while the app was closed arrive when it next opens".
- The only duplicate left is the Mac reminding at a moment the laptop can't reach it. It is rare, and unavoidable without a connection.
- The iPhone's and the second Mac's reminders stay under their own switches, as today. Nothing changes for the owner there.

**On the laptop**, `todosd` runs `notify-send "Todos" "<title>" --app-name=Todos`. Under systemd the session bus must be known. The unit's README line says to run `systemctl --user import-environment DBUS_SESSION_BUS_ADDRESS DISPLAY WAYLAND_DISPLAY` once at login, which most desktops already do. If `notify-send` fails, the reminder is not marked: it is tried again after 1 minute, then twice as long each time, up to every hour, and todosd logs the failure once (and once more when notifications work again).

**On the Mac**, `todosd` decides *when*: the reminder loop, the summary, habit reminders and pre-habit notices, all from `checkReminders` and the pure modules `habit-reminders.js` and `aspiration-notices.js`.

The Electron app *shows* them, because only an app bundle can post macOS notifications:
- `todosd` offers due notices on `GET /api/v1/events` (`notice`) and in `GET /api/v1/notices`;
- the app shows each one and acknowledges it (`POST /api/v1/notices/{id}/shown`), and `todosd` then writes `task.reminded`;
- if the app isn't running when a notice is due, `todosd` starts it in the background (`open -g -a Todos --args --background`), as the CLI does now.

Dedupe state such as `aspirationNoticed`, `habitReminded` and `lastSummaryDate` moves from the app's `settings.json` to `todosd`.

*As built in phase 3* (`src/notices.js`), with three differences from the above:
- **The routes are the app's own, on the socket only:** `GET /api/v1/local/notices`, `POST /api/v1/local/notices/{id}/shown`, and a `notice` event on `GET /api/v1/local/events`, rather than on API v1's `/events`. Only this Mac's app shows these notices, and every other client has reminders of its own. Putting them in API v1 would have sent the phone and the CLI events they must ignore, and promised a route other clients could come to depend on.
- **A reminder is marked delivered when `todosd` decides it, not when the app acknowledges it.** This is what the app did before (mark first, so a crash can't deliver it twice). The notice itself is kept in `notices.json` in the settings folder until the app acknowledges it, and offered again each time the app connects. So none is lost while the app is closed or `todosd` restarts, and none is shown twice. `task.reminded` written at once also reaches the other devices at the next sync, before the app has even been opened. A notice the app never shows is dropped after a day.
- **Claude's updates are decided by `todosd` too**, as `claude` notices that the app drops while its window is in front, so they no longer depend on the app having been running when the change came.

*As built in phase 5*, on the laptop (`cli/internal/server/remind.go`): every minute, a task reminder that has been due for 2 minutes, isn't marked, and has seen a failed try to reach the Mac since it came due is shown with `notify-send` and marked with `task.reminded`. When sync isn't set up there is no Mac to remind, so the laptop reminds on its own. A failed `notify-send` leaves it unmarked, to be tried again by the backoff above (G-010).

The app is opened for a notice only when `todosd` was told which app to open: `--open-app <bundle>` in the launchd agent, or `TODOS_OPEN_APP`. A `todosd` run from source or by the tests opens nothing.

## 19. The Mac's service

`todosd` on the Mac is `src/todosd.js`, run by the app's own runtime as plain Node, as the MCP server is now. Its launchd agent is `~/Library/LaunchAgents/com.abhishekpratapa.todosd.plist`:
- `ProgramArguments` is `…/Todos.app/Contents/MacOS/Todos …/Contents/Resources/app/src/todosd.js`;
- `EnvironmentVariables` holds `ELECTRON_RUN_AS_NODE=1`;
- `RunAtLoad` and `KeepAlive` are both true;
- logs go to `~/Library/Logs/Todos/todosd.log`.

**It takes over from `electron/main.js` everything that must run without a window:**
- the HTTP server on 127.0.0.1 (the dashboard, API v1, sync);
- the local socket;
- remote access: its state, the Tailscale refresh, the token and the device tokens;
- "Only My Tailscale Account";
- the reminder loop;
- the 9 AM summary;
- habit and pre-habit notices (deciding when);
- applying tuning proposals once a day;
- the projection files;
- sync.

**The Electron app becomes a client.**
- It keeps the window, the menu bar item, the Dock badge, quick capture, the menus, the notifications, the Start with Claude folder picker, Pair iPhone and Add a Device, and the login item.
- It talks to `todosd` over the socket. Its window loads the dashboard from `todosd`'s port with the app cookie, which `todosd` now issues to the app over the socket.
- Menu actions that change remote access call new socket-only routes (`/api/v1/local/remote`), since only `todosd` holds that state. The menu still shows the confirmation dialogs it shows today.
- If `todosd` isn't running, the app asks launchd to start it, and says so if it can't.

**One `todosd` per data folder.** At start it takes `data/sync/lock`, and a socket that answers means one is already running. A second one exits with a message.

**Replacing the keepalive agent.** The machine has `~/Library/LaunchAgents/com.abhishekpratapa.todos-keepalive.plist`, outside the repository. It reopens the app every 30 s if it isn't running. After the update the app no longer needs to run for anything but notifications, and `todosd` starts it for those. Installing the new app does this, once, after asking:
1. Write `com.abhishekpratapa.todosd.plist`, then `launchctl bootstrap gui/$UID` it.
2. Wait for `todosd` to answer `/health` on the socket. Only then go on.
3. If the keepalive agent is there, `launchctl bootout gui/$UID/com.abhishekpratapa.todos-keepalive`, and move its plist to `~/Library/LaunchAgents/disabled/`. Leave its log.

If step 2 fails, nothing is removed, and the app runs the server itself as today and says why. That step is written down in the README in phase 3 and **is not done on this machine** during this work.

### As built in phase 3

- **`src/todosd.js`** starts the server with everything the app used to give it: remote access (`src/access.js`), another Mac's list (`src/host-list.js`, which moved out of the app whole), Start with Claude (`src/handoff.js`, moved from `electron/`), the notices (`src/notices.js`) and what the menu bar shows (`src/glance.js`). Run directly, it is `todosd --open-app <bundle>`; `--foreground` is accepted and changes nothing, since it always runs in the foreground.
- **One per data folder.** `todosd` writes its pid to `data/sync/todosd.pid` and refuses to start while that pid is a live `todosd`, and also when its socket already answers. `sync/lock` stays the log's append lock only: holding it for the life of the process would shut out the MCP servers, which append to the hub's log too. A refused start exits with 0, which the agent's `KeepAlive { SuccessfulExit: false }` leaves be; a crash exits non-zero and is restarted.
- **Settings.** `todosd` keeps its settings in `service.json` in the settings folder it shares with the app: the switches, what was already shown, remote access, another Mac's list and Start with Claude's folders. It takes them from the app's `settings.json` once, the first time it starts, and leaves that file as it was, so an older app that is put back still finds its settings. Two processes writing one file would undo each other's changes.
- **The app's routes** are `src/local-api.js`, under `/api/v1/local/` on the socket only (listed at the top of that file). The app reads `/local/app` for the server's address, its cookie, the switches and the state of remote access and of another Mac's list; follows `/local/events` (`state`, `change`, `notice`, `ask`); reads `/local/glance` for the menu bar item and the badge; and changes things through the rest. The confirmations stay in the app, which asks first and then calls `todosd`.
- **The app is recognised on the socket by its cookie.** It sends the cookie `todosd` gave it, and the socket then counts its requests as the app's (`session.kind: 'app'`), unlabelled in the activity, as the window's always were. Without that, a habit checked in from the menu bar would have read "command line".
- **Start with Claude asks the app for the folder.** `todosd` runs the session as the app did. When it needs a folder, it sends an `ask` event, and the app shows the folder picker and answers on `POST /local/asks/{id}`. With no app listening, the button's route says to open the app.
- **Starting `todosd`** (`electron/service.js`): if nothing answers on the socket, the installed app asks launchd (`launchctl kickstart`) when the agent is installed, and otherwise starts `todosd` itself as a child, with `ELECTRON_RUN_AS_NODE=1`. Such a child stops when the app quits, and also when the app dies: its stdin is a pipe from the app. If `todosd` stops while the app is open, the app's event stream notices and starts it again. A copy with `TODOS_USER_DATA` set, as in every test, never uses launchd.
- **The install step** is `src/launchd.js`. The installed app offers it once at its first start, and **Todos → Keep Todos Running in the Background** turns it on or off afterwards. It is tested against a stand-in for `launchctl` and a home folder of the test's own, and was not run on this machine. After an update, an app that finds the agent's `todosd` on an older version restarts it (`kickstart -k`).
- **What stays in the app:** the window, the capture panel, the menus and their dialogs, the Dock badge, the menu bar item, the notifications, the folder picker, Pair iPhone (it now gets the token from `todosd`), Use Another Mac's List's window, Install Command Line Tool and Launch at Login. The app no longer imports the store: it reads the list only through `todosd`.

## 20. The second Mac

**Today** the second Mac uses the main Mac's list through `src/host.js`: every request is passed on, and nothing works offline.

**As a full device** it runs the same Node `todosd`, with `role: device`, its own log, and sync with the hub. Everything it does today then works on its own fold, offline too:
- the window, the menu bar item and badge;
- quick capture;
- reminders and notifications, under its own switches;
- Start with Claude, recorded on its own list;
- the `todos` command over its socket;
- Claude sessions through the new `mcp.js`.

**Setting it up:** **Todos → Sync with Another Mac…** takes the address and a token, as "Use Another Mac's List" does now. Today, the first connection offers to copy the second Mac's own open tasks to the main list, keeping its own list as it was. As a device:
- its existing files go to `before-sync/` untouched;
- the same offer is made, the copies are made as `task.create` events, and the hub numbers them;
- its old numbers are not kept: the old list is a different list.

This keeps today's behaviour, and it avoids merging two numberings.

**Amount of work.** It needs a sync client in Node. Go and Swift need one anyway. I propose writing the Node client in phase 4, because the hub's tests need a real client to cover broken-off and repeated syncs. Phase 8 is then mostly the setup window, retiring `src/host.js`'s proxying, and end-to-end checks. That is not far more than the rest, so the plan builds it in phase 8. If phases 2–7 run long, phase 8 may still leave it designed and not built, and say so.

### As built in phase 8

- **`src/device-sync.js`** is the second Mac's side, which `todosd` owns. `setup(address, token)` checks the hub (`GET /info`: revision 10 or later, `role: hub`), trades a shared token for a device token (`deviceToken` in `src/sync-client.js`), sets this Mac's own list aside, and runs the first sync. `fromHost` does the same for a Mac that was using another Mac's list, without the offer. A Mac whose history holds other devices' logs (a hub) refuses (`409 is_hub`).
- **Setting the list aside** is `becomeDevice()` in `src/history.js`: the whole data folder is copied to `backups/<time>-own-list/` (rather than `before-sync/`, which the migration already uses and never overwrites), the logs, checkpoints, `device.json` and projection record are removed, and the history starts again with `role: device` and a `device.name` event. The HLC carries on from the old history's. The files are written from the empty fold, then from the hub's history at the first sync.
- **The offer** is kept in `sync-offer.json` in the settings folder (the open tasks as they were), asked once by the app, and copied as `task.create` events with the keys `host-copy.js` gave them before, so copying twice adds nothing; ticked checklist items are ticked again.
- **A device's history in Node**: `commit()` numbers what a change makes provisionally (`p.prov`), as `generate.js`'s `Device.make` and the Go store do; `cleanIds` reads `~4` and `-4`.
- **Pulled events and the files.** The sync client takes a `hold` option; on the second Mac it is `history.holding`, which appends what was pulled, folds it and writes the projection in one hold of every lock an older copy of the app takes. Without it, an older session could read a file that lacks what was just pulled and write it back, undoing it.
- **API v1 on a device** (`src/api-v1.js`): every task carries `ref` and, once numbered, `was`; paths take `~4` (or `-4`) for tasks, habits and aspirations, and lead to the hub's number once there is one; a new task waits up to 1.5 s for that number while the hub can be reached; and the device's own `POST /sync`, `GET /sync/status`, `POST /sync/setup`, `GET`/`POST /sync/repair` and `POST /sync/off` are served on the socket, as the Go service serves them, so `todos sync …` works on the second Mac. The hub's answers are unchanged. `API_REVISION` stays 10: these are the routes and fields revision 10 already describes for devices.
- **The app**: **Todos → Sync with Another Mac…** (the window that was "Use Another Mac's List") goes through `POST /local/host`, which sets up sync, and falls back to using the other Mac's list only when that Mac's Todos is too old to sync (`hub_too_old`). The menu then shows the status line, **Sync Now**, **Repair…** (what it would do, then doing it) and **Stop Syncing…**; Remote Access hides **Add a Device…** and **Devices**. The offer to copy keeps its dialog. `todosd` tells the app after each sync (`state`), and the command's board (`sync` on `/events`).
- **Retiring the proxying.** `src/host.js` and `src/host-list.js` stay, only for a main Mac whose Todos can't sync yet. A Mac using another Mac's list tries to become a device of it at each start of `todosd` and every hour, and switches by itself once it can (the old token file is removed then).
- **Not done:** the second Mac's reminders are still decided by its own switches, as before, with no `task.reminded` coordination with the main Mac beyond what syncs (each device marks what it showed, and the mark syncs). A second Mac that is a device of one hub is refused when set up with another (`409 other_hub`, from the hub's id in `GET /sync/status`): its history is the first hub's list. Changing hubs means a fresh data folder; nothing does that for the owner yet.

## 21. The iPhone

`TodosKit` gains the log, the fold, the views and the sync client in Swift. It replaces:
- `LocalStore`'s cached copies;
- the outbox (`PendingChange`);
- `SyncEngine`'s replay;
- `Merge.swift`.

`HubClient` stays, for sync and for the pairing check.

**Writers.** The app, the widget's check-in button, the Add Task, Log Habit and Add Wish intents, and the share extension all append to the one device log, each under a file lock (`flock` on `sync/lock` in the app-group container). They are separate processes, and today they share the outbox without any lock.

**Capture is parsed on the phone.** This needs a Swift port of `src/quickadd.js`, so a task added offline has its date at once instead of waiting in "Waiting for your Mac".

**Migrating the outbox**, once, after the first full pull. Each `PendingChange` becomes the event it would have made:
- an `update` becomes a `task.set`, with `base` set to the value it was based on. The fold makes conflict copies where needed;
- a `conflict` becomes a `task.set` too, and the fold decides;
- a `rejected` change stays in a list for the owner, as it does now. It is not dropped.

The idempotency keys go with them, so a change that reached the Mac before is not applied twice.

**Unchanged:** the reminders, the notification plan, widgets reading the latest state (now the fold's checkpoint plus the tail), and the Keychain. The token moves to the device token without re-pairing ([§12](#12-pairing-and-tokens)).

**An iPhone still on the old app** keeps working against the new hub through API v1 ([§16](#16-api-compatibility)).

### As built in phase 7

- **`TodosFold`**, a target of its own in `ios/TodosKit`, is a file-for-file port of `cli/internal/fold` (the Go names kept, so the two can be read side by side): events, the fold, every kind, the views, quickadd, streaks, habits, trials, aspirations, tuning, feedback, the log and the store with checkpoints. Go's semantics are kept where Swift differs: Go's time arithmetic and zone offsets (`GoTime`), Go's regular expressions (ASCII `\d \w \s \b`), JavaScript number formatting in canonical JSON. It runs the conformance suite and the capture, query and streak fixtures, and is compared with Node on random histories.
- **`LocalAPI`** answers API v1 (revision 10) from the store, ported from the Go `todosd`'s server. `HubClient(local:)` sends to it in-process, so every screen, the widgets' data and the Shortcuts keep their HubClient calls. `/events` isn't served: the app is told of changes directly.
- **`HubSync`** is the sync client (a port of the Go one), with the iPhone's words for the status line and problems. It runs while the app is open, after each change, and on a background refresh.
- **`DeviceList`** is one iPhone list per paired Mac, in the Mac's folder in the app-group container (`data/`). The app, the widget's check-in button and the share extension each open it; the store appends under `flock` and takes in what another process appended. The Add Task, Log Habit and Add Wish intents run in the app's process.
- **Until the first sync** (a `sync/migrating` file in the list's folder), the app works against the Mac exactly as before. This covers an iPhone updated from the old app and one paired with a Mac whose Todos can't sync yet. The first successful sync brings the Mac's history; then the old outbox is replayed into the iPhone's own list by the code that used to send it to the Mac (`SyncEngine`), each change with its idempotency key, so one that had already reached the Mac is not made twice. **Differently from the plan above:** an `update` goes as the same `PATCH` with the revision it was based on, not as a `task.set` with `base`. Where the task changed meanwhile, the old merge (`Merge.swift`) settles it as it always did, different fields together and the same field waiting for the owner. A rejected change stays in the list for the owner. So `LocalStore`, `PendingChange`, `SyncEngine` and `Merge.swift` stay, for this replay and as the app's in-process queue to its own list, and `LocalStore` still writes the files the widgets read, now from the fold.
- **The token:** the phone asks for a device token with the shared one (`POST /sync/devices`) the first time it syncs, and keeps it in the Keychain in its place. Repair that makes a new device keeps the new token the same way. A `v=2` pairing code (**Add a Device… → Show Code for iPhone** on the Mac) gives a device token directly; **Pair iPhone…** still shows `v=1`, which every app reads.
- **Screens:** a task with conflict copies shows a mark in the list, and its screen lists each copy with who made it and when, with **Use This**, **Drop** and **Keep the Current Title/Notes**. **Sync → Recently Deleted** lists deleted tasks with **Restore**. The Sync screen shows the line, the problem, **Repair…** (what it would do, then doing it), **Sync Now**, and below them what the old queue still holds. A task not yet numbered shows as `~n`.

## 22. The conformance suite

The suite lives in `spec/conformance/`. It follows the pattern of `test/fixtures/query-cases.json`: plain JSON cases that every implementation runs.

```
spec/conformance/
  README.md            the format, and how each implementation runs it
  kinds.json           a schema for every event kind's payload (used to validate pushes, too)
  cases/<area>/<name>.json
  random/<seed>.json   generated (below), checked in
```

**A case:**

```json
{
  "about": "Two devices rename one task from the same title: the later wins, the other is a copy.",
  "defaults": { "v": 1, "z": "America/Los_Angeles", "by": "me" },
  "logs": {
    "hub-a": [ { "s": 1, "t": 1000, "k": "task.create", "p": { "fields": { "title": "Paint" } } },
               { "s": 2, "t": 1001, "k": "hub.number", "p": { "tasks": { "hub-a:1": 1 } } } ],
    "lap-b": [ { "s": 1, "t": 2000, "k": "task.set", "p": { "task": "hub-a:1", "fields": { "title": "Paint fence" }, "base": { "title": "hub-a:1" } } } ],
    "iph-c": [ { "s": 1, "t": 2500, "k": "task.set", "p": { "task": "hub-a:1", "fields": { "title": "Paint door" }, "base": { "title": "hub-a:1" } } } ]
  },
  "now": "2026-12-09T10:00:00-08:00",
  "zone": "America/Los_Angeles",
  "expect": {
    "tasks": [ { "id": 1, "title": "Paint door", "rev": 3,
                 "conflicts": [ { "id": 1, "field": "title", "value": "Paint fence", "device": "lap-b" } ] } ],
    "outcomes": { "lap-b:1": "applied", "iph-c:1": "applied" },
    "queries": [ { "get": "/today", "expect": { "overdue": [], "today": [] } } ]
  }
}
```

*As built in phase 2*, the format is that of [spec/conformance/README.md](../spec/conformance/README.md): the same logs, with payloads naming things by number; `expect` has `tasks`, `habits`, `aspirations`, `activity`, `state` (dotted paths) and `outcomes`; and each case has the `hash` of its canonical state. `queries` come with API v1 on the fold (phase 3).

**How expectations are checked.**
- An expected object is matched on the fields it gives. Lists are matched in order and in full.
- `queries` are API v1 reads, answered from the fold at `now` in `zone`. Swift and Go call their read functions directly; Node may go through the router.
- Every implementation runs every case:
  - in the given order;
  - with the logs delivered in every order (log by log);
  - with each log split in two and folded from a checkpoint taken between;
  - with every event delivered twice.

  All of these must give the same state.

**What it covers:**
- every event kind;
- every conflict rule, including copies and settling;
- tombstones and restore;
- renumbering, provisional numbers, aliases and reserved numbers;
- HLC order, ties, and clocks a day ahead;
- idempotency keys;
- the next occurrence of a repeating task;
- dependency loops arising from two devices;
- start and due dates crossing;
- habits: schedules, pauses, skips and streaks across devices;
- aspirations: matching, promotion and queueing across devices, rounds, graduation;
- tuning;
- feedback;
- activity text;
- **migration:** fixture files, their `import.*` events, and the projection back.

**The random test.** `spec/conformance/generate.js` (Node, the reference) makes seeded scenarios: three devices making random edits of every kind against their own folds, syncing at random points. It writes each scenario's logs and Node's folded state, as a canonical JSON with sorted keys and its SHA-256. Twenty scenarios are checked in under `random/`, and a test regenerates them to check that the generator still produces them.

Every implementation folds each scenario:
- in a random delivery order, with duplicates;
- from a random checkpoint.

It must reach the checked-in hash. Node also runs fresh seeds each time.

**The canonical state** (the fields, their order, how numbers and times are written) is defined in the folder's README, so the three produce identical bytes.

**Runners:**
- Node: `test/conformance.test.js`, in `npm test`;
- Go: `cli/internal/fold/conformance_test.go`;
- Swift: `TodosFoldTests/ConformanceTests.swift` in `ios/TodosKit`, run by `ios/scripts/test.sh`.

## 23. The plan, phases 2–8

Each phase is one session, committed green before the next. The phases are those of `sync-prompt.md`, with these changes and additions:

1. **The design** (this document).
2. **The hub's storage** (Node, `src/`):
   - the log (`src/log.js`), the HLC, the fold (`src/fold.js`);
   - every store operation in `store.js`, `habits.js`, `aspirations.js`, `tuning.js` and `feedback.js` rewritten to check against the fold and append events, keeping each function's signature and answers so every existing test passes unchanged;
   - checkpoints;
   - the migration with its check;
   - the projection, and taking in old sessions' writes;
   - `spec/conformance/` with its format, `kinds.json`, the first cases (tasks, habits, aspirations, migration) and the Node runner;
   - the random generator.

   **Change:** the generator and the case format come here, not in phase 6, since Node is the reference and the cases are its tests. Phase 6 finishes the suite.
3. **The Mac's service**, as [§19](#19-the-macs-service):
   - `src/todosd.js`;
   - the notices routes;
   - the app as a client;
   - the launchd plist and the README's install step, written down but not run;
   - `test:app` adjusted to start a `todosd` of its own on a test port.
4. **Sync on the hub**, as [§11](#11-the-sync-protocol)–[§14](#14-backups-copies-and-repair):
   - the routes, device tokens and pairing;
   - backups, versions, limits, repair on the hub side.

   **Addition:** the Node sync client (`src/sync-client.js`), used by the tests for broken-off, repeated, concurrent and diverged syncs, and later by the second Mac.

   *Done in phase 4*, with repair in the Node client too, and a stand-in for `tailscale serve` in the tests (`test/support/sync.js`) that loses answers on the way back. **For phase 5:** the Go service stores pulled lines verbatim, words its status line from `test/fixtures/sync-status-lines.json`, checks pushed events against nothing (the hub does), and ports `repair()` as `todos sync repair`; its own tests can run against a real Node hub the way `cli/internal/realserver` does today.
5. **The Go service, tasks:**
   - log, HLC, fold for tasks and comments;
   - the API routes of [§17](#17-the-laptops-api) for tasks;
   - **addition:** the Go ports of `quickadd.js`, `parseDue`, `parseRemind` and `nextDue`, with shared cases. The prompt didn't list them, but offline capture needs them;
   - sync and backoff;
   - status;
   - the systemd unit;
   - the CLI's sync commands, `copies`, `deleted`, `restore` and the status line;
   - the queue's replay at setup.

   *Done in phase 5*, as [§17](#as-built-in-phase-5) says. **For phase 6:** the Go fold's habit and aspiration kinds are registered as deferred (`deferred()` in `cli/internal/fold/fold.go`), and the conformance runner compares only the tasks part where they appear; folding them in Go means removing both. Checkpoints on disk come then too.
6. **The Go service, habits and aspirations**, and the conformance suite finished:
   - the ports of `streaks.js`, `habits.js`, `trials.js`, `aspirations.js`, `tuning.js` and `feedback.js`. That is about 3 500 lines of JavaScript, which makes this the largest phase;
   - the remaining cases;
   - Go running the random scenarios.

   *Done in phase 6*, as [§17](#as-built-in-phase-6) says, with checkpoints on disk for `todosd`.
7. **The iPhone**, as [§21](#21-the-iphone):
   - the same ports in Swift. The existing `HabitReckoning` and `AspirationReckoning` cover part of it;
   - quickadd in Swift;
   - the outbox migration;
   - the conflict and Recently deleted screens;
   - Swift running the conformance suite.

   This is the other large phase. If it doesn't fit one session, the natural split is tasks first, then habits and aspirations, as for Go.

   *Done in phase 7*, as [§21](#as-built-in-phase-7) says.
8. **The second Mac** ([§20](#20-the-second-mac)) and the end-to-end checks:
   - **Offline laptop:** a hub, a laptop `todosd` and a simulated iPhone (the Swift sync client in a test, or the Node client with an `iph-` device id) on ports 7480–7499, in temporary folders.
   - **Upgrade:** fixture data in today's shape, the new hub started on it, every task, habit and aspiration checked, with its number.
   - **Old clients:** a CLI built from `main`, and `src/mcp.js` from `main` writing the files, against the new hub.

   *Done in phase 8*, as [§20](#as-built-in-phase-8) says, with the checks in `test/e2e/` (`npm run test:e2e`, which needs Go):
   - `offline.test.js`: the hub, the laptop's Go `todosd` driven by this branch's `todos`, an iPhone (the Node client with an `iph-` id) and the second Mac's Node `todosd`; an outage during which all four change things, some the same; then one state on every device, folded by Node from each one's disk and as each one's own API answers, each conflict once, and settled once;
   - `upgrade.test.js`: a list made by `main`'s own code, then `main`'s server and the new hub on copies of it answering every read the same;
   - `old-clients.test.js`: `main`'s `todos`, built from git, and `main`'s MCP server writing the files, against the new hub.
   The second Mac's own tests are `test/second-mac.test.js`, in `npm test`.

The review comes after phase 8, in a session of its own.

## 24. For the owner

Each decision below has my recommendation. Phase 2 follows the recommendation unless the answers say otherwise.

1. **Task numbers** ([§4](#4-task-numbers)). **Recommend:** the hub gives numbers, and a task made while the Mac can't be reached shows `~4` until the next sync, then `#23 (was ~4)` once.
   - `~4` keeps working on that device.
   - When the Mac is reachable, `todos add` waits up to 1.5 s for a real number, so it looks as it does today.
   - Alternative: device ranges (#5001…), which avoid `~` but make numbers long and out of order.
2. **Clocks** ([§3](#3-clocks-and-order)). **Recommend:** a hybrid logical clock for order, refusing a clock more than a day ahead as leetcode-offline does, and warning above two minutes.
3. **Deletes** ([§6](#6-conflict-rules)). **Recommend:** keep "deleted stays deleted", and add **Recently deleted** with `todos restore`. Also add a one-time notice when a task you were editing was deleted elsewhere.
   - Please also confirm that **deleting no longer erases from disk** is acceptable for now, with a real purge left for later.
4. **Limits crossed by two offline devices** ([§6](#6-conflict-rules)). **Recommend:**
   - both rest days count, even over the skip limit;
   - a third pre-habit promoted offline waits its turn;
   - a graduation that loses to a drop elsewhere keeps the habit it made.
5. **Tokens** ([§12](#12-pairing-and-tokens)). **Recommend:** a token per device, made with **Remote Access → Add a Device…**. The paired iPhone gets its own token automatically, using the shared one. `todos sync setup` accepts either kind, trades a shared token for a device token, and forgets the shared one. The shared token stays for Shortcuts, browsers and old clients.
6. **Reminders on the laptop** ([§18](#18-reminders-the-summary-and-notifications)). **Recommend:**
   - task reminders through `notify-send`, only while the Mac can't be reached and at least 2 minutes after they came due;
   - no 9 AM summary and no habit reminders on the laptop.
7. **Old MCP sessions** ([§10](#10-claude-sessions-running-an-old-mcp-server)). **Recommend:** keep writing `todos.json`, `habits.json` and `aspirations.json` as a projection indefinitely, and take in what old sessions write as events from "Claude session (older Todos)".
8. **Where the Go service lives** ([§1](#1-what-runs-where)). **Recommend:** inside the `cli` module (`cli/cmd/todosd`), to share the query port and the API types. The alternative is a top-level `todosd/` module with its own copy of the query rules.
9. **The Mac's notifications** ([§18](#18-reminders-the-summary-and-notifications), [§19](#19-the-macs-service)). **Recommend:** `todosd` decides and the app shows, and `todosd` opens the app in the background when a notice is due and the app isn't running. Its log then still shows the Todos app starting by itself sometimes.
10. **The second Mac** ([§20](#20-the-second-mac)). **Recommend:** build it in phase 8 as a full device, keep today's offer to copy its open tasks at setup, and retire "Use Another Mac's List" proxying once it works.
11. **Plan changes** ([§23](#23-the-plan-phases-28)). **Recommend:**
    - start the conformance format and the random generator in phase 2;
    - write the Node sync client in phase 4;
    - add the quick-capture parser ports to phases 5 and 7;
    - accept that phase 6 and phase 7 are each about 3 500 lines of rules to port, and may each need a second session.
12. **The capture reply offline** ([§7](#7-event-kinds)). **Recommend:** accept that what a device says when a wish is said offline ("said twice before") is its best word. If another device said it too, the fold's answer after the sync wins, and the device says so then.
13. **Laptop tuning proposals** ([§7](#7-event-kinds)). **Recommend:** port feedback and proposals to Go and Swift too, so `todos prehabit tuning` is complete offline. Automatic application stays on the hub only.

## 25. After the review

An independent review after phase 8 found these, and fixed each with a test (sync-report.md, "Review", has the detail):

- **Numbers that could move** ([§4](#4-task-numbers)). Something an event makes only when folded, without numbers of its own, such as the next occurrence made when the laptop completes a task it didn't know repeats, took the next number at its place in the order, so a late event sorting before it moved it. The fold now lists it as waiting for a number, like a provisional thing, and the hub numbers it with the push that brought it. A restore is the exception: what it makes, the events it applies again make, with their own numbers. Cases `tasks/occurrence-waits-for-number` and `tasks/occurrence-number-holds`.
- **Checkpoints** ([§8](#8-logs-on-disk-and-keeping-the-fold-fast)), and **later settle wins** ([§6](#6-conflict-rules)): above. Cases `tasks/restore-numbered-after-checkpoint` and `tasks/settle-later-wins`.
- **Older sessions' writes** ([§10](#10-claude-sessions-running-an-old-mcp-server)): a push the hub takes in, or a pull a device folds, now looks for a foreign write under the files' locks first, so an older session writing meanwhile isn't written over (it had been, and its number given away). A file that is what was last written but behind the history (it couldn't be read for a while, or a process stopped between appending and writing) is written again, so an older session doesn't read the gap as deletions. An older session's rename no longer makes a false conflict copy (its `base` was the setter record, not its uid).
- **Tokens** ([§12](#12-pairing-and-tokens)): a token a device token asked for (repair) is revoked with it, and revoking ends that device's live updates. A token is never copied into a backup.
- **Repair** ([§14](#14-backups-copies-and-repair)): the hub's count of this device's log is taken from every hello answer, so repair dates again only what the hub lacks, even after a push whose answer was lost. On the second Mac, a log repair re-dates is written as a new file, so the running `todosd` reads it again.
- **Go and JavaScript casing**: the Go fold cases text as JavaScript does (`ß` → `SS`, `ﬁ` → `FI`, `İ` → `i̇`, final `ς`), in `cli/internal/fold/jscase.go`. Case `aspirations/unicode-titles`.
- **Half a minute**: a window's centre and spread are snapped to a millionth of a minute before rounding, so the last bits of sin, cos and atan2 can't round them differently in Node, Go and Swift. Case `aspirations/window-centre-half-minute`.

Left for the owner: subtask ids are still the next number on the task, so two devices adding a subtask apart can both use the same id, and a check made on one can land on the other's. §7's `uid/n` keys would fix it; it changes the subtasks' shape in the files and the API, so it is not done here.
