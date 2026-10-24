# Todos

A Mac app for a todo list shared between you and your Claude sessions. You manage tasks in the app. Claude Code and Cowork sessions read and update the same list through an MCP server bundled inside the app. Changes from any session show up in the window immediately.

```
electron/main.js     app shell: window, menus, Dock badge, menu bar item, quick capture, reminders
electron/capture-preload.cjs   bridge for the quick-capture panel
electron/handoff.js  "Start with Claude": chooses the folder and opens a Claude session on a task
electron/pairing.js  the "Pair iPhone" window
electron/cli-install.js  "Install Command Line Tool": the link to the `todos` command inside the app
electron/connect.js  the "Use Another Mac's List" window (public/connect.html)
src/quickadd.js      one-line entry parser ("Renew passport fri !high #personal")
src/query.js         which tasks a list shows and in what order, and whether a task is ready (also the dashboard's /query.js)
public/              dashboard UI (vanilla HTML/CSS/JS); markdown.js renders notes safely
src/store.js         shared JSON store with file locking (safe for many concurrent sessions)
src/server.js        dashboard server (REST API + live updates); embedded in the app or run via `npm start`
src/api-v1.js        /api/v1, the API for your other devices and the `todos` command (see docs/openapi.json)
src/socket.js        the local socket the `todos` command uses on this Mac
src/claude-session.js  what a "Start with Claude" session is started with, for the app's button and the command
src/host.js          using another Mac's list: the connection to that Mac, which the server passes requests on through
src/host-copy.js     copying this Mac's open tasks to the other Mac's list, when it is first used
src/app-client.js    how the MCP server reaches the list through the app, when it is another Mac's
src/auth.js          access token, session cookies, rate limits
src/remote.js        remote-access state shared by the app and the server
src/tailscale.js     reads Tailscale's state; sets up and removes the `tailscale serve` mapping
src/pairing.js       what the "Pair iPhone" QR code says, and the page that shows it
src/qr.js            QR code generator (no dependencies)
src/mcp.js           MCP server (stdio) that Claude launches
build/icon.png       app icon (regenerate with `npm run icon`)
scripts/build-cli.js builds the `todos` command into the app (part of `npm run dist`)
docs/openapi.json    API reference
docs/SECURITY.md     what remote access and the local socket protect, and what they don't
test/                `npm test` (Node's built-in runner, no dependencies); test/app/ runs the real app (`npm run test:app`)
cli/                 the `todos` command-line client (Go)
ios/                 the iPhone app (see ios/README.md)
```

## Install

Open `dist/Todos-<version>-arm64.dmg` and drag **Todos** to Applications. It runs on Apple silicon Macs.

`npm run dist` makes an ad-hoc signed build, which opens normally only on the Mac that built it. For other Macs, make a release build instead (below): signed with a Developer ID, notarized by Apple and stapled, it opens without a warning anywhere, even offline.

### A release build, for other Macs

```bash
npm run dist:release
```

It needs, once: a **Developer ID Application** certificate in your keychain (Xcode → Settings → Accounts → Manage Certificates), and notarization credentials saved in the keychain:

```bash
xcrun notarytool store-credentials todos-notary --team-id <your team ID>
```

That asks for your Apple ID and an app-specific password (account.apple.com → Sign-In and Security → App-Specific Passwords). The build then signs the app and the command inside it with the hardened runtime, has Apple notarize the app and staples the ticket to it, makes the DMG from that app, and notarizes and staples the DMG too, so the app keeps its ticket after it is copied out. It finishes by checking all of that the way Gatekeeper on another Mac would. `npm run dist:release -- --sign-only` stops after signing. `TODOS_SIGN_IDENTITY` picks a certificate when there is more than one, and `TODOS_NOTARY_PROFILE` names a different keychain profile.

## Quick capture

Press **⌃⌥T** (Control-Option-T) in any app to open a small capture box. Type one line and press Enter. The box shows what it understood as you type, then gets out of the way: the app you were in stays in front.

| You type | What happens |
| --- | --- |
| `today`, `tomorrow`, `fri`, `next friday`, `next week`, `in 3 days`, `oct 20`, `2026-10-20` | Sets the due date |
| `3pm`, `9:30am`, `15:00`, `noon` | Sets a reminder at that time, due that day (today, or tomorrow if the time has passed) |
| `every day`, `every weekday`, `every week`, `every 2 weeks`, `every month`, `every year`, `every friday` | Makes it repeat |
| `!high`, `!med`, `!low` | Priority |
| `#name` | Project |
| `@name` | Tag (`@claude` assigns the task to Claude) |

For example: `Renew passport fri !high #personal`, `Call dentist tomorrow 3pm`, `Water plants every day`.

- Dates, times and repeats are picked up anywhere in the line. The `!`, `#` and `@` markers only count at the start or end of the line, so "Reply to @sam about PR #42" keeps its title.
- To keep a word literal, put a backslash in front of it: `Watch \tomorrow never dies`.
- **Enter** adds the task and closes. **⌘Enter** adds it and stays open for another. **Esc** closes.
- The same one-line entry works in the add bar at the top of the dashboard.
- Change or turn off the shortcut under **Todos → Quick Capture Shortcut**. If another app already uses the keys, the menu says so.
- Other launchers can open the box with `open -a Todos --args --capture`.

## Hand off to Claude

Open a task and click **Start with Claude** to open a Claude Code session on it.

1. The first time for a project, you choose the folder Claude should work in. The app remembers it per project (**Change folder…** picks a different one). Tasks with no project ask each time.
2. The session opens where the switch next to the button says:
   - **in the Claude app** (default): opens the desktop app's Code tab with the folder and the prompt filled in. Nothing runs until you check it and press Enter. The app asks you to confirm the folder.
   - **in Terminal**: starts an interactive `claude` session in that folder straight away. Claude asks before acting, as usual; only the todo tools are pre-approved. If the `claude` command isn't logged in, run `/login` there once.
3. The task is assigned to Claude and a note is added to its activity.

The prompt tells Claude to read the task with the todo tools, mark it in progress, check off subtasks, comment on progress, mark it done when finished, and mark it blocked with a comment if it needs something from you.

**Notifications.** You get a Mac notification when a Claude session comments on a task, finishes it, or marks it blocked (from any session, not only ones started here). Click it to open the task. They're skipped while the Todos window is in front, since the card flashes there. Turn them off with **Todos → Notify About Claude's Updates**.

The app looks for the `claude` command in `~/.local/bin`, Homebrew's folders, and the Claude desktop app's own copy. Set `TODOS_CLAUDE_BIN` to use a specific one.

The `todos` command can start a session on a task from a terminal on the Mac. It asks the app for exactly what the button would use (the same prompt, the folder remembered for the project, the same options for `claude`) and runs `claude` itself, in the terminal you are in. The task is assigned to Claude and its activity says "Started with Claude from terminal". This only works on the Mac itself, not from another machine.

## Using Todos from your other devices

Todos can be opened from your phone or another computer on your Tailscale tailnet. The Mac stays the only copy of your list: other devices talk to it, they don't sync.

This is off by default. While it's off, nothing here applies and the app behaves as it always has.

### Turn it on

1. On the Mac, choose **Todos → Remote Access → Allow Access from My Other Devices**.
2. The app offers to set up Tailscale Serve. It shows the one command it will run (`tailscale serve --bg --https=443 http://127.0.0.1:7420`) and runs it only if you click **Set Up**. You can also do this later with **Remote Access → Set Up Tailscale Serve…**, or run the command yourself.
3. The menu then shows the address, for example `On at your-mac.your-tailnet.ts.net`. **Copy Address** copies it.

Requirements: Tailscale running on the Mac, and HTTPS certificates enabled for your tailnet (Tailscale admin console → DNS → HTTPS Certificates). If something's missing, the status line in the menu says what.

### Sign in from a phone or another computer

1. Make sure Tailscale is connected on that device.
2. Open the address in a browser. You'll get a sign-in page.
3. On the Mac, choose **Remote Access → Copy Access Token**, and enter it on the device (a password manager can hold it). You stay signed in on that device for 90 days.
4. On a phone, use the browser's **Add to Home Screen** to get an app icon. The home-screen app has its own sign-in, so enter the token there once too.

Everything works as it does on the Mac, including live updates, except **Start with Claude**, which only exists in the app on the Mac itself. Changes you make from another device show in a task's activity as "You · iPhone" (the device name comes from Tailscale).

If you edit something on a device whose copy is out of date (for example a Claude session changed the task while your phone was offline), the edit is refused and the page shows the latest version instead of overwriting it.

### The iPhone app

There is a native iPhone app in `ios/`. `ios/README.md` covers building and installing it. It needs Todos 1.6 or later on the Mac.

To connect it, choose **Remote Access → Pair iPhone…** on the Mac and scan the code with the app. The code holds the address and the access token, so the window shows it for a minute only and is left out of screenshots and screen sharing. You can also type the address and token into the app instead.

### Add tasks from an iOS Shortcut

With the iPhone app installed, use its own **Add Task** action in Shortcuts instead (see `ios/README.md`): it needs no token in the shortcut and also works when the Mac can't be reached. The steps below are for a shortcut that talks to the Mac directly, without the app.

The quick-capture endpoint takes one line, read exactly as ⌃⌥T reads it.

1. In Shortcuts, create a shortcut with **Ask for Input** (Text, prompt "New task"). Use **Dictate Text** instead if you'd rather speak it.
2. Add **Get Contents of URL**:
   - URL: `https://your-mac.your-tailnet.ts.net/api/v1/capture`
   - Method: **POST**
   - Headers: `Authorization` = `Bearer ` followed by your access token; `X-Todos-Client` = `iOS Shortcut`
   - Request Body: **JSON**, with one field `text` set to the **Provided Input**
3. Optionally add **Get Dictionary Value** for `task.title` and **Show Notification**, to confirm what was added.

Then "Renew passport fri !high #personal" becomes a task due Friday, high priority, in project personal.

The same from a terminal on another machine:

```bash
curl -sS https://your-mac.your-tailnet.ts.net/api/v1/capture \
  -H "Authorization: Bearer $TODOS_TOKEN" -H "Content-Type: text/plain" \
  -d "Call dentist tomorrow 3pm"
```

### The API

`docs/openapi.json` documents every endpoint under `/api/v1`: tasks (list, filter, search, create, edit, complete, delete), subtasks, comments, history, quick capture, what's due, the daily summary, habits (see [Habits](#habits)), and live updates. Send the access token as `Authorization: Bearer …`.

`GET /api/v1/meta` says which API version and revision the app speaks. Within version 1 things are only added, and each addition raises the revision, so a client can check for "version 1, revision N or later" before relying on something newer. Todos 1.4 has no `/meta` (revision 1); 1.5 is revision 2; 1.6 is revision 3; the release with the `todos` command is revision 4 (`/info`, and the API on the local socket); habits are revision 5 (everything under `/habits`, and a `habits` live update); Todos 1.7 is revision 6 (`X-Todos-Claude-Session`); Todos 1.8 is revision 7 (sorting, filters with several values and `/today`); Todos 1.9 is revision 8: [dependencies, start dates, estimates, waiting and links](#dependencies-start-dates-and-waiting): the fields on every task, with `blockedBy`, `dependents`, `scheduled` and `ready` worked out from the whole list, `POST /tasks/{id}/dependencies` and `DELETE /tasks/{id}/dependencies/{dependencyId}`, the filters and sort keys below, `unblocked` when a task is completed, and the `waiting` and `held` groups of `/today`.

Listing tasks (`GET /api/v1/tasks`) follows the same rules as the dashboard, the `todos` command and the iPhone app, written down once in `src/query.js`:

| Parameter | What it takes |
| --- | --- |
| `status` | `open` (the default), `all`, or any of `todo`, `in_progress`, `blocked`, `done` |
| `priority`, `assignee` | any of `high`, `medium`, `low`; `me`, `claude` |
| `project` | project names, ignoring case. An empty one means no project: `project=work,` is "work, or none" |
| `tag`, `tagMode` | tags, with or without `#` or `@`. A task with any of them matches; with `tagMode=all`, only one with every one |
| `due` | `overdue` (open, and due before today), `today`, `tomorrow`, `week` (today through 7 days out), `none`, `any`, `before:YYYY-MM-DD` or `after:YYYY-MM-DD` (leaving that day out), or a date (due on or before it) |
| `start` | the start date, in `due`'s forms but `overdue`; `start=after:` today's date is what is scheduled for later |
| `ready`, `blockedByDeps`, `waiting`, `hasStart` | `true` or `false`: ready to work on; depends on a task that isn't done; waiting on something outside the list; has a start date |
| `q` | words that must all appear in the title, notes, project, tags, subtasks or what the task is waiting on |
| `sort` | keys separated by commas, each reversed by a leading `-`: `default`, `status`, `priority` (ascending is high first), `due`, `start`, `waiting` (ascending is the longest wait first), `created`, `updated`, `completed`, `title`, `project`, `id`. A task with nothing to sort by (no due date, no project) goes last either way, and ties go to the lower id. `default`, or no `sort`, is the usual order: in progress, blocked, to do, done; open tasks by priority, then due date; done tasks most recently finished first |
| `limit`, `offset` | a page of the result |

Several values in one parameter, separated by commas, mean any of them; different parameters must all match. `GET /api/v1/today` is the Today view: open tasks that are ready and overdue, then ready and due today, each most important first and then oldest first, with their counts; then what is waiting, longest first, and `held`, what is due now but not ready. The total of the first two is the number on the Dock badge.

Any change can carry an `Idempotency-Key` header (8 to 64 letters, digits, hyphens or underscores; a UUID works). Sending the same change again with the same key does nothing the second time and answers with the task as it is now, so a script or app can retry after a timeout without adding a task twice. `/capture` also takes an optional `at`, the moment a line was typed, for lines that reach the Mac later: "tomorrow" is then read from that moment.

Edits and deletes must say which revision of the task they are based on (`If-Match: "3"`, from the task's `rev` or the `ETag` header). If the task has changed since, you get `409` with the current task and nothing is overwritten. Adding comments, adding or checking subtasks, and completing a task need no revision.

At the network address and on port 7420, the API only exists while remote access is on, and always needs the token, including from scripts on the Mac itself. On the Mac's local socket (see [The `todos` command](#the-todos-command)) it is always there and needs no token. A few routes exist only on the socket: the ones behind `todos` starting a Claude session.

### Managing access

- **Rotate Access Token…** signs out every other device and script at once. Use it if a device is lost. (Signing out on a device only clears that device's cookie.)
- **Only My Tailscale Account** (on by default) refuses devices signed in to Tailscale as anyone else, even with the token. Turn it off if you share the list with another account or use tagged devices.
- Turning the setting off stops answering other devices immediately. The Tailscale Serve mapping stays until you choose **Remove Tailscale Serve Mapping…**, but it leads nowhere while the setting is off.
- `docs/SECURITY.md` describes what is and isn't protected.

### Keeping the Mac reachable

Other devices can only reach Todos while the app is running and the Mac is awake and on Tailscale. Turn on **Todos → Launch at Login**, let Tailscale start at login, and keep the Mac from sleeping (System Settings → Energy; a display that sleeps is fine). When the Mac can't be reached, the page shows "Offline" and reconnects by itself; scripts and Shortcuts should treat a timeout as "try again later".

## Using another Mac's list

A second Mac can show and change the list kept on your main Mac, instead of keeping its own. Everything on it then works on that list: the window, the menu bar item and Dock badge, quick capture, reminders and notifications, Start with Claude, the `todos` command and Claude sessions.

1. On the main Mac, turn on **Todos → Remote Access → Allow Access from My Other Devices** and set up Tailscale Serve if the app offers.
2. On the second Mac, choose **Todos → Use Another Mac's List…**. Paste the main Mac's address (**Remote Access → Copy Address** there, including any port at the end, such as `:10000`) and its access token (**Copy Access Token**). Both Macs need Tailscale, signed in to the same account.
3. The first time, the second Mac offers to copy its own open tasks to the main Mac's list. They are copied, not moved: the second Mac's own list is kept as it was.

Both Macs need Todos 1.7 or later; the second Mac checks, and says so if the main Mac is older.

While it uses the main Mac's list, the second Mac:

- shows the main Mac's name on its board ("Live · my-mac") and in its menu bar menu;
- labels its changes there with its own name, as the iPhone's are ("You · MacBook Air");
- shows reminders and the daily summary under its own switches in the Todos menu, without taking them away from the main Mac;
- starts Claude sessions in its own folders, and records them on the main Mac's list. Claude sessions on it change the main Mac's list and are credited there ("Claude Code · my-repo");
- has Remote Access off: your other devices connect to the main Mac directly.

If the main Mac can't be reached, the board says "Offline", changes are refused with a message, and nothing is kept on the second Mac; it picks up again by itself. If the main Mac's access token is rotated, the second Mac says so; choose **Todos → Reconnect to …** and enter the new one. **Todos → Use This Mac's Own List** switches back.

## The `todos` command

The app carries a command-line client, `todos`, inside its bundle (`Todos.app/Contents/Resources/bin/todos`).

### Install it

Choose **Todos → Install Command Line Tool**. This links `~/.local/bin/todos` to the copy inside the app, so the command is always the one that came with the app you have installed. It needs no password. If `~/.local/bin` doesn't appear in your shell's startup files, the app says so and shows the one line to add. It only reads those files: it never runs or edits them. **Uninstall Command Line Tool** removes the link. Neither will touch a `todos` that something else put there. If you move the app, choose Install again.

### On this Mac

The command talks to the running app through a local socket, `~/Library/Application Support/Todos/todos.sock`, which only your user can open. It needs no access token and works whether or not remote access is on. (A socket's path can be at most 103 bytes. If your home folder's path is long enough to push it past that, the socket goes to `~/.todos/todos.sock` instead.)

If the app isn't running, the command can start it for you, with:

```bash
open -g -a Todos --args --background
```

Started this way, the server, the menu bar item, reminders and notifications all run, but no window opens and whatever app you were in stays in front. If the app is already running, nothing visible happens. Opening Todos in the usual way afterwards shows its window.

### From another machine

On a machine that only has the command, it reaches the Mac the way your phone does: remote access on, the address from **Remote Access → Copy Address**, and the access token from **Copy Access Token**. Everything works except starting a Claude session, which only exists on the Mac.

While the Mac can't be reached, `todos add` (and `done`, `comment` and `sub add` on a task given by its number) are saved on that machine and sent once it can be, as the iPhone does: see [Working offline](cli/README.md#working-offline).

The command may also start the app on the Mac over SSH (`ssh your-mac open -g -a Todos --args --background`). macOS only lets that work **while you are logged in to the Mac's desktop**: a Mac sitting at the login window, or one you have logged out of, has nowhere to open an app, and `open` fails. For a Mac you want reachable after a restart, log in automatically and turn on **Todos → Launch at Login**.

### Is the app there?

`GET /health` answers `{"status":"ok","appVersion":"…","apiVersion":{"version":1,"revision":7}}` as soon as the server is ready, on the socket and on the port, with no sign-in. It says nothing about your list. `GET /api/v1/info` adds `minClientVersions`, the oldest version of each client (`cli`, `ios`) that still works with this app.

```bash
curl --unix-socket ~/Library/Application\ Support/Todos/todos.sock http://todos/health
```

## Menu bar

The check icon in the menu bar shows how many tasks are overdue or due today. Click it to see what's overdue, due today, coming in the next 7 days, and undated, and click a task to open it. **New Task…** opens quick capture. Hide the icon with **Todos → Show in Menu Bar**.

Below the tasks the menu lists the [habits](#habits) still to do today, each with the time of day a click would check in ("Brush teeth · Evening"). **Clicking a habit checks it in**; there is nothing to confirm, and a check-in made by mistake can be taken back in the Todos window. Where a streak hangs on finishing yesterday, that is offered too, under **Still time for yesterday**. Habits are listed but not counted in the number beside the icon or on the Dock: an evening habit is not something to be nagged about all day.

## Habits

A habit is a routine you check in on: brushing your teeth morning and evening, the gym three times a week. Unlike a repeating task it leaves nothing behind on the board. It keeps a history of check-ins instead, and a streak worked out from them.

Habits came with Todos 1.6.2, which speaks API revision 5 (`/api/v1/habits`, in [`docs/openapi.json`](docs/openapi.json)). The Mac is where they are kept and where every streak is worked out, so every client shows the same numbers.

### On the Mac

- **In the window**, a **Habits** strip sits above the board once you have a habit: what is still to do today first, soonest first, then what is done, then what asks nothing today. Each habit shows how today stands, its streak, and a round button for each time of day. Click a button to check in, and click it again to take that back.
- **Click a habit** for its panel: the streak now and the best, completion over 7, 30 and 365 days, today and yesterday with who checked in and when, a calendar of the last 26 weeks, **Rest Day** and **Pause**.
- **Yesterday.** If yesterday was left unfinished and a streak hangs on it, a line at the top of the strip says so and offers yesterday's buttons, until today ends.
- **When a streak ends**, the habit's panel says how long it ran, what your best is, and that today starts a new one. Nothing more.
- **The menu bar** lists what is left today and checks a habit in with a click (see [Menu bar](#menu-bar)).
- **The 9 AM summary** says which habits today asks for, and names any streak that can still be saved by logging yesterday.
- **Claude** can list your habits and log a check-in when you say you did one (see [MCP tools](#mcp-tools)). It creates or deletes a habit only when you ask it to.
- **In a terminal**, `todos habit` lists them, `todos habit done floss` checks one in (`--slot evening` for a time of day), `todos habit skip floss` is a rest day, and the board (`todos`) has a habits panel on `t`. See the [command's README](cli/README.md#habits).
- Habits are made and edited in the [iPhone app](ios/README.md#habits), or through the API. The Mac window shows them, checks them in, rests and pauses them.

### What a habit is

- **Slots.** A habit is done at set times of day, its slots: "Morning" and "Evening", each with a reminder time, a window it belongs in (it may run past midnight) and optionally a second reminder if it still isn't done. It is scheduled **every day** or on **chosen days of the week**. Times are local wherever you are: 07:30 is 07:30 at home and abroad.
- **Or a number of days a week**, whichever they are: "gym, 3 times a week". This kind has no slots, and its streak is counted in weeks. Weeks run Monday to Sunday.
- **The habit's day** runs from its day start, 03:00 unless you change it, to the next. Brushing at 00:30 counts for the evening before.

### Streaks

| | |
|---|---|
| **A day counts** | when every slot has a check-in. One of two shows as 1/2 and doesn't count. |
| **The streak** | is the days that counted in a row up to now. Days the habit isn't scheduled, is paused or was skipped are passed over: they neither break it nor add to it. Today, unfinished, never breaks it. |
| **Late logging** | Yesterday can be logged until today ends, and nothing further back. It is marked as logged late. Until then an unfinished yesterday puts the streak *at risk* rather than ending it. |
| **Days a week** | A week counts when enough different days have a check-in (two in one day is one). The week under way never breaks the streak; last week can still be saved by logging its Sunday on Monday. The week a habit begins in counts if it was met and is held against no one if not. |
| **Skipping** | A rest day (sick, travelling) neither breaks the streak nor adds to it. Today or yesterday only, and at most 2 days in any 7 and 6 in any 30; for a habit counted in weeks, one week in any 4. A day that gets done anyway uses nothing up. |
| **Pausing** | For a longer break. No limit: a paused habit expects nothing and its streak waits. Archiving puts a habit away with its history; deleting removes the history too. |
| **Rates** | Over the last 7, 30 and 365 days: slots checked in out of slots scheduled, leaving out skipped and paused days. |
| **Changing a habit** | A new schedule counts from the day you change it (a new weekly target, from next week). The days before are judged by the schedule they had. |

### Check-ins from several devices

Check-ins are only ever added. If your phone and the `todos` command both check in the same slot, not knowing about each other, both are kept in the history and the slot counts once. Undoing names the check-ins it takes back, so an undo that arrives late from a phone that was offline can't remove a check-in made somewhere else in the meantime. A check-in sent late says when it was really made and is judged as of then: one made on Monday and delivered on Thursday is Monday's.

### Reminders

Habit reminders come from the iPhone: a notification at each time of day's reminder time with **Done** and **Snooze** buttons, a second reminder if it still isn't done, and no reminder at all once you have checked in. How they are scheduled within what iOS allows is in the [iPhone README](ios/README.md#reminders-on-the-iphone).

The Mac stays quiet about habits unless you turn on **Todos → Habit Reminders on This Mac**. With it on, the Mac shows the same reminders at the same times, by its own clock, for whatever is still to do: from a reminder's time until its time of day's hours end (for two hours, where it has none), and each only once. One that came due while the Mac was asleep is shown when it wakes, if it is still in those hours. Clicking one opens the habit. They are plain notifications with no buttons, and like task reminders they need the app to be running.

### Travel and clock changes

A check-in counts for the date where it was made. Fly east over the date line and the same date comes round twice: it counts once. Fly west and a date is cut short: skip it. "Today" follows the time zone your devices last reported, so every client agrees on the day. Because days are dates and not 24-hour stretches, the spring and autumn clock changes don't affect anything.

## Using the app

- **Stat tiles** (Open, Due today, Overdue, With Claude, Done this week) are shortcuts: click one to set the filter it counts, and again to clear it. Due today and Overdue count only what is [ready](#dependencies-start-dates-and-waiting), and add a **Ready to work on** chip you can remove to see the rest.
- **Filters**: above the board, **Project**, **Priority** and **Tag** take several values at once (any of them; for tags, every one if you tick **Only tasks with every one**), and **Assignee** and **Due** one each. What is filtered shows as chips under them: click a chip to remove it, or **Clear filters**.
- **Sort**: by due date, priority, created, updated, completed, title or project, each either way, and then by up to two more. Each column is sorted on its own; **Default** is the usual order.
- **Today**: switch from **Board** to **Today** (or press `T`) for one list of what is ready and overdue, then ready and due today, each most important first, then what is **Waiting on** someone or something, longest first. A line at the bottom names what is due now but not ready. The board's filters and sort don't apply there; the search does. Its count is the Dock badge's.
- The view, the filters and the sort are remembered on each device (in the browser's storage). The search isn't.
- **Add bar**: press `⌘N` or `N` and type a task. One-line entry works here too (`Renew passport fri !high #personal`), or pick a project, priority, or due date with the controls. Press Enter to add it.
- **Board**: drag cards between To do, In progress, Blocked, and Done, or click the circle to complete a task.
- **Details**: click a card to edit its title, status, priority, assignee, due date, start date, estimate, what it is waiting on, project, tags, what it depends on, its links, and notes. You can also read the activity log and leave comments. See [Dependencies, start dates and waiting](#dependencies-start-dates-and-waiting).
- **Subtasks**: add a checklist to any task in its details. The card shows progress (for example 2/5), and Claude can add and check off subtasks too.
- **Markdown notes**: notes render as Markdown (headings, bold, lists, task lists, code, quotes) with clickable links. Click the notes or **Edit** to change them. Links in comments are clickable too.
- **Repeating tasks**: set **Repeat** to daily, every weekday, weekly, every 2 weeks, monthly, or yearly. Completing the task creates the next occurrence with the next due date and a fresh checklist. The finished one stays in Done as history.
- **Reminders**: set **Remind me** to a date and time to get a Mac notification then. If you get your reminders on the iPhone app instead, turn off **Todos → Reminder Notifications on This Mac** so you aren't reminded twice; the reminder still shows in the Todos window. Click the notification to open the task. Reminders missed while the app was closed arrive when it next opens. Reminders only fire while the app is running, so turn on **Launch at Login** if you rely on them.
- **Daily summary**: at 9 AM (or when the app first opens after that) you get one notification listing what's due today and overdue, which [habits](#habits) today asks for, and any streak that can still be saved by logging yesterday. Turn it off with **Todos → Daily Summary at 9 AM**.
- **Habits**: a strip above the board, once you have one. See [Habits, on the Mac](#on-the-mac).
- **Search**: press `⌘F` or `/`. Every word has to appear somewhere in a task; `#12` on its own finds task 12. Press `Esc` to close panels.
- **Live changes**: cards that Claude changes flash briefly. The activity log shows which session made each change, for example "Claude Code · my-repo" or "Cowork".
- **Dock badge**: shows how many tasks are overdue or due today and ready to work on.
- **App menu**:
  - **Todos → Launch at Login**
  - **Todos → Reminder Notifications on This Mac**
  - **Todos → Habit Reminders on This Mac**: off unless you turn it on, since habit reminders come from the iPhone. See [Reminders](#reminders).
  - **Todos → Daily Summary at 9 AM**
  - **Todos → Send Test Notification**: use this to check that macOS is allowing notifications from Todos. If nothing appears, allow them in System Settings → Notifications → Todos. Reminders also show as a banner inside the app window either way.
  - **Todos → Install Command Line Tool** and **Uninstall Command Line Tool**: see [The `todos` command](#the-todos-command).
  - **File → Open in Browser**: the dashboard is also at http://127.0.0.1:7420 while the app runs.
  - **File → Show Data File in Finder**
  - **File → Copy Claude Code Setup Command**

Closing the window keeps the app running in the Dock (normal Mac behavior), so the badge stays current. Quit with `⌘Q`. Claude can read and update your todos even when the app isn't running. The app just shows the changes the next time you open it.

## Dependencies, start dates and waiting

Five optional fields on a task, set in its details on the Mac, on the iPhone, from the `todos` command, through the API, or by Claude:

- **Depends on**: other tasks this one waits on. A dependency must name a task, and one that would make a loop (two tasks waiting on each other, however indirectly) is refused with the chain it would make. Deleting a task takes it out of the others' dependencies, with a line in their activity. The details show both what a task depends on and what it is **needed by**, each a link.
- **Start date**: the day work can begin, in the due date's forms (`2026-11-02`, `mon`, `+3d`). Until then the task is *scheduled*. It can't be after the due date.
- **Estimate**: how long it should take: `15m`, `1h`, `1h30m`, `0.5d`. A day is a working day of 8 hours. It is kept in minutes and shown the same way it is typed (`1d4h`).
- **Waiting on**: someone or something outside the list, such as "Raguram's reply". When it is set, the task remembers since when (*waiting since*), and clearing it clears that too. Rewording it keeps the date.
- **Links**: URLs (`https://`, `mailto:`, `file://`) and paths to files (from `/` or `~`). URLs open; paths can be copied.

**Ready** is never stored; every client works it out the same way, from `src/query.js` and its ports. A task is ready when it is open and not marked Blocked, every task it depends on is done, its start date isn't after today, and it isn't waiting on anything. Cards and list rows say when a task is *blocked by* other tasks, *waiting*, or *starts* later. The Today view, the Dock badge, the menu bar, the Due today and Overdue tiles and the 9 AM summary count only what is ready; what is waiting has a group of its own in Today. Completing a task says which tasks it leaves ready.

A repeating task's next occurrence keeps the estimate and the links, moves its start date as far as its due date moved, and starts out depending on nothing and waiting on nothing.

Start date, due date, estimate and dependencies are kept as plain fields (`startDate`, `due`, `estimateMinutes`, `dependsOn`, with `dependents` worked out), so a timeline view can be drawn from them later.

## Connecting Claude

The MCP server ships inside the app and runs on the app's own runtime, so you don't need a separate Node install. Setting `ELECTRON_RUN_AS_NODE=1` runs the app binary as plain Node with no window or Dock icon.

**Claude Code** (all projects). **File → Copy Claude Code Setup Command** in the app copies this command:

```bash
claude mcp add todolist --scope user -e ELECTRON_RUN_AS_NODE=1 -- "/Applications/Todos.app/Contents/MacOS/Todos" "/Applications/Todos.app/Contents/Resources/app/src/mcp.js"
```

**Claude desktop / Cowork**: add this to `~/Library/Application Support/Claude/claude_desktop_config.json`, then restart Claude:

```json
{
  "mcpServers": {
    "todolist": {
      "command": "/Applications/Todos.app/Contents/MacOS/Todos",
      "args": ["/Applications/Todos.app/Contents/Resources/app/src/mcp.js"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

If you move the app somewhere other than `/Applications`, update both paths.

### MCP tools

| Tool | What it does |
| --- | --- |
| `todo_list` | List todos with a summary (counting what is ready, blocked by dependencies and waiting). Filter by status (default: open), project, tag, priority (each one or a list), assignee, text, due (`overdue`, `today`, `tomorrow`, `week`, `before:DATE`...) or overdue, `ready`, `blocked_by_deps`, `waiting`, `has_start` and `start` (as due), and `sort` (`due,-priority`, `start`, `waiting`), as the API does. |
| `todo_today` | What to work on today: what is ready and overdue, then ready and due today, most important first; then what is waiting, longest first; and a note naming what is due but not ready. |
| `todo_get` | Get one todo with full notes and activity history, what it depends on and what depends on it, its links, and why it isn't ready. |
| `todo_add` | Add a todo (title, notes, status, priority, due, project, tags, assignee, subtasks, repeat, remind_at, depends_on, start_date, estimate, waiting_on, links). |
| `todo_update` | Change fields, add / check off / remove subtasks, add or remove one dependency (`add_depends_on`, `remove_depends_on`), and/or post a progress `comment`. `null` clears a field, and `[]` clears `depends_on` and `links`. |
| `todo_complete` | Mark one or more todos done, with an optional closing comment. Completing a repeating todo creates its next occurrence. Says which todos that waited for it are now ready. |
| `todo_delete` | Permanently delete a todo, taking it out of the dependencies of any that waited for it. |
| `habit_list` | List habits: what is left today, what is done, each one's schedule and streak. |
| `habit_log` | Check in a habit, today or yesterday. Recorded as made by that Claude session, with the source `claude`. |
| `habit_undo` | Take back a check-in a Claude session logged. Check-ins you made yourself are left alone. |
| `habit_add` | Create a habit. Only when you explicitly ask. |
| `habit_delete` | Permanently delete a habit and its history. Only when you explicitly ask. |

Due dates accept `YYYY-MM-DD`, `today`, `tomorrow`, `yesterday`, `+3d`, `next week`, or a weekday name (`fri`).

Reminder times (`remind_at`) are in your local time and accept `YYYY-MM-DD HH:MM`, `tomorrow 9am`, `fri 14:30`, a bare time (`15:00`, meaning today), or a relative offset (`+2h`, `+30m`).

`repeat` is one of `daily`, `weekdays`, `weekly`, `biweekly`, `monthly`, `yearly`, or `none`.

`start_date` takes the due date's forms; `estimate` takes `15m`, `1h30m`, `0.5d` (8-hour days) or a number of minutes; `waiting_on` is free text; `depends_on` and `links` are lists. On another Mac's list that is older than API revision 8, these are refused with a message to update Todos there.

The server also gives Claude usage instructions:

- Check the list when you ask what's on your plate.
- Set a task to *in progress* and assign it to Claude when it starts working on it.
- Comment on progress, and mark the task done when finished.
- Check off subtasks as it finishes them.
- Don't fill the list with its own step-by-step work items.
- Use `habit_list` and `habit_log` for habits, and never create or delete a habit unless you explicitly ask.
- Set `waiting_on` when you are waiting on someone or something, and `depends_on` when one task can't start until another is done.

Streaks are worked out by Todos, never by Claude: `habit_list` reports them as they are, the same numbers the app and the iPhone show.

You can ask Claude things like:

- "What's on my todo list?"
- "Add a weekly todo to publish the changelog every Friday, and remind me at 10am."
- "Break #7 into subtasks."
- "Pick up #12 and check off the subtasks as you go."
- "#14 can't start until #12 is done." / "I'm waiting on Raguram's reply for #9." / "What can I work on right now?"
- "I just flossed." / "Log the gym for yesterday."
- "How are my streaks?"

## Data

Everything lives in `~/Library/Application Support/Todos/data/todos.json`, a plain JSON file that's easy to back up or inspect. The app, the dev server, and every MCP process all use this file, no matter where the code runs from. Writes use a lock directory plus an atomic rename, so the app and any number of Claude sessions can write at the same time safely.

Habits and their check-ins are in `habits.json` in the same folder, written the same way under a lock of its own. Nothing about habits is ever written to `todos.json`, so a Claude session still running an older copy of the MCP server can neither see nor damage them. The first time a habit is saved, the todo list as it was is copied to `todos.json.before-habits`, once. Setting `TODO_DATA_FILE` moves both files, since `habits.json` goes wherever the todo file is.

`todos.json` says `"schema": 2` once it has the fields for [dependencies, start dates and waiting](#dependencies-start-dates-and-waiting). An older file needs no change to be read: tasks without those fields read as having none. The first time a newer version writes the file, it keeps the file as it was in `todos.backup-before-dependencies.json` beside it, once, and never overwrites that copy. A Claude session still running an older MCP server keeps the new fields when it writes; a task it deletes stays named in other tasks' dependencies, where it holds nothing up, until the next write by the newer version removes it.

## Development

```bash
npm install        # Electron + electron-builder (dev only)
npm run app        # run the app from source
npm start          # run just the dashboard server, then open http://127.0.0.1:7420
npm test           # the test suite (uses its own temporary data folder)
npm run test:app   # tests that run the real app, in the background, as a separate copy on port 7441
ios/scripts/test.sh     # the iPhone app's tests (see ios/README.md)
ios/scripts/install.sh  # build the iPhone app and install it on a connected iPhone
npm run dist       # build the todos command (needs Go), then dist/Todos-<version>-arm64.dmg
npm run dist:release  # the same, signed, notarized and stapled for other Macs (see Install)
```

`npm run dist` first runs `cli/build.sh` and puts its result in the app bundle. It stops with a message if Go isn't installed or the build produces anything other than a macOS arm64 program.

`npm run test:app` starts a copy of the app with its own settings, data, socket and port, so it can run while the installed app is open. It shows an icon in the Dock for a few seconds, and one test brings the copy to the front on purpose. If the app has been packaged in this checkout, the packaged copy is tested too.

| Env var | Default | Purpose |
| --- | --- | --- |
| `TODO_DATA_FILE` | `~/Library/Application Support/Todos/data/todos.json` | Use a different data file (handy for testing) |
| `TODO_PORT` | `7420` | Dashboard port. If it's taken, the app falls back to a free port. |
| `TODOS_SOCKET` | `~/Library/Application Support/Todos/todos.sock` | Where the local socket goes. The path must be 103 bytes or shorter. `npm start` only opens a socket when this is set. |
| `TODOS_USER_DATA` | `~/Library/Application Support/Todos` | The app's settings folder. Give a second copy of the app its own, or it will find the first one running and hand over to it. |
| `TODOS_BIN_DIR` | `~/.local/bin` | Where Install Command Line Tool puts the link. |
| `TODOS_CLI_DIR` | `cli` | The command-line client that `npm run dist` builds into the app. |

### The dashboard's own routes

The dashboard uses these. The server only listens on 127.0.0.1. For anything you write yourself, use `/api/v1` (above) instead: it is documented, versioned and checks for conflicts.

```
GET    /api/todos          -> { todos, summary, version }
POST   /api/todos          { title, notes?, status?, priority?, due?, project?, tags?, assignee?,
                             subtasks?, repeat?, remindAt? }
PATCH  /api/todos/:id      { any of the fields above, comment?, add_subtasks?, check_subtasks?,
                             uncheck_subtasks?, remove_subtasks?, rename_subtask? }
                           -> { todo, next }   (next = new occurrence of a repeating todo, or null)
DELETE /api/todos/:id
GET    /api/events         server-sent events; "change" fires on every write to the tasks,
                           "habits" on every write to the habits
GET    /query.js           the rules for filtering and sorting (src/query.js), which the page
                           runs on what /api/todos sent

GET    /api/habits                    -> { habits, left, zone, version }; habits are in the order of
                                         today's list, each with `group` (due, done, off) and `text`
                                         (the lines that describe it: progress, schedule, atRisk, ended)
GET    /api/habits/:id/history?from=&to=   one habit's past, for its calendar
POST   /api/habits/:id/checkins      { slot?, day? }          check in (day: "yesterday" to log late)
POST   /api/habits/:id/undo          { slot?, day?, skip? }   take check-ins back, or a rest day
POST   /api/habits/:id/skips         { day? }                 a rest day
PATCH  /api/habits/:id               { paused }
                                      each of the last four -> the list again, as GET /api/habits
```
