# todos: your Todos list from the terminal

`todos` is the command-line client for the Todos app. It has quick commands for scripts and one-liners, and a full interactive board (run `todos` with no arguments).

It never reads or writes the list's file. Everything goes through the running app, so there is one copy of the list, one parser for dates and one-line entries, and one set of rules about conflicts.

- **On the Mac** it talks to the app through a local socket. No token, nothing to set up. If the app isn't running, the command starts it in the background.
- **On other machines** on your tailnet (a Linux box you SSH into, say) you pair it with the Mac once, and it reaches the app over HTTPS through Tailscale. Tasks added while the Mac can't be reached are saved and sent when it can be ([Working offline](#working-offline)).

## Installing

### On the Mac

The app carries the command inside it (in builds made with `npm run dist` from a checkout that has this folder). Choose **Todos → Install Command Line Tool**, which links `~/.local/bin/todos` to the copy in the app, then open a new terminal window:

```bash
todos status
```

To build it yourself instead (needs Go 1.26 or later):

```bash
cd cli && ./build.sh
```

That writes `cli/dist/todos-darwin-arm64`. It is also the first step of `npm run dist`, which puts the result in the app bundle.

### On a machine that only has a terminal

Build the Linux binaries on the Mac and copy one over. They are static and need nothing installed.

```bash
cd cli && ./build.sh all
```

```bash
scp cli/dist/todos-linux-amd64 my-box:.local/bin/todos
```

Use `todos-linux-arm64` for an ARM machine (`uname -m` says `aarch64`). Make sure `~/.local/bin` is on the `PATH` there.

Or build on that machine, from a clone, for its platform only: `cd cli && ./build.sh linux/arm64` (or `linux/amd64`) writes `dist/todos-linux-arm64` and `dist/todosd-linux-arm64`.

Every build is stamped with the app's version (from `package.json`) and the commit (`git describe`): `todos --version` and `todosd --version` print it, as in `todos version 1.12.0+5332631`, so you can tell which build is installed. A plain `go build` without `build.sh` reports `0.1.0` (todos) or `dev` (todosd), with the commit Go recorded.

## Pairing a machine with the Mac

On the Mac: turn on **Todos → Remote Access**. The menu shows the address (`https://your-mac.your-tailnet.ts.net`), and **Copy Access Token** gives the token.

On the other machine:

```bash
todos pair https://your-mac.your-tailnet.ts.net
```

It asks for the token without showing it. The token is never taken as an argument, so it stays out of your shell history and out of `ps`. For a script, pipe it in or use the environment:

```bash
pass show todos-token | todos pair https://your-mac.your-tailnet.ts.net --token-stdin
```

`todos pair` checks the address and the token before saving anything.

**Where the token is kept.** In the system keyring where there is one: the macOS Keychain, or the Secret Service on a Linux desktop. A machine you only reach over SSH usually has no keyring running, and there the token goes in `~/.config/todos/credentials.json`, readable only by you (mode 0600). `todos pair` says which it used. A token file that other users can read is refused, the way `ssh` refuses a private key. `--store keyring` or `--store file` forces one. `TODOS_TOKEN` in the environment is used instead of a saved token and is never written anywhere.

**One token for every device.** Todos has a single access token. To revoke a lost machine, rotate the token on the Mac (**Todos → Remote Access → Rotate Access Token**). That signs out every device, the iPhone included; pair each one again.

**Remote machines can't do everything.** Starting a Claude session on a task (`todos claude`) only works on the Mac itself. With a paired profile the command refuses and says so.

### Profiles

| Profile | What it is |
|---|---|
| `local` | Built in: the app on this Mac, through its socket. Used whenever the socket is there. |
| a name you choose | A Mac you paired with (`--name`, default: the first part of the address). |

A command uses, in order: `--profile NAME` or `TODOS_PROFILE`; the `local` profile if its socket exists; the default profile (the first one you paired, or `todos profiles use NAME`); and on a Mac with nothing else, `local`, starting the app.

```bash
todos profiles
```

Profiles are saved in `$XDG_CONFIG_HOME/todos/config.json`, which is `~/.config/todos/config.json` on macOS as well as Linux. (Not `~/Library/Application Support/todos`: on a Mac's usual case-insensitive disk that is the app's own data folder.)

## When the app isn't running

**On the Mac**, the command runs `open -g -a Todos --args --background`, which starts the server, the menu bar item, reminders and notifications with no window and without coming to the front. It then asks the app's health check every 100 ms for up to 15 seconds (`TODOS_START_TIMEOUT` changes that, in seconds).

**From another machine**, the command can start the app over SSH. Give the profile an SSH host from your own SSH setup:

```bash
todos profiles ssh your-mac my-mac
```

When the Mac answers but Todos doesn't, the command runs `ssh -o BatchMode=yes -o ConnectTimeout=10 my-mac open -g -a Todos --args --background` and waits up to 20 seconds for the app to answer. Two things have to be true:

- **You are logged in to the Mac's desktop.** macOS only lets `open` start an app inside a logged-in session. A Mac at the login window can't do it.
- **SSH connects without asking for anything.** Use keys, an agent or Tailscale SSH. `BatchMode` makes `ssh` fail rather than prompt, and no password is ever stored.

Without an SSH host, the command says the app isn't running and how to add one.

**If the Mac is asleep or offline**, the command says so. It can't wake it. To keep the Mac reachable:

- System Settings → Energy: turn on **Prevent automatic sleeping on power adapter when the display is off** (a sleeping display is fine).
- **Todos → Launch at Login**, and let Tailscale start at login too.
- Stay logged in. A Mac that restarted for an update and sits at the login window runs nothing.

### What the errors mean

| Message | What is wrong |
|---|---|
| `Todos did not start within 15s` | The app was asked to start and its socket never appeared. |
| `Todos is running, but its socket … is not there` | The app is up but has no socket. See **Todos → Why the todos Command Can't Connect…**; if there is no such menu item, that copy of the app predates the command. |
| `can't reach …: the Mac is asleep, offline or off the tailnet` | No answer at all from the Mac. |
| `can't find …: Tailscale isn't running on this machine` | The Mac's tailnet name doesn't resolve here. |
| `… is on, but Todos isn't running there` | The Mac answered; the app is not running. Add an SSH host, or open Todos. |
| `Remote Access is turned off in Todos` | The app is running but not serving other devices. |
| `the access token was rejected` | The token was rotated on the Mac. Run `todos pair` again. |
| `this todos command is too old` / `the Todos app is too old` | Update the one it names. |

`todos status` shows the profile in use and the versions on both sides, or the error above that applies.

## Syncing this machine with the Mac

A Linux machine can keep its own copy of the list in `todosd`, and sync it with the Mac, rather than reach the Mac for each command. Everything about tasks then works offline, `ls` and the board included: tasks made here are numbered `~1`, `~2`, … until the Mac numbers them, and can be named either way. Habits, wishes and pre-habits are kept here too, with the same streaks, rounds and checklists the Mac works out, since `todosd` uses the same rules; one made here is `~3` too until the Mac numbers it. See [docs/SYNC.md](../docs/SYNC.md).

On a second Mac that syncs with the main one (Todos → Sync with Another Mac…), the same commands work against that Mac's own `todosd`: `todos sync`, `sync status`, `sync repair`, `sync off`, `copies`, `deleted` and `restore`. Set it up from the app's menu rather than `todos sync setup`, so the app can offer to copy that Mac's own tasks.

Install it from the binaries `./build.sh all` makes:

```bash
scp cli/dist/todosd-linux-amd64 my-box:.local/bin/todosd
scp cli/cmd/todosd/todosd.service my-box:.config/systemd/user/todosd.service
# then, on that machine:
systemctl --user daemon-reload
systemctl --user enable --now todosd
todos sync setup https://my-mac.my-tailnet.ts.net
```

`todos sync setup` asks for the token without showing it (`--token-stdin` reads it from a pipe): **Remote Access → Add a Device…** on the Mac makes one for this machine, or the access token can be traded for one. It is kept in `~/.todos/data/sync/token`, which only you can read. Changes waiting in the queue of a profile for the same Mac are then made here, and go to the Mac from here.

With todosd installed, the commands use it by default, even when a profile for the Mac is saved, and start it (`systemctl --user start todosd`) if it isn't running.

| Command | What it does |
|---|---|
| `todos sync` | Sync now, and print the status line: `⇅ synced 3m ago`, `⇅ Mac unreachable · 2 to send`, `⇅ stopped: …`. It also syncs by itself every five minutes and a second after each change, backing off up to 30 minutes while the Mac can't be reached; meanwhile it asks the Mac's `/health` every 30 seconds and syncs as soon as it answers. todosd logs one line when the Mac stops answering, with why, and one when it syncs again (`journalctl --user -u todosd`). |
| `todos sync status` | The status line, with this device's id, the Mac's address, what is waiting, and the last error (when, and why: `The Mac can't be reached: dial tcp …: connection refused`), kept after sync works again. `todos status` and the board show the line too. |
| `todos sync repair [--yes]` | When sync has stopped (this machine restored from a backup or copied, a log that differs, a clock that ran ahead): what repair would do, and with `--yes` (or on a terminal, once you say so) does it, after a backup in `~/.todos/data/backups/`. |
| `todos sync off` | Stop syncing and forget the token. The list here stays. |
| `todos copies [task [show n \| keep n \| keep current \| drop n]]` | Conflict copies: the value a later edit replaced, when two devices changed a title or notes without knowing of each other. |
| `todos deleted`, `todos restore <task>` | Deleted tasks, newest first, and bringing one back with anything done to it elsewhere after. These two and `copies` work on a profile for the Mac too. |

While the Mac can't be reached, todosd shows task reminders itself with `notify-send`, two minutes after they come due, and marks them so the Mac doesn't show them again. A reminder whose notification fails isn't marked: it is tried again after a minute, then less often, up to every hour, and todosd logs the failure once. If they don't appear, run `systemctl --user import-environment DBUS_SESSION_BUS_ADDRESS DISPLAY WAYLAND_DISPLAY` once at login.

`todosd --foreground --data <dir> --socket <path>` runs it in a terminal, on Linux or a Mac, with the list in `<dir>`.

## Working offline

On a paired profile, when the Mac can't be reached (asleep, offline, off the tailnet, or Todos not running there), changes that only add something are saved on this machine and sent when it can be:

| Command | Saved |
|---|---|
| `todos add "<line>"`, `todos add -` | The line, read as of when you typed it: "tomorrow" is the day after you typed it, not the day after it arrives. Not with [field flags](#fields-as-flags) such as `--key`: that fails (exit 5). |
| `todos done <number>` | With its `-m` comment. |
| `todos comment <number> <text>` | |
| `todos sub add <number> <title>…` | |

The task has to be given by its number, because its title can't be looked up without the Mac. Everything else needs the Mac and fails as before (exit 5): listing, `edit`, `start`, `block`, `reopen`, `rm`, the habit, wish and pre-habit commands, the board. Those would change a task as it is now, which only the Mac knows.

```bash
todos add "Call the bank tomorrow"
```

On a terminal that prints `◷ Saved for later  add “Call the bank tomorrow”`. In a script, standard output is empty (there is no task yet, so no id), standard error says what was saved, and the exit code is 0.

**When they are sent.** First thing in the next command that reaches the Mac, before it does its own work, so what it lists or changes comes after them; on a terminal it says what it sent. If they can't all go (the app says it is getting too many, say), the command says why and goes on with its own work, and the rest follow in the background.

Meanwhile a sender left running in the background tries again after 2 seconds, then at doubling intervals up to a minute, until a day after the newest change was saved. So they go as soon as the Mac is back, even if you run nothing. Only one runs per profile, and it stops once everything has gone. It never starts Todos over SSH; the next command you run does that, as usual.

Each change keeps the idempotency key it was made with, so one that reached the app before the connection dropped is not made twice. A change whose connection dropped partway is saved the same way. If this machine's clock is more than five minutes ahead of the Mac's, the app won't take a time it hasn't reached yet; a line typed so recently is then read as of when it arrives.

**Turned down.** If the app refuses a change (the task was deleted in the meantime, or a line has nothing but markers in it), the change is marked, stays in the queue, and the rest go on. The command that sent it says so on standard error, and on a terminal every command after that reminds you, until you remove it with `todos queue rm`. `todos queue` shows why. (With `--json`, nothing is said: look at `todos queue --json`, or `queue` in `todos status --json`.)

| Command | What it does |
|---|---|
| `todos queue` | What is waiting, oldest first, and what was turned down. Needs no connection. |
| `todos queue send` | Send now. `--wait` keeps trying until the Mac answers (for a day at most). |
| `todos queue rm <n>…` | Remove changes without sending them. `--all` removes every one. If the queue is being sent at that moment, it waits for that to finish. |

`TODOS_QUEUE=manual` saves changes but leaves no sender in the background: they go with the next command, or `todos queue send`. `TODOS_QUEUE=off` saves nothing, and a command that can't reach the Mac fails (exit 5) as it would without the queue.

The queue is kept in `~/.config/todos/queue/<profile>/`, one file per change, readable only by you. A file there that isn't a change is renamed `*.unreadable` and left alone, and `todos queue` mentions it. Changes are only sent to the address they were saved for: if the profile has since been paired with another Mac, they are turned down rather than sent there.

On the Mac itself there is nothing to wait for: the command starts the app when it isn't running.

## The board

Run `todos` with no arguments on a terminal:

```bash
todos
```

It shows the four columns (To do, In progress, Blocked, Done) with a card for each task: title, priority, due date, what holds it up (blocked by other tasks, waiting, or starting later), project, tags, who has it and checklist progress. The tiles along the top are the dashboard's, and each is a filter; Due today and Overdue count only what is ready, and the last, Today, is what is ready and overdue or due today together, the number on the Mac's Dock badge. Changes made anywhere else (the app, the iPhone, a Claude session, another terminal) appear by themselves.

Below 80 columns the board becomes a single list grouped by status. From 110 columns, an open task is shown beside the board; on anything narrower it takes the whole screen.

| Key | What it does |
|---|---|
| `↑` `↓` or `k` `j` | Move between cards |
| `←` `→` or `h` `l` | Move between columns |
| `g g` `G` | First and last card (`g` alone waits for the second `g`) |
| `tab` `shift+tab`, or `1`–`6` | Choose a tile: Open, Due today, Overdue, With Claude, Done this week, Today |
| `o` | Sort each column: by due date, priority, newest first, title, then back to the usual order. The bottom line says which |
| `/` | Search titles, notes, projects, tags and subtasks. `enter` keeps the filter, `esc` clears it |
| `enter` | Open the task: notes, subtasks, comments, history, repeat and reminder |
| `esc` | Back; clear the search or the filter |
| `r` | Read the list again |
| `?` | All the keys of the screen you are on. `F1` does the same from anywhere, in a text box too, where `?` is a letter. The bottom line names the most used keys, then `? help` (`F1 help` while typing) |
| `q` | Quit, from any screen (the open task and the habits panel included; `esc` goes back). While typing, `q` is a letter |

Changing things, on the selected card or in an open task:

| Key | What it does |
|---|---|
| `a` | Add a task from one line, in the same syntax as `todos add`. As you type, the bottom line shows how the app reads it |
| `H` `L` (or `shift+←` `shift+→`) | Move the card one column left or right |
| `s` `b` `x` | Start it, block it, finish it |
| `u` | Undo the last `x`, `s`, `b`, `H` or `L` made from the board: the task goes back to the column it was in. The bottom line offers it after each (`Done #12 · u undo`). Undoing the finish of a repeating task also deletes the next occurrence it made (to Recently deleted) and makes the task repeat again; if either has changed since, nothing is undone |
| `e` | Edit its fields in a form: title, due, priority, project, tags, who has it, repeat, reminder |
| `c` | Add a comment |
| `+` | Add a subtask |
| `space`, `1`–`9` | In an open task: check off the next subtask, or check and uncheck the one with that number |
| `d` | Delete it, after asking (`y` deletes; anything else doesn't) |
| `n` | Edit its notes in your editor (`$VISUAL`, then `$EDITOR`, then `vi`). The board steps aside and comes back when you close it |
| `C` | Start a Claude session on it, in this terminal (on the Mac only). The board comes back when Claude exits |

**If a task changes while you are editing it**, the form says so. `ctrl+r` drops your edit and loads the new version; or you can carry on and save. If what you changed is something they didn't touch, both changes are kept. If you both changed the same field, nothing is saved: the two versions are shown side by side and you choose: yours over theirs (`o`), theirs (`t`), or back to the form with your text on top of their version (`e`). The same goes for moving a card someone has just moved. A task that changed after you were asked "delete?" is not deleted.

The line at the bottom says how things stand: `● live` while changes are arriving as they happen (`○ reconnecting` when the connection has dropped and is being reopened), the profile, how long ago the list was read, and anything that went wrong.

### Habits on the board

If you have [habits](../README.md#habits), the bottom line also says how many check-ins are left today, and `t` opens the habits panel: what is still to do (soonest first), what is done, and what asks nothing today, each with how today stands, its streak, and its times of day. It follows check-ins made anywhere else as they happen.

| Key | What it does |
|---|---|
| `↑` `↓` or `k` `j`, `g g` `G` | Move between habits |
| `x` (or `enter`, `space`) | Check in whichever time of day is still to do. The app picks, by the hour, and the bottom line says which it took |
| `1`–`9` | That time of day: checks it in, or takes it back if it is done |
| `u` | Take back all of today's check-ins for the habit |
| `p` | Log the previous day: yesterday's next missing time of day, which is possible until today ends. When a streak hangs on it, the panel says so under the habit. (`y` does nothing here: it is "yes" in the board's questions) |
| `s` | A rest day (a rest week, for a habit counted in weeks); `s` again takes it back |
| `esc` or `t` | Back to the board (`q` quits) |

With a Todos app from before habits, none of this shows and the board is as it was.

[Pre-habits](#wishes-and-pre-habits) are in the same panel, under the habits, marked as trials: each with its round, its day and its rate so far, and how today stands. The bottom line counts those still to log today. Wishes never show on the board.

| Key, on a pre-habit | What it does |
|---|---|
| `x` (or `enter`, `space`) | Done today |
| `m` | Missed today |
| `u` | Take back what was logged today |
| `p` | Log the previous day (yesterday) as done, which is possible until today ends |

Where, when and how it went (`--place`, `--if`, `--tag`) are for `todos prehabit done`. With a Todos app older than revision 9 the panel is habits only, as before.

Colors follow the app's, in a light and a dark form chosen by asking the terminal for its background. `TODOS_THEME=light` or `dark` decides instead. The selected card is marked with a bar as well as by color, so it shows in any terminal. The mouse is left alone so the terminal's own text selection keeps working; `todos --mouse` lets the board take clicks and the wheel.

It works the same over SSH: it only needs a terminal.

## Commands

A task is named by its number (`12` or `#12`) or by words from its title (`todos done passport`). If the words match several open tasks, you are asked which on a terminal; in a script the command fails and lists them.

| Command | What it does |
|---|---|
| `todos` | The interactive board on a terminal; `todos ls` when piped. |
| `todos add "<line>"` | Add a task from one line (see below). No line: a short form. `-`: one task per line of standard input. `--title --key --tags --link --notes --priority` give fields as flags; see [Fields as flags](#fields-as-flags). |
| `todos ls` | List open tasks. `--status`, `--all`, `--tag`, `--tag-mode`, `--project`, `--priority`, `--assignee`, `--due`, `--start`, `--ready`, `--blocked-by-deps`, `--waiting`, `--has-start`, `--search`, `--key`, `--sort`, `--limit`; see [Listing and sorting](#listing-and-sorting). |
| `todos due` | What the Mac's menu bar shows: overdue, today, the next 7 days, no date. |
| `todos today` | What needs doing today: what is ready and overdue, then ready and due today, each most important first; then what is waiting. The app's Today view. |
| `todos show <task>` | Everything about one task, including whether it is ready, what it depends on, what depends on it, and its links. Notes are rendered on a terminal. |
| `todos done <task>…` | Mark done. `-m "comment"`. A repeating task gets its next occurrence. Says which tasks are ready now. |
| `todos start <task>…` | Move to In progress. |
| `todos block <task>…` | Move to Blocked. `-m "what it is waiting on"`. |
| `todos reopen <task>…` | Move back to To do. |
| `todos edit <task>` | `--title --notes --due --priority --project --tags --assignee --repeat --remind --status --start --estimate --waiting-on --depends-on --link --key`. `--notes -` reads standard input; `--editor` opens the notes in your editor; an empty value clears a field. See [Dependencies, start dates and waiting](#dependencies-start-dates-and-waiting). |
| `todos rm <task>` | Delete, after asking. `--yes` doesn't ask. |
| `todos sub add <task> <title>…` | Add subtasks. Also `sub done`, `sub undo`, `sub rm <task> <subtask>…`, where a subtask is its number or words from its title. |
| `todos dep add <task> <task>…` | Make the first task depend on the others. `todos dep rm` takes them away. |
| `todos comment <task> <text>` | Add a comment. `-` reads standard input. |
| `todos watch` | Print changes to tasks as they happen, whoever makes them. Ctrl-C stops it. |
| `todos habit` | List habits in the order of the day, with how today stands and each streak. The same as `todos habit ls`; `--all` includes archived ones. |
| `todos habit done <habit>…` | Check in. `--slot morning` says which time of day; without it the app takes whichever is still to do. `--yesterday` logs yesterday, which is possible until today ends. |
| `todos habit undo <habit>…` | Take back today's check-ins (`--slot` for one time of day, `--yesterday` for yesterday's). |
| `todos habit skip <habit>…` | A rest day: it neither breaks the streak nor adds to it. `-m "why"`, `--yesterday`, and `--undo` to take it back. |
| `todos wish "<text>"` | Say a wish; the app answers in a sentence. `--as <wish>` counts it towards one the matching would miss; `-n` says what saying it would do. `todos wish` alone lists the wishes (`--faded` adds faded ones). See [Wishes and pre-habits](#wishes-and-pre-habits). |
| `todos prehabit` | List pre-habits: round, rate, and how today stands. The same as `todos prehabit ls`; `--all` adds the habits they became, the dropped ones and the wishes. |
| `todos prehabit done <pre-habit>…` | Done today. `--place`, `--if "slept well"`, `--if-not`, `--tag`, `-m`, `--at 08:45`, `--yesterday`. `todos prehabit missed` is the same for a miss; `todos prehabit undo` takes it back. |
| `todos prehabit show <pre-habit>` | The panel in text: plan, the round day by day, the checklist, what made a difference, where and when, the suggestion, earlier rounds. |
| `todos prehabit start <wish>` | Make a wish a pre-habit now, with the plan flags (below). |
| `todos prehabit revise <pre-habit>` | Close the round and start the next with a new plan: the plan flags, or `--suggested`. `-m "why"`. |
| `todos prehabit graduate <pre-habit>` | Make it a habit. `--name`, `--icon`, `--color`; `--force` when the bar isn't met; `--yes` doesn't ask. |
| `todos prehabit drop <aspiration>`, `rm` | Put a wish or pre-habit away (`-m "why"`), or delete it with its history (asks; `--yes`). |
| `todos prehabit tuning` | The settings, what feedback proposes, and the questions. Also `tuning set`, `reset`, `undo`, `accept`, `decline` and `ask`. |
| `todos prehabit feedback` | Answer the app's question, if one is waiting. |
| `todos claude <task>` | Start a Claude session on the task in this terminal. On the Mac only; see below. |
| `todos pair`, `todos profiles`, `todos status` | Connecting; see above. |
| `todos queue` | Changes saved while the Mac couldn't be reached. Also `queue send` and `queue rm`; see [Working offline](#working-offline). |
| `todos version`, `todos completion <shell>` | |

Every command takes `--profile NAME`, `--json`, `--no-color` and `--no-input`. `todos <command> --help` has the details and examples.

### Listing and sorting

`todos ls` lists open tasks in the app's usual order: in progress, blocked, to do, then done; within those by priority, then due date. Filters narrow it. Several values in one, separated by commas, mean any of them, and different filters must all match.

| Flag | What it takes |
|---|---|
| `--status` | `open` (the default), `all`, or any of `todo`, `in_progress`, `blocked`, `done`. `--all` is `--status all` |
| `--priority`, `--assignee` | any of `high`, `medium`, `low`; `me`, `claude` |
| `--project` | project names, ignoring case. `""` is tasks with no project, and `--project work,` is "work, or none" |
| `--tag`, `--tag-mode all` | tags: tasks with any of them, or with `--tag-mode all` every one |
| `--due` | `overdue`, `today`, `tomorrow`, `week` (today through 7 days out), `none`, `any`, `before:DATE` or `after:DATE` (leaving that day out), or a date (due on or before it) |
| `--start` | the start date, in `--due`'s forms but `overdue` |
| `--ready`, `--blocked-by-deps`, `--waiting`, `--has-start` | ready to work on; depends on a task that isn't done; waiting on someone or something; has a start date. Each takes `=false` for the opposite |
| `--search`, `-s` | words that must all appear in the title, notes, project, tags, subtasks or what the task is waiting on |
| `--key` | the task with this key, exactly (see [Fields as flags](#fields-as-flags)). One key, not split at commas: a key may hold them |
| `--sort` | keys separated by commas, each reversed by a leading `-`: `default`, `status`, `priority` (high first), `due`, `start`, `waiting` (longest first), `created`, `updated`, `completed`, `title`, `project`, `id`. A task with nothing to sort by (no due date, say) comes last either way |

```bash
todos ls --sort due,-priority
```

```bash
todos ls --project work,home --tag errand,bank --tag-mode all --due before:2026-11-01
```

A mistyped sort key is said at once, with the keys there are, before anything is asked of the Mac. To sort the same way every time, put `"sort": "due,-priority"` in `~/.config/todos/config.json`; `--sort` wins over it.

`todos today` is the app's Today view: open tasks that are ready and overdue, then the ones ready and due today, each most important first and then oldest first; then what is waiting, longest first, and a line naming what is due now but not ready.

Sorting, lists of projects and tags, `--tag-mode` and `--due tomorrow`, `before:` and `after:` need Todos 1.8 or later on the Mac (API revision 7). With an older one, a listing that asks for them says so (exit code 8) rather than leaving them out; everything else works as it did, and `todos today` works too, from what the Mac's menu bar shows. The same goes for what came with API revision 8, below.

### Dependencies, start dates and waiting

A task can depend on other tasks, start on a later day, have an estimate, wait on someone or something outside the list, and have links (see the [main README](../README.md#dependencies-start-dates-and-waiting)). It is *ready* when every task it depends on is done, its start date has come, it isn't waiting on anything, and it isn't marked Blocked. On a terminal, rows say `blocked by #3`, `waiting 4d` or `starts Fri`; for a pipe, rows are as they always were.

```bash
todos edit 12 --start mon --estimate 1h30m --waiting-on "Raguram's reply"
```

```bash
todos edit 12 --depends-on 9,10 --link https://example.com/spec --link ~/Documents/spec.pdf
```

```bash
todos dep add 12 "buy paint"
```

```bash
todos ls --ready --due week
```

An estimate is `15m`, `1h`, `1h30m` or `0.5d` (a day is 8 hours), checked before anything is sent. `--link` replaces the links and can be given more than once; `--link ""` clears them, and an empty value clears each of the others. A dependency that would make a loop is refused with the app's message, which names the chain. These need Todos 1.9 or later on the Mac (API revision 8); with an older one, they are refused with exit code 8.

### Habits

A habit is named like a task: by its number, or by words from its name (`todos habit done floss`). An exact name wins over longer names that contain it, and if the words match several habits you are asked which on a terminal; in a script the command fails and lists them.

```bash
todos habit
```

```bash
todos habit done brush --slot evening
```

Checking in something that is already done changes nothing and is not an error, so a script can run `todos habit done` without looking first. The app's own limits come back as it words them, with exit code 2: a time of day the habit doesn't have, a day further back than yesterday, more rest days than it allows (2 in any 7 and 6 in any 30).

Streaks are worked out by the app and printed as they are: the numbers here are the ones the Mac window and the iPhone show. Habits are made and edited in the iPhone app; the command lists them, checks them in and rests them.

Habits need Todos 1.6.2 or later on the Mac (API revision 5). With an older one the habit commands say so (exit code 8) and everything else works as before.

### Wishes and pre-habits

A wish is something you'd like to do regularly and haven't made a habit of: "I'd like to type faster". It is written down and kept out of sight. Nothing shows it day to day, on the board or anywhere else. Said again on another day, it is counted. Once it has been said on enough different days (3 within 60, unless the settings say otherwise), it becomes a **pre-habit**: a trial of a fixed length, every day for 14 days by default. The [README](../README.md#aspirations) says why it works this way.

```bash
todos wish "I'd like to add a typing habit"
# A new wish: “Add a typing habit”. Said once; 2 more days and it becomes a pre-habit.
todos wish                       # the wishes: how often and on which days each was said
todos prehabit start typing      # don't wait: make it a pre-habit now
```

The app matches what you say against what is already there ("typing faster" counts towards "type faster", "type up notes" doesn't), and the sentence it answers with says which. `--as 3` puts it with wish #3 when the matching wouldn't.

Each day of a round is logged as done or missed, with where, when and what else was going on. The app then works out the rate under each condition ("When “slept well”: 9 of 11. Otherwise: 2 of 6.") and how consistent the place and time were:

```bash
todos prehabit done typing --place stanford --if "slept well" --tag coffee
todos prehabit missed typing --tag tired
todos prehabit done typing --yesterday --at 21:30
todos prehabit show typing
```

`todos prehabit show` prints what the panel on the Mac shows, in text: the round as a row of days (`●` done, `✕` missed, `?` asked for and not logged, `○` today, `·` to come), the graduation checklist, the rates with and without each condition, tag, place and weekday, and the day in half hours from midnight, with the successes as dots and the time windows the app found shaded.

A pre-habit is named like a habit: by its number, or by words from its title or from any way it was said. When no title has the words, the app's own matching is asked, so `typing` finds "Type faster".

When a round ends, either it met its bar, and `todos prehabit graduate` makes it a habit (with times of day taken from when it worked; on a terminal it shows the habit and asks first), or it didn't, and you revise it or drop it:

```bash
todos prehabit revise typing --suggested            # the app's suggestion, never applied by itself
todos prehabit revise typing --time 08:30 --minimum "2 minutes" -m "mornings work"
todos prehabit graduate typing --name "Typing practice"
todos prehabit drop typing -m "not now"
```

The plan flags, for `start` and `revise`, change only what they name: `--daily`, `--days mon,wed,fri` or `--per-week 4`; `--length 14` (days) or `--weeks 3`; `--time 07:30`, `--place`, `--cue "after coffee"`, `--minimum "2 minutes"` (`""` clears any of these); `--track "slept well"` (again for more; replaces the list); and the bar: `--rate 80%`, `--min-days 10`, `--anchor none|place|time|either|both|cue`.

A share, for `--rate` and for share settings such as `bar.minRate`, is a fraction or a percent. A number from 0 to 1 is a fraction: `0.8` is 80%, and `1` is 100%. A number above 1, or one ending in `%`, is a percent: `80` and `80%` are both 80%, and `80.5` is 80.5%. A bare number between 1 and 2 with a decimal part, like `1.5`, is refused, since it could be either; write `1.5%` if that is what you mean. Nothing over 100% is taken.

Graduating before the bar is met is refused with what isn't met (exit 2, code `bar_not_met`); `--force` graduates anyway, and on a terminal you are asked instead.

**Tuning.** Every rule above is a setting with a default, bounds and a history of changes. `todos prehabit tuning` lists them, with any change the feedback loop proposes and its evidence; `--all` also says what each controls and lists every change.

```bash
todos prehabit tuning set round.length 21 -m "two weeks is too short for me"
todos prehabit tuning set bar.minRate 75%
todos prehabit tuning accept round.length:up       # or decline: not proposed again for two weeks
todos prehabit tuning undo 4                       # by its number in the history
todos prehabit tuning reset round.length           # or every setting, with --yes
todos prehabit tuning ask half off                 # stop asking one kind of question
```

A change applies to rounds and promotions from then on, never to a round already running.

**Questions.** Now and then the app asks a one-line question: whether a wish was the right one to start testing, whether a round was the right length, whether a day left empty was done or just not logged. The command never asks one unprompted. `todos prehabit` mentions, quietly, that one is waiting, and `todos prehabit feedback` asks it on a terminal, with "Not now" and "Stop asking this" beside the answers. In a script it lists them, and `todos prehabit feedback <id> <answer>` answers by the answer's id, its number or the start of its words (`notnow` and `stop` too).

Wishes and pre-habits need Todos 1.10 or later on the Mac (API revision 9). With an older one these commands say so (exit code 8), and everything else works as before.

### One-line entry

`todos add` sends the line to the app, which reads it exactly as its quick-capture box does:

```bash
todos add "Renew passport fri !high #personal @errand"
```

| In the line | Means |
|---|---|
| `today`, `tomorrow`, `fri`, `next week`, `in 3 days`, `oct 20`, `2026-10-20` | Due date |
| `3pm`, `9:30am`, `15:00` | A reminder at that time |
| `every day`, `every week`, `every friday`, `every month` | Repeats |
| `!high` `!med` `!low` | Priority |
| `#name` | Project |
| `@name` | Tag (`@claude` and `@me` set who has it) |

Dates, reminder times and repeats given to `todos edit` are read by the app too, so `--due fri` and `--remind "tomorrow 9am"` work. "Today" is today on the Mac.

### Fields as flags

`todos add` also takes fields as flags: `--title`, `--key`, `--tags a,b`, `--link` (more than once for more), `--notes` (`-` reads standard input) and `--priority high|medium|low`. `--title` is the title exactly as given, read for nothing, so `#2` and `fri` stay in it; it takes the place of the line. With a line, the app reads the line as above and the flags win over what it says. Either way the task is made in one go, and `--json` prints what it always has.

```bash
todos add --title "Reply to #2 by fri" --tags mail --priority high
```

```bash
todos add "Reply to Raguram fri" --key mail-1799123456789012345 --link https://example.com/thread
```

A *key* is a name another program gives a task so that it can find it again: a mail watcher that makes a follow-up names it after the message, and the next time looks for it rather than making another. It is one line of at most 200 characters.

```bash
todos ls --all --key mail-1799123456789012345
```

```bash
todos edit 12 --key ""
```

No two tasks share a key, done or not: adding a task with a key another has, or editing one to have it, is refused with the app's message (exit code 2), which names that task. A repeating task's next occurrence doesn't take its key. `--key ""` clears it.

A task added with field flags is never saved for later: if the Mac can't be reached, the command fails (exit code 5). Keys need a Todos app that speaks API revision 11; with an older one, `--key` on `add`, `edit` and `ls` is refused with exit code 8, and the other flags work as before (`--link` needs revision 8).

### Starting Claude on a task

```bash
todos claude 12
```

This is the app's **Start with Claude**, in the terminal you are in. It asks the app what a session on the task is started with (the opening message, the options, and the folder it remembers for the task's project), hands the task to Claude with a note in its history ("Started with Claude from terminal in ~/code/site"), and then runs `claude` in place of itself.

The session starts in `--dir` if you give one, otherwise in the folder the app remembers for the task's project, otherwise in the folder you are in. `--dir .` starts it here whatever is remembered. The folder used is remembered for the project. `--dry-run` prints the command without running it or recording anything.

It uses the `claude` on your `PATH`, or the one the app found. `TODOS_CLAUDE_BIN` names a specific one.

**On the Mac only.** With a paired profile the command refuses (exit 9) before sending anything: starting programs on the Mac, and where its folders are, stay on the Mac. The app does not serve this over the network either.

### Shell completion

Completion covers commands, flags, flag values and open tasks (by number, with the title shown). It asks the app for the tasks and never starts it.

```bash
# zsh: once, then open a new terminal
todos completion zsh > "${fpath[1]}/_todos"
```

```bash
# bash (needs bash-completion): in ~/.bashrc
source <(todos completion bash)
```

```bash
# fish
todos completion fish > ~/.config/fish/completions/todos.fish
```

### Changing a task someone else is changing

Every task has a revision that goes up with each change, whoever makes it. `done`, `comment` and `sub` add to a task and can't overwrite anything. `start`, `block`, `reopen` and `edit` read the task and base their change on that revision. If someone changes the **same fields** in that instant, nothing is overwritten and the command exits 4. If they changed other fields, both changes stand.

- `--rev N` is stricter: the change is made only if the task is still at revision `N` (as `--json` shows it).
- `--force` overwrites whatever is there.

`rm` deletes the task as it was when you were asked. If it changed while you were deciding, it is not deleted.

Every change carries an idempotency key, so a change that is sent again after a dropped connection is not applied twice.

## Scripting

### Output

When standard output is not a terminal there are no colors, no spinners and no questions. A command that would have to ask fails instead, with a message saying which flag answers it. `NO_COLOR` and `--no-color` remove color on a terminal too. Results go to standard output, errors to standard error, one line.

**Plain output** is one task per line, tab-separated: id, status, priority, due (`-` if none), title.

```bash
todos ls --due overdue | cut -f1,5
```

Commands that change a task print that task's line, so the first field is its id:

```bash
id=$(todos add "Call the bank tomorrow" | cut -f1)
todos sub add "$id" "Find the account number"
```

`todos rm` prints the id it deleted. `todos watch` puts `created`, `updated` or `deleted` in front of the line. A change saved for later prints nothing on standard output, since there is no task yet.

**`todos queue`** is one line per change: its number, `waiting` or `refused`, when it was made (RFC 3339), the kind (`add`, `done`, `comment` or `subtasks`), the task (`-` if none), the text (`-` if none), and why it was refused (`-` if it wasn't).

**A habit** is one line too: id, where it stands today (`due`, `done`, `off`, `paused` or `archived`), today's count (`1/2`: times of day done out of those it has; for a habit counted in weeks, days this week out of its target), its streak (`12d`, or `3w` in weeks) and its name. `todos habit` prints them in the order of the day, and the commands that change a habit print that habit's line.

```bash
todos habit | awk -F'\t' '$2 == "due" { print $5 }'
```

**A wish or pre-habit** is a line of five fields: id, where it stands, how far along it is, a number, and its title. For a pre-habit: today (`due`, `done`, `missed`, `off` when the plan doesn't ask for today, `ended` when the round has run out), the round and its day (`r1 6/14`), and the rate so far (`70%`, or `-`). For a wish: `wish` (`waiting` when it is queued to start, `faded` when it hasn't been said in a while), the days it was said on out of those it takes (`2/3`), and the last of them. A graduated one is `habit` with the habit's number (`#4`); a dropped one is `dropped`. `todos prehabit tuning` prints a setting a line: key, value, default, how it is tuned (`feedback`, `learned` or `hand`) and the value proposed, or `-`. `todos prehabit feedback` prints a waiting question a line: its id and its text.

### JSON

`--json` works on every command. Tasks are passed through exactly as the app's API sends them, so the schema is the API's: `Task`, `TaskSummary` and `Counts` in [`docs/openapi.json`](../docs/openapi.json). Within API version 1 fields are only ever added.

| Command | Standard output |
|---|---|
| `ls` | `{"tasks": [TaskSummary], "total": n, "summary": Counts, "version": n}` |
| `due` | `{"overdue": [], "today": [], "upcoming": [], "undated": [], "later": [], "counts": {}, "date": "YYYY-MM-DD"}` |
| `today` | `{"overdue": [], "today": [], "counts": {"overdue": n, "today": n, "total": n}, "date": "YYYY-MM-DD"}` |
| `show` | `{"task": Task}` |
| `add` | `{"task": Task, "next": null, "parsed": {"title": "", "fields": {}}}` |
| `done` `start` `block` `reopen` `edit` `sub` `comment` | `{"task": Task, "next": Task or null}` (`next` is the new occurrence of a repeating task) |
| `rm` | `{"deleted": {"id": n, "title": ""}}` |
| `watch` | One object per line: `{"event": "created\|updated\|deleted", "version": n, "task": TaskSummary, "changed": ["status"]}` |
| `habit`, `habit ls` | `{"habits": [Habit], "zone": "America/Chicago", "version": n}` |
| `habit done` | `{"habit": Habit, "checkin": HabitCheckin or null}` (`null` when there was nothing left to check in) |
| `habit undo`, `habit skip --undo` | `{"habit": Habit}` |
| `habit skip` | `{"habit": Habit, "skip": HabitCheckin or null}` (`null` when there was nothing to rest) |
| `wish "<text>"` | `{"aspiration": Aspiration, "matched": bool, "created": bool, "revived": bool, "promoted": bool, "queued": bool, "days": n, "message": ""}` |
| `wish`, `prehabit`, `prehabit ls` | `{"aspirations": [Aspiration], "wishes": n, "faded": n, "zone": "", "version": n}` |
| `prehabit show` | `{"aspiration": Aspiration}`, with `rounds` worked out in full and `attempts` |
| `prehabit done`, `missed` | `{"aspiration": Aspiration, "attempt": Attempt}` |
| `prehabit undo` | `{"aspiration": Aspiration, "undone": [n]}`, one document however many are named: the aspiration as the last undo left it, and every attempt taken back |
| `prehabit start`, `revise`, `drop` | `{"aspiration": Aspiration}` |
| `prehabit graduate` | `{"aspiration": Aspiration, "habit": Habit}` |
| `prehabit tuning` | `AspirationTuning`: `{"settings": [], "proposals": [], "questions": {}, "history": [], …}`; its subcommands answer with the change and the settings as they now are |
| `prehabit feedback` | `{"due": [Question], …}`; an answer, the API's own |
| `add` `done` `comment` `sub add`, saved for later | `{"queued": QueuedChange}` |
| `queue`, `queue ls` | `{"profile": "", "changes": [QueuedChange], "setAside": 0}` (`setAside`: files in the queue's folder that weren't changes) |
| `queue send` | One object per line: `{"sent": QueuedChange, "task": Task, "next": Task or null}` for a change made, `{"refused": QueuedChange}` for one turned down |
| `status` | `{"profile": "", "transport": "socket\|https", "address": "", "appVersion": "", "apiVersion": {"version": 1, "revision": 4}, "cliVersion": "", "minClientVersions": {}, "queue": {"waiting": 0, "refused": 0}}` |
| `profiles` | `{"profiles": [{"name": "", "url": "", "ssh": "", "tokenStore": "", "default": false, "current": false}], "default": ""}` |

A `Task` has `id`, `title`, `notes`, `status` (`todo`, `in_progress`, `blocked`, `done`), `priority` (`high`, `medium`, `low`), `due` (`YYYY-MM-DD` or null), `project`, `tags`, `assignee` (`me`, `claude`), `subtasks` (`[{id, title, done}]`), `repeat`, `remindAt`, `remindedAt`, `rev`, `createdBy`, `createdAt`, `updatedAt`, `completedAt` and `activity` (`[{at, by, kind, text, via}]`). A `TaskSummary` is the same without `activity`, plus `comments` (a count).

A `QueuedChange` is this command's own, not the API's: `id` (its number in the queue), `kind` (`add`, `done`, `comment`, `subtasks`), `task`, `text`, `titles`, `made` (when the command was run), `url` (the Todos it is for), `key` (its idempotency key), and `refused` (`{status, code, message, at}`) once the app has turned it down.

An `Aspiration`, `Attempt`, `Question` and `AspirationTuning` are as in `docs/openapi.json`. A pre-habit's `round` carries the numbers the app worked out, among them `line` ("Round 2 · day 6 of 14 · 83%"), `rate`, `calendar` and `check` (the graduation checklist: `{met, metNow, requirements: [{id, met, text}]}`).

A `Habit` (also in `docs/openapi.json`) has `id`, `name`, `icon`, `color`, `dayStart`, `schedule`, `paused`, `archived`, `rev`, `today` and `yesterday` (for a habit with times of day: `{day, state, done, total, slots: [{id, done, at, by, via, source}]}`; for one counted in weeks: `{day, done}` plus `week: {start, state, count, target, days}`), `streak` (`{current, best, unit, atRisk, previous}`), `rates` and `skipsLeft`.

On a terminal the JSON is indented; in a pipe each value is one line. A command given several tasks (`todos done 3 4 --json`) prints one object per line.

With `--json`, an error is an object on standard error: `{"error": {"code": "conflict", "message": "…", "current": Task}}`. `current` is there for conflicts.

```bash
todos ls --json | jq -r '.tasks[] | select(.priority == "high") | "\(.id)\t\(.title)"'
```

```bash
todos watch --json | jq -r 'select(.event == "created") | .task.title'
```

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. |
| 1 | Something else went wrong. |
| 2 | Wrong usage: a bad flag or value, a name that matches several tasks, or a question with no terminal to ask it on. |
| 3 | No such task, subtask, habit, wish, pre-habit or setting. |
| 4 | Conflict: the task changed, and nothing was overwritten. |
| 5 | Can't reach Todos: the Mac is asleep or offline, Tailscale is down, Remote Access is off, or the app isn't running on the other Mac. (A change that can wait is saved instead, with exit 0: see [Working offline](#working-offline).) |
| 6 | The access token was rejected (or there is none). |
| 7 | Todos is not running and could not be started. |
| 8 | Version mismatch: the command or the app is too old for the other, or the app is too old for habits, or for wishes and pre-habits (everything else then still works). |
| 9 | Not possible with this profile: a Mac-only command on a remote profile, or no profile yet. |
| 10 | Rate limited or too many connections. Try again shortly. |
| 130 | Interrupted, or a question answered with no. |

```bash
if todos edit 12 --status done --rev "$rev"; then echo updated
elif [ $? -eq 4 ]; then echo "someone else changed it first"
fi
```

## Environment

| Variable | What it does |
|---|---|
| `TODOS_PROFILE` | The profile to use, like `--profile`. |
| `TODOS_TOKEN` | The access token, instead of the saved one. Never written anywhere. |
| `TODOS_TOKEN_STORE` | `keyring` or `file`: where `todos pair` keeps tokens. |
| `TODOS_SOCKET` | Where the app's socket is, if not the usual place. Must match the app's own `TODOS_SOCKET`. |
| `TODOS_START_TIMEOUT` | Seconds to wait for the app to start. |
| `TODOS_LAUNCH_CMD` | A shell command that starts the app, instead of `open`. For a copy run from source. |
| `TODOS_SSH` | The `ssh` program to use. |
| `TODOS_CLAUDE_BIN` | The `claude` program to use, as in the app. |
| `VISUAL`, `EDITOR` | The editor for notes. |
| `TODOS_CA_FILE` | Extra certificate authorities to trust (PEM), for a hub that isn't behind Tailscale's certificates. |
| `TODOS_THEME` | `light` or `dark`, instead of asking the terminal. |
| `TODOS_QUEUE` | `manual`: save changes made while the Mac can't be reached, with no sender in the background. `off`: save nothing, and fail. |
| `NO_COLOR` | No color. |
| `XDG_CONFIG_HOME` | Where the config folder is (default `~/.config`). |

## Developing

```bash
cd cli && go test ./...
```

The tests never touch the installed app, its port (7420), its socket or its data.

- **todosd** has tests of its own: the fold against the shared cases in `spec/conformance/` (`internal/fold`), the capture rules against `test/fixtures/capture-cases.json`, the status line against `test/fixtures/sync-status-lines.json` (`internal/hubsync`), the API on the socket (`internal/server`), and the commands against it (`internal/cli/sync_test.go`). `internal/syncint` runs it against the real Todos server as the hub, on port 7490, through a relay on 7491 that can refuse connections or lose answers: setup, tasks made offline and numbered, syncs broken off and repeated, edits both ways, conflict copies, deleted and restored tasks, reminders, and repair of a restored backup.

- **Unit tests** cover the connection layer over a socket and over HTTPS, profiles, token storage, starting the app and waiting for it, building the SSH command, output formats, exit codes, the board (golden files of what it draws at several sizes, and each change and conflict), and habits: the commands, their output for a terminal, a pipe and `--json`, the order and wording of the day, and the board's panel. Wishes and pre-habits likewise (`internal/cli/aspirations_test.go`, `internal/prehabit`, and the board's panel in `internal/tui/prehabits_test.go`), against the fake's stand-in rules. The offline queue is tested through a gate (`fakeserver.Gate`) that takes the Mac away and brings it back at the same address: saving, sending in order with the saved keys, a dropped connection not making a change twice, changes turned down, and the sender in the background.
- **Integration tests** (`internal/integration`) run the built binary, directly and inside a pseudo-terminal, against two servers, each reached through a Unix socket and over HTTPS: a fake one (`internal/fakeserver`), which can also misbehave on request, and the **real Todos server** from this repository (`src/server.js`), started on port 7442 with its own data file, token and socket in a temporary folder. A small relay stands in for `tailscale serve`. The real-server tests are skipped where Node or the app's sources aren't available. The habit commands and the board's habits panel run against both as well; the fake keeps no history and works no streaks out, so it is the real server that shows a check-in giving the streak it should. Wishes and pre-habits run against the real server only (`internal/integration/aspirations_test.go`), since their numbers are all the app's.
- **The real app.** One test starts Todos itself (Electron), in the background, through the command, with its own settings, data, socket and port. It is off unless asked for, because it puts an icon in the Dock for a few seconds:

```bash
TODOS_TEST_ELECTRON="$PWD/../node_modules/electron/dist/Electron.app" go test ./internal/integration -run TestTheRealApp -v
```

```bash
TODOS_TEST_APP="$PWD/../dist/mac-arm64/Todos.app" go test ./internal/integration -run TestTheRealApp -v
```

The first runs the app from this repository's sources. The second runs a packaged app (after `npm run dist`) and uses the `todos` inside it.

`go test -short ./...` leaves out one test that waits for a connection to time out. `go test ./internal/... -update` rewrites the golden files.

Dependencies are Charm's libraries (Bubble Tea, Bubbles, Lip Gloss, Glamour, Huh and Fang, all v2 at `charm.land/...`) and two others: [cobra](https://github.com/spf13/cobra), which Fang is built on and which provides the command tree and shell completions, and [go-keyring](https://github.com/zalando/go-keyring), for the macOS Keychain and the Linux Secret Service without cgo.

## Not included

- **Wishes and attempts while the Mac can't be reached.** They fail with exit 5, as the habit commands do; only the task changes listed under [Working offline](#working-offline) are saved for later. An attempt is only ever added, so it could be queued like a habit check-in, and the iPhone app does that.
- **Shaping the habit when graduating.** `todos prehabit graduate` takes the habit the app suggests, with `--name`, `--icon` and `--color` over it. Its times of day and reminders are changed afterwards on the iPhone or the Mac, where habits are edited.
- **A Homebrew tap.** It would take a public tap repository with a formula, and tagged releases with an archive and checksum per platform for the formula to point at (GoReleaser can produce both). On the Mac the command should still come from the app, so the two always match; a tap would mostly serve Linux machines.
- **Serving the board over SSH (Wish).** With Tailscale SSH and a binary on each machine there is little it would add, and a listener on the Mac that runs the board against the local socket would put the Mac-only operations on the network.
- **Windows.**
