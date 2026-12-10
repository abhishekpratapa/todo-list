// Ported from cli/internal/fold/habits.go.
//
// Habits: routines to check in on and the check-ins themselves. The Go port of
// src/habits.js. A check-in is an event; so is a skipped day; undoing either is
// a third event naming what it takes back. Nothing is edited in place, which is
// what lets a device that was offline send its events late and arrive at the
// same answer. Streaks are never stored: Streaks.swift works them out.

import Foundation

public let HabitKinds = ["daily", "days", "weekly"]
public let HabitColors = ["red", "orange", "yellow", "green", "mint", "teal", "blue", "indigo", "purple", "pink", "gray"]
public let HabitSources = ["manual", "notification", "widget", "shortcut", "claude", "health"]

let maxSlots = 6
let defaultDayStart = "03:00"
let keysKept = 20
let maxHistoryDays = 800

let weekShort = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
let weekFull = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]

/// SystemZone is where this machine is, as an IANA name: the zone a read falls
/// back to until some device has said where the user is. The store sets it.
nonisolated(unsafe) public var SystemZone = "UTC"

/// CodedError is a refusal with a code a client can act on: "too_late",
/// "skip_limit", "bar_not_met"... Check is the graduation checklist, when the
/// refusal is that the bar isn't met.
public struct CodedError: Error, CustomStringConvertible {
    public var Code: String
    public var Msg: String
    public var Check: Obj?

    public init(Code: String, Msg: String, Check: Obj? = nil) {
        self.Code = Code
        self.Msg = Msg
        self.Check = Check
    }

    public var description: String { Msg }
}

/// coded is a CodedError. Every use in the Go formats with %s only, so a caller
/// may either interpolate the message itself or pass Go's format and its
/// arguments: with arguments, each %s, %v and %d takes the next one as fmt
/// writes it, and %% is a percent sign.
func coded(_ code: String, _ format: String, _ args: Any?...) -> CodedError {
    if args.isEmpty {
        return CodedError(Code: code, Msg: format)
    }
    var out = ""
    var next = 0
    var chars = format.makeIterator()
    while let ch = chars.next() {
        if ch != "%" {
            out.append(ch)
            continue
        }
        guard let verb = chars.next() else {
            out += "%!(NOVERB)"
            break
        }
        switch verb {
        case "%":
            out += "%"
        case "s", "v", "d":
            if next < args.count {
                out += Sprint(args[next])
                next += 1
            } else {
                out += "%!\(verb)(MISSING)"
            }
        default:
            out += "%" + String(verb)
        }
    }
    return CodedError(Code: code, Msg: out)
}

// MARK: the moment a rule runs at

/// scope is what a rule or a view reads besides the state: now, where this
/// device is, whether views are wanted (not while folding), and the device whose
/// provisional numbers to read.
struct scope {
    var now: Int64
    var here: String
    var live: Bool
    var device: String
    var state: Obj?

    func ref(_ typ: String, _ n: Int) -> Int {
        if n >= 0 || state == nil {
            return n
        }
        let (v, ok) = intOf(state.Obj("meta").Obj("aliases").Get(device + ":" + typ + ":" + String(n)))
        if ok {
            return v
        }
        return n
    }
}

func scopeOf(_ c: Ctx) -> scope {
    var here = c.Ev.Z
    if here == "" {
        here = SystemZone
    }
    return scope(now: c.NowMs, here: here, live: c.Live, device: c.Device, state: c.State)
}

/// Reader answers the reads of habits and aspirations as of a moment: what the
/// API serves, and the conformance suite's queries.
public struct Reader {
    public var State: Obj?
    public var Now: Int64 // milliseconds
    public var Here: String // this device's zone, until a device says where the user is
    public var Device: String // whose provisional numbers a path may name

    public init(State: Obj? = nil, Now: Int64 = 0, Here: String = "", Device: String = "") {
        self.State = State
        self.Now = Now
        self.Here = Here
        self.Device = Device
    }

    func scope() -> TodosFold.scope {
        var here = Here
        if here == "" {
            here = SystemZone
        }
        return TodosFold.scope(now: Now, here: here, live: true, device: Device, state: State)
    }
}

// MARK: reading input

// Go's \d is ASCII only and its $ is the very end of the text; ICU's \d takes any
// digit and its $ also matches before a final newline, hence [0-9] and \z.
let clockRE = MustCompile(#"^([0-9]{1,2}):([0-9]{2})\z"#)

/// cleanTime reads a time of day, "07:30". Times are floating: 07:30 wherever the user is.
func cleanTime(_ field: String, _ value: Any?, _ required: Bool) throws -> Any? {
    if value == nil || (value as? String) == "" {
        if required {
            throw TodoError(Msg: "A \(field) is needed, for example 07:30.")
        }
        return nil
    }
    guard let m = clockRE.FindStringSubmatch(cleanText(value)) else {
        throw TodoError(Msg: "Invalid \(field) \"\(jsString(value))\". Use a time like 07:30 or 21:00.")
    }
    let (h, _) = Atoi(m[1])
    let (mm, _) = Atoi(m[2])
    if h > 23 || mm > 59 {
        throw TodoError(Msg: "Invalid \(field) \"\(jsString(value))\". Use a time like 07:30 or 21:00.")
    }
    return (h < 10 ? "0\(h)" : "\(h)") + ":" + m[2] // %02d
}

/// cleanDays reads days of the week, "mon" or "monday", in week order.
func cleanDays(_ value: Any?) throws -> [Any?] {
    let list = value as? [Any?] ?? []
    var seen: [String: Bool] = [:]
    for d in list {
        let name = ToLower(cleanText(d))
        var i = -1
        for (j, full) in weekFull.enumerated() {
            if ByteLen(name) >= 3 && full.utf8.starts(with: name.utf8) {
                i = j
                break
            }
        }
        if i < 0 {
            throw TodoError(Msg: "Invalid day \"\(jsString(d))\". Use mon, tue, wed, thu, fri, sat or sun.")
        }
        seen[weekShort[i]] = true
    }
    if seen.isEmpty {
        throw TodoError(Msg: #"Say which days, for example ["mon", "wed", "fri"]."#)
    }
    var out: [Any?] = []
    for d in weekShort {
        if seen[d] ?? false {
            out.append(d)
        }
    }
    return out
}

/// pick is one of allowed, lower-cased, without the aliases a task's fields take.
func pick(_ field: String, _ value: Any?, _ allowed: [String]) throws -> String {
    let v = ToLower(cleanText(value))
    if !containsStr(allowed, v) {
        throw TodoError(Msg: "Invalid \(field) \"\(jsString(value))\". Expected one of: \(Join(allowed, ", "))")
    }
    return v
}

func onlyKeys(_ what: String, _ o: Obj?, _ allowed: [String]) throws {
    var unknown: [String] = []
    for k in o.Keys() {
        if !containsStr(allowed, k) {
            unknown.append(k)
        }
    }
    if unknown.isEmpty {
        return
    }
    var s = ""
    if unknown.count > 1 {
        s = "s"
    }
    throw TodoError(Msg: "Unknown \(what) field\(s): \(Join(unknown, ", ")). Allowed: \(Join(allowed, ", ")).")
}

let slugBad = MustCompile(#"[^a-z0-9]+"#)
let slugEnds = MustCompile(#"^-+|-+\z"#)
let slotID = MustCompile(#"^[a-z0-9][a-z0-9-]{0,23}\z"#)

func slug(_ text: String) -> String {
    cut(slugEnds.ReplaceAllString(slugBad.ReplaceAllString(ToLower(text), "-"), ""), 24)
}

let slotFields = ["id", "name", "remind", "from", "until", "nudge"]

func cleanSlots(_ value: Any?) throws -> [Any?] {
    guard let list = value as? [Any?], !list.isEmpty else {
        throw TodoError(Msg: #"A habit needs at least one slot, for example [{ "name": "Morning", "remind": "07:30" }]."#)
    }
    if list.count > maxSlots {
        throw TodoError(Msg: "A habit can have at most \(maxSlots) slots.")
    }
    var seen: [String: Bool] = [:]
    var out: [Any?] = []
    for (i, x) in list.enumerated() {
        guard let raw = x as? Obj else {
            throw TodoError(Msg: #"Each slot must be an object, for example { "name": "Morning", "remind": "07:30" }."#)
        }
        try onlyKeys("slot", raw, slotFields)
        let name = cut(cleanText(raw.Get("name")), 40)
        var id = ToLower(cleanText(raw.Get("id")))
        if id == "" {
            id = slug(name)
        }
        if id == "" {
            if list.count == 1 {
                id = "once"
            } else {
                id = "slot-\(i + 1)"
            }
        }
        if !slotID.MatchString(id) {
            throw TodoError(Msg: "Invalid slot id \"\(jsUndef(raw.Get("id"), raw.Has("id")))\". Use lower-case letters, digits and hyphens.")
        }
        if seen[id] ?? false {
            throw TodoError(Msg: "Two slots are called \"\(id)\".")
        }
        seen[id] = true
        let slot = Obj("id", id, "name", name)
        for f in [(key: "remind", label: "reminder time"), (key: "from", label: "window start"), (key: "until", label: "window end"), (key: "nudge", label: "nudge time")] {
            let v = try cleanTime(f.label, raw.Get(f.key), false)
            slot.Set(f.key, v)
        }
        if (slot.Get("from") == nil) != (slot.Get("until") == nil) {
            throw TodoError(Msg: #"A window needs both "from" and "until"."#)
        }
        out.append(slot)
    }
    return out
}

/// jsUndef is a value in a message as JavaScript writes one that may be missing.
func jsUndef(_ v: Any?, _ present: Bool) -> String {
    if !present {
        return "undefined"
    }
    return jsString(v)
}

func isInteger(_ v: Any?) -> (Int, Bool) {
    guard let f = v as? Double else {
        return (0, false)
    }
    return intOf(f)
}

func cleanHabitSchedule(_ input: Any?) throws -> Obj? {
    guard let `in` = input as? Obj else {
        throw TodoError(Msg: #"A habit needs a schedule, for example { "kind": "daily", "slots": [{ "name": "Morning", "remind": "07:30" }] }."#)
    }
    let kind = try pick("schedule kind", jsUndefOr(`in`, "kind"), HabitKinds)
    if kind == "weekly" {
        try onlyKeys("schedule", `in`, ["kind", "target", "remind"])
        let (target, ok) = isInteger(`in`.Get("target"))
        if !ok || target < 1 || target > 7 {
            throw TodoError(Msg: #""target" is how many days a week, a whole number from 1 to 7."#)
        }
        var remind: Any? = nil
        if let r = `in`.Get("remind") {
            guard let ro = r as? Obj else {
                throw TodoError(Msg: #""remind" must be { "days": [...], "time": "17:30" } or null."#)
            }
            try onlyKeys("reminder", ro, ["days", "time"])
            let days = try cleanDays(ro.Get("days"))
            let t = try cleanTime("reminder time", ro.Get("time"), true)
            remind = Obj("days", days, "time", t)
        }
        return Obj("kind", kind, "target", Double(target), "remind", remind)
    }
    var allowed = ["kind", "slots"]
    if kind == "days" {
        allowed = ["kind", "days", "slots"]
    }
    try onlyKeys("schedule", `in`, allowed)
    var rawSlots = `in`.Get("slots")
    if rawSlots == nil {
        rawSlots = [Obj()] as [Any?]
    }
    let slots = try cleanSlots(rawSlots)
    if kind == "days" {
        let days = try cleanDays(`in`.Get("days"))
        return Obj("kind", kind, "days", days, "slots", slots)
    }
    return Obj("kind", kind, "slots", slots)
}

/// jsUndefOr is a field as JavaScript reads it: a missing one is undefined,
/// which String() writes as "undefined".
func jsUndefOr(_ o: Obj?, _ k: String) -> Any? {
    if !o.Has(k) {
        return "undefined"
    }
    return o.Get(k)
}

/// counted is the part of a schedule that decides whether a day or week counts.
func counted(_ s: Obj?) -> Obj? {
    if s.Str("kind") == "weekly" {
        return Obj("target", s.Get("target"))
    }
    var days: Any? = nil
    if s.Str("kind") == "days" {
        days = Clone(s.Get("days"))
    }
    var ids: [Any?] = []
    for x in s.Arr("slots") {
        ids.append((x as! Obj).Get("id")) // as Go's x.(*Obj), a slot that isn't an object panics
    }
    return Obj("days", days, "slots", ids)
}

func cleanFlag(_ field: String, _ v: Any?) throws -> Bool {
    guard let b = v as? Bool else {
        throw TodoError(Msg: "\"\(field)\" must be true or false.")
    }
    return b
}

/// CleanHabitFields reads the fields of a habit a client may set. Unknown keys are ignored.
public func CleanHabitFields(_ `in`: Obj?) throws -> Obj? {
    let out = Obj()
    if `in`.Has("name") {
        let name = cleanText(`in`.Get("name"))
        if name == "" {
            throw TodoError(Msg: "A habit needs a name")
        }
        out.Set("name", cut(name, 80))
    }
    if `in`.Has("icon") {
        var r = Array(cleanText(`in`.Get("icon")).unicodeScalars)
        if r.count > 8 {
            r = Array(r[..<8]) // an emoji can be several characters
        }
        if r.isEmpty {
            out.Set("icon", nil)
        } else {
            var text = String.UnicodeScalarView()
            text.append(contentsOf: r)
            out.Set("icon", String(text))
        }
    }
    if `in`.Has("color") {
        let c = try pick("color", `in`.Get("color"), HabitColors)
        out.Set("color", c)
    }
    if `in`.Has("dayStart") {
        let d = try cleanTime("day start", `in`.Get("dayStart"), true)
        out.Set("dayStart", d)
    }
    if `in`.Has("schedule") {
        let s = try cleanHabitSchedule(`in`.Get("schedule"))
        out.Set("schedule", s)
    }
    for f in ["paused", "archived"] {
        if `in`.Has(f) {
            let b = try cleanFlag(f, `in`.Get(f))
            out.Set(f, b)
        }
    }
    return out
}

/// HabitFields is the fields of a new habit, cleaned, or a refusal.
public func HabitFields(_ `in`: Obj?) throws -> Obj? {
    let f = try CleanHabitFields(`in`)
    if !f.Has("name") {
        throw TodoError(Msg: "A habit needs a name")
    }
    if !f.Has("schedule") {
        throw TodoError(Msg: #"A habit needs a schedule, for example { "kind": "daily", "slots": [{ "name": "Morning", "remind": "07:30" }] }."#)
    }
    return f
}

// MARK: the list

func habitsDB(_ state: Obj?) -> Obj? { state.Obj("habits") }

func objs(_ list: [Any?]) -> [Obj] {
    var out: [Obj] = []
    out.reserveCapacity(list.count)
    for x in list {
        if let o = x as? Obj {
            out.append(o)
        }
    }
    return out
}

func idOfRaw(_ id: Any?) -> (Int, Bool) {
    switch id {
    case let v as Double:
        return intOf(v)
    case let v as String:
        return numberOf(v)
    default:
        return (0, false)
    }
}

func findHabit(_ db: Obj?, _ id: Any?, _ s: scope) throws -> Obj? {
    var (n, ok) = idOfRaw(id)
    if ok {
        n = s.ref("habit", n)
        for h in objs(db.Arr("habits")) {
            if h.Int("id") == n {
                return h
            }
        }
    }
    throw NotFoundError(Msg: "No habit with id #\(TrimPrefix(idText(id), "#"))")
}

func habitEvents(_ db: Obj?, _ habit: Obj?) -> [Obj] {
    var out: [Obj] = []
    let id = habit.Get("id")
    for e in objs(db.Arr("events")) {
        if Same(e.Get("habit"), id) {
            out.append(e)
        }
    }
    return out
}

/// habitZone is the zone the user is in, as far as anyone has said: the one
/// named by the most recent check-in or zone report, else this device's.
func habitZone(_ db: Obj?, _ s: scope) -> String {
    if let z = db.Obj("zone"), z.Str("name") != "" {
        return z.Str("name")
    }
    return s.here
}

/// parseTime reads a timestamp as Date.parse reads the ones clients send.
func parseTime(_ v: Any?) -> (Int64, Bool) {
    guard let s = v as? String else {
        return (0, false)
    }
    for layout in [RFC3339Nano, "2006-01-02T15:04Z07:00", "2006-01-02"] {
        if let t = try? GoParse(layout, s) {
            return (t.UnixMilli(), true)
        }
    }
    return (0, false)
}

/// moment is when and where something happened: what the client says, or here
/// and now. Something sent late by a device that was offline is judged as of
/// when it happened. It gives (when, zone, named).
func moment(_ `in`: Obj?, _ s: scope, _ zoneOf: () -> String) throws -> (Int64, String, Bool) {
    var when = s.now
    if let at = `in`.Get("at") {
        let (t, ok) = parseTime(at)
        if !ok {
            throw TodoError(Msg: #""at" must be a timestamp, for example 2026-10-12T18:30:00Z."#)
        }
        if t > s.now + 5 * 60_000 {
            throw TodoError(Msg: #""at" is when it happened, so it cannot be in the future."#)
        }
        when = t
    }
    if let z = `in`.Get("zone") {
        guard let name = z as? String, IsZone(name) else {
            throw TodoError(Msg: "Unknown time zone \"\(jsString(z))\". Use a name like America/Chicago.")
        }
        return (when, name, true)
    }
    return (when, zoneOf(), false)
}

/// noteZone: a device said where it is. Later news wins; something delivered
/// late doesn't move the user back to where they were.
func noteZone(_ db: Obj?, _ zone: String, _ when: Int64) {
    if let z = db.Obj("zone") {
        let (at, ok) = parseTime(z.Get("at"))
        if ok && at > when {
            return
        }
    }
    db.Set("zone", Obj("name", zone, "at", ISO(when)))
}

let dayRE = MustCompile(#"^[0-9]{4}-[0-9]{2}-[0-9]{2}\z"#)

/// habitCountedDay is which habit day a change is for: the day it happened,
/// unless `asked` says yesterday, allowed until today ends and no further back.
/// It gives (day, today, backfilled).
func habitCountedDay(_ habit: Obj?, _ when: Int64, _ zone: String, _ asked: Any?) throws -> (String, String, Bool) {
    let day = HabitDay(when, zone, habit.Str("dayStart"))
    let askedText = asked as? String
    if asked == nil || askedText == "today" || askedText == day {
        return (day, day, false)
    }
    let yesterday = AddDays(day, -1)
    if askedText == "yesterday" || askedText == yesterday {
        return (yesterday, day, true)
    }
    guard let a = askedText, dayRE.MatchString(a) else {
        throw TodoError(Msg: #""day" must be a date (YYYY-MM-DD), "today" or "yesterday"."#)
    }
    if a > day {
        throw coded("too_early", "That day hasn’t come yet.")
    }
    throw coded("too_late", "You can log yesterday until the end of today, but no further back.")
}

func inWindow(_ clock: String, _ from: String, _ until: String) -> Bool {
    if !goLess(until, from) {
        return !goLess(clock, from) && goLess(clock, until)
    }
    return !goLess(clock, from) || goLess(clock, until)
}

/// pickSlot is the slot a check-in is for. Named, it is that one. Not named, it
/// is the one still to do: if several are, the one whose window this is, else
/// the earliest. "" when there is nothing left to check in.
func pickSlot(_ habit: Obj?, _ idx: habitIndex, _ day: String, _ asked: Any?, _ when: Int64, _ zone: String) throws -> String {
    let known = objs(habit.Obj("schedule").Arr("slots")) + objs(habit.Arr("retired"))
    let that = dayState(habit, idx, day, day)
    var ids: [String] = []
    if !that.slots.isEmpty {
        for s in that.slots {
            ids.append(s.id)
        }
    } else {
        for s in objs(habit.Obj("schedule").Arr("slots")) {
            ids.append(s.Str("id"))
        }
    }
    let slotNamed = { (id: String) -> Obj? in
        for s in known {
            if s.Str("id") == id {
                return s
            }
        }
        return nil
    }
    if asked != nil {
        let wanted = ToLower(cleanText(asked))
        for x in ids {
            if x.utf8.elementsEqual(wanted.utf8) {
                return x
            }
        }
        for x in ids {
            if let s = slotNamed(x), ToLower(s.Str("name")).utf8.elementsEqual(wanted.utf8) {
                return x
            }
        }
        throw coded("no_such_slot", "\"\(habit.Str("name"))\" has no slot \"\(jsString(asked))\". It has: \(Join(ids, ", ")).")
    }
    var open: [String] = []
    for id in ids {
        if idx.done[day].get(id).isEmpty {
            open.append(id)
        }
    }
    if open.isEmpty {
        return ""
    }
    if open.count < 2 {
        return open[0]
    }
    let (_, clock) = localParts(when, zone)
    for id in open {
        if let s = slotNamed(id), s.Str("from") != "", inWindow(clock, s.Str("from"), s.Str("until")) {
            return id
        }
    }
    return open[0]
}

// MARK: what clients are shown

func sessionView(_ d: Any?) -> Obj? {
    let o = d as! Obj // as Go's d.(*Obj)
    var ids: [Any?] = []
    for e in o.Arr("checkins") {
        ids.append((e as! Obj).Get("id"))
    }
    return Obj("day", o.Get("day"), "done", o.Get("done"), "checkins", ids)
}

/// habitView is a habit as the API shows it: what it is, how today stands, and
/// its streak. While folding, only its id and name, since nobody reads it.
func habitView(_ db: Obj?, _ habit: Obj?, _ s: scope) -> Obj? {
    if !s.live {
        return Obj("id", habit.Get("id"), "name", habit.Get("name"))
    }
    let zone = habitZone(db, s)
    let sum = summarize(habit, habitEvents(db, habit), HabitDay(s.now, zone, habit.Str("dayStart")), zone)
    var paused = false
    for p in objs(habit.Arr("pauses")) {
        if p.Get("to") == nil {
            paused = true
        }
    }
    let out = Obj(
        "id", habit.Get("id"), "name", habit.Get("name"), "icon", habit.Get("icon"), "color", habit.Get("color"),
        "dayStart", habit.Get("dayStart"), "schedule", Clone(habit.Get("schedule")),
        "paused", paused, "archived", habit.Get("archivedAt") != nil,
        "rev", habit.Get("rev"), "createdAt", habit.Get("createdAt"), "updatedAt", habit.Get("updatedAt")
    )
    if isWeekly(habit) {
        out.Set("today", sessionView(sum.today))
        out.Set("yesterday", sessionView(sum.yesterday))
        out.Set("week", sum.week)
        out.Set("lastWeek", sum.lastWeek)
    } else {
        out.Set("today", sum.today)
        out.Set("yesterday", sum.yesterday)
    }
    out.Set("streak", sum.streak)
    out.Set("rates", sum.rates)
    out.Set("skipsLeft", Double(sum.skipsLeft))
    return out
}

// MARK: reading

public extension Reader {
    /// ListHabits is GET /habits: every habit (archived ones only when asked), the
    /// zone the user is in, and the version.
    func ListHabits(_ archived: Bool) -> Obj? {
        let s = scope()
        let db = habitsDB(State)
        var list: [Any?] = []
        for h in objs(db.Arr("habits")) {
            if archived || h.Get("archivedAt") == nil {
                list.append(habitView(db, h, s))
            }
        }
        return CloneObj(Obj("habits", list, "zone", habitZone(db, s), "version", db.Get("version"))) as Obj
    }

    /// Habit is GET /habits/{id}.
    func Habit(_ id: Any?) throws -> Obj? {
        let s = scope()
        let db = habitsDB(State)
        let h = try findHabit(db, id, s)
        return CloneObj(habitView(db, h, s))
    }

    /// HabitHistory is a stretch of a habit's past for a calendar: one character a
    /// day, and the check-ins and skips behind them. The last 365 days unless from
    /// and to say otherwise.
    func HabitHistory(_ id: Any?, _ from: String, _ to: String) throws -> Obj? {
        let s = scope()
        let db = habitsDB(State)
        let habit = try findHabit(db, id, s)
        let today = HabitDay(s.now, habitZone(db, s), habit.Str("dayStart"))
        for x in [(name: "from", v: from), (name: "to", v: to)] {
            if x.v != "" && !dayRE.MatchString(x.v) {
                throw TodoError(Msg: "\"\(x.name)\" must be a date, YYYY-MM-DD.")
            }
        }
        var end = to
        if end == "" {
            end = today
        }
        var start = from
        if start == "" {
            start = AddDays(end, -364)
        }
        if start > end {
            throw TodoError(Msg: #""from" must not be after "to"."#)
        }
        if AddDays(start, maxHistoryDays) < end {
            throw TodoError(Msg: "Ask for at most \(maxHistoryDays) days at a time.")
        }
        let events = habitEvents(db, habit)
        let undone = undoneSet(events)
        let out = Obj("from", start, "to", end, "today", today)
        let cal = calendar(habit, events, start, end, today)
        for k in cal.Keys() {
            out.Set(k, cal.Get(k))
        }
        var list: [Any?] = []
        for e in events {
            if e.Str("kind") == "undo" || e.Str("day") < start || e.Str("day") > end {
                continue
            }
            let x = CloneObj(e)
            let id = e.Get("id") as? Double ?? 0
            x.Set("undone", undone[id] ?? false)
            list.append(x)
        }
        out.Set("events", list)
        return CloneObj(out) as Obj
    }
}

// MARK: the kinds

func initHabits() {
    defineKind("habit.create", Kind(Domains: ["habits"], Apply: { state, p, c in
        try makeHabit(state, p.Obj("fields"), c.By, c.Via, c.Key, scopeOf(c))
    }))
    defineKind("habit.set", Kind(Domains: ["habits"], Apply: applyHabitSet))
    defineKind("habit.delete", Kind(Domains: ["habits"], Apply: applyHabitDelete))
    defineKind("habit.checkin", Kind(Domains: ["habits"], Apply: applyCheckin))
    defineKind("habit.undo", Kind(Domains: ["habits"], Apply: applyHabitUndo))
    defineKind("habit.skip", Kind(Domains: ["habits"], Apply: applySkip))
    defineKind("zone.set", Kind(Domains: ["habits"], Apply: applyZoneSet))
}

func remember(_ o: Obj?, _ key: String) {
    if key == "" {
        return
    }
    var keys = o.Arr("keys") + [key]
    if keys.count > keysKept {
        keys = Array(keys[(keys.count - keysKept)...])
    }
    o.Set("keys", keys)
}

func hasKey(_ o: Obj?, _ key: String) -> Bool {
    for k in o.Arr("keys") {
        if let k = k as? String, k.utf8.elementsEqual(key.utf8) {
            return true
        }
    }
    return false
}

func takeNext(_ db: Obj?, _ counter: String) -> Double {
    let n = db.Num(counter)
    db.Set(counter, n + 1)
    return n
}

/// makeHabit makes a habit from cleaned fields, inside a change: for
/// habit.create, and for an aspiration's graduation. Returns it as clients see
/// it, or Unchanged when a habit was made with this key already.
func makeHabit(_ state: Obj?, _ fields: Obj?, _ by: String, _ via: String, _ key: String, _ s: scope) throws -> Any? {
    let db = habitsDB(state)
    if key != "" {
        for h in objs(db.Arr("habits")) {
            if hasKey(h, key) {
                return Unchanged(value: habitView(db, h, s))
            }
        }
    }
    if fields == nil || fields.Obj("schedule") == nil {
        throw TodoError(Msg: "A habit needs a schedule")
    }
    let ts = ISO(s.now)
    var dayStart = defaultDayStart
    if let d = fields.Get("dayStart") as? String {
        dayStart = d
    }
    let today = HabitDay(s.now, habitZone(db, s), dayStart)
    var color: Any? = "indigo"
    if let c = fields.Get("color") {
        color = c
    }
    let first = Obj("from", today)
    let rule = counted(fields.Obj("schedule"))
    for k in rule.Keys() {
        first.Set(k, rule.Get(k))
    }
    var pauses: [Any?] = []
    if fields.Bool("paused") {
        pauses.append(Obj("from", today, "to", nil))
    }
    let habit = Obj(
        "id", takeNext(db, "nextId"), "name", fields.Get("name"), "icon", fields.Get("icon"), "color", color,
        "dayStart", dayStart, "schedule", CloneObj(fields.Obj("schedule")),
        "retired", [Any?](), "history", [first] as [Any?], "pauses", pauses,
        "archivedAt", nil, "archivedDay", nil, "rev", 1.0, "createdBy", by
    )
    if via != "" {
        habit.Set("createdVia", via)
    }
    habit.Set("createdAt", ts)
    habit.Set("updatedAt", ts)
    var keys: [Any?] = []
    if key != "" {
        keys.append(key)
    }
    habit.Set("keys", keys)
    push(db, "habits", habit)
    return habitView(db, habit, s)
}

func kindChange() -> Error {
    coded("invalid", "A habit counted in days can’t become one counted in weeks, or the other way round: its streak would mean nothing. Make a new habit instead.")
}

/// habitConflict is a change based on a revision the habit is no longer at.
func habitConflict(_ view: Obj?) -> Error {
    ConflictError(Task: view, Msg: "\"\(view.Str("name"))\" has changed since you loaded it (it is now at revision \(jsString(view.Get("rev"))))")
}

/// sameJSON compares the bytes, as Go's string == does (Swift's == on String
/// would take é composed and decomposed as equal).
func sameJSON(_ a: Any?, _ b: Any?) -> Bool { Marshal(a) == Marshal(b) }

/// applySchedule: a changed schedule counts from today on; the days before keep
/// the schedule they had. A new weekly target counts from next week.
func applySchedule(_ habit: Obj?, _ next: Obj?, _ today: String) throws {
    let was = habit.Obj("schedule")
    if isWeekly(habit) != (next.Str("kind") == "weekly") {
        throw kindChange()
    }
    if next.Str("kind") != "weekly" {
        var kept: [String: Bool] = [:]
        for s in objs(next.Arr("slots")) {
            kept[s.Str("id")] = true
        }
        let all = objs(habit.Arr("retired")) + objs(was.Arr("slots"))
        var retired: [Any?] = []
        var seen: [String: Bool] = [:]
        for s in all {
            let id = s.Str("id")
            let first = !(seen[id] ?? false)
            seen[id] = true
            if !(kept[id] ?? false) && first {
                retired.append(s)
            }
        }
        habit.Set("retired", retired)
    }
    habit.Set("schedule", next)
    let history = historyOf(habit)
    var from = today
    if next.Str("kind") == "weekly" && history[0].Str("from") < WeekStart(today) {
        from = AddDays(WeekStart(today), 7)
    }
    var earlier: [Any?] = []
    for r in history {
        if r.Str("from") < from {
            earlier.append(r)
        }
    }
    let rule = counted(next)
    let last = Obj()
    if !earlier.isEmpty {
        let e = earlier[earlier.count - 1] as! Obj
        for k in e.Keys() {
            if k != "from" {
                last.Set(k, e.Get(k))
            }
        }
    }
    if sameJSON(last, rule) {
        habit.Set("history", orEmpty(earlier))
        return
    }
    var start = from
    if earlier.isEmpty {
        start = history[0].Str("from")
    }
    let entry = Obj("from", start)
    for k in rule.Keys() {
        entry.Set(k, rule.Get(k))
    }
    habit.Set("history", orEmpty(earlier) + [entry])
}

/// orEmpty: a Go nil list as an empty one. Swift lists are never nil, so it is
/// the list itself; kept so the code reads as the Go does.
func orEmpty(_ list: [Any?]) -> [Any?] {
    list
}

func setPaused(_ habit: Obj?, _ on: Bool, _ today: String) -> Bool {
    let pauses = objs(habit.Arr("pauses"))
    var open: Obj?
    for p in pauses {
        if p.Get("to") == nil {
            open = p
            break
        }
    }
    if on == (open != nil) {
        return false
    }
    if on {
        push(habit, "pauses", Obj("from", today, "to", nil))
    } else if open!.Str("from") == today {
        // Paused and resumed the same day: as if never.
        var kept: [Any?] = []
        for p in pauses {
            if p !== open {
                kept.append(p)
            }
        }
        habit.Set("pauses", kept)
    } else {
        open!.Set("to", today)
    }
    return true
}

/// setArchived: an archived habit is out of sight with its history kept. If it
/// comes back, the time away reads as a pause.
func setArchived(_ habit: Obj?, _ on: Bool, _ today: String, _ ts: String) -> Bool {
    if on == (habit.Get("archivedAt") != nil) {
        return false
    }
    if on {
        habit.Set("archivedAt", ts)
        habit.Set("archivedDay", today)
        return true
    }
    if let d = habit.Get("archivedDay") as? String, d < today {
        push(habit, "pauses", Obj("from", d, "to", today))
    }
    habit.Set("archivedAt", nil)
    habit.Set("archivedDay", nil)
    return true
}

func applyHabitSet(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = habitsDB(state)
    let fields = p.Obj("fields")
    let habit = try findHabit(db, p.Get("habit"), s)
    if c.Key != "" && hasKey(habit, c.Key) {
        return Unchanged(value: habitView(db, habit, s))
    }
    if let ifRev = c.IfRev, ifRev != habit.Int("rev") {
        throw habitConflict(habitView(db, habit, scope(now: s.now, here: s.here, live: true, device: s.device, state: s.state)))
    }
    if let sch = fields.Obj("schedule"), isWeekly(habit) != (sch.Str("kind") == "weekly") {
        throw kindChange()
    }
    var changed = false
    for f in ["name", "icon", "color", "dayStart"] {
        if !fields.Has(f) || Same(fields.Get(f), habit.Get(f)) {
            continue
        }
        habit.Set(f, Clone(fields.Get(f)))
        changed = true
    }
    let today = HabitDay(s.now, habitZone(db, s), habit.Str("dayStart"))
    if let sch = fields.Obj("schedule"), !sameJSON(sch, habit.Get("schedule")) {
        try applySchedule(habit, CloneObj(sch) as Obj, today)
        changed = true
    }
    if let b = fields.Get("paused") as? Bool, setPaused(habit, b, today) {
        changed = true
    }
    if let b = fields.Get("archived") as? Bool, setArchived(habit, b, today, ISO(s.now)) {
        changed = true
    }
    if !changed {
        return Unchanged(value: habitView(db, habit, s))
    }
    habit.Set("rev", habit.Num("rev") + 1)
    habit.Set("updatedAt", ISO(s.now))
    remember(habit, c.Key)
    return habitView(db, habit, s)
}

func applyHabitDelete(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    var s = scopeOf(c)
    let db = habitsDB(state)
    let habit = try findHabit(db, p.Get("habit"), s)
    if let ifRev = c.IfRev, ifRev != habit.Int("rev") {
        s.live = true
        throw habitConflict(habitView(db, habit, s))
    }
    var keep: [Any?] = []
    for h in objs(db.Arr("habits")) {
        if h !== habit {
            keep.append(h)
        }
    }
    db.Set("habits", keep)
    var events: [Any?] = []
    for e in objs(db.Arr("events")) {
        if !Same(e.Get("habit"), habit.Get("id")) {
            events.append(e)
        }
    }
    db.Set("events", events)
    return Obj("id", habit.Get("id"), "name", habit.Get("name"))
}

func findKeyed(_ list: [Any?], _ key: String, _ kind: String) -> Obj? {
    if key == "" {
        return nil
    }
    for e in objs(list) {
        if e.Str("key").utf8.elementsEqual(key.utf8) && (kind == "" || e.Str("kind") == kind) {
            return e
        }
    }
    return nil
}

func applyCheckin(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = habitsDB(state)
    let habit = try findHabit(db, p.Get("habit"), s)
    if let repeated = findKeyed(db.Arr("events"), c.Key, "") {
        return Unchanged(value: Obj("habit", habitView(db, habit, s), "checkin", repeated))
    }
    if habit.Get("archivedAt") != nil {
        throw coded("archived", "\"\(habit.Str("name"))\" is archived. Bring it back to check in.")
    }
    // What the check-in is for is decided where it is made, and recorded.
    if c.Live {
        let `in` = p.Obj("input") ?? Obj()
        let (when, zone, named) = try moment(`in`, s, { habitZone(db, s) })
        let (day, _, backfilled) = try habitCountedDay(habit, when, zone, `in`.Get("day"))
        var source = "manual"
        if `in`.Get("source") != nil {
            source = try pick("source", `in`.Get("source"), HabitSources)
        }
        var slot: Any? = nil
        if isWeekly(habit) {
            if `in`.Get("slot") != nil {
                throw coded("no_such_slot", "\"\(habit.Str("name"))\" has no slots.")
            }
        } else {
            let id = try pickSlot(habit, indexEvents(habitEvents(db, habit)), day, `in`.Get("slot"), when, zone)
            if id == "" {
                return Unchanged(value: Obj("habit", habitView(db, habit, s), "checkin", nil))
            }
            slot = id
        }
        p.Delete("input")
        p.Set("at", ISO(when))
        p.Set("zone", zone)
        if named {
            p.Set("named", true)
        }
        p.Set("day", day)
        if backfilled {
            p.Set("backfilled", true)
        }
        p.Set("source", source)
        p.Set("slot", slot)
    }
    let day = p.Str("day")
    // Someone who starts a habit today and logs last night's brushing started yesterday.
    let h = historyOf(habit)
    if !h.isEmpty && day < h[0].Str("from") {
        h[0].Set("from", day)
    }
    let checkin = Obj("id", takeNext(db, "nextEventId"), "habit", habit.Get("id"), "kind", "done", "slot", p.Get("slot"),
                      "day", day, "at", p.Get("at"), "zone", p.Get("zone"), "by", c.By)
    if c.Via != "" {
        checkin.Set("via", c.Via)
    }
    checkin.Set("source", p.Get("source"))
    if p.Bool("backfilled") {
        checkin.Set("backfilled", true)
    }
    if c.Key != "" {
        checkin.Set("key", c.Key)
    }
    push(db, "events", checkin)
    if p.Bool("named") {
        let (at, _) = parseTime(p.Get("at"))
        noteZone(db, p.Str("zone"), at)
    }
    return Obj("habit", habitView(db, habit, s), "checkin", checkin)
}

func listOf(_ v: Any?) -> [Any?] {
    switch v {
    case nil:
        return []
    case let x as [Any?]:
        return x
    default:
        return [v]
    }
}

/// jsNumber is Number(v): a string of digits is its number; anything else NaN.
func jsNumber(_ v: Any?) -> Double {
    switch v {
    case let x as Double:
        return x
    case let x as Bool:
        return x ? 1 : 0
    case nil:
        return 0
    case let x as String:
        let t = TrimSpace(x)
        if t == "" {
            return 0
        }
        let (f, ok) = ParseFloat(t)
        if ok {
            return f
        }
    default:
        break
    }
    return nan
}

let nan = Double.nan

func standingOf(_ events: [Obj], _ keep: (Obj) -> Bool) -> [Obj] {
    let undone = undoneSet(events)
    var out: [Obj] = []
    for e in events {
        let id = e.Get("id") as? Double ?? 0
        if keep(e) && !(undone[id] ?? false) {
            out.append(e)
        }
    }
    return out
}

/// targetsOf picks, from the events still standing, the ones an undo names by
/// id or by key.
func targetsOf(_ standing: [Obj], _ idsIn: Any?, _ keysIn: Any?) -> [Obj] {
    var ids: [Double] = []
    for x in listOf(idsIn) {
        ids.append(jsNumber(x))
    }
    var keys: [String] = []
    for x in listOf(keysIn) {
        keys.append(jsString(x))
    }
    var out: [Obj] = []
    for e in standing {
        let id = e.Get("id") as? Double ?? 0
        var hit = false
        for n in ids {
            if n == id {
                hit = true
            }
        }
        let k = e.Str("key")
        if k != "" && keys.contains(where: { $0.utf8.elementsEqual(k.utf8) }) {
            hit = true
        }
        if hit {
            out.append(e)
        }
    }
    return out
}

func idsOf(_ list: [Obj]) -> [Any?] {
    var out: [Any?] = []
    for e in list {
        out.append(e.Get("id"))
    }
    return out
}

func applyHabitUndo(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = habitsDB(state)
    let habit = try findHabit(db, p.Get("habit"), s)
    let result = { () -> Any? in Obj("habit", habitView(db, habit, s)) }
    if findKeyed(db.Arr("events"), c.Key, "") != nil {
        return Unchanged(value: result())
    }
    let events = habitEvents(db, habit)
    let standing = standingOf(events, { e in e.Str("kind") != "undo" })
    if c.Live {
        let `in` = p.Obj("input") ?? Obj()
        let (when, zone, _) = try moment(`in`, s, { habitZone(db, s) })
        var targets: [Obj] = []
        if `in`.Has("checkins") || `in`.Has("keys") {
            targets = targetsOf(standing, `in`.Get("checkins"), `in`.Get("keys"))
        } else {
            let (day, _, _) = try habitCountedDay(habit, when, zone, `in`.Get("day"))
            if truthy(`in`.Get("skip")) {
                var want = day
                if isWeekly(habit) {
                    want = WeekStart(day)
                }
                for e in standing {
                    if e.Str("kind") == "skip" && e.Str("day") == want {
                        targets.append(e)
                    }
                }
            } else {
                var slot = ""
                let named = `in`.Get("slot") != nil && !isWeekly(habit)
                if named {
                    slot = try pickSlot(habit, indexEvents(events), day, `in`.Get("slot"), when, zone)
                }
                for e in standing {
                    if e.Str("kind") == "done" && e.Str("day") == day && (!named || e.Str("slot") == slot) {
                        targets.append(e)
                    }
                }
            }
        }
        if targets.isEmpty {
            return Unchanged(value: result())
        }
        p.Delete("input")
        p.Set("at", ISO(when))
        p.Set("targets", idsOf(targets))
    }
    // Folding, only what still stands is taken back: another device may have taken some back first.
    var targets: [Any?] = []
    for x in p.Arr("targets") {
        var (n, ok) = intOf(x)
        if !ok {
            continue
        }
        n = s.ref("hev", n)
        for e in standing {
            if e.Int("id") == n {
                targets.append(Double(n))
                break
            }
        }
    }
    if targets.isEmpty {
        return Unchanged(value: result())
    }
    let undo = Obj("id", takeNext(db, "nextEventId"), "habit", habit.Get("id"), "kind", "undo", "targets", targets, "at", p.Get("at"), "by", c.By)
    if c.Via != "" {
        undo.Set("via", c.Via)
    }
    if c.Key != "" {
        undo.Set("key", c.Key)
    }
    push(db, "events", undo)
    return result()
}

/// truthy is JavaScript's truth of a value.
func truthy(_ v: Any?) -> Bool {
    switch v {
    case nil:
        return false
    case let x as Bool:
        return x
    case let x as Double:
        return x != 0 && x == x
    case let x as String:
        return x != ""
    default:
        return true
    }
}

func pluralOf(_ n: Int, _ word: String) -> String {
    if n == 1 {
        return "\(n) \(word)"
    }
    return "\(n) \(word)s"
}

func skipLimitText(_ habit: Obj?) -> String {
    let name = habit.Str("name")
    if isWeekly(habit) {
        return "You can skip \(pluralOf(skipWeeks.max, "week")) in any \(skipWeeks.weeks). For a longer break, pause \"\(name)\": its streak waits for you."
    }
    var parts: [String] = []
    for l in skipLimits {
        parts.append("\(pluralOf(l.max, "day")) in any \(l.days)")
    }
    return "You can skip \(Join(parts, " and ")). For a longer break, pause \"\(name)\": its streak waits for you."
}

/// applySkip marks a day (for a habit counted in weeks, a week) as a rest. The
/// limits are judged where the skip is made: two devices that each skip a day
/// while apart both keep theirs, even if together they go over.
func applySkip(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = habitsDB(state)
    let habit = try findHabit(db, p.Get("habit"), s)
    if let repeated = findKeyed(db.Arr("events"), c.Key, "") {
        return Unchanged(value: Obj("habit", habitView(db, habit, s), "skip", repeated))
    }
    if habit.Get("archivedAt") != nil {
        throw coded("archived", "\"\(habit.Str("name"))\" is archived. Bring it back first.")
    }
    if c.Live {
        let `in` = p.Obj("input") ?? Obj()
        let (when, zone, named) = try moment(`in`, s, { habitZone(db, s) })
        var (day, today, _) = try habitCountedDay(habit, when, zone, `in`.Get("day"))
        let idx = indexEvents(habitEvents(db, habit))
        var state: String
        if isWeekly(habit) {
            day = WeekStart(day)
            state = weekState(habit, idx, day, today).state
        } else {
            state = dayState(habit, idx, day, today).state
        }
        if state != "open" {
            return Unchanged(value: Obj("habit", habitView(db, habit, s), "skip", nil))
        }
        if skipRoom(habit, idx, day, today) == 0 {
            throw coded("skip_limit", skipLimitText(habit))
        }
        let reason = cut(cleanText(`in`.Get("reason")), 200)
        p.Delete("input")
        p.Set("at", ISO(when))
        p.Set("zone", zone)
        if named {
            p.Set("named", true)
        }
        p.Set("day", day)
        if reason != "" {
            p.Set("reason", reason)
        }
    }
    let skip = Obj("id", takeNext(db, "nextEventId"), "habit", habit.Get("id"), "kind", "skip", "slot", nil, "day", p.Get("day"),
                   "at", p.Get("at"), "zone", p.Get("zone"), "by", c.By)
    if c.Via != "" {
        skip.Set("via", c.Via)
    }
    let r = p.Str("reason")
    if r != "" {
        skip.Set("reason", r)
    }
    if c.Key != "" {
        skip.Set("key", c.Key)
    }
    push(db, "events", skip)
    if p.Bool("named") {
        let (at, _) = parseTime(p.Get("at"))
        noteZone(db, p.Str("zone"), at)
    }
    return Obj("habit", habitView(db, habit, s), "skip", skip)
}

/// applyZoneSet: a device reports the zone it is in, so "today" follows the user
/// when they travel, even before their next check-in.
func applyZoneSet(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = habitsDB(state)
    let zone = p.Str("zone")
    if let z = db.Obj("zone"), z.Str("name").utf8.elementsEqual(zone.utf8) {
        return Unchanged(value: Obj("zone", zone))
    }
    noteZone(db, zone, s.now)
    return Obj("zone", habitZone(db, s))
}
