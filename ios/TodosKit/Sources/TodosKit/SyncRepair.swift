// Repair, as repair() in src/sync-client.js (docs/SYNC.md, section 14): what
// it would do about the problem sync stopped on, and with yes, doing it. Before
// changing anything it copies the data folder to backups/<time>-repair/.
// Ported from cli/internal/hubsync/repair.go.
//
// Where it differs from the Go: the new device token of an install that becomes
// a device of its own is answered (RepairResult.token) for the app to keep in the
// Keychain, not written to a file; and each step that changes the logs first
// takes in what another process (the widget, the share extension) appended.

import Foundation
import TodosFold

extension HubSync {
    /// What repair found, and did.
    public struct RepairResult: Sendable {
        public var problem: Problem?
        public var plan: [String]
        public var done = false
        public var backup = ""
        public var status: Status?
        /// When this install became a device of its own: its new device token, which
        /// the app must save in place of the old one (the old one is bound to the old id).
        public var token: String?
    }

    /// Says what it would do, and does it given yes.
    public func repair(yes: Bool) async throws -> RepairResult {
        var problem: Problem?
        do {
            try store.Refresh()
            _ = try await hello()
        } catch {
            guard let e = error as? SyncError, e.code != "unreachable", e.code != "not_set_up" else { throw error }
            problem = e.problem ?? Problem(code: e.code, message: e.message)
        }
        let own = store.Device.ID
        let sent = hub.sent
        let (count, ahead): (Int, Int) = store.Do {
            let l = store.Own()
            let count = l.Count()
            let limit = store.Now().UnixMilli() + 60_000
            var ahead = 0
            for e in l.Events[min(sent, count)...] where e.T > limit {
                ahead += 1
            }
            return (count, ahead)
        }

        let plan: [String]
        let clock = problem == nil || problem!.code == "clock_ahead"
        if problem == nil, ahead == 0 {
            return RepairResult(plan: ["Nothing to repair."])
        } else if clock {
            let n = count - sent
            if n == 1 {
                plan = ["Date the event not yet sent as of now, keeping its place in order."]
            } else {
                plan = ["Date the \(n) events not yet sent as of now, keeping their place in order."]
            }
        } else if problem!.code == "restored" {
            plan = ["Take back from the Mac the events of this device that this copy lost (it was restored from a backup). Nothing is lost."]
        } else if problem!.code == "diverged", problem!.log != "", problem!.log != own {
            plan = ["This device's copy of \(problem!.log) differs from the Mac's: replace it with the Mac's."]
        } else if problem!.code == "diverged" || problem!.code == "device_taken" {
            plan = ["Make this install a device of its own: a new device id, with the events it made since it was copied, dated as of now. The history it shares with the other install stays that one's."]
        } else {
            return RepairResult(problem: problem, plan: ["Repair can't help with this: \(word(problem!).message)."])
        }
        if !yes {
            return RepairResult(problem: problem, plan: plan)
        }

        let kept = try backup("repair")
        var token: String?
        if clock {
            try restamp(sent)
        } else if problem!.code == "restored" {
            let (_, err) = await pull(true)
            if let err { throw err }
            try store.Do { try store.Reload() }
        } else if problem!.code == "diverged", problem!.log != "", problem!.log != own {
            try await replaceLog(problem!.log)
        } else {
            token = try await becomeOwnDevice()
        }
        hub.problem = nil
        state = .ok
        save()
        let after = await sync()
        return RepairResult(problem: problem, plan: plan, done: true, backup: kept, status: after, token: token)
    }

    /// restamp dates the events from `from` on as of now, in the same order. They
    /// never left this device, so nobody has them under their old stamps.
    func restamp(_ from: Int) throws {
        try store.Do {
            try WithLock(store.Lock) {
                try store.CatchUp()
                let own = store.Own()
                var before: [Event] = []
                for id in store.Logs.keys.sorted() where id != own.Device {
                    before.append(contentsOf: store.Logs[id]!.Events)
                }
                before.append(contentsOf: own.Events[..<min(from, own.Count())])
                let top = topStamp(before)
                let wall = store.Now().UnixMilli()
                var last = Stamp(T: top.T, C: top.C)
                if wall > top.T { last = Stamp(T: wall, C: -1) }
                var fresh: [Event] = []
                for e in own.Events[min(from, own.Count())...] {
                    last = Stamp(T: last.T, C: last.C + 1)
                    let m = CloneObj(e.M)
                    m.Set("t", Double(last.T))
                    m.Set("c", Double(last.C))
                    m.Set("at", ISO(wall))
                    fresh.append(try EventFrom(m))
                }
                try own.Cut(from)
                try own.Append(fresh)
            }
            try store.Reload()
        }
    }

    func replaceLog(_ id: String) async throws {
        try store.Do {
            try WithLock(store.Lock) {
                let file = NewLog(store.LogsDir, id).File
                if unlink(file) != 0, errno != ENOENT {
                    throw SyncError(code: "error", message: "\(file) can't be removed.")
                }
            }
        }
        try store.Do { try store.Reload() }
        let (_, err) = await pull(false)
        if let err { throw err }
    }

    /// becomeOwnDevice makes a copy that went on by itself a device of its own.
    /// The events it shares with the hub's copy stay the other install's; its own
    /// since then go to a new log under a new id, dated as of now, with a token of
    /// its own, which it answers.
    func becomeOwnDevice() async throws -> String {
        let d = store.Do { store.Device }
        let fresh = Split(d.ID, "-")[0] + "-" + RandomID()
        // A token of its own, bound at once to the new id with nothing of its own yet.
        let made = try await call("POST", "/api/v1/sync/devices", Obj("name", d.Name), "")
        if made.status != 201 { throw made.refusal() }
        let token = made.body.Str("token")
        let hi = try await call("POST", "/api/v1/sync/hello", Obj(
            "device", fresh, "name", d.Name, "layout", Double(Layout), "app", words.app,
            "now", ISO(store.Now().UnixMilli()), "logs", Obj()
        ), token)
        if hi.status != 200 || hi.body.Obj("problem") != nil {
            throw SyncError(code: "refused", message: "The Mac answered \(hi.status) to the new device's hello.")
        }

        // The hub's copy of the old log, to find where the two went apart; every
        // other log is brought up to date on the way.
        var theirs: [String] = []
        var rounds = 0
        while true {
            var have: [String] = store.Do {
                store.Logs.keys.sorted().filter { $0 != d.ID }.map { "\($0):\(store.Logs[$0]!.Count())" }
            }
            have.append("\(d.ID):\(theirs.count)")
            let got = try await call("GET", "/api/v1/sync/pull?have=" + queryEscape(have.joined(separator: ",")) + "&limit=5000", nil, token)
            if got.status != 200 { throw got.refusal() }
            let lines = stringList(got.body.Get("events"))
            let more = got.body.Bool("more")
            var mine: [String] = []
            var others: [String] = []
            for l in lines {
                if l.contains(#""d":""# + d.ID + #"""#), let ev = try? ParseEvent(Data(l.utf8)), ev.D == d.ID {
                    mine.append(l)
                    continue
                }
                others.append(l)
            }
            let (taken, _) = try store.Take(others, false)
            theirs.append(contentsOf: mine)
            if !more { break }
            if (mine.isEmpty && taken == 0) || rounds > 10_000 {
                throw SyncError(code: "refused", message: "The Mac's copy of this device's history couldn't be read.")
            }
            rounds += 1
        }

        try store.Do {
            try WithLock(store.Lock) {
                try store.CatchUp()
                let old = store.Logs[d.ID]!
                let ownLines = old.Lines(0, old.Count())
                var split = 0
                // Byte for byte, as Go compares strings.
                while split < ownLines.count, split < theirs.count, ownLines[split].utf8.elementsEqual(theirs[split].utf8) {
                    split += 1
                }
                let since = Array(old.Events[split...])
                // The old log becomes the hub's copy of it; what this install made since goes to the new one.
                if unlink(old.File) != 0 {
                    throw SyncError(code: "error", message: "\(old.File) can't be removed.")
                }
                let replaced = NewLog(store.LogsDir, d.ID)
                var events: [Event] = []
                for l in theirs {
                    events.append(try ParseEvent(Data(l.utf8)))
                }
                try replaced.AppendLines(theirs, events)
                store.Logs[d.ID] = replaced
                var others: [Event] = []
                for id in store.Logs.keys.sorted() {
                    others.append(contentsOf: store.Logs[id]!.Events)
                }
                let top = topStamp(others)
                let wall = store.Now().UnixMilli()
                var last = top
                if wall > top.T { last = Stamp(T: wall, C: -1) }
                func next(_ m: Obj) {
                    last = Stamp(T: last.T, C: last.C + 1)
                    m.Set("t", Double(last.T))
                    m.Set("c", Double(last.C))
                    m.Set("at", ISO(wall))
                }
                // Only what was made before the two went apart is renumbered: after it,
                // both installs went on from the same provisional counter, and the
                // copy's own keep their numbers under its new id.
                let given = numbersGiven(others, d.ID, split)
                let named = Obj("v", Double(Layout), "d", fresh, "s", 1.0)
                next(named)
                named.Set("z", store.Zone)
                named.Set("k", "device.name")
                named.Set("p", Obj("name", d.Name))
                var moved: [Event] = []
                moved.append(try EventFrom(named))
                for (i, e) in since.enumerated() {
                    let m = CloneObj(e.M)
                    m.Set("d", fresh)
                    m.Set("s", Double(i + 2))
                    next(m)
                    m.Set("p", renumber(m.Get("p"), given, e.K, ""))
                    moved.append(try EventFrom(m))
                }
                let log = NewLog(store.LogsDir, fresh)
                try log.Append(moved)
                store.Device.CopiedFrom = d.ID
                store.Device.ID = fresh
                try store.SaveDevice()
            }
            try store.Reload()
        }
        // The new token is used from here on, and answered for the app to keep.
        tokenOverride = token
        hub.sent = 0
        hub.backedUp = ""
        return token
    }
}

/// topStamp is the latest stamp among events.
func topStamp(_ events: [Event]) -> Stamp {
    var top = Stamp(T: 0, C: 0)
    for e in events {
        let s = Stamp(T: e.T, C: e.C)
        if s.After(top) { top = s }
    }
    return top
}

/// A number the hub gave something a device made provisionally: the
/// provisional first of its range, and the real first.
struct Given {
    var typ: String
    var start: Int
    var first: Int
}

/// numbersGiven is the numbers the hub gave a device's provisional things, from
/// its hub.number events. An event with p.prov j made its things -j, -j+1, …
/// (and its events -1000·j, …), which the hub numbered from `first`.
func numbersGiven(_ events: [Event], _ device: String, _ upTo: Int) -> [Given] {
    var prov: [String: Int] = [:]
    for e in events where e.D == device && e.S <= upTo {
        if let j = e.P.Get("prov") as? Double, j != 0 {
            prov[e.UID()] = GoInt(j)
        }
    }
    var out: [Given] = []
    for e in events where e.K == "hub.number" {
        let f = e.P.Obj("for")
        for uid in f.Keys() {
            guard let j = prov[uid] else { continue }
            let types = f.Obj(uid)
            for t in types.Keys() {
                var start = -j * 1000
                if t == "task" || t == "habit" || t == "asp" { start = -j }
                out.append(Given(typ: t, start: start, first: types.Int(t)))
            }
        }
    }
    return out
}

/// The fields of a payload that name something by number, and of what type.
let refs = ["task": "task", "habit": "habit", "aspiration": "asp", "id": "asp", "change": "change", "dependsOn": "task", "add": "task",
            "remove": "task", "add_depends_on": "task", "remove_depends_on": "task"]
let targets = ["habit.undo": "hev", "asp.undo": "aev"]

/// renumber replaces every provisional number of the old device's that the hub
/// has numbered with the real one: under the new device id, its provisional
/// numbers would mean nothing.
func renumber(_ v: Any?, _ numbers: [Given], _ kind: String, _ typ: String) -> Any? {
    switch v {
    case let x as [Any?]:
        return x.map { renumber($0, numbers, kind, typ) }
    case let x as Obj:
        let out = Obj()
        for k in x.Keys() {
            if k == "prov" {
                out.Set(k, x.Get(k))
                continue
            }
            var t = refs[k] ?? ""
            if t == "", k == "targets" { t = targets[kind] ?? "" }
            if t == "" { t = typ }
            out.Set(k, renumber(x.Get(k), numbers, kind, t))
        }
        return out
    case let x as Double:
        let n = GoInt(x)
        if typ == "" || Double(n) != x || n >= 0 { return x }
        var span = 1 << 62
        if typ == "hev" || typ == "aev" { span = 1000 }
        var best: Given?
        for g in numbers where g.typ == typ && g.start <= n && n - g.start < span && (best == nil || g.start > best!.start) {
            best = g
        }
        if let best { return Double(best.first + (n - best.start)) }
        return x
    default:
        return v
    }
}
