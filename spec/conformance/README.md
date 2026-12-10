# The conformance suite

Plain JSON cases that every implementation of the fold must pass: the Node hub (`src/fold.js`, the reference), and later the Go service and the iPhone app. A case is a set of device logs and what folding them gives. Folding is a pure function of the events, so every implementation that holds the same events must reach exactly the same state, byte for byte. See [docs/SYNC.md](../../docs/SYNC.md), sections 2 to 7 and 22.

```
spec/conformance/
  README.md            this file
  kinds.json           every kind of event, and its payload
  cases/<area>/<name>.json
  random/<seed>.json   made by generate.js, checked in
  generate.js          the random scenarios (Node)
```

Runners:
- Node: `test/conformance.test.js`, part of `npm test`.
- Go: `cli/internal/fold/conformance_test.go`, part of `go test ./...` in `cli/`. It folds every case with every delivery listed below and checks the hash. Until the Go fold has habits and aspirations (phase 6), a case holding their events, and each random scenario, is checked on its tasks part only: the runner folds the same logs with Node (`src/fold.js`) and compares that part, and skips the comparison where Node isn't installed.
- Swift: to come with its fold (phase 7).

## A case

```json
{
  "hash": "9dbd9d5f…",
  "about": "What the case shows, in a sentence or two.",
  "defaults": { "z": "America/Los_Angeles" },
  "expect": {
    "tasks": [ { "id": 2, "title": "Renew passport", "rev": 3 } ],
    "activity": [ { "id": 2, "activity": [ { "text": "created this task" } ] } ],
    "state": { "meta.aliases": { "iph-thr3:task:-1": 2 }, "todos.nextId": 3 },
    "outcomes": { "iph-thr3:2": "applied", "lap-two2:2": "inert" }
  },
  "logs": {
    "mac-hub1": [ { "v": 1, "d": "mac-hub1", "s": 1, "t": 1796140800000, "c": 0, "at": "…", "z": "…", "k": "device.name", "p": { "name": "Mac", "role": "hub" } } ],
    "iph-thr3": [ … ]
  }
}
```

- **`logs`**: each device's log, in its order. Each event is the envelope of [kinds.json](kinds.json): `v`, `d`, `s`, `t`, `c`, `at`, `z`, `k`, and `by`, `via`, `key`, `pin` when they apply, and the payload `p`. An event written by hand may leave out `d` (its log's), `s` (its place in the log, from 1), `c` (0), `v` (1), and one of `t` and `at` (each is the other: milliseconds, and ISO 8601 in UTC); `defaults` gives the rest (`z` is UTC when nothing gives it). The cases checked in give every field.
- **`expect`**: what the fold must contain. An expected object is matched on the fields it gives, and an empty one expects an empty one. A list is matched in order and in full.
  - `tasks`: `todos.todos`, the tasks in the order the fold keeps them (the order they were made in, in the order of the history).
  - `habits`, `aspirations`: `habits.habits` and `aspirations.aspirations`.
  - `activity`: for each task named by `id`, its activity entries.
  - `state`: paths into the state, dotted (`habits.events.0.slot`), and what is there.
  - `outcomes`: each event's outcome by its uid (`device:s`): `applied`, `already` (an idempotency key already applied) or `inert` (it no longer fits). An event with no entry in `meta.outcomes` was applied.
- **`hash`**: the SHA-256 of the canonical state (below). Node writes it (`CONFORMANCE_WRITE=1 npm test`, then read the diff); every other implementation must reach it.
- **`files`** (migration cases only): `todos.json`, `habits.json` and `aspirations.json` as a data folder had them. The hub's log is the events made from them, and the fold of that log must write each file back as it was (with the fields a later version added filled in, as an older version's `load()` filled them). Only the hub migrates, so only Node checks that the events are the files; every implementation folds the log.

## How every case is run

Each runner folds the logs:
- one event at a time, in the order the case lists them;
- log by log, in every order of the logs;
- every event twice, newest first;
- each log's first half, then the rest;
- from a checkpoint: the state after a prefix of the history, written out as JSON and read back, and the rest folded on top;
- (random scenarios) in random batches, in random order, with random duplicates.

Every one of these must give the same state as folding everything at once; that state must meet `expect` and have the `hash`.

## The state, and its canonical form

The state is today's three files as objects, and what only the history knows:

| Part | What it is |
| --- | --- |
| `todos` | `todos.json`: `version`, `nextId`, `updatedAt`, `schema`, `todos` |
| `habits` | `habits.json`: `schema`, `version`, `nextId`, `nextEventId`, `updatedAt`, `zone`, `habits`, `events` |
| `aspirations` | `aspirations.json`: as habits, with `aspirations`, `feedback` and `tuning` |
| `meta.hub` | the hub's device id |
| `meta.names` | device id → its name |
| `meta.deleted` | task number → the task when it was deleted, who deleted it, and the events that came for it afterwards (`after`) |
| `meta.conflicts` | task number → its conflict copies |
| `meta.setBy` | `"number.field"` → the event that last set a task's title or notes |
| `meta.nextOf` | task number → the number of the occurrence its completion made |
| `meta.aliases` | `"device:type:-n"` → the number the hub gave what that device numbered `-n` |
| `meta.unnumbered` | event uid → what it made that the hub hasn't numbered yet |
| `meta.outcomes` | event uid → `{ outcome, reason }`, for events that didn't simply apply |

The canonical form is JSON with:
- object keys sorted by UTF-16 code unit (JavaScript's default sort), at every level;
- no whitespace;
- fields whose value is undefined left out; `null` kept;
- strings as `JSON.stringify` writes them: `"` `\` and control characters escaped, everything else (é, emoji) as itself;
- numbers as `JSON.stringify` writes them (`3`, not `3.0`).

`hash` is the SHA-256 of its UTF-8 bytes, in lowercase hex.

## Event kinds

[kinds.json](kinds.json) lists every kind, the parts of the state it changes, and its payload's fields. Every event in every case and scenario must fit it, and so must every event the real API writes (`test/history.test.js`). Payloads name things by number: the hub's number, or on the device that made something before the hub numbered it, a provisional negative one (`p.prov`). The hub's `hub.number` events give provisional things their numbers (`{ "for": { "iph-thr3:2": { "task": 23 } } }`), and the fold reads them ahead of the events they number.

## The random scenarios

`generate.js` makes seeded scenarios: three devices (the hub, a laptop, a phone a day ahead for some seeds), each making random changes against its own fold the way it would be made there (applied live, refused if the rules refuse it, recorded with what was decided), and syncing with the hub at random moments. At the end everyone syncs, and every device must have reached the same state.

```
node spec/conformance/generate.js          # writes random/001.json … 020.json
node spec/conformance/generate.js 41 42    # prints those seeds' hashes
```

The test regenerates the checked-in seeds to check the generator still makes them, and runs three fresh seeds each time. A failing fresh seed is named in the failure: add it to `SEEDS` once it is fixed.

## Writing a case

A case shows one rule. The logs are what devices would really write: the cases checked in were made by scripting devices with `Device` from `generate.js` (each change applied live on that device's own fold, then synced through the hub), and the expectations were then read and checked by hand. Write `about` for someone who knows the app but not the fold.
