# Todos for iPhone

A native iPhone app for the list kept by the Todos app on your Mac. The iPhone keeps a copy of the list of its own: a log of every change made on it, and the logs it has taken in from the Mac, folded into the list (docs/SYNC.md). Every change is made on the iPhone at once, and syncs with the Mac over your Tailscale tailnet whenever the Mac can be reached. The screens, the widgets and Shortcuts read and change that copy through the same `/api/v1` calls they always made (`docs/openapi.json`), answered on the iPhone itself.

It does pairing, the task list and detail, editing, quick capture, habits with streaks, and live updates, and it keeps working without a connection: the list is kept on the iPhone, and changes made offline are sent when the Mac can be reached again. It also has reminders as notifications on the iPhone, three widgets (one with buttons that check in habits, one with the year's habits as a dot a day), Shortcuts actions (for Siri and the Action button too) and a share sheet extension.

```
Todos.xcodeproj   the Xcode project (app and its tests)
Todos/            the app: SwiftUI views and AppModel, the state they share
TodosWidget/      the home screen and lock screen widgets
TodosShare/       the share sheet extension
TodosTests/       tests that run inside the app: Keychain storage, pairing, offline use
TodosKit/         a Swift package with everything that has no user interface:
                  TodosFold, the log and the fold (a line-for-line port of the Go
                  one in cli/internal/fold, held to the same conformance suite);
                  API v1 answered on the iPhone (LocalAPI), sync with the Mac
                  (HubSync), the iPhone's list (DeviceList); the API client, live
                  updates, pairing codes, Keychain storage, version checks,
                  connection diagnosis, Markdown, habits; and the queue of changes
                  the app kept before it kept a log, still read once to move it over
Config/           entitlements and Info.plist additions for the app and its two extensions
scripts/          install.sh, test.sh, simulator.sh, and the Todos server the tests run against
```

There are no third-party dependencies.

## What you need

- A Mac with **Xcode 16 or later** and Node.js (which the Mac app's own development already needs).
- A paid Apple Developer account, signed in under **Xcode → Settings → Accounts**. The project signs automatically with team `N3366NR59J`.
- An iPhone on **iOS 18 or later**, with the **Tailscale** app connected to the same tailnet and account as the Mac.
- **Todos 1.6 or later** on the Mac, with **Remote Access** on (Todos → Remote Access → Allow Access from My Other Devices). The app checks this when it connects and says so if the Mac's Todos is too old.

## One-time setup

1. Point the command-line tools at Xcode and accept its license:

   ```bash
   sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
   ```

   ```bash
   sudo xcodebuild -license
   ```

   ```bash
   xcodebuild -runFirstLaunch
   ```

2. On the iPhone, turn on **Settings → Privacy & Security → Developer Mode** and restart when asked.
3. Connect the iPhone to the Mac by cable, unlock it and tap **Trust**. After this first time, installs also work over Wi-Fi when both are on the same network.

## Build, sign and install

```bash
ios/scripts/install.sh
```

This builds the app with its widget and share extension, signs them, installs them on the connected iPhone and opens the app. Signing is automatic: the first run registers the iPhone, three identifiers (`com.abhishekpratapa.todos.ios`, and the same with `.widget` and `.share` on the end) and the app group (`group.com.abhishekpratapa.todos`) with your developer account, and creates development provisioning profiles; later runs reuse them.

A development build does not last for ever: it stops opening when its provisioning profile expires (a year after it was made), and possibly sooner if the Apple Development certificate it was signed with expires first. If the app stops opening, run the script again: it renews what has expired and puts a fresh build on the phone. Your list is on the Mac and the token is in the Keychain, so nothing is lost. To see the profile's date:

```bash
security cms -D -i ios/build/Build/Products/Release-iphoneos/Todos.app/embedded.mobileprovision | plutil -extract ExpirationDate raw -
```

With more than one iPhone connected, name the one you mean:

```bash
TODOS_DEVICE="My iPhone" ios/scripts/install.sh
```

What the script runs, if you would rather do it by hand (`<udid>` comes from `xcrun devicectl list devices`):

```bash
xcodebuild -project ios/Todos.xcodeproj -scheme Todos -configuration Release -destination "platform=iOS,id=<udid>" -derivedDataPath ios/build -allowProvisioningUpdates -allowProvisioningDeviceRegistration build
```

```bash
xcrun devicectl device install app --device <udid> ios/build/Build/Products/Release-iphoneos/Todos.app
```

```bash
xcrun devicectl device process launch --device <udid> com.abhishekpratapa.todos.ios
```

## Pair the iPhone with your Mac

1. On the Mac, choose **Todos → Remote Access → Pair iPhone…**. A window shows a QR code for one minute.
2. In Todos on the iPhone, tap **Scan Code** and point the camera at it.

Or enter the two values yourself: **Copy Address** and **Copy Access Token** in the same menu on the Mac. With Handoff on, what you copy on the Mac can be pasted on the iPhone.

**Add a Device…** in the same menu makes a token for one device of its own; **Show Code for iPhone** there shows it as a QR code (`todos-pair:?v=2&…`), which this app reads and an older one refuses as too new. An iPhone paired with the shared access token asks the Mac for a device token of its own the first time it syncs and keeps that instead (docs/SYNC.md, section 12); nothing is asked of you, and it stays paired.

The token is checked against the Mac before it is kept, and then stored in the iPhone's Keychain only: readable after the first unlock, never synced to iCloud, never restored onto another device. **Unpair This iPhone** in the app's settings removes it. To sign out every device at once, use **Rotate Access Token…** on the Mac.

## Using it

- **The list.** The Mac's four columns are sections. The control at the top picks which show: Open (in progress, blocked and to do together), To do, Doing, Blocked or Done. A row says when a task is blocked by other tasks (a lock), waiting on someone or something (an hourglass, with how many days), or starts later. Search looks through titles, notes, projects, tags, subtasks and what a task is waiting on, and every word has to appear.
- **Filter.** The filter button narrows to due today, overdue or with Claude, and to projects (or no project), priorities and tags, several of each at once: a task in any of them shows, and for tags you can ask for every one instead. What is filtered shows under the control at the top; tap one to remove it, or **Clear**.
- **Sort.** The sort button orders each section by due date, priority, created, updated, completed, title or project, either way, then by a second key. **Default** is the Mac's usual order. The filters and the sort are remembered on this iPhone; the search isn't.
- **Today.** The Today tab is what is ready and overdue, then ready and due today, each most important first and then oldest first, then what is **Waiting on** someone or something, longest first: the same list as the Mac's Today view and the widget, and its badge is the number on the Mac's Dock badge. What is due but not ready (it waits on other tasks, or is marked Blocked) is listed at the bottom, not counted.
- **Swipes.** Right to complete (or reopen). Left to move a task to another column or delete it; deleting asks first. Touch and hold for priority, due date and assignee.
- **A task.** Title, status, priority, assignee, due date, reminder, repeat, project, tags, Markdown notes with tappable links, subtasks with progress, comments and history. Each control saves as soon as you change it.
- **Dependencies, start dates and waiting.** A task's screen says why it isn't ready yet. **Starts**, **Estimate** (`45m`, `1h30m`, `0.5d`; a day is 8 hours) and **Waiting On** (with how long) are under the dates. **Depends On** lists the tasks it waits on, each opening when tapped; swipe one to remove it, or **Add a Task It Waits On** to pick from the open tasks (ones that would make a loop aren't offered). **Needed By** lists the tasks that wait on it. **Links** open in Safari; paths to files on the Mac can be copied. Completing a task says which tasks are ready now. These need Todos with API revision 8 on the Mac; with an older one they aren't offered. See the [main README](../README.md#dependencies-start-dates-and-waiting).
- **Quick capture.** The **+** button is on every screen. Type one line, read by the Mac exactly as its own capture box reads it (`Renew passport fri !high #personal`). What it understood shows as you type.
- **Live updates.** While the app is open, changes made on the Mac or by a Claude session appear by themselves. iOS closes the connection when the app goes to the background; the list refreshes when you come back.
- **Offline.** The list, with notes, comments and history, is the iPhone's own, so the app opens at once and works the same anywhere. A change is made on the iPhone straight away, with or without a connection, and syncs when the Mac can be reached. Quick capture is read on the iPhone, as the Mac reads it. A task made while the Mac can't be reached shows as `~4` until the Mac gives it its number (`#23`). The **Sync** screen (Settings, or the line at the bottom of the list) has the sync line (`⇅ synced 3m ago`), what stopped it if something did, **Repair…**, **Sync Now** and **Recently Deleted**.
- **Start with Claude** is only in the Mac app, so it isn't shown here. You can still assign a task to Claude.
- Your changes appear in a task's history on the Mac as "You · iPhone".

### Habits

The **Habits** tab is for routines you check in on: brushing your teeth morning and evening, the gym three times a week. What a habit is, and exactly how streaks, late logging, rest days and pauses work, is in the [main README](../README.md#habits); the Mac keeps the record and works the streaks out. Habits need Todos 1.6.2 or later on your Mac (API revision 5). With an older one the tab says so, and tasks work as before.

- **Today.** What is still to do comes first, soonest first, then what is done, then what expects nothing today. Each habit shows its streak (a flame and a number) and a round button for each time of day. **Tap a button to check in; tap it again to take it back.** The tab's badge counts what is left today.
- **Yesterday.** If yesterday was left unfinished and a streak hangs on it, it is offered at the top, where it can be logged until today ends.
- **A habit.** Tap its name for the streak and the best one, today and yesterday, a calendar of the last 18 weeks, completion over 7, 30 and 365 days, and **Skip Today**, **Pause**, **Archive** and **Delete**. The calendar is drawn from the Mac's record, so it needs the Mac to be reachable.
- **New habit.** The **+** button offers Twice a Day, Every Day and 3 Times a Week, and opens a form already filled in: name, emoji and color, when it repeats, each time of day with its reminder time, the hours it belongs in and an optional second reminder, and when the habit's day starts (3 AM unless you change it).
- **Offline.** Check-ins, taking one back, and rest days all work with no connection. They show at once, with the streak they will give, and are sent in order when the Mac can be reached; each says when and where it was really made, so one made on Monday and delivered on Thursday is Monday's. If days go by with no connection, the phone works out for itself how the days in between went, by the same rules as the Mac, and the Mac's answer replaces that the next time it is reached.
- **Without opening the app.** A habit can also be checked in from its reminder (**Done**), from the [Habits widget](#widgets), and from Shortcuts or Siri with [**Log Habit**](#shortcuts-siri-and-the-action-button). All three go through the same queue as a check-in made in the app.
- **What needs the Mac.** Making, editing, pausing, archiving and deleting a habit. If the Mac can't be reached you are told so, and nothing is queued: a habit the Mac hasn't accepted has nothing useful to show.
- **Travel.** A check-in counts for the date where you are. The app tells the Mac which time zone the phone is in whenever it differs, so "today" follows you.

### Wishes and pre-habits

A **wish** is something you'd like to do ("learn the cello"). Said on three days within two months, it becomes a **pre-habit**: a small trial in rounds (14 days unless you change it), with the smallest version first, a bar to clear, and the choice at the end of each round to revise it, graduate it into a habit, or drop it. The Mac keeps the record and the rules; the phone shows them and logs attempts. They need a Todos on your Mac that speaks API revision 9. With an older one the phone doesn't ask about them at all, and tasks and habits work as before.

- **Pre-habits** have their own section in the Habits tab, marked as trials (a flask, not a flame), each with **Done** and **Missed** for today. Tap a lit button to take it back. Yesterday, while it is still empty, is under "Still time for yesterday" until today ends. A pre-habit's screen has the plan, the round as numbers and as a row of days, Done and Missed with **Details** (place, the plan's conditions as yes or no, what got in the way, a note), what it still needs to graduate, what helps (how often it was done with and without each condition), how consistent the place and time have been, the rounds before, and **Revise**, **Graduate** and **Drop**. Graduating opens the habit form filled in with the habit the Mac suggests; while the bar isn't met it first asks whether to graduate anyway.
- **Wishes** are only on the **Aspirations** screen, reached from the quiet row at the foot of the Habits tab; there is no badge. It has the wishes with how often each was said, a box to say one, the pre-habits, those that graduated or were dropped (**Bring Back**), the questions waiting, and **Tuning**: every setting with its value, its default and what it controls, what the feedback proposes changing with the evidence (**Apply** or **Keep**), every change and why (swipe to undo), **Reset**, which questions are asked, and **Pause all questions**.
- **Questions** now and then ask whether a rule fits you. They are small cards on a pre-habit's screen and the Aspirations screen, never in the Habits list; swipe one away for "Not now". They are never shown in quick capture.
- **Saying a wish:** the **Wish** button in quick capture, or a line that starts with `~` or `wish:` as on the Mac (`\~` keeps it a task), or the **Add a Wish** Shortcuts action. If the app hasn't yet heard which API revision the Mac speaks, quick capture asks it before saying the wish. If the Mac's Todos is too old for wishes, nothing is saved, the line stays in the field, and the app says so; a wish is never quietly made a task. If the Mac can't be reached to ask, the wish waits in the queue as a wish.
- **Without a connection.** Attempts and wishes go through the same queue as check-ins: shown at once, sent when the Mac can be reached, never twice. An attempt is only ever added and the latest of a day counts, so they merge like check-ins. A wish said offline counts for the day it was said, and once it reaches the Mac what it made of it is shown ("said on 3 days, so it is a pre-habit now"). Several wishes sent together each get their own line, in the order they were said. Between syncs the phone works the round out itself from what the Mac last said, the same way the Mac does.
- **What needs the Mac.** Making a wish a pre-habit by hand, revising, graduating, dropping, deleting, editing, answering a question and tuning. Without the Mac you are told so and nothing is queued.
- **A newer Mac.** A Mac with a newer Todos may send a kind of schedule, an anchor, a stage or an outcome this app doesn't know. The list still loads. Such a schedule reads "A schedule this version of the app can't show", and its days are whatever the Mac says. Attempts can still be logged, but its plan can't be revised or promoted from the phone until the app is updated, because that would overwrite what the Mac sent. An aspiration at an unknown stage is listed under **Newer on your Mac**, with nothing to do there but look (or delete it).

**Places.** An attempt can say where it was done. With **location while using the app** allowed, the Details sheet asks for one fix of where the iPhone is; if you are within 200 m of a place you have named, that name is filled in, and if not, it offers to name the spot. **Named places and their coordinates are kept only on this iPhone** (in the app's own folder for this Mac, erased on unpairing); only the name goes to the Mac with the attempt. Location is asked for only when you tap **Use My Location to Name Places**, never in the background, and never stored as a trail. Without that permission the sheet offers the places used before (this pre-habit's last place, the plan's place, the ones named here). **Done** fills in the last place on its own, as the Mac does; Details can change it. Named places can be deleted in Settings.

### Reminders on the iPhone

Reminders are local notifications scheduled on the iPhone itself, from what the phone has, so they arrive even when your Mac is asleep or out of reach.

**For tasks,** turn on **Settings → Reminders on This iPhone** (the gear at the top left) and allow notifications when iOS asks. Tapping one opens its task.

- A reminder set on the Mac reaches the phone the next time the app updates: at once if the app is open, otherwise when iOS next gives it a background refresh (iOS decides when; opening the app always does it).
- To be reminded only once, turn off **Todos → Reminder Notifications on This Mac** on the Mac. Each device has its own switch, so you choose where reminders appear.

**For pre-habits,** turn on **Settings → Pre-habit Reminders on This iPhone**. It is off at first because the Mac reminds of a pre-habit's intended time itself (Tuning → Pre-habit reminders). A reminder comes at the plan's time on each day the round asks for, with a **Done** button that logs the attempt through the queue; tapping it opens the pre-habit. One already logged is taken away.

**For habits,** reminders are on unless you turn off **Settings → Habit Reminders on This iPhone**; the phone is where they are meant to come from. iOS asks for permission the first time there is a habit with a reminder time.

- **When.** At each time of day's reminder time, and again at its second reminder time if it still isn't done. For a habit counted in weeks, on its reminder days until the week is met. Times are local wherever you are: 7:30 is 7:30 at home and abroad.
- **Done** on the notification checks in without opening the app. It goes through the same queue as a check-in made in the app, so it is kept if the Mac can't be reached and sent later. **Snooze 15 min** brings the same reminder back in a quarter of an hour. Tapping the notification itself opens the habit.
- **Checking in early cancels the reminder** for that time of day, its second reminder, and anything about it already on screen or snoozed. That goes for a check-in made in the app, on the widget or from Shortcuts. A check-in made on the Mac or with the `todos` command cancels the phone's reminder only once the phone has heard of it: at once if the app is open, otherwise at its next background refresh.
- Yesterday's reminder still works the next day (it logs yesterday, late). One from further back says it is too late.

**How they fit in what iOS allows.** iOS keeps at most 64 waiting notifications for an app and silently forgets the rest, so reminders can't all be scheduled forever ahead. Instead the nearest are, and the schedule is laid out again every time the app runs: when you open it, when iOS wakes it to refresh, after every check-in, and after every Done or Snooze.

- One place is for a notice, and three are kept for snoozes. Task reminders have first call on 24 of the rest and habits use the others; either side may use what the other leaves. With no habits, tasks have the 60 they always had.
- Reminders are scheduled soonest first, so what is left out is always the furthest away. Two habits done twice a day reach about a week and a half ahead.
- **Never silently.** The first reminder that did not fit is replaced, at its time, by a notice saying that reminders stop there until Todos is opened. Settings shows the date habit reminders are scheduled through.
- If there are so many that today's and tomorrow's don't all fit, second reminders are left out before any first reminder is, and Settings says so.

### Widgets

There are three: **Due Today** for tasks, **Habits**, and **Habit Year**. Touch and hold the home screen, tap **Edit → Add Widget**, choose **Todos**, swipe to the one and the size you want and tap **Add Widget**. For the Lock Screen, touch and hold it, tap **Customize**, then the Lock Screen, then **Add Widgets**, and choose **Todos**.

**Due Today.** Tapping a task opens it.

| Size | Shows |
| --- | --- |
| Small, medium | The count, and the first three or four tasks that are overdue or due today. |
| Large | The same under **Overdue** and **Today** headings, then **Coming up** (due in the next seven days, with the day) and, where there is still room, **Also open** (everything else that is not done). It uses the room it has. With a short list each title is shown in full, on up to three lines, with a line under it for what the title doesn't say: in progress or blocked, with Claude, its project, how far its checklist has got. As the list grows the small print goes, and then the first tasks keep a second line for as long as there is room. A long list is one line a task, as many as the text size allows, with a count of the rest. |
| Lock screen | The count and the first two tasks. |

**Habits.** Each habit has a round button that checks it in without opening the app: its next time of day, or for a habit counted in weeks, today's visit. Tapping a habit's name opens it.

| Size | Shows |
| --- | --- |
| Small | The next habit to do, with its streak and its button, and how many more there are. |
| Medium, large | How many are left today, then three habits (medium) or seven (large): what is still to do, soonest first, then what is done. Each has how today stands, its streak and its button. |
| Lock screen | Rectangular: how many are left and the next two. Circular: a ring of today's progress around the number left. Inline, beside the date: how many are left. These have no button. |

- **What the button does.** The check-in is saved on the iPhone first, so the widget shows it at once and nothing is lost. Then the widget tries for a few seconds to send it to the Mac itself. If the Mac can't be reached in that time, the app sends it the next time it runs (when you open it, or when iOS wakes it to refresh). Either way it is recorded once, with the time of the tap.
- The reminder for that time of day, and its second reminder, are taken away as soon as the button is tapped.
- The button only checks in. To take a check-in back, or to log yesterday, open the app.
- A widget drawn before the habit's day turned over (3 AM unless you changed it) checks in the day it was showing, as long as that day can still be logged.

**Habit Year.** A dot for every day of the year, January 1 at the top left, twenty to a row on the large size. A day is lit when every habit that asked for something that day was done, fainter when some of it was, and dim when none of it was; the days before your habits began are fainter still. A rest day asks nothing, and a habit counted in weeks asks nothing of any one day: a gym visit lights a day only when nothing else was asked of it. Today is the orange dot, a ring until everything is done and filled once it is. The days to come are dim. The top line says how many days were done in full, out of the days so far that asked for something. Tapping it opens the Habits tab.

| Size | Shows |
| --- | --- |
| Medium, large | The year. |
| Lock screen | Circular: how many days in a row everything was done. Rectangular: the last eight weeks as columns of dots (Monday at the top), with the run of days and the count for the year. Inline: both, in a line. |

The run of days counts back from today, which counts once it is done; a day that asked nothing, or yesterday while it can still be logged, neither breaks it nor adds to it. It starts again on January 1. How each day went comes from the Mac: the app asks for the year so far once a day, or when there is a new habit, and keeps it on the iPhone, so the widget works without a connection. Today and yesterday come from the habits as they stand on the iPhone, so a check-in shows at once.

Large is the biggest size iOS offers on an iPhone: it takes four of a page's six rows of icons. iOS gives neither an app nor a Mac a way to put a widget on the home screen for you.

If an update adds a size and a widget that was already on the home screen won't take it (it flashes and goes back to the size it had), remove that widget and add it again, or restart the iPhone. iOS keeps the old list of sizes for a widget that is already placed until the home screen restarts. Seen on iOS 26 when the large size was added.

The widgets read what is kept on the iPhone, with your waiting changes applied, so they show what the app shows. Due Today and Habit Year do not contact the Mac at all; Habits does only to send a check-in made with its button. They update when the app does, after a tap on a button, and when the day turns over (midnight for tasks, the habit's day start for habits).

### Shortcuts, Siri and the Action button

The app adds three actions to Shortcuts.

**Add Task** takes one line, read exactly like quick capture.

- **Siri:** "Add a task in Todos", then say the task.
- **Action button:** Settings → Action Button → Shortcut → choose **Add Task** under Todos.
- **Shortcuts:** use **Add Task** in any shortcut, for example after **Dictate Text**.

If the Mac can't be reached, the line is saved on the iPhone and added later, and the answer says so. This replaces the Shortcut described in the main README that calls the Mac directly, and unlike that one it needs no token in the shortcut.

**Log Habit** checks in a habit. It takes the habit, chosen from the ones on this iPhone, and optionally a time of day by name ("Evening"); left empty, it is whichever is still to do.

- **Siri:** "Log Brush teeth in Todos" or "Check in Floss in Todos"; "Log a habit in Todos" asks which.
- **Automations:** use **Log Habit** in a personal automation in the Shortcuts app, for example **When I finish a workout → Log Gym**, or when you arrive somewhere.
- The answer says how the day stands and the streak ("That's today done, and 12 days in a row"), or that the habit was already done. If the Mac can't be reached, the check-in is kept on the iPhone and sent later, and the answer says so.
- The Mac keeps where each check-in came from: these are recorded with the source `shortcut`, the widget's with `widget`, a reminder's **Done** with `notification`.

**Add a Wish** says a wish ("learn the cello"). Siri: "Add a wish in Todos". It waits a few seconds for the Mac's answer and says it ("A new wish… said on 1 of 3 days", or that it is a pre-habit now); if the Mac can't be reached, the wish is kept on the iPhone and counted when it can, and the answer says so.

### Share sheet

In Safari or any app, tap **Share → Todos** to make a task from a link or some text. A link becomes the task's notes, under the page's title; you can edit both before adding. The task is added as written, not read as a quick-capture line, so a title containing "fri" or "#3" stays as it is. (If Todos isn't in the row of apps, tap **More** and turn it on.)

### If it can't connect

The app says what is wrong and what to do:

| It says | What it means |
| --- | --- |
| Tailscale isn't connected | Open the Tailscale app on the iPhone and connect. |
| Can't reach your Mac | The Mac is asleep, off, or not on Tailscale. |
| Todos isn't running on your Mac | Tailscale answered, but the Todos app isn't open there. |
| Remote access is off | Turn on Allow Access from My Other Devices on the Mac. |
| Different Tailscale account | The iPhone is signed in to Tailscale as someone other than the Mac's owner. |
| Access token no longer works | The token was rotated on the Mac. Pair again. |
| Todos on your Mac is out of date | The Mac needs Todos 1.5 or later. |
| This app is out of date | The Mac's Todos speaks a later API version. Install a newer build of this app. |

### When two places changed the same task

Changes made in two places at once are all kept (docs/SYNC.md, section 6). Different parts of a task simply combine. When the title or the notes were changed in both, the later one shows and the other is kept as a copy: the task shows a small double square in the list, and its screen lists the other version, who made it and when, with **Use This**, **Drop**, and **Keep the Current Title** (or Notes). A copy settled on one device is settled everywhere.

A deleted task is kept, not erased: **Sync → Recently Deleted** lists them with **Restore**, which brings the task back everywhere with any changes made to it elsewhere after it was deleted.

**If sync stops** (the Mac was restored from a backup, or this iPhone's copy no longer matches what the Mac has of it), the Sync screen says so, and **Repair…** says what it would do before doing it. A copy of the list from before is kept on the iPhone.

**Updating from the app that didn't keep a log.** Until its first sync after the update, the iPhone works as it did before, against the Mac. That sync brings in the Mac's whole history; then the changes that were waiting are made in the iPhone's own list, in order and each once, and from then on it keeps its own list. What follows is how that earlier app settled conflicts, and is what it does until then.

A change of yours is never applied over someone else's, and never dropped without you choosing.

- If the Mac (you, or a Claude session) changed **different parts** of the task, both changes are kept. You see nothing but the result. Tags combine: both sides' additions and removals apply. Comments, subtasks and completing a task never conflict.
- If you both changed **the same part** differently (the title, say), the Mac's version stays, the rest of your change still goes through, and the part that overlaps waits for you. The task and the Sync screen show **needs your decision**; there you see your version and the Mac's side by side, with who changed it, and pick one for each part. For notes you can also keep both.
- If you **deleted** a task that had changed on the Mac, it is not deleted until you say "Delete Anyway".
- If the task was **deleted on the Mac**, your change is kept and you can put the task back with it, or discard the change.
- Later changes to that same task wait until you decide, so nothing is applied out of order.

## Tests

```bash
ios/scripts/test.sh
```

That runs two things:

1. **TodosKit** with `swift test`, on the Mac. **TodosFoldTests** run the shared conformance suite (`spec/conformance/`: every case, and every random scenario in every order of delivery the Go runner uses) and the capture, query and streak fixtures against the Swift fold, and, when Node can be found (`TODOS_NODE`, the `PATH`, Homebrew or nvm), the Node fold side by side with it on seeded random histories (`CONFORMANCE_SEEDS=201-600` for more). The **TodosKit** tests cover the iPhone's list answered as API v1, sync with a hub (push, pull, numbering, a hub restored from backup, repair), the sync line, and the update from the queue of changes. The unit tests also cover the API client, version checks, live-update parsing, pairing codes, connection diagnosis, list grouping, filtering and sorting (every case in `test/fixtures/query-cases.json`, which the Mac and the `todos` command pass too), Markdown, the list kept on disk, the queue of changes and its replay, conflict detection and merging, and habits: what the Mac sends, what is sent back, the habit day across time zones and clock changes, the phone's own reckoning, the reminder schedule and its limit of 64, and a check-in made from the widget (saved first, sent if it can be, never twice). The integration tests start a real Todos server (`ios/scripts/test-server.mjs`, the Mac app's own server code) and cover CRUD, quick capture, live updates, conflicts, a revoked token, remote access being off and the wrong Tailscale account. They also cover offline use: an edit made offline while the Mac edits the same task ends with nothing lost, a line captured offline is read as of when it was typed and added once even if sent twice, and changes keep waiting through a rotated token or an unreachable Mac. For habits, they hold the phone's own reckoning to the Mac's: the phone is given what the Mac said on some day, makes check-ins "offline" over the days and weeks that follow, and at each point its answer (today, yesterday, the streak, what is at risk) must be what the real server says at that same moment once those changes reach it. The server's clock is pinned for each question, so the days are whatever the test says. Pre-habits are held to the Mac the same way: attempts logged offline over two weeks (late ones for yesterday, one taken back, one after midnight, a plan counted in weeks), and at each point the row of days, the counts, the rate, the checklist, today and yesterday must be the server's. They also cover wishes said offline on three days making a pre-habit, an attempt sent twice recorded once, graduating into a real habit, a refused graduation, and the live event. The unit tests cover what the Mac sends for aspirations and tuning, the queue's new kinds, places within 200 m, pre-habit reminders and the `~`/`wish:` rule.
2. **The app's tests** in the iOS Simulator: Keychain storage (including the group shared with the share extension), pairing, the filters and sort kept between launches, the Today tab, opening with no connection, changes made offline and sent later, conflicts and how they are settled, unpairing, tasks added by a Shortcut or the share sheet, what the widget and reminders are given, and habits: checking in with and without a connection, taking a check-in back, rest days, a Mac too old to have habits, making and changing a habit, the Done and Snooze buttons on a reminder, reminders cancelled by a check-in, the Log Habit action, and the app picking up a check-in the widget made; and pre-habits: Done and Missed with and without a connection, taking one back, a follow-up that keeps the time, a wish said offline and what the Mac made of it shown once sent (several at once, each with its answer), a wish said before the app knows the Mac's revision (a Mac at revision 8, at 9, and one that can't be reached), a list from a newer Mac with a schedule and a stage the app doesn't know, Add a Wish, graduating (refused, then anyway), a Mac too old to have aspirations, a reminder's Done, pre-habit reminders on this iPhone, and unpairing.

The integration tests never touch your real list. The server they start uses a data directory created fresh in the system's temporary folder and deleted afterwards, with its own access token.

Run one half only with `ios/scripts/test.sh --kit` or `ios/scripts/test.sh --app`. The Mac app's own tests are `npm test` at the top of the repository.

### Trying it in the Simulator

```bash
ios/scripts/simulator.sh
```

This runs the app in the iOS Simulator against the same throwaway server the integration tests use, already paired, so you can try things without your real list. Lines you type into the terminal are sent to the server as commands that play the part of the Mac (a change in the app, a comment from a Claude session, a rotated token, going out of reach and coming back); the script's header lists them. The Simulator has no camera, so the app offers only the typed-in pairing there.

## Security notes

- The app only connects over **HTTPS**. An `http://` address is refused when pairing, and there are no App Transport Security exceptions. The one exception is for development: the integration tests, and debug builds launched by `simulator.sh`, reach the test server at `http://127.0.0.1`, an address on the same machine that App Transport Security does not cover. Release builds, which is what `install.sh` puts on the iPhone, contain no way to do that.
- The token is never put in an address, a log or a file. Logs record what happened (which request failed, and how) and never task content.
- Nothing is cached by the networking layer: no cookies, no URL cache.
- The copy of the list and the changes waiting to be sent are files in the app's own app-group container. iOS encrypts them with the device's passcode; they can be read once the iPhone has been unlocked after a restart. Each Mac has its own folder, so pairing with a different Mac never shows the first one's list. **Unpair This iPhone** deletes them.
- The pairing QR code carries the token itself. The Mac shows it only in its own window, leaves that window out of screenshots and screen sharing, and closes it after a minute.
- The share extension sends what it adds, so it needs the token. The app and that extension share one Keychain group (`N3366NR59J.com.abhishekpratapa.todos.shared`); nothing else can read it. The widget extension is in that group as well, since the Habits widget's button sends a check-in. That is the only request it makes: it reads nothing from the Mac, and the Due Today widget never uses the network.
- Location is used only while the app is in use, and only when you tap **Use My Location to Name Places**: one fix, compared with the places you named. Named places and their coordinates stay in the app's folder for this Mac and are erased on unpairing; only a place's name is sent with an attempt. See [Places](#wishes-and-pre-habits).
- Reminder notifications show a task's title on the lock screen, like any notification. iOS's own notification settings for Todos control that.
- No signing keys, certificates or provisioning profiles are in the repository; `.gitignore` keeps them out. The team identifier in the project file is not a secret.
