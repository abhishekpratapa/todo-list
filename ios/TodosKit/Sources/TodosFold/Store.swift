// A device's history: every log, and their fold; making a change and taking in
// pulled lines. Ported from cli/internal/store/store.go.
//
// Where it differs from the Go, for the iPhone:
// - Device ids are `iph-xxxx` and a new device is named "iPhone" (Open's prefix
//   and name, so tests can give others); the zone is TimeZone.current's.
// - Several processes append to the same logs, each under the lock. So Commit
//   and Take hold the lock from before they read the logs until after they
//   append, and first take in what another process appended (CatchUp): a stamp,
//   a sequence number and a provisional number are only right if they follow
//   everything already written. The Go stamps and tries the change before taking
//   the lock, which is right only with one writer (a second todosd refuses to
//   start). Refresh does the same catching up for a reader.

import Foundation
import Security

/// Device is device.json: who this install is.
public struct Device: Sendable, Equatable {
    public var ID: String
    public var Name: String
    public var Role: String
    public var Layout: Int
    public var Created: String
    public var CopiedFrom: String

    public init(ID: String = "", Name: String = "", Role: String = "", Layout: Int = 0, Created: String = "", CopiedFrom: String = "") {
        self.ID = ID
        self.Name = Name
        self.Role = Role
        self.Layout = Layout
        self.Created = Created
        self.CopiedFrom = CopiedFrom
    }
}

/// Store is a device's history: every log, and their fold. Everything that
/// reads or changes the list goes through it, one at a time (Do).
public final class Store: @unchecked Sendable {
    let mu = NSLock()
    public let Dir: String // the data folder
    public let SyncDir: String
    public let LogsDir: String
    public let Lock: String
    public var Device = TodosFold.Device()
    public var Logs: [String: Log] = [:]
    public var Folder = TodosFold.Folder()
    public let Zone: String // where this device is, as an IANA name
    public let Loc: TimeZone // the same
    public var Now: () -> GoTime = GoNow

    var last = Stamp(T: 0, C: 0) // the latest stamp in any log
    var prov = 0 // the last provisional number this device gave
    var touched: Set<String> = [] // the parts the last change made changed
    let prefix: String // what a new device id starts with (Swift only)

    var checkpointed = 0 // how many events the last checkpoint written or read holds

    /// OnChange is called, holding nothing, after events are taken in or a
    /// change is made, with the parts of the list that may have changed. own
    /// says the change was made on this device (here, or by another process of
    /// this app: the widget, the share extension).
    public var OnChange: ((Set<String>, Bool) -> Void)?

    init(Dir: String, Zone: String, Loc: TimeZone, prefix: String) {
        self.Dir = Dir
        SyncDir = (Dir as NSString).appendingPathComponent("sync")
        LogsDir = (SyncDir as NSString).appendingPathComponent("logs")
        Lock = (SyncDir as NSString).appendingPathComponent("lock")
        self.Zone = Zone
        self.Loc = Loc
        self.prefix = prefix
    }
}

let day: Duration = 24 * Hour

/// What a new device is called when no name is given.
public let DefaultName = "iPhone"

/// Open opens (or makes) the history in dataDir. A new device is named name
/// ("iPhone" when it is empty), and its id starts with prefix ("iph").
public func Open(_ dataDir: String, _ name: String = DefaultName, _ prefix: String = ShortName()) throws -> Store {
    var zone = LocalZone()
    var loc: TimeZone
    if let l = LoadLocation(zone) {
        loc = l
    } else {
        zone = "UTC"
        loc = UTC
    }
    // Habits and pre-habits count days where the user is; until a device has
    // said where that is, it is where this phone is.
    SystemZone = zone
    let s = Store(Dir: dataDir, Zone: zone, Loc: loc, prefix: prefix)
    try FileManager.default.createDirectory(atPath: s.LogsDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try s.loadDevice(name)
    try s.Reload()
    if s.Logs[s.Device.ID]!.Count() == 0 {
        // A new device says who it is first, for "on iPhone" in the activity.
        _ = try s.commitLocked("device.name", Obj("name", s.Device.Name), Opts())
    }
    return s
}

/// LocalZone is this phone's time zone as an IANA name, or UTC.
public func LocalZone() -> String {
    let name = TimeZone.current.identifier
    if name != "", LoadLocation(name) != nil { return name }
    return "UTC"
}

/// RandomID is four characters that can't be mistaken for one another.
public func RandomID() -> String {
    let letters = Array("abcdefghijkmnpqrstuvwxyz23456789")
    var b = [UInt8](repeating: 0, count: 4)
    if SecRandomCopyBytes(kSecRandomDefault, b.count, &b) != errSecSuccess {
        fatalError("no random bytes")
    }
    return String(b.map { letters[Int($0) % letters.count] })
}

/// ShortName starts a device id: what kind of machine it is.
public func ShortName() -> String { "iph" }

extension Store {
    func deviceFile() -> String { (SyncDir as NSString).appendingPathComponent("device.json") }

    func loadDevice(_ name: String) throws {
        if let raw = FileManager.default.contents(atPath: deviceFile()) {
            guard let d = readDevice(raw) else {
                throw GoError("\(deviceFile()) can't be read")
            }
            Device = d
            if Device.Role == "hub" {
                throw GoError("\(Dir) is a hub's history; Todos on the iPhone only runs as a device")
            }
            return
        }
        if FileManager.default.fileExists(atPath: deviceFile()) {
            throw GoError("open \(deviceFile()): can't be read")
        }
        var name = name
        if name == "" { name = DefaultName }
        Device = TodosFold.Device(ID: prefix + "-" + RandomID(), Name: name, Role: "device", Layout: Layout,
                                  Created: GoNow().UTC().Format(RFC3339))
        try SaveDevice()
    }

    /// SaveDevice writes device.json.
    public func SaveDevice() throws {
        // As Go's json.MarshalIndent writes the struct: its fields in order, copiedFrom only when set.
        var fields: [(String, Any?)] = [("id", Device.ID), ("name", Device.Name), ("role", Device.Role),
                                        ("layout", Double(Device.Layout)), ("created", Device.Created)]
        if Device.CopiedFrom != "" { fields.append(("copiedFrom", Device.CopiedFrom)) }
        let body = fields.map { "  " + MarshalString($0.0) + ": " + MarshalString($0.1) }.joined(separator: ",\n")
        try WriteFile(deviceFile(), Data(("{\n" + body + "\n}\n").utf8), 0o600)
    }
}

/// device.json read, or nil when it can't be.
func readDevice(_ raw: Data) -> Device? {
    guard let o = (try? Decode(raw)) as? Obj else { return nil }
    for k in ["id", "name", "role", "created", "copiedFrom"] where o.Has(k) && !(o.Get(k) is String) && o.Get(k) != nil {
        return nil
    }
    let d = Device(ID: o.Str("id"), Name: o.Str("name"), Role: o.Str("role"), Layout: o.Int("layout"),
                   Created: o.Str("created"), CopiedFrom: o.Str("copiedFrom"))
    return d.ID == "" ? nil : d
}

/// WriteFile replaces a file in one step.
public func WriteFile(_ file: String, _ data: Data, _ mode: Int) throws {
    try FileManager.default.createDirectory(atPath: (file as NSString).deletingLastPathComponent, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    let tmp = "\(file).\(getpid()).tmp"
    try? FileManager.default.removeItem(atPath: tmp)
    guard FileManager.default.createFile(atPath: tmp, contents: data, attributes: [.posixPermissions: mode]) else {
        throw GoError("open \(tmp): can't be written")
    }
    if rename(tmp, file) != 0 { throw posixError("rename", tmp) }
}

extension Store {
    /// Reload reads every log again from the start and folds them all.
    public func Reload() throws {
        let ids = try ListLogs(LogsDir)
        Logs = [:]
        var all: [Event] = []
        for id in ids {
            let l = NewLog(LogsDir, id)
            try l.Read()
            Logs[id] = l
            all.append(contentsOf: l.Events)
        }
        if Logs[Device.ID] == nil {
            Logs[Device.ID] = NewLog(LogsDir, Device.ID)
        }
        last = Stamp(T: 0, C: 0)
        for e in all {
            let st = Stamp(T: e.T, C: e.C)
            if st.After(last) { last = st }
        }
        prov = 0
        for e in Logs[Device.ID]!.Events {
            if let n = e.P.Get("prov") as? Double, GoInt(n) > prov { prov = GoInt(n) }
        }
        Folder = TodosFold.Folder()
        var sorted = all
        SliceStable(&sorted) { Compare($0, $1) < 0 }
        checkpointed = 0
        if let (pos, state) = findCheckpoint(sorted) {
            Folder.LoadFrom(sorted, pos, state)
            checkpointed = pos
        } else {
            Folder.Load(sorted)
        }
        maybeCheckpoint()
    }

    /// Do runs fn holding the store: nothing else in this process reads or changes it meanwhile.
    public func Do<T>(_ fn: () throws -> T) rethrows -> T {
        mu.lock()
        defer { mu.unlock() }
        return try fn()
    }

    /// State is the fold's state. Only to be read inside Do.
    public func State() -> Obj { Folder.State }

    /// Own is this device's log.
    public func Own() -> Log { Logs[Device.ID]! }

    // MARK: Lines another process wrote (Swift only)

    /// CatchUp takes in what other processes appended to the logs since this store
    /// last read them, and folds it. It returns the parts that may have changed, and
    /// whether any of it was this device's own. Called inside Do, holding the lock.
    /// A log that no longer carries on from what was read (a repair in another
    /// process cut or replaced it), or a device.json that names another device, is
    /// read again from the start.
    @discardableResult
    public func CatchUp() throws -> (Set<String>, Bool) {
        if let raw = FileManager.default.contents(atPath: deviceFile()), let d = readDevice(raw), d != Device {
            Device = d
            try Reload()
            return (Set(Domains), true)
        }
        var fresh: [Event] = []
        let ids = try ListLogs(LogsDir)
        // A log read before that is gone: a repair in another process replaced it.
        if Logs.contains(where: { $0.value.bytes > 0 && !ids.contains($0.key) }) {
            try Reload()
            return (Set(Domains), true)
        }
        for id in ids {
            var l = Logs[id]
            if l == nil {
                l = NewLog(LogsDir, id)
                Logs[id] = l
            }
            guard let more = try l!.ReadMore() else {
                try Reload()
                return (Set(Domains), true)
            }
            fresh.append(contentsOf: more)
        }
        if fresh.isEmpty { return ([], false) }
        var own = false
        for e in fresh {
            let st = Stamp(T: e.T, C: e.C)
            if st.After(last) { last = st }
            if e.D == Device.ID {
                own = true
                if let n = e.P.Get("prov") as? Double, GoInt(n) > prov { prov = GoInt(n) }
            }
        }
        let touched = Folder.Add(fresh)
        maybeCheckpoint()
        return (touched, own)
    }

    /// Refresh takes in what other processes (the widget, the share extension,
    /// Shortcuts) appended since this store last looked, as a reader that watches
    /// the folder must. It calls OnChange when something was taken in.
    @discardableResult
    public func Refresh() throws -> Set<String> {
        mu.lock()
        let result: (Set<String>, Bool)
        do {
            result = try WithLock(Lock) { try CatchUp() }
        } catch {
            mu.unlock()
            throw error
        }
        mu.unlock()
        if !result.0.isEmpty, let OnChange { OnChange(result.0, result.1) }
        return result.0
    }
}

// MARK: Making a change

/// Opts are what a change records besides its payload, and what it is checked against.
public struct Opts {
    public var By: String
    public var Via: String
    public var Key: String
    public var Pin: Int64? // the moment it was judged as of, when not now
    public var IfRev: Int?

    public init(By: String = "", Via: String = "", Key: String = "", Pin: Int64? = nil, IfRev: Int? = nil) {
        self.By = By
        self.Via = Via
        self.Key = Key
        self.Pin = Pin
        self.IfRev = IfRev
    }
}

/// ErrRefused wraps what the rules said when they refused a change.
public struct ErrRefused: Error, CustomStringConvertible {
    public var Err: Error
    public var description: String { errorText(Err) }
}

extension Store {
    /// Commit makes a change: the rules check it against this device's fold, and if
    /// they accept it, it is appended to this device's log and folded. It returns
    /// what the change returns, and the event (nil when there was nothing to do).
    public func Commit(_ kind: String, _ p: Obj?, _ o: Opts) throws -> (Any?, Event?) {
        mu.lock()
        let value: Any?
        let ev: Event?
        do {
            (value, ev) = try commitLocked(kind, p, o)
        } catch {
            mu.unlock()
            throw error
        }
        let touched = self.touched
        mu.unlock()
        if ev != nil, let OnChange { OnChange(touched, true) }
        return (value, ev)
    }

    func stamp(_ kind: String, _ p: Obj, _ o: Opts) -> Event {
        let now = Now().UnixMilli()
        let st = last.Next(now)
        let m = Obj("v", Double(Layout), "d", Device.ID, "s", Double(Own().Count() + 1), "t", Double(st.T), "c", Double(st.C),
                    "at", ISO(now), "z", Zone, "k", kind)
        if o.By != "", o.By != "me" { m.Set("by", o.By) }
        if o.Via != "" { m.Set("via", o.Via) }
        if o.Key != "" { m.Set("key", o.Key) }
        if let pin = o.Pin, pin != now { m.Set("pin", Double(pin)) }
        m.Set("p", p)
        return try! EventFrom(m)
    }

    func commitLocked(_ kind: String, _ draft: Obj?, _ o: Opts) throws -> (Any?, Event?) {
        // The whole change holds the lock: another process may have appended since
        // this one last read, and the stamp, the sequence number and the
        // provisional number must follow what it wrote.
        var caught: Set<String> = []
        let out: (Any?, Event?) = try WithLock(Lock) {
            caught = try CatchUp().0
            var extra: Live?
            if let ifRev = o.IfRev { extra = Live(IfRev: ifRev) }
            struct tried {
                var ev: Event
                var trial: Obj
                var res: Result
            }
            func attempt(_ prov: Int) -> tried {
                let p = draft.map { CloneObj($0) } ?? Obj()
                if prov != 0 { p.Set("prov", Double(prov)) }
                let ev = stamp(kind, p, o)
                let trial = CloneObj(Folder.State)
                let res = ApplyEvent(trial, ev, true, Folder.Numbers, extra)
                return tried(ev: ev, trial: trial, res: res)
            }
            // A device numbers what it makes provisionally (docs/SYNC.md, section 4):
            // p.prov j numbers its things -j, -j+1, …, so the next j is the last plus
            // the most things of one type it made.
            var t = attempt(prov + 1)
            let made = t.trial.Obj("meta").Obj("unnumbered").Obj(t.ev.UID())
            if made == nil {
                t.ev.P.Delete("prov")
            } else {
                var most = 1
                for k in made.Keys() {
                    most = max(most, made.Int(k))
                }
                if most > 1 { t = attempt(prov + most) }
            }
            switch t.res.Outcome {
            case .Unchanged:
                return (t.res.Value, nil)
            case .Inert:
                throw ErrRefused(Err: t.res.Value as? Error ?? GoError("the change was refused"))
            case .Applied:
                break
            }
            try Own().Append([t.ev])
            if made != nil, let n = t.ev.P.Get("prov") as? Double {
                prov = GoInt(n)
            }
            last = Stamp(T: t.ev.T, C: t.ev.C)
            touched = t.res.Touched
            Folder.Adopt(t.ev, t.trial)
            maybeCheckpoint()
            return (t.res.Value, t.ev)
        }
        if out.1 != nil { touched.formUnion(caught) }
        return out
    }
}

// MARK: Taking in other devices' events

extension Store {
    /// Take appends pulled lines to this device's copies of those logs, each
    /// carrying on from where its copy ends, and folds them. A line that doesn't
    /// carry on is left, to be asked for again. Nothing more than a day ahead of
    /// this device's clock is taken: that is the hub's clock gone wrong; its log
    /// is named in `ahead`. It returns (taken, ahead).
    public func Take(_ lines: [String], _ own: Bool) throws -> (Int, String) {
        mu.lock()
        let taken: Int
        let ahead: String
        let touched: Set<String>
        do {
            (taken, ahead, touched) = try takeLocked(lines, own)
        } catch {
            mu.unlock()
            throw error
        }
        mu.unlock()
        if taken > 0, let OnChange { OnChange(touched, false) }
        return (taken, ahead)
    }

    func takeLocked(_ lines: [String], _ own: Bool) throws -> (Int, String, Set<String>) {
        final class batch {
            var lines: [String] = []
            var events: [Event] = []
        }
        var byLog: [String: batch] = [:]
        var order: [String] = []
        for line in lines {
            guard let ev = try? ParseEvent(Data(line.utf8)) else {
                throw GoError("the Mac sent something that isn't an event")
            }
            if (ev.D == Device.ID) != own {
                continue // never its own back, except to repair a restored backup
            }
            var b = byLog[ev.D]
            if b == nil {
                b = batch()
                byLog[ev.D] = b
                order.append(ev.D)
            }
            b!.lines.append(line)
            b!.events.append(ev)
        }
        var taken = 0
        var ahead = ""
        var fresh: [Event] = []
        var caught: Set<String> = []
        let limit = Now().Add(day).UnixMilli()
        try WithLock(Lock) {
            // What another process appended first, so each log carries on from its end (Swift only).
            caught = try CatchUp().0
            for id in order {
                let b = byLog[id]!
                var l = Logs[id]
                if l == nil {
                    l = NewLog(LogsDir, id)
                    Logs[id] = l
                }
                var start = -1
                for (i, e) in b.events.enumerated() where e.S == l!.Count() + 1 {
                    start = i
                    break
                }
                if start < 0 { continue }
                var end = start
                while end < b.events.count, b.events[end].S == l!.Count() + 1 + (end - start) {
                    if !own, b.events[end].T > limit {
                        ahead = id
                        break
                    }
                    end += 1
                }
                try l!.AppendLines(Array(b.lines[start..<end]), Array(b.events[start..<end]))
                taken += end - start
                fresh.append(contentsOf: b.events[start..<end])
            }
        }
        for e in fresh {
            let st = Stamp(T: e.T, C: e.C)
            if st.After(last) { last = st }
        }
        var touched = Folder.Add(fresh)
        maybeCheckpoint()
        touched.formUnion(caught)
        return (taken, ahead, touched)
    }
}
