// Applying events to the state, and folding a whole history in the total order
// (docs/SYNC.md, section 5). Ported from cli/internal/fold/fold.go.

import CryptoKit
import Foundation

/// The shape todos.json is written in (src/store.js has the same number).
let todoSchema = 2

/// Domains are the parts of the state, each with its own version.
public let Domains = ["todos", "habits", "aspirations"]

/// The state before any event.
public func EmptyState() -> Obj {
    Obj(
        "todos", Obj("version", 0.0, "nextId", 1.0, "updatedAt", nil, "todos", [Any?]()),
        "habits", Obj("schema", 1.0, "version", 0.0, "nextId", 1.0, "nextEventId", 1.0, "updatedAt", nil, "zone", nil, "habits", [Any?](), "events", [Any?]()),
        "aspirations", Obj("schema", 1.0, "version", 0.0, "nextId", 1.0, "nextEventId", 1.0, "updatedAt", nil, "zone", nil, "aspirations", [Any?](), "events", [Any?]()),
        "meta", emptyMeta()
    )
}

func emptyMeta() -> Obj {
    Obj(
        "hub", nil, // the hub's device id, from its device.name event
        "names", Obj(), // device id -> its name ("laptop")
        "deleted", Obj(), // task number -> the task as it was when deleted, and the events that came after
        "conflicts", Obj(), // task number -> conflict copies of its title and notes
        "setBy", Obj(), // "number.field" -> who last set a task's title or notes
        "nextOf", Obj(), // task number -> the number of the occurrence its completion made
        "aliases", Obj(), // "device:type:-n" -> the number the hub gave what that device called -n
        "outcomes", Obj(), // uid -> { outcome, reason } for events that didn't simply apply
        "unnumbered", Obj() // uid -> { type: count } made provisionally, not yet numbered by the hub
    )
}

/// The SHA-256 of the state's canonical form, as the conformance cases give it.
public func Hash(_ state: Obj) -> String {
    SHA256.hash(data: Data(Canonical(state).utf8)).map { String(format: "%02x", $0) }.joined()
}

// MARK: Numbering

// The counters that number things, by type. A change that makes something takes
// the next number of its type; the hub records which numbers each event took,
// so that folding it again, anywhere and in any order, gives the same numbers.
let counterTypes = ["task", "habit", "hev", "asp", "aev", "change"]

let counterPaths: [String: [String]] = [
    "task": ["todos", "nextId", ""],
    "habit": ["habits", "nextId", ""],
    "hev": ["habits", "nextEventId", ""],
    "asp": ["aspirations", "nextId", ""],
    "aev": ["aspirations", "nextEventId", ""],
    "change": ["aspirations", "tuning", "nextChange"],
]

let objectTypes: Set<String> = ["task", "habit", "asp"]

func readCounter(_ state: Obj, _ t: String) -> Int {
    let p = counterPaths[t]!
    let db = state.Obj(p[0])
    if p[2] != "" {
        let (n, ok) = intOf(db.Obj(p[1]).Get(p[2]))
        return ok ? n : 1
    }
    return intOf(db.Get(p[1])).0
}

func writeCounter(_ state: Obj, _ t: String, _ value: Int) {
    let p = counterPaths[t]!
    let db = state.Obj(p[0])
    if p[2] == "" {
        db.Set(p[1], Double(value))
        return
    }
    let holder = db.Obj(p[1])
    // Tuning that is only there to hold a counter is taken away again when the
    // counter goes back to the start, so the state is as if it was never made.
    if let holder, value == 1, holder.Obj("values").Len() == 0, holder.Arr("history").isEmpty, holder.Len() == 3 {
        db.Delete(p[1])
    } else if let holder {
        holder.Set(p[2], Double(value))
    } else if value != 1 {
        db.Set(p[1], Obj("values", Obj(), "history", [Any?](), "nextChange", Double(value)))
    }
}

func counters(_ state: Obj) -> [String: Int] {
    var out: [String: Int] = [:]
    for t in counterTypes { out[t] = readCounter(state, t) }
    return out
}

/// The first provisional number of each type for a device's event that the hub
/// hasn't numbered yet: negative, so it can't be taken for a real one.
func provisionalStart(_ j: Int) -> [String: Int] {
    var out: [String: Int] = [:]
    for t in counterTypes { out[t] = objectTypes.contains(t) ? -j : -j * 1000 }
    return out
}

func note(_ state: Obj, _ uid: String, _ outcome: String, _ reason: String) {
    let o = Obj("outcome", outcome)
    if reason != "" { o.Set("reason", reason) }
    state.Obj("meta").Obj("outcomes").Set(uid, o)
}

// MARK: Applying one event

/// What came of applying an event.
public enum Outcome: String, Sendable {
    case Applied = "applied"
    /// Nothing to do: an idempotency key already seen.
    case Unchanged = "unchanged"
    /// It no longer fits; the reason is kept in meta.outcomes.
    case Inert = "inert"
}

/// What applying an event gave.
public struct Result {
    public var Outcome: Outcome
    /// What the change returns to whoever asked for it; an Error when it was refused live.
    public var Value: Any?
    /// The parts it changed.
    public var Touched: Set<String>
}

/// What a change being asked for now is checked against, and isn't recorded.
public struct Live {
    /// The task revision the change is based on.
    public var IfRev: Int?
    public init(IfRev: Int? = nil) { self.IfRev = IfRev }
}

/// The event being applied.
public final class Ctx {
    public let Ev: Event
    public let UID: String
    public let Live: Bool
    public let State: Obj
    public let Device: String
    /// The event's wall clock, as toISOString writes it.
    public let At: String
    public let AtMs: Int64
    /// The moment the change is judged as of: pin, or at.
    public let NowMs: Int64
    public let Zone: TimeZone
    public let By: String
    public let Via: String
    public let Key: String
    /// The numbers the hub gave it, once known.
    public var Num: Obj?
    public var IfRev: Int?
    var touched: Set<String> = []

    init(Ev: Event, UID: String, Live: Bool, State: Obj, Device: String, At: String, AtMs: Int64, NowMs: Int64, Zone: TimeZone, By: String, Via: String, Key: String) {
        self.Ev = Ev; self.UID = UID; self.Live = Live; self.State = State; self.Device = Device
        self.At = At; self.AtMs = AtMs; self.NowMs = NowMs; self.Zone = Zone; self.By = By; self.Via = Via; self.Key = Key
    }

    /// The number an event means by n: a device that made something before the hub
    /// numbered it wrote a provisional (negative) number, and its later events still
    /// say it once the hub has numbered it.
    public func Ref(_ typ: String, _ n: Int) -> Int {
        if n >= 0 { return n }
        let (v, ok) = intOf(State.Obj("meta").Obj("aliases").Get(Device + ":" + typ + ":" + String(n)))
        return ok ? v : n
    }

    /// Says a part of the state changed.
    public func Touch(_ name: String) { touched.insert(name) }
}

/// How one kind of event changes the state. Apply runs twice in an event's life and
/// must do the same both times (see src/kinds.js): live, it may refuse by throwing,
/// and records what it decided in the payload; folding, an error means the event no
/// longer fits.
public struct Kind {
    public var Domains: [String] = []
    public var Apply: (Obj, Obj, Ctx) throws -> Any?
}

/// What a change returns when there turned out to be nothing to do.
struct Unchanged {
    var value: Any?
}

nonisolated(unsafe) private var registry: [String: Kind] = [:]
nonisolated(unsafe) private var registered = false
private let registryLock = NSLock()

func defineKind(_ name: String, _ k: Kind) { registry[name] = k }

/// Every kind, registered once by each file's init function (Go's init()).
var kinds: [String: Kind] {
    registryLock.lock()
    defer { registryLock.unlock() }
    if !registered {
        registered = true
        initTasks()
        initImports()
        initHabits()
        initAspirations()
        initTuning()
        initFeedback()
    }
    return registry
}

/// Applies one event to state.
public func ApplyEvent(_ state: Obj, _ ev: Event, _ live: Bool, _ numbers: [String: Obj]?, _ extra: Live?) -> Result {
    let uid = ev.UID()
    guard let spec = kinds[ev.K] else {
        if live {
            return Result(Outcome: .Inert, Value: GoError("unknown kind of event: \(ev.K)"), Touched: [])
        }
        note(state, uid, "inert", "unknown kind \(Quote(ev.K))")
        return Result(Outcome: .Inert, Value: nil, Touched: [])
    }
    let p = ev.P
    let atMs = ev.AtMs()
    let now = ev.Pin ?? atMs
    let zone = loadZone(ev.Z)
    let by = ev.By == "" ? "me" : ev.By
    let c = Ctx(Ev: ev, UID: uid, Live: live, State: state, Device: ev.D, At: ISO(atMs), AtMs: atMs, NowMs: now, Zone: zone,
                By: by, Via: ev.Via, Key: ev.Key)
    if let extra { c.IfRev = extra.IfRev }
    for d in spec.Domains { c.touched.insert(d) }

    let saved = counters(state)
    var given = p.Obj("num")
    if given == nil, let numbers { given = numbers[uid] }
    let (prov, hasProv) = intOf(p.Get("prov"))
    // A device that isn't the hub numbers what it makes provisionally (p.prov),
    // live and folding alike, until the hub's hub.number gives the real numbers.
    let provisional = given == nil && hasProv && prov != 0
    var start = saved
    if let given {
        for t in given.Keys() {
            let (n, ok) = intOf(given.Get(t))
            if ok, counterPaths[t] != nil { start[t] = n }
        }
    } else if provisional {
        start = provisionalStart(prov)
    }
    c.Num = given
    for t in counterTypes where start[t] != saved[t] {
        writeCounter(state, t, start[t]!)
    }
    func restore() {
        for t in counterTypes where readCounter(state, t) != saved[t] {
            writeCounter(state, t, saved[t]!)
        }
    }

    let value: Any?
    do {
        value = try spec.Apply(state, p, c)
    } catch {
        restore()
        if live { return Result(Outcome: .Inert, Value: error, Touched: []) }
        note(state, uid, "inert", errorText(error))
        return Result(Outcome: .Inert, Value: nil, Touched: [])
    }
    if let u = value as? Unchanged {
        restore()
        if !live { note(state, uid, "already", "") }
        return Result(Outcome: .Unchanged, Value: u.value, Touched: [])
    }

    let after = counters(state)
    let used = Obj()
    let made = Obj()
    for t in counterTypes {
        if after[t] != start[t] {
            used.Set(t, Double(start[t]!))
            made.Set(t, Double(after[t]! - start[t]!))
        }
        if provisional {
            writeCounter(state, t, saved[t]!)
        } else {
            writeCounter(state, t, max(saved[t]!, after[t]!))
        }
    }
    if live, given == nil, !provisional, used.Len() > 0 {
        p.Set("num", used)
    }
    // What the device that wrote it called the things it made, before they had numbers.
    if given != nil, hasProv, prov != 0 {
        let ps = provisionalStart(prov)
        let aliases = state.Obj("meta").Obj("aliases")
        for t in used.Keys() {
            for i in 0..<(after[t]! - start[t]!) {
                aliases.Set(ev.D + ":" + t + ":" + String(ps[t]! + i), Double(start[t]! + i))
            }
        }
    }
    for name in Domains where c.touched.contains(name) {
        let db = state.Obj(name)!
        let (v, _) = intOf(db.Get("version"))
        db.Set("version", Double(v + 1))
        db.Set("updatedAt", ev.At)
        if name == "todos" {
            let (s, ok) = intOf(db.Get("schema"))
            if !ok || s < todoSchema { db.Set("schema", Double(todoSchema)) }
        }
    }
    if provisional, made.Len() > 0 {
        state.Obj("meta").Obj("unnumbered").Set(uid, made)
    } else if !live, given == nil, !provisional, !ev.K.hasPrefix("import."), ev.K != "task.restore", made.Len() > 0 {
        // Something an event made only here, folding, without numbers of its own (a
        // completion from a device that hadn't seen the task repeat): the hub numbers
        // it, so a late event sorting before it can't change its number (src/fold.js).
        state.Obj("meta").Obj("unnumbered").Set(uid, made)
    }
    // Applied after all (a deleted task's edit, when the task is restored).
    state.Obj("meta").Obj("outcomes").Delete(uid)
    return Result(Outcome: .Applied, Value: value, Touched: c.touched)
}

nonisolated(unsafe) private var zones: [String: TimeZone] = [:]
private let zonesLock = NSLock()

func loadZone(_ name: String) -> TimeZone {
    if name == "" { return Local }
    zonesLock.lock()
    defer { zonesLock.unlock() }
    if let z = zones[name] { return z }
    let z = LoadLocation(name) ?? UTC
    zones[name] = z
    return z
}

// MARK: The folder

/// Folds events as they arrive, in any order and any number of times, keeping the
/// state of all of them in the total order. An event that sorts after everything so
/// far is applied on top; one that sorts earlier (a device that was offline) sends
/// the fold back to the last snapshot before it.
public final class Folder {
    public var Every = 2000
    public var Keep = 5
    public var State: Obj = EmptyState()
    public var Order: [Event] = []
    public var Seen: Set<String> = []
    /// uid -> the numbers the hub gave it.
    public var Numbers: [String: Obj] = [:]
    var snapshots: [(pos: Int, state: Obj)] = []

    public init() {}

    private static func sorted(_ events: [Event]) -> [Event] {
        var list = events
        SliceStable(&list) { Compare($0, $1) < 0 }
        return list
    }

    /// Starts again from a whole history.
    public func Load(_ events: [Event]) {
        Order = Folder.sorted(events)
        Seen = []
        Numbers = [:]
        for ev in Order {
            Seen.insert(ev.UID())
            if ev.K == "hub.number" { takeNumbers(ev) }
        }
        snapshots = []
        refold(0)
    }

    /// Starts again from a whole history and the state after its first pos events,
    /// which the caller has checked belongs to it (a checkpoint).
    public func LoadFrom(_ events: [Event], _ pos: Int, _ state: Obj) {
        Order = Folder.sorted(events)
        Seen = []
        Numbers = [:]
        for ev in Order {
            Seen.insert(ev.UID())
            if ev.K == "hub.number" { takeNumbers(ev) }
        }
        // A checkpoint taken before the hub numbered something in it is passed over.
        for uid in state.Obj("meta").Obj("unnumbered").Keys() where Numbers[uid] != nil {
            snapshots = []
            refold(0)
            return
        }
        // So is one before an event the hub numbered later: kept inert with a deleted
        // task, say, it isn't listed as waiting, yet a restore applies it again.
        let cut = min(pos, Order.count)
        let before = Set(Order[..<cut].map { $0.UID() })
        for ev in Order[cut...] where ev.K == "hub.number" {
            for uid in ev.P.Obj("for")?.Keys() ?? [] where before.contains(uid) {
                snapshots = []
                refold(0)
                return
            }
        }
        snapshots = [(pos, CloneObj(state))]
        State = state
        foldFrom(pos)
    }

    func takeNumbers(_ ev: Event) {
        let given = ev.P.Obj("for")
        for uid in given.Keys() {
            if let n = given.Obj(uid) { Numbers[uid] = n }
        }
    }

    /// The last event folded, in order.
    public func Last() -> Event? { Order.last }

    /// Takes in events. It returns the parts of the state that may have changed.
    @discardableResult
    public func Add(_ events: [Event]) -> Set<String> {
        var fresh: [Event] = []
        for ev in events {
            let uid = ev.UID()
            if Seen.contains(uid) { continue }
            Seen.insert(uid)
            fresh.append(ev)
        }
        var touched: Set<String> = []
        if fresh.isEmpty { return touched }
        fresh = Folder.sorted(fresh)

        // Numbers given late to something already folded mean folding again from it.
        var back = -1
        for ev in fresh where ev.K == "hub.number" {
            let given = ev.P.Obj("for")
            for target in given.Keys() {
                guard let n = given.Obj(target) else { continue }
                if let had = Numbers[target], Same(had, n) { continue }
                Numbers[target] = n
                if let i = Order.firstIndex(where: { $0.UID() == target }), back < 0 || i < back {
                    back = i
                }
            }
        }

        if back < 0, Last() == nil || Compare(fresh[0], Last()!) > 0 {
            for ev in fresh {
                Order.append(ev)
                touched.formUnion(apply(ev))
                snapshot()
            }
            return touched
        }
        // Merge in order, then fold again from the first change.
        var from = back >= 0 ? back : Order.count
        for ev in fresh {
            var i = Order.count
            while i > 0, Compare(Order[i - 1], ev) > 0 { i -= 1 }
            Order.insert(ev, at: i)
            if i < from { from = i }
        }
        refold(from)
        return Set(Domains)
    }

    /// Takes an event applied live on a copy of the state, and the copy.
    public func Adopt(_ ev: Event, _ state: Obj) {
        Seen.insert(ev.UID())
        Order.append(ev)
        State = state
        snapshot()
    }

    func apply(_ ev: Event) -> Set<String> {
        ApplyEvent(State, ev, false, Numbers, nil).Touched
    }

    /// The hub's numbers for what other devices made provisionally, as the payload of
    /// a hub.number event, or nil when there is nothing to number.
    public func Numbering() -> Obj? {
        let waiting = State.Obj("meta").Obj("unnumbered")
        if waiting.Len() == 0 { return nil }
        var next = counters(State)
        let given = Obj()
        for ev in Order {
            guard let made = waiting.Obj(ev.UID()) else { continue }
            let nums = Obj()
            for t in made.Keys() {
                let (n, _) = intOf(made.Get(t))
                nums.Set(t, Double(next[t]!))
                next[t]! += n
            }
            given.Set(ev.UID(), nums)
        }
        return Obj("for", given)
    }

    func snapshot() {
        guard Every > 0, Order.count % Every == 0 else { return }
        snapshots.append((Order.count, CloneObj(State)))
        if snapshots.count > Keep { snapshots.removeFirst() }
    }

    func refold(_ from: Int) {
        snapshots = snapshots.filter { $0.pos <= from }
        var start = 0
        if let last = snapshots.last {
            State = CloneObj(last.state)
            start = last.pos
        } else {
            State = EmptyState()
        }
        foldFrom(start)
    }

    func foldFrom(_ start: Int) {
        // Only the last few snapshots are kept, so only those are taken.
        let keepFrom = Order.count - Every * Keep
        var i = start
        while i < Order.count {
            _ = apply(Order[i])
            if Every > 0, (i + 1) % Every == 0, i + 1 > keepFrom {
                snapshots.append((i + 1, CloneObj(State)))
            }
            i += 1
        }
        while snapshots.count > Keep { snapshots.removeFirst() }
    }
}
