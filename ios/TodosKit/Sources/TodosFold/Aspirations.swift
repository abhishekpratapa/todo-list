// Aspirations: the road from "I'd like to type faster" to a habit that sticks.
// Ported from cli/internal/fold/aspirations.go (the Go port of
// src/aspirations.js). A wish is written down and kept; said on enough different
// days it becomes a pre-habit, tried in rounds, each attempt logged; a round that
// meets its bar graduates into a habit, made in the same change. Nothing about
// how a round is going is stored: Trials.swift works it out.

import Foundation

let maxPhrasings = 20
let maxConditions = 12
let maxAspTags = 10

let planFields = ["schedule", "length", "weeks", "time", "place", "conditions", "cue", "minimum", "bar"]
let barFields = ["minRate", "minAttempts", "anchor", "anchorShare", "windowMinutes", "maxWindows"]
let gradFields = ["name", "icon", "color", "schedule", "dayStart"]
let attemptFields = ["outcome", "at", "zone", "date", "day", "place", "conditions", "tags", "note"]

// MARK: validation

/// squash is cleanText in src/aspirations.js: trimmed, runs of spaces made one.
func squash(_ v: Any?) -> String {
    if v == nil {
        return ""
    }
    return Join(Fields(jsString(v)), " ")
}

func wholeNumber(_ field: String, _ value: Any?, _ lo: Int, _ hi: Int) throws -> Double {
    guard let v = value as? Double, v == trunc(v), !(v < Double(lo)), !(v > Double(hi)) else {
        throw TodoError(Msg: "\"\(field)\" must be a whole number from \(lo) to \(hi).")
    }
    return v
}

func fraction(_ field: String, _ value: Any?) throws -> Double {
    guard let v = value as? Double, v > 0, !(v > 1) else {
        throw TodoError(Msg: "\"\(field)\" must be a number above 0 and at most 1, for example 0.8.")
    }
    return round4(v)
}

/// cleanPlanSchedule is how often a plan asks: "daily", { kind: "days", days },
/// or { kind: "weekly", target }.
func cleanPlanSchedule(_ input: Any?) throws -> Obj? {
    var raw = input as? Obj
    if let s = input as? String {
        raw = Obj("kind", s)
    }
    guard let raw else {
        throw TodoError(Msg: #""schedule" must be "daily", { "kind": "days", "days": ["mon", "wed"] } or { "kind": "weekly", "target": 4 }."#)
    }
    let kind = ToLower(squash(raw.Get("kind")))
    switch kind {
    case "daily":
        try onlyKeys("schedule", raw, ["kind"])
        return Obj("kind", kind)
    case "days":
        try onlyKeys("schedule", raw, ["kind", "days"])
        let days = try cleanDays(raw.Get("days"))
        return Obj("kind", kind, "days", days)
    case "weekly":
        try onlyKeys("schedule", raw, ["kind", "target"])
        let t = try wholeNumber("target", raw.Get("target"), 1, 7)
        return Obj("kind", kind, "target", t)
    default:
        throw TodoError(Msg: "Invalid schedule kind \"\(jsUndef(raw.Get("kind"), raw.Has("kind")))\". Expected one of: daily, days, weekly")
    }
}

func cleanBar(_ input: Any?, _ base: Obj?) throws -> Obj? {
    guard let `in` = input as? Obj else {
        throw TodoError(Msg: #""bar" must be an object, for example { "minRate": 0.8, "anchor": "time" }."#)
    }
    try onlyKeys("bar", `in`, barFields)
    let bar = CloneObj(orObj(base))
    var err: Error?
    // As the Go's set(k, v, e): the first error is kept, and nothing is set after it.
    func set(_ k: String, _ f: () throws -> Double) {
        var v = 0.0
        var e: Error?
        do { v = try f() } catch { e = error }
        if err == nil {
            err = e
            if e == nil {
                bar.Set(k, v)
            }
        }
    }
    if `in`.Has("minRate") {
        set("minRate") { try fraction("minRate", `in`.Get("minRate")) }
    }
    if `in`.Has("minAttempts") {
        set("minAttempts") { try wholeNumber("minAttempts", `in`.Get("minAttempts"), 0, 120) }
    }
    if err == nil && `in`.Has("anchor") {
        let a = ToLower(squash(`in`.Get("anchor")))
        if !containsStr(Anchors, a) {
            throw TodoError(Msg: "Invalid anchor \"\(jsString(`in`.Get("anchor")))\". Expected one of: \(Join(Anchors, ", "))")
        }
        bar.Set("anchor", a)
    }
    if `in`.Has("anchorShare") {
        set("anchorShare") { try fraction("anchorShare", `in`.Get("anchorShare")) }
    }
    if `in`.Has("windowMinutes") {
        set("windowMinutes") { try wholeNumber("windowMinutes", `in`.Get("windowMinutes"), 5, 180) }
    }
    if `in`.Has("maxWindows") {
        set("maxWindows") { try wholeNumber("maxWindows", `in`.Get("maxWindows"), 1, 6) }
    }
    if let err {
        throw err
    }
    return bar
}

func orObj(_ o: Obj?) -> Obj {
    if let o {
        return o
    }
    return Obj()
}

func cleanName(_ field: String, _ value: Any?, _ most: Int) throws -> String {
    var name = ToLower(squash(value))
    if name.utf8.first == UInt8(ascii: "#") { // strings.TrimPrefix, by byte
        name = ByteSlice(name, 1)
    }
    if name == "" {
        throw TodoError(Msg: "A \(field) needs a name.")
    }
    if len16(name) > most {
        throw TodoError(Msg: "A \(field) can be at most \(most) characters: \"\(name)\".")
    }
    return name
}

func cleanConditionNames(_ value: Any?) throws -> [Any?] {
    guard let list = value as? [Any?] else {
        throw TodoError(Msg: #""conditions" must be a list of names, for example ["slept well", "after coffee"]."#)
    }
    let names = wordSet(has: [:])
    for v in list {
        let n = try cleanName("condition", v, 40)
        names.add(n)
    }
    if names.list.count > maxConditions {
        throw TodoError(Msg: "A plan can track at most \(maxConditions) conditions.")
    }
    return strList(names.list)
}

/// CleanPlan is a plan, as input changes base (a whole plan): what it leaves out
/// stays as it was. Public for the server, which checks a plan before sending it.
public func CleanPlan(_ input: Any?, _ base: Obj?) throws -> Obj? {
    if input == nil {
        return base
    }
    guard let `in` = input as? Obj else {
        throw TodoError(Msg: #"A plan must be an object, for example { "schedule": "daily", "length": 14 }."#)
    }
    try onlyKeys("plan", `in`, planFields)
    // { cue: null, minimum: null, ...base, bar: { ...base.bar } }
    let plan = Obj("cue", nil, "minimum", nil)
    for k in base.Keys() {
        plan.Set(k, base.Get(k))
    }
    plan.Set("bar", CloneObj(orObj(base.Obj("bar"))) as Obj)
    if `in`.Has("schedule") {
        let s = try cleanPlanSchedule(`in`.Get("schedule"))
        plan.Set("schedule", s)
    }
    if `in`.Has("weeks") && `in`.Has("length") {
        throw TodoError(Msg: #"Give "length" (days) or "weeks", not both."#)
    }
    if `in`.Has("weeks") {
        let w = try wholeNumber("weeks", `in`.Get("weeks"), 1, 17)
        plan.Set("length", w * 7)
    }
    if `in`.Has("length") {
        let l = try wholeNumber("length", `in`.Get("length"), 3, 120)
        plan.Set("length", l)
    }
    if `in`.Has("time") {
        let t = try cleanTime("time", `in`.Get("time"), false)
        plan.Set("time", t)
    }
    if `in`.Has("place") {
        plan.Set("place", orNull(cut(squash(`in`.Get("place")), 60)))
    }
    if `in`.Has("conditions") {
        var c = `in`.Get("conditions")
        if c == nil {
            c = [Any?]()
        }
        let names = try cleanConditionNames(c)
        plan.Set("conditions", names)
    }
    if `in`.Has("cue") {
        let c = `in`.Get("cue")
        if c == nil || squash(c) == "" {
            plan.Set("cue", nil)
        } else {
            let name = try cleanName("cue", c, 40)
            plan.Set("cue", name)
        }
    }
    if `in`.Has("minimum") {
        plan.Set("minimum", orNull(cut(squash(`in`.Get("minimum")), 120)))
    }
    if `in`.Has("bar") {
        let b = try cleanBar(`in`.Get("bar"), plan.Obj("bar"))
        plan.Set("bar", b)
    }
    // A cue is noted on each attempt as a condition, so it is tracked like one.
    let cue = plan.Str("cue")
    if cue != "" {
        let conds = plan.Arr("conditions")
        if !containsStr(strs(conds), cue) {
            if conds.count >= maxConditions {
                throw TodoError(Msg: "A plan can track at most \(maxConditions) conditions, its cue included.")
            }
            plan.Set("conditions", conds + [cue as Any?])
        }
    }
    if plan.Obj("bar").Str("anchor") == "cue" && plan.Str("cue") == "" {
        throw TodoError(Msg: #"A cue anchor needs a cue in the plan, for example "after coffee"."#)
    }
    if plan.Obj("schedule").Str("kind") == "weekly" && fmod(plan.Num("length"), 7) != 0 {
        throw TodoError(Msg: "A plan counted in weeks runs whole weeks: 7, 14, 21 days and so on, not \(jsString(plan.Get("length"))).")
    }
    return plan
}

func orNull(_ s: String) -> Any? {
    if s == "" {
        return nil
    }
    return s
}

/// DefaultPlan is the plan a new pre-habit starts with, from the settings in force.
public func DefaultPlan(_ state: Obj?) -> Obj? { planFrom(settingsOf(state.Obj("aspirations"))) }

func aspDB(_ state: Obj?) -> Obj? { state.Obj("aspirations") }

/// findAsp is an aspiration by its id ("12", "#12", 12), or not found.
func findAsp(_ db: Obj?, _ id: Any?, _ s: scope) throws -> Obj? {
    let raw = jsText(id)
    var n = jsNumber(TrimPrefix(raw, "#"))
    if let f = id as? Double {
        n = f
    }
    if n == trunc(n) && n < 0 {
        n = Double(s.ref("asp", GoInt(n)))
    }
    for a in objs(db.Arr("aspirations")) {
        if a.Num("id") == n && a.Get("id") != nil {
            return a
        }
    }
    throw NotFoundError(Msg: "No aspiration with id #\(raw)")
}

func aspEvents(_ db: Obj?, _ asp: Obj?) -> [Obj] {
    var out: [Obj] = []
    for e in objs(db.Arr("events")) {
        if jsSame(e.Get("aspiration"), asp.Get("id")) {
            out.append(e)
        }
    }
    return out
}

func checkAspRev(_ db: Obj?, _ asp: Obj?, _ ifRev: Int?, _ s: scope) throws {
    if let ifRev, Double(ifRev) != asp.Num("rev") {
        let v = aspView(db, asp, false, s)
        throw ConflictError(Task: v, Msg: "\"\(jsString(asp.Get("title")))\" has changed since you loaded it (it is now at revision \(jsString(asp.Get("rev"))))")
    }
}

// MARK: where and when

/// aspZone is the zone the user is in, as far as any device has said: the
/// latest report here or in the habits, else this device's. Habits and
/// aspirations then agree on what day it is.
func aspZone(_ db: Obj?, _ s: scope) -> String {
    var list: [Obj] = []
    if let z = db.Obj("zone") {
        list.append(z)
    }
    if let z = s.state.Obj("habits").Obj("zone") {
        list.append(z)
    }
    var latest: Obj? = nil
    if !list.isEmpty {
        latest = list[0]
    }
    if list.count == 2 {
        let (a, okA) = parseTime(list[0].Get("at"))
        let (b, okB) = parseTime(list[1].Get("at"))
        if okA && okB && b > a {
            latest = list[1]
        }
    }
    if let latest {
        if let name = latest.Get("name") as? String {
            return name
        }
        if latest.Get("name") != nil {
            return jsString(latest.Get("name"))
        }
    }
    return s.here
}

func aspToday(_ db: Obj?, _ s: scope) -> String { HabitDay(s.now, aspZone(db, s), ruleDayStart) }

/// aspCountedDay is which day an attempt is for: the day it happened, or
/// yesterday if asked, until today ends.
func aspCountedDay(_ when: Int64, _ zone: String, _ asked: Any?) throws -> (String, Bool) {
    let day = HabitDay(when, zone, ruleDayStart)
    if asked == nil || (asked as? String) == "today" || (asked as? String) == day {
        return (day, false)
    }
    let yesterday = AddDays(day, -1)
    if (asked as? String) == "yesterday" || (asked as? String) == yesterday {
        return (yesterday, true)
    }
    guard let a = asked as? String, dayRE.MatchString(a) else {
        throw TodoError(Msg: #""date" must be a date (YYYY-MM-DD), "today" or "yesterday"."#)
    }
    if a > day {
        throw coded("too_early", "That day hasn’t come yet.")
    }
    throw coded("too_late", "You can log yesterday until the end of today, but no further back.")
}

// MARK: what clients are shown

func currentRound(_ asp: Obj?) -> Obj? {
    if asp.Str("stage") != "prehabit" {
        return nil
    }
    let rounds = objs(asp.Arr("rounds"))
    if rounds.isEmpty {
        return nil
    }
    return rounds[rounds.count - 1]
}

func roundEvents(_ events: [Obj], _ round: Obj?) -> [Obj] {
    var out: [Obj] = []
    for e in events {
        let k = e.Str("kind")
        if (k == "attempt" && jsSame(e.Get("round"), round.Get("n"))) || k == "undo" {
            out.append(e)
        }
    }
    return out
}

func expressions(_ events: [Obj]) -> [Obj] {
    var out: [Obj] = []
    for e in events where e.Str("kind") == "express" {
        out.append(e)
    }
    return out
}

func saidOf(_ asp: Obj?, _ events: [Obj], _ day: String, _ settings: Obj?) -> Obj? {
    let ex = expressions(events)
    let all = wordSet(has: [:])
    for e in ex {
        all.add(e.Str("day"))
    }
    var dates = all.list
    dates.sort(by: goLess)
    var lastDay: Any? = nil, last: Any? = nil
    if !dates.isEmpty {
        lastDay = dates[dates.count - 1]
    }
    if !ex.isEmpty {
        last = ex[ex.count - 1].Get("at")
    }
    return Obj("days", Double(saidDays(ex, day, asp.Get("since"), settings.Int("promote.window")).count),
               "needed", settings.Get("promote.days"), "window", settings.Get("promote.window"),
               "times", Double(ex.count), "dates", strList(dates), "lastDay", lastDay, "last", last)
}

/// fadedOn: a wish not said again for wish.fade days fades from the list. One
/// waiting its turn to be tested doesn't.
func fadedOn(_ asp: Obj?, _ lastDay: Any?, _ day: String, _ settings: Obj?) -> Bool {
    let fade = settings.Num("wish.fade")
    let ld = lastDay as? String ?? ""
    return asp.Str("stage") == "wish" && !truthy(asp.Get("queued")) && fade > 0 && ld != "" && ld < AddDays(day, -GoInt(fade))
}

/// dayViewOfRound is today or yesterday as a pre-habit's buttons see it.
func dayViewOfRound(_ round: Obj?, _ byDay: [String: Obj], _ day: String) -> Obj? {
    let stopped = round.Str("stopped")
    let inside = day >= round.Str("start") && day <= round.Str("end") && !(stopped != "" && day > stopped)
    let plan = round.Obj("plan")
    let asked = inside && (plan.Obj("schedule").Str("kind") == "weekly" || asks(plan, day))
    let a = byDay[day]
    var outcome: Any? = nil
    if let a {
        outcome = a.Get("outcome")
    }
    let out = Obj("day", day, "asked", asked, "outcome", outcome)
    if let a {
        out.Set("attempt", a.Get("id"))
    }
    return out
}

/// remindAt is when a pre-habit reminds, on the clock: its intended time less
/// the lead, or nil without a time or with reminders off.
func remindAt(_ plan: Obj?, _ settings: Obj?) -> Any? {
    let t = plan.Str("time")
    if t == "" || !truthy(settings.Get("reminder.on")) || ByteLen(t) < 5 {
        return nil
    }
    var m = minutesOfTime(t) - settings.Int("reminder.lead")
    m = ((m % 1440) + 1440) % 1440
    return clockOf(m)
}

/// copyIf copies a field that is there; JSON leaves out one that isn't.
func copyIf(_ to: Obj?, _ from: Obj?, _ k: String) {
    if from.Has(k) {
        to.Set(k, from.Get(k))
    }
}

func findLast(_ events: [Obj], _ f: (Obj) -> Bool) -> Obj? {
    var i = events.count - 1
    while i >= 0 {
        if f(events[i]) {
            return events[i]
        }
        i -= 1
    }
    return nil
}

/// aspView is an aspiration as the API shows it. With detail, every round worked
/// out in full, and the attempts behind them. While folding, only who it is.
func aspView(_ db: Obj?, _ asp: Obj?, _ detail: Bool, _ s: scope) -> Obj? {
    if !s.live {
        return Obj("id", asp.Get("id"), "title", asp.Get("title"), "stage", asp.Get("stage"))
    }
    let events = aspEvents(db, asp)
    let day = aspToday(db, s)
    let settings = settingsOf(db)
    let said = saidOf(asp, events, day, settings)
    let out = Obj()
    for k in ["id", "title", "phrasings", "stage", "note", "plan"] {
        copyIf(out, asp, k)
    }
    let plan = asp.Obj("plan")
    if plan != nil {
        out.Set("planLine", planLine(plan))
    } else {
        out.Set("planLine", nil)
    }
    if let b = plan.Get("bar") {
        out.Set("bar", b)
    } else {
        out.Set("bar", barFrom(settings))
    }
    copyIf(out, asp, "habitId")
    out.Set("queued", asp.Get("queued"))
    out.Set("faded", fadedOn(asp, said.Get("lastDay"), day, settings))
    for k in ["rev", "createdAt", "updatedAt"] {
        copyIf(out, asp, k)
    }
    out.Set("said", said)
    let title = asp.Str("title")
    if let round = currentRound(asp) {
        let re = roundEvents(events, round)
        let a = analyzeRound(round, re, day, title)
        let byDay = indexAttempts(re)
        let began = findLast(events) { e in
            let k = e.Str("kind")
            return (k == "promote" || k == "revise") && jsSame(e.Get("round"), round.Get("n"))
        }
        let r = a.summaryObj()
        r.Set("plan", round.Get("plan"))
        r.Set("tuning", round.Get("tuning"))
        r.Set("check", a.check)
        r.Set("suggestion", a.suggestion)
        if let began {
            r.Set("began", began.Get("kind"))
            r.Set("startedAt", began.Get("at"))
        } else {
            r.Set("began", nil)
            r.Set("startedAt", nil)
        }
        out.Set("round", r)
        out.Set("today", dayViewOfRound(round, byDay, day))
        out.Set("yesterday", dayViewOfRound(round, byDay, AddDays(day, -1)))
        out.Set("remind", remindAt(round.Obj("plan"), settings))
        var lastPlace: Any? = nil
        if let e = findLast(events, { e in e.Str("kind") == "attempt" && truthy(e.Get("place")) }) {
            lastPlace = e.Get("place")
        }
        out.Set("lastPlace", lastPlace)
    }
    if !detail {
        return out
    }
    let undone = undoneSet(events)
    var rounds: [Any?] = []
    for r in objs(asp.Arr("rounds")) {
        let o = analyzeRound(r, roundEvents(events, r), day, title).obj()
        o.Set("stopped", r.Get("stopped"))
        o.Set("tuning", r.Get("tuning"))
        rounds.append(o)
    }
    out.Set("rounds", rounds)
    var attempts: [Any?] = []
    var history: [Any?] = []
    for e in events {
        switch e.Str("kind") {
        case "attempt":
            let x = CloneObj(e)
            x.Set("undone", undone[e.Num("id")] ?? false)
            attempts.append(x)
        case "express", "undo":
            break
        default:
            history.append(e)
        }
    }
    out.Set("attempts", attempts)
    out.Set("history", history)
    return out
}

let stageRankList = ["prehabit": 0, "wish": 1, "habit": 2, "dropped": 3]

/// aspLess orders the list: wishes most said first, then most recently said;
/// the rest oldest first.
func aspLess(_ a: Obj?, _ b: Obj?) -> Bool { aspOrder(a, b) < 0 }

func aspOrder(_ a: Obj?, _ b: Obj?) -> Double {
    let sa = a.Str("stage"), sb = b.Str("stage")
    if sa != sb {
        return Double((stageRankList[sa] ?? 0) - (stageRankList[sb] ?? 0))
    }
    let qa = truthy(a.Get("queued")), qb = truthy(b.Get("queued"))
    if sa == "wish" && qa != qb {
        if qa {
            return -1
        }
        return 1
    }
    if sa == "wish" && qa {
        let c = localeCompare(a.Str("queued"), b.Str("queued"))
        if c != 0 {
            return Double(c)
        }
        return a.Num("id") - b.Num("id")
    }
    if sa == "wish" {
        let d = b.Obj("said").Num("days") - a.Obj("said").Num("days")
        if d != 0 {
            return d
        }
        let c = localeCompare(jsString(b.Obj("said").Get("last")), jsString(a.Obj("said").Get("last")))
        if c != 0 {
            return Double(c)
        }
    }
    return a.Num("id") - b.Num("id")
}

// MARK: reading

public extension Reader {
    /// ListAspirations is GET /aspirations. stage is one stage, a list, "all", or
    /// nil for pre-habits and habits. Faded wishes only when faded is true or the
    /// stage is "all"; wishes is how many there are, faded ones aside.
    func ListAspirations(_ stage: Any?, _ faded: Any?) throws -> Obj? {
        let s = self.scope()
        let db = aspDB(State)
        var wanted: [String] = []
        if stage == nil || (stage as? String) == "" {
            wanted = ["prehabit", "habit"]
        } else if (stage as? String) == "all" {
            wanted = Stages
        } else {
            for x in listOf(stage) {
                for part in Split(jsString(x), ",") {
                    let w = ToLower(squash(part))
                    if w != "" {
                        wanted.append(w)
                    }
                }
            }
        }
        for w in wanted where !containsStr(Stages, w) {
            throw TodoError(Msg: "Invalid stage \"\(w)\". Expected one of: \(Join(Stages, ", ")), all")
        }
        var all: [Obj?] = []
        for a in objs(db.Arr("aspirations")) {
            if containsStr(wanted, a.Str("stage")) || a.Str("stage") == "wish" {
                all.append(aspView(db, a, false, s))
            }
        }
        let withFaded = (faded as? Bool) == true || (faded as? String) == "true" || (stage as? String) == "all"
        var wishes = 0, fadedN = 0
        var shown: [Obj?] = []
        for a in all {
            if a.Str("stage") == "wish" {
                if a.Bool("faded") {
                    fadedN += 1
                } else {
                    wishes += 1
                }
            }
            if containsStr(wanted, a.Str("stage")) && (withFaded || !a.Bool("faded")) {
                shown.append(a)
            }
        }
        SliceStable(&shown) { x, y in aspLess(x, y) }
        var list: [Any?] = []
        for a in shown {
            list.append(a)
        }
        let out: Obj = Obj("aspirations", list, "wishes", Double(wishes), "faded", Double(fadedN), "zone", aspZone(db, s), "version", db.Get("version"))
        return CloneObj(out) as Obj
    }

    /// Aspiration is GET /aspirations/{id}: in full.
    func Aspiration(_ id: Any?) throws -> Obj? {
        let s = self.scope()
        let db = aspDB(State)
        let a = try findAsp(db, id, s)
        return CloneObj(aspView(db, a, true, s))
    }

    /// PreviewExpress is what saying text now would do, without writing anything.
    func PreviewExpress(_ text: Any?) throws -> Obj? {
        let s = self.scope()
        let db = aspDB(State)
        var t = ""
        if text != nil {
            t = jsString(text)
        }
        if wordsOf(t).list.isEmpty {
            return Obj("match", nil, "days", 0.0, "saidToday", false, "promotes", false, "line", nil)
        }
        let set = settingsOf(db)
        let found = bestMatch(t, candidates(db), set.Num("match.similarity"))
        let day = aspToday(db, s)
        let need = set.Int("promote.days")
        guard let found else {
            return Obj("match", nil, "days", 0.0, "saidToday", false, "promotes", need <= 1, "line", previewLine(nil, 0, false, need))
        }
        let asp = try findAsp(db, found.id, s)
        let ex = expressions(aspEvents(db, asp))
        let dropped = asp.Str("stage") == "dropped"
        var since = asp.Get("since")
        if dropped {
            since = day
        }
        var days = 0
        if !dropped {
            days = saidDays(ex, day, since, set.Int("promote.window")).count
        }
        var saidToday = false
        if !dropped {
            for e in ex where e.Str("day") == day {
                saidToday = true
            }
        }
        let promotes = asp.Str("stage") == "wish" && !truthy(asp.Get("queued")) && !saidToday && days + 1 >= need
        var line = previewLine(asp, days, saidToday, need)
        if truthy(asp.Get("queued")) {
            line = "A wish: “\(asp.Str("title"))”, waiting its turn to be tested. It will be noted."
        }
        return Obj("match", Obj("id", asp.Get("id"), "title", asp.Get("title"), "stage", asp.Get("stage")),
                   "days", Double(days), "saidToday", saidToday, "promotes", promotes, "line", line)
    }
}

func candidates(_ db: Obj?) -> [candidate] {
    var out: [candidate] = []
    for a in objs(db.Arr("aspirations")) {
        let texts = [a.Str("title")] + strs(a.Get("phrasings"))
        out.append(candidate(id: a.Num("id"), stage: a.Str("stage"), texts: texts))
    }
    return out
}

func timesText(_ n: Int) -> String {
    switch n {
    case 1:
        return "once"
    case 2:
        return "twice"
    default:
        return "on \(n) days"
    }
}

func previewLine(_ asp: Obj?, _ days: Int, _ saidToday: Bool, _ need: Int) -> String {
    guard let asp else {
        return "A new wish. Said on \(need) different days, it becomes a pre-habit."
    }
    let title = asp.Str("title")
    switch asp.Str("stage") {
    case "prehabit":
        return "Already a pre-habit: “\(title)”. It will be noted."
    case "habit":
        return "Already a habit: “\(title)”. It will be noted."
    case "dropped":
        return "“\(title)” was dropped. This brings it back as a wish."
    default:
        break
    }
    var left = need - days
    if !saidToday {
        left -= 1
    }
    var today = ""
    if saidToday {
        today = ", today included"
    }
    let before = "A wish: “\(title)”. Said \(timesText(days)) before\(today)"
    if left <= 0 {
        return before + "; this makes it a pre-habit."
    }
    var more = "\(left) more days"
    if left == 1 {
        more = "once more"
    }
    var other = ""
    if saidToday {
        other = " on another day"
    }
    return "\(before); \(more)\(other) and it becomes a pre-habit."
}

// MARK: expressing

let endPunct = MustCompile(#"[.!?]+$"#)

func sameWords(_ a: Any?, _ b: Any?) -> Bool {
    // Go compares the bytes.
    endPunct.ReplaceAllString(ToLower(squash(a)), "").utf8.elementsEqual(endPunct.ReplaceAllString(ToLower(squash(b)), "").utf8)
}

func addPhrasing(_ asp: Obj?, _ text: Any?) -> Bool {
    if !truthy(text) {
        return false
    }
    for p in asp.Arr("phrasings") where sameWords(p, text) {
        return false
    }
    var list = asp.Arr("phrasings") + [text]
    if list.count > maxPhrasings {
        list = Array(list[(list.count - maxPhrasings)...])
    }
    asp.Set("phrasings", list)
    return true
}

/// startRound starts the next round with plan, recording the settings it
/// starts with: it keeps them to its end, whatever changes meanwhile.
func startRound(_ asp: Obj?, _ plan: Obj?, _ day: String, _ settings: Obj?) -> Double {
    let rounds = objs(asp.Arr("rounds"))
    var n = 1.0
    if !rounds.isEmpty {
        n = rounds[rounds.count - 1].Num("n") + 1
    }
    asp.Set("plan", plan)
    asp.Set("queued", nil)
    push(asp, "rounds", Obj("n", n, "plan", CloneObj(plan), "start", day, "end", roundEnd(day, plan),
                            "outcome", nil, "closedOn", nil, "stopped", nil, "why", nil, "tuning", roundSnapshot(settings)))
    return n
}

func running(_ db: Obj?) -> Int {
    var n = 0
    for a in objs(db.Arr("aspirations")) where a.Str("stage") == "prehabit" {
        n += 1
    }
    return n
}

/// startQueued starts the wishes waiting their turn, first queued first, while
/// there is room for another pre-habit.
@discardableResult
func startQueued(_ db: Obj?, _ by: String, _ via: String, _ s: scope) -> [Any?] {
    let settings = settingsOf(db)
    var waiting: [Obj] = []
    for a in objs(db.Arr("aspirations")) where a.Str("stage") == "wish" && truthy(a.Get("queued")) {
        waiting.append(a)
    }
    SliceStable(&waiting) { x, y in
        let c = localeCompare(x.Str("queued"), y.Str("queued"))
        if c != 0 {
            return c < 0
        }
        return x.Num("id") < y.Num("id")
    }
    var started: [Any?] = []
    for asp in waiting {
        if Double(running(db)) >= settings.Num("queue.max") {
            break
        }
        let n = startRound(asp, nextPlan(asp, settings), aspToday(db, s), settings)
        asp.Set("stage", "prehabit")
        lifecycle(db, asp, "promote", ["from", "wish", "to", "prehabit", "round", n, "auto", true, "fromQueue", true], s.now, by, via, "")
        touch(asp, s)
        started.append(asp.Get("id"))
    }
    return started
}

/// closeRound closes the round under way. last is the last day it ran.
func closeRound(_ asp: Obj?, _ outcome: String, _ day: String, _ last: String, _ why: Any?) {
    let rounds = objs(asp.Arr("rounds"))
    if rounds.isEmpty {
        return
    }
    let round = rounds[rounds.count - 1]
    if truthy(round.Get("outcome")) {
        return
    }
    round.Set("outcome", outcome)
    round.Set("closedOn", day)
    if last < round.Str("end") {
        round.Set("stopped", last)
    } else {
        round.Set("stopped", nil)
    }
    if truthy(why) {
        round.Set("why", why)
    } else {
        round.Set("why", nil)
    }
}

@discardableResult
func lifecycle(_ db: Obj?, _ asp: Obj?, _ kind: String, _ fields: [Any?], _ when: Int64, _ by: String, _ via: String, _ key: String) -> Obj? {
    let e = Obj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", kind)
    var i = 0
    while i + 1 < fields.count {
        e.Set(fields[i] as! String, fields[i + 1])
        i += 2
    }
    e.Set("at", ISO(when))
    e.Set("by", by)
    if via != "" {
        e.Set("via", via)
    }
    if key != "" {
        e.Set("key", key)
    }
    push(db, "events", e)
    return e
}

func touch(_ asp: Obj?, _ s: scope) {
    asp.Set("rev", asp.Num("rev") + 1)
    asp.Set("updatedAt", ISO(s.now))
}

func newWish(_ db: Obj?, _ said: Any?, _ by: String, _ via: String, _ s: scope) -> Obj? {
    let ts = ISO(s.now)
    var text = ""
    if said != nil {
        text = jsString(said)
    }
    let asp = Obj("id", takeNext(db, "nextId"), "title", cut(titleOf(text), 120), "phrasings", [said],
                  "stage", "wish", "note", nil, "plan", nil, "habitId", nil, "rounds", [Any?](),
                  "since", nil, "queued", nil, "rev", 1.0, "createdBy", by)
    if via != "" {
        asp.Set("createdVia", via)
    }
    asp.Set("createdAt", ts)
    asp.Set("updatedAt", ts)
    asp.Set("keys", [Any?]())
    push(db, "aspirations", asp)
    return asp
}

/// splitPhrasing takes a wording, and every time it was said, out of an
/// aspiration it was wrongly counted towards, into a wish of its own.
func splitPhrasing(_ db: Obj?, _ asp: Obj?, _ text: Any?, _ by: String, _ via: String, _ s: scope) throws -> Obj? {
    var moved: [Obj] = []
    for e in objs(db.Arr("events")) {
        if jsSame(e.Get("aspiration"), asp.Get("id")) && e.Str("kind") == "express" && sameWords(e.Get("text"), text) {
            moved.append(e)
        }
    }
    if moved.isEmpty {
        throw coded("not_found", "“%s” was never counted towards “%s”.", jsString(text), asp.Str("title"))
    }
    let wish = newWish(db, moved[0].Get("text"), by, via, s)
    for e in moved {
        e.Set("aspiration", wish.Get("id"))
    }
    var kept: [Any?] = []
    for p in asp.Arr("phrasings") where !sameWords(p, text) {
        kept.append(p)
    }
    asp.Set("phrasings", kept)
    lifecycle(db, asp, "split", ["into", wish.Get("id"), "text", moved[0].Get("text")], s.now, by, via, "")
    lifecycle(db, wish, "split", ["from", asp.Get("id"), "text", moved[0].Get("text")], s.now, by, via, "")
    touch(asp, s)
    return wish
}

func expressed(_ db: Obj?, _ asp: Obj?, _ event: Obj?, _ matched: Bool, _ s: scope) -> Any? {
    if !s.live {
        return nil
    }
    let view = aspView(db, asp, false, s)
    let created = truthy(event.Get("created")), revived = truthy(event.Get("revived"))
    let promoted = truthy(event.Get("promoted")), queued = truthy(event.Get("queued"))
    let days = view.Obj("said").Int("days")
    return Obj("aspiration", view, "matched", matched, "created", created, "revived", revived, "promoted", promoted,
               "queued", queued, "days", Double(days), "message", expressLine(view, created, revived, promoted, queued, days))
}

/// expressLine is the result in one sentence, for Claude to repeat and the
/// clients to show.
func expressLine(_ asp: Obj?, _ created: Bool, _ revived: Bool, _ promoted: Bool, _ queued: Bool, _ days: Int) -> String {
    var need = 3
    if let v = asp.Obj("said").Get("needed") as? Double {
        need = GoInt(v)
    }
    let title = "“\(asp.Str("title"))”"
    if promoted {
        return "\(title) has now been said on \(days) different days, so it is a pre-habit: \(planLine(asp.Obj("plan"))), starting today."
    } else if queued {
        return "\(title) has now been said on \(days) different days. It is next in line to be tested, once a pre-habit running now finishes."
    } else if asp.Str("stage") == "wish" && truthy(asp.Get("queued")) {
        return title + " is waiting its turn to be tested. Noted."
    } else if asp.Str("stage") == "prehabit" {
        return "\(title) is already a pre-habit (\(asp.Obj("round").Str("line"))). Noted."
    } else if asp.Str("stage") == "habit" {
        return title + " is already a habit. Noted."
    }
    let left = need - days
    var rest = "\(left) more days and it becomes a pre-habit."
    if left == 1 {
        rest = "one more day and it becomes a pre-habit."
    }
    if created {
        return "A new wish: \(title). Said once; \(rest)"
    } else if revived {
        return "\(title) is a wish again, with its history kept. Said once since; \(rest)"
    }
    var many = "\(days) different days"
    if days == 1 {
        many = "1 day"
    }
    return "\(title) is a wish, said on \(many); \(rest)"
}

/// nextPlan is the plan a new round starts from: the one it last had, or, never
/// tested, the settings' default.
func nextPlan(_ asp: Obj?, _ settings: Obj?) -> Obj? {
    if asp.Obj("plan") != nil {
        return revisedBase(asp, settings)
    }
    return planFrom(settings)
}

/// revisedBase is what a revision starts from: the plan it had, except that a
/// part of the bar left at the default the last round started with takes the
/// default now.
func revisedBase(_ asp: Obj?, _ settings: Obj?) -> Obj? {
    let rounds = objs(asp.Arr("rounds"))
    var then: Obj? = nil
    if !rounds.isEmpty {
        then = rounds[rounds.count - 1].Obj("tuning")
    }
    let plan = asp.Obj("plan")
    if then == nil {
        return plan
    }
    let bar = CloneObj(orObj(plan.Obj("bar")))
    let now = barFrom(settings)
    for field in now.Keys() {
        let key = "bar." + field
        if then.Has(key) && jsSame(bar.Get(field), then.Get(key)) {
            bar.Set(field, now.Get(field))
        }
    }
    return withField(plan, "bar", bar)
}

// MARK: the kinds

func initAspirations() {
    defineKind("asp.express", Kind(Domains: ["aspirations"], Apply: applyExpress))
    defineKind("asp.promote", Kind(Domains: ["aspirations"], Apply: applyPromote))
    defineKind("asp.revise", Kind(Domains: ["aspirations"], Apply: applyRevise))
    defineKind("asp.graduate", Kind(Domains: ["aspirations"], Apply: applyGraduate))
    defineKind("asp.drop", Kind(Domains: ["aspirations"], Apply: applyDrop))
    defineKind("asp.delete", Kind(Domains: ["aspirations"], Apply: applyAspDelete))
    defineKind("asp.set", Kind(Domains: ["aspirations"], Apply: applyAspSet))
    defineKind("asp.attempt", Kind(Domains: ["aspirations"], Apply: applyAttempt))
    defineKind("asp.undo", Kind(Domains: ["aspirations"], Apply: applyAspUndo))
}

func keyed(_ db: Obj?, _ key: String, _ kind: String) -> Obj? {
    if key == "" {
        return nil
    }
    for e in objs(db.Arr("events")) {
        if e.Str("key") == key && (kind == "" || e.Str("kind") == kind) {
            return e
        }
    }
    return nil
}

/// invalidTime is what JavaScript says of a day worked out from a time that isn't one.
let invalidTime = TodoError(Msg: "Invalid time value")

func applyExpress(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let said = p.Get("text")
    var saidText = ""
    if said != nil {
        saidText = jsString(said)
    }
    if let rep = keyed(db, c.Key, "express") {
        let asp = try findAsp(db, rep.Get("aspiration"), s)
        return Unchanged(value: expressed(db, asp, rep, !truthy(rep.Get("created")), s))
    }
    if c.Live {
        let (when, zone, named) = try moment(Obj("at", p.Get("at"), "zone", p.Get("zone")), s, { aspZone(db, s) })
        p.Set("at", ISO(when))
        p.Set("zone", zone)
        if named {
            p.Set("named", true)
        }
    }
    let (when, ok) = parseTime(p.Get("at"))
    if !ok {
        throw invalidTime
    }
    let zone = p.Str("zone")
    let named = truthy(p.Get("named"))
    let day = HabitDay(when, zone, ruleDayStart)
    let settings = settingsOf(db)
    var asp: Obj? = nil
    var matched = false
    var found: match? = nil
    if p.Has("id") {
        let a = try findAsp(db, p.Get("id"), s)
        asp = a
        matched = true
    } else {
        found = bestMatch(saidText, candidates(db), settings.Num("match.similarity"))
        if let found {
            let a = try findAsp(db, found.id, s)
            asp = a
            matched = true
        }
    }
    var merged: Obj? = nil, corrected: Obj? = nil
    var created = false, revived = false
    if asp == nil {
        asp = newWish(db, said, c.By, c.Via, s)
        created = true
    } else {
        var changed = addPhrasing(asp, said)
        if changed, let found {
            merged = Obj("score", found.score, "with", found.text)
        }
        if changed && found == nil && truthy(said) {
            let threshold = settings.Num("match.similarity")
            let mine = wordsOf(saidText)
            var best = 0.0
            var texts: [Any?] = [asp.Get("title")]
            for x in asp.Arr("phrasings") where !jsSame(x, said) {
                texts.append(x)
            }
            for t in texts {
                var tt = ""
                if t != nil {
                    tt = jsString(t)
                }
                best = max(best, similarity(mine, wordsOf(tt), threshold).score)
            }
            if best > 0 && best < threshold {
                corrected = Obj("score", best)
            }
        }
        if asp.Str("stage") == "dropped" {
            lifecycle(db, asp, "revive", ["from", "dropped", "to", "wish", "day", day], when, c.By, c.Via, "")
            asp.Set("stage", "wish")
            asp.Set("since", day)
            revived = true
            changed = true
        }
        if changed {
            touch(asp, s)
        }
    }
    let event = Obj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", "express", "text", said, "day", day,
                    "at", ISO(when), "zone", p.Get("zone"), "by", c.By)
    if c.Via != "" {
        event.Set("via", c.Via)
    }
    if created {
        event.Set("created", true)
    }
    if revived {
        event.Set("revived", true)
    }
    if let merged {
        event.Set("merged", merged)
    }
    if let corrected {
        event.Set("corrected", corrected)
    }
    if c.Key != "" {
        event.Set("key", c.Key)
    }
    push(db, "events", event)
    if named {
        noteZone(db, zone, when)
    }
    if asp.Str("stage") == "wish" && !truthy(asp.Get("queued")) {
        let now = aspToday(db, s)
        let days = saidDays(expressions(aspEvents(db, asp)), now, asp.Get("since"), settings.Int("promote.window")).count
        if Double(days) >= settings.Num("promote.days") {
            if Double(running(db)) >= settings.Num("queue.max") {
                // Too many trials at once is the usual way they all fail: this one waits its turn.
                asp.Set("queued", now)
                lifecycle(db, asp, "queue", ["day", now, "ahead", Double(running(db))], s.now, c.By, c.Via, "")
                event.Set("queued", true)
            } else {
                let n = startRound(asp, nextPlan(asp, settings), now, settings)
                lifecycle(db, asp, "promote", ["from", "wish", "to", "prehabit", "round", n, "auto", true], s.now, c.By, c.Via, "")
                asp.Set("stage", "prehabit")
                event.Set("promoted", true)
            }
            if !created {
                touch(asp, s)
            }
        }
    }
    return expressed(db, asp, event, matched, s)
}

func applyPromote(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    if keyed(db, c.Key, "") != nil {
        return Unchanged(value: aspView(db, asp, false, s))
    }
    try checkAspRev(db, asp, c.IfRev, s)
    switch asp.Str("stage") {
    case "prehabit":
        throw coded("already", #""%s" is already a pre-habit. Revise its plan instead."#, asp.Str("title"))
    case "habit":
        throw coded("already", #""%s" is already a habit."#, asp.Str("title"))
    default:
        break
    }
    let settings = settingsOf(db)
    let next = try CleanPlan(p.Get("plan"), nextPlan(asp, settings))
    let from = asp.Get("stage")
    let day = aspToday(db, s)
    let ex = expressions(aspEvents(db, asp))
    let since = asp.Get("since") as? String ?? ""
    var times = 0
    for e in ex {
        if !truthy(asp.Get("since")) || e.Str("day") >= since {
            times += 1
        }
    }
    let saidNow = Obj("days", Double(saidDays(ex, day, asp.Get("since"), settings.Int("promote.window")).count), "times", Double(times), "needed", settings.Get("promote.days"))
    let n = startRound(asp, next, day, settings)
    asp.Set("stage", "prehabit")
    lifecycle(db, asp, "promote", ["from", from, "to", "prehabit", "round", n, "said", saidNow], s.now, c.By, c.Via, c.Key)
    touch(asp, s)
    return aspView(db, asp, false, s)
}

func applyRevise(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    if keyed(db, c.Key, "") != nil {
        return Unchanged(value: aspView(db, asp, false, s))
    }
    try checkAspRev(db, asp, c.IfRev, s)
    if asp.Str("stage") != "prehabit" {
        throw coded("not_prehabit", #""%s" is not a pre-habit, so it has no round to revise."#, asp.Str("title"))
    }
    let settings = settingsOf(db)
    let next = try CleanPlan(p.Get("plan"), revisedBase(asp, settings))
    let day = aspToday(db, s)
    let reason = cut(squash(p.Get("why")), 300)
    closeRound(asp, "revised", day, AddDays(day, -1), reason)
    let n = startRound(asp, next, day, settings)
    var fields: [Any?] = ["round", n]
    if reason != "" {
        fields += ["why", reason]
    }
    lifecycle(db, asp, "revise", fields, s.now, c.By, c.Via, c.Key)
    touch(asp, s)
    return aspView(db, asp, false, s)
}

/// madeBefore is the habit a graduation made, as it is now; just its id if it
/// has since been deleted.
func madeBefore(_ state: Obj?, _ id: Any?, _ s: scope) -> Obj? {
    let db = habitsDB(state)
    if let h = try? findHabit(db, id, s) {
        return CloneObj(habitView(db, h, s))
    }
    return Obj("id", id)
}

/// GraduationInput checks the habit a graduation is asked to make, before it is sent.
public func GraduationInput(_ habit: Any?) throws -> Obj? {
    if habit == nil {
        return Obj()
    }
    guard let `in` = habit as? Obj else {
        throw TodoError(Msg: #"The habit must be an object, for example { "name": "Typing" }."#)
    }
    try onlyKeys("habit", `in`, gradFields)
    return `in`
}

func applyGraduate(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    if let rep = keyed(db, c.Key, "graduate") {
        return Unchanged(value: Obj("aspiration", aspView(db, asp, false, s), "habit", madeBefore(state, rep.Get("habit"), s)))
    }
    try checkAspRev(db, asp, c.IfRev, s)
    let round = currentRound(asp)
    let day = aspToday(db, s)
    // Whether the bar is met, and the habit it makes, are decided where it graduates.
    if c.Live {
        guard let round else {
            throw coded("not_prehabit", #""%s" is not a pre-habit, so there is nothing to graduate."#, asp.Str("title"))
        }
        let a = analyzeRound(round, roundEvents(aspEvents(db, asp), round), day, asp.Str("title"))
        var unmet: [Obj] = []
        for r in objs(a.check.Arr("requirements")) where !r.Bool("met") {
            unmet.append(r)
        }
        if !unmet.isEmpty && !truthy(p.Get("force")) {
            var texts: [String] = []
            for r in unmet {
                texts.append(r.Str("text"))
            }
            var e = coded("bar_not_met", #""%s" hasn’t met its bar yet: %s"#, asp.Str("title"), Join(texts, " "))
            e.Check = a.check
            throw e
        }
        let `in` = Obj("name", a.suggested.Get("name"), "schedule", a.suggested.Get("schedule"))
        if let h = p.Obj("habit") {
            for k in h.Keys() {
                `in`.Set(k, h.Get(k))
            }
        }
        let fields = try HabitFields(`in`)
        p.Set("fields", fields)
        p.Set("round", round.Get("n"))
        p.Set("note", a.suggested.Get("note"))
        if !unmet.isEmpty {
            var ids: [Any?] = []
            for r in unmet {
                ids.append(r.Get("id"))
            }
            p.Set("unmet", ids)
        }
        p.Delete("habit")
    }
    var made = try makeHabit(state, p.Obj("fields"), c.By, c.Via, "aspiration-\(jsString(asp.Get("id")))-round-\(jsUndef(p.Get("round"), p.Has("round")))", s)
    if let u = made as? Unchanged {
        made = u.value
    } else {
        c.Touch("habits")
    }
    let habit = made as? Obj
    // Dropped or graduated on another device first: the habit made here stays,
    // since a habit the owner made isn't taken away by a sync, and the
    // aspiration is left as the other device left it.
    guard let round, jsSame(round.Get("n"), p.Get("round")) else {
        return Obj("aspiration", aspView(db, asp, false, s), "habit", habit)
    }
    closeRound(asp, "graduated", day, day, p.Get("note"))
    asp.Set("stage", "habit")
    asp.Set("habitId", habit.Get("id"))
    var fields: [Any?] = ["round", round.Get("n"), "habit", habit.Get("id"), "day", day]
    if p.Has("unmet") {
        fields += ["forced", p.Get("unmet")]
    }
    lifecycle(db, asp, "graduate", fields, s.now, c.By, c.Via, c.Key)
    touch(asp, s)
    let started = startQueued(db, c.By, c.Via, s)
    let out = Obj("aspiration", aspView(db, asp, false, s), "habit", habit)
    if !started.isEmpty {
        out.Set("started", started)
    }
    return out
}

func applyDrop(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    if keyed(db, c.Key, "") != nil {
        return Unchanged(value: aspView(db, asp, false, s))
    }
    try checkAspRev(db, asp, c.IfRev, s)
    if asp.Str("stage") == "dropped" {
        return Unchanged(value: aspView(db, asp, false, s))
    }
    let day = aspToday(db, s)
    let reason = cut(squash(p.Get("why")), 300)
    if asp.Str("stage") == "prehabit" {
        closeRound(asp, "dropped", day, day, reason)
    }
    var fields: [Any?] = ["from", asp.Get("stage"), "to", "dropped"]
    if reason != "" {
        fields += ["why", reason]
    }
    lifecycle(db, asp, "drop", fields, s.now, c.By, c.Via, c.Key)
    asp.Set("stage", "dropped")
    asp.Set("queued", nil)
    touch(asp, s)
    startQueued(db, c.By, c.Via, s)
    return aspView(db, asp, false, s)
}

func applyAspDelete(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    try checkAspRev(db, asp, c.IfRev, s)
    var kept: [Any?] = []
    for a in db.Arr("aspirations") where (a as? Obj) !== asp {
        kept.append(a)
    }
    db.Set("aspirations", kept)
    var events: [Any?] = []
    for e in objs(db.Arr("events")) where !jsSame(e.Get("aspiration"), asp.Get("id")) {
        events.append(e)
    }
    db.Set("events", events)
    if asp.Str("stage") == "prehabit" {
        startQueued(db, c.By, c.Via, s)
    }
    return Obj("id", asp.Get("id"), "title", asp.Get("title"))
}

/// AspirationEdit is the payload of an edit: the title, the note, or the bar of
/// the round under way.
public func AspirationEdit(_ id: Double, _ patch: Obj?) throws -> Obj? {
    guard let patch else {
        throw TodoError(Msg: #"An edit must be an object, for example { "title": "Type faster" }."#)
    }
    let fields = Obj()
    if patch.Has("title") {
        let t = cut(squash(patch.Get("title")), 120)
        if t == "" {
            throw TodoError(Msg: "An aspiration needs a title.")
        }
        fields.Set("title", t)
    }
    if patch.Has("note") {
        fields.Set("note", orNull(cut(squash(patch.Get("note")), 1000)))
    }
    let p = Obj("aspiration", id, "fields", fields)
    if patch.Has("bar") {
        p.Set("bar", patch.Get("bar"))
    }
    return p
}

func applyAspSet(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    if c.Key != "" && hasKey(asp, c.Key) {
        return Unchanged(value: aspView(db, asp, false, s))
    }
    try checkAspRev(db, asp, c.IfRev, s)
    var bar: Obj? = nil
    if p.Has("bar") {
        guard let round = currentRound(asp) else {
            throw coded("not_prehabit", #""%s" is not a pre-habit, so it has no bar to change."#, asp.Str("title"))
        }
        bar = try cleanBar(p.Get("bar"), round.Obj("plan").Obj("bar"))
    }
    var changed = false
    let fields = p.Obj("fields")
    for f in ["title", "note"] {
        if !fields.Has(f) || jsSame(fields.Get(f), asp.Get(f)) {
            continue
        }
        asp.Set(f, fields.Get(f))
        changed = true
    }
    if let bar {
        let round = currentRound(asp)
        if !sameJSON(bar, round.Obj("plan").Get("bar")) {
            let plan = withField(round.Obj("plan"), "bar", bar)
            round.Set("plan", plan)
            asp.Set("plan", plan)
            changed = true
        }
    }
    if !changed {
        return Unchanged(value: aspView(db, asp, false, s))
    }
    touch(asp, s)
    remember(asp, c.Key)
    return aspView(db, asp, false, s)
}

// MARK: attempts

func cleanConditions(_ value: Any?) throws -> Obj? {
    if value == nil {
        return nil
    }
    guard let `in` = value as? Obj else {
        throw TodoError(Msg: #""conditions" must be an object of names and true or false, for example { "slept well": true }."#)
    }
    let out = Obj()
    for raw in `in`.Keys() {
        guard let on = `in`.Get(raw) as? Bool else {
            throw TodoError(Msg: "Condition \"\(raw)\" must be true or false.")
        }
        let name = try cleanName("condition", raw, 40)
        out.Set(name, on)
    }
    if out.Len() > maxConditions {
        throw TodoError(Msg: "An attempt can note at most \(maxConditions) conditions.")
    }
    if out.Len() == 0 {
        return nil
    }
    return out
}

func cleanAttemptTags(_ value: Any?) throws -> [Any?] {
    let tags = wordSet(has: [:])
    for t in listOf(value) {
        let n = try cleanName("tag", t, 30)
        tags.add(n)
    }
    if tags.list.count > maxAspTags {
        throw TodoError(Msg: "An attempt can have at most \(maxAspTags) tags.")
    }
    return strList(tags.list)
}

/// AttemptInput checks an attempt before it is sent: { outcome, at, zone, date,
/// place, conditions, tags, note }.
public func AttemptInput(_ input: Any?) throws -> Obj? {
    guard let `in` = input as? Obj else {
        throw TodoError(Msg: #"An attempt must be an object, for example { "outcome": "done" }."#)
    }
    try onlyKeys("attempt", `in`, attemptFields)
    if !containsStr(Outcomes, ToLower(squash(`in`.Get("outcome")))) {
        throw badOutcome(`in`)
    }
    return `in`
}

func badOutcome(_ in: Obj?) -> Error {
    var shown = ""
    if let v = `in`.Get("outcome") {
        shown = jsString(v)
    }
    return TodoError(Msg: "Invalid outcome \"\(shown)\". Expected one of: \(Join(Outcomes, ", "))")
}

func applyAttempt(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    if let rep = keyed(db, c.Key, "attempt") {
        return Unchanged(value: Obj("aspiration", aspView(db, asp, false, s), "attempt", rep))
    }
    return try logInto(db, asp, p, c.By, c.Via, c.Key, c.Live, s)
}

/// logInto logs an attempt inside a change. p is the event's payload: input as
/// asked, checked and recorded as the attempt's fields, live; folding, the
/// recorded fields. The round is the one the day falls in.
func logInto(_ db: Obj?, _ asp: Obj?, _ p: Obj?, _ by: String, _ via: String, _ key: String, _ live: Bool, _ s: scope) throws -> Any? {
    if live {
        guard let `in` = p.Get("input") as? Obj else {
            throw TodoError(Msg: "Cannot convert undefined or null to object")
        }
        try onlyKeys("attempt", `in`, attemptFields)
        let outcome = ToLower(squash(`in`.Get("outcome")))
        if !containsStr(Outcomes, outcome) {
            throw badOutcome(`in`)
        }
        let place = cut(squash(`in`.Get("place")), 60)
        let conditions = try cleanConditions(`in`.Get("conditions"))
        let tags = try cleanAttemptTags(`in`.Get("tags"))
        let note = cut(squash(`in`.Get("note")), 500)
        guard let round = currentRound(asp) else {
            throw coded("not_prehabit", #""%s" is not a pre-habit, so there is nothing to log."#, asp.Str("title"))
        }
        let (when, zone, named) = try moment(`in`, s, { aspZone(db, s) })
        var asked = `in`.Get("date")
        if asked == nil {
            asked = `in`.Get("day")
        }
        let (day, backfilled) = try aspCountedDay(when, zone, asked)
        if day < round.Str("start") || day > round.Str("end") {
            throw coded("outside_round", #"Round %s of "%s" runs %s to %s; %s is outside it."#, jsString(round.Get("n")), asp.Str("title"), round.Str("start"), round.Str("end"), day)
        }
        let plan = round.Obj("plan")
        if !asks(plan, day) && plan.Obj("schedule").Str("kind") != "weekly" {
            throw coded("not_asked", #"The plan for "%s" doesn’t ask for %s."#, asp.Str("title"), day)
        }
        p.Delete("input")
        p.Set("outcome", outcome)
        p.Set("day", day)
        p.Set("at", ISO(when))
        p.Set("zone", zone)
        if named {
            p.Set("named", true)
        }
        if backfilled {
            p.Set("backfilled", true)
        }
        if place != "" {
            p.Set("place", place)
        }
        if let conditions {
            p.Set("conditions", conditions)
        }
        if !tags.isEmpty {
            p.Set("tags", tags)
        }
        if note != "" {
            p.Set("note", note)
        }
    }
    var round: Obj? = nil
    if asp.Str("stage") == "prehabit" {
        let day = p.Get("day")
        round = findLast(objs(asp.Arr("rounds"))) { r in
            guard let d = day as? String else { return false }
            return d >= r.Str("start") && d <= r.Str("end")
        }
    }
    guard let round else {
        throw coded("outside_round", #"No round of "%s" takes in %s."#, asp.Str("title"), jsUndef(p.Get("day"), p.Has("day")))
    }
    let attempt = Obj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", "attempt", "round", round.Get("n"),
                      "outcome", p.Get("outcome"), "day", p.Get("day"), "at", p.Get("at"), "zone", p.Get("zone"))
    for k in ["place", "conditions", "tags", "note"] where truthy(p.Get(k)) {
        attempt.Set(k, p.Get(k))
    }
    attempt.Set("by", by)
    if via != "" {
        attempt.Set("via", via)
    }
    if truthy(p.Get("backfilled")) {
        attempt.Set("backfilled", true)
    }
    if key != "" {
        attempt.Set("key", key)
    }
    push(db, "events", attempt)
    if truthy(p.Get("named")) {
        var (when, ok) = parseTime(p.Get("at"))
        if !ok {
            when = Int64.min
        }
        noteZone(db, p.Str("zone"), when)
    }
    return Obj("aspiration", aspView(db, asp, false, s), "attempt", attempt)
}

func applyAspUndo(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    let asp = try findAsp(db, p.Get("aspiration"), s)
    func nothing() -> Any? {
        Unchanged(value: Obj("aspiration", aspView(db, asp, false, s), "undone", [Any?]()))
    }
    if keyed(db, c.Key, "") != nil {
        return nothing()
    }
    let events = aspEvents(db, asp)
    let undone = undoneSet(events)
    var standing: [Obj] = []
    for e in events where e.Str("kind") == "attempt" && !(undone[e.Num("id")] ?? false) {
        standing.append(e)
    }
    if c.Live {
        guard let `in` = p.Get("input") as? Obj else {
            throw TodoError(Msg: #"Say what to take back, for example { "attempts": [12] } or { "date": "today" }."#)
        }
        let (when, zone, _) = try moment(`in`, s, { aspZone(db, s) })
        var targets: [Obj] = []
        if `in`.Has("attempts") || `in`.Has("keys") {
            var ids: [Double] = []
            for x in listOf(`in`.Get("attempts")) {
                ids.append(jsNumber(x))
            }
            var keys: [String] = []
            for x in listOf(`in`.Get("keys")) {
                keys.append(jsString(x))
            }
            for e in standing {
                var hit = false
                for id in ids where e.Num("id") == id {
                    hit = true
                }
                if hit || (e.Str("key") != "" && containsStr(keys, e.Str("key"))) {
                    targets.append(e)
                }
            }
        } else {
            let round = currentRound(asp)
            var asked = `in`.Get("date")
            if asked == nil {
                asked = `in`.Get("day")
            }
            let (day, _) = try aspCountedDay(when, zone, asked)
            for e in standing {
                if e.Str("day") == day && (round == nil || jsSame(e.Get("round"), round.Get("n"))) {
                    targets.append(e)
                }
            }
        }
        if targets.isEmpty {
            return nothing()
        }
        p.Delete("input")
        p.Set("at", ISO(when))
        var ids: [Any?] = []
        for e in targets {
            ids.append(e.Get("id"))
        }
        p.Set("targets", ids)
    }
    var targets: [Any?] = []
    for raw in p.Arr("targets") {
        var n = jsNumber(raw)
        if n < 0 && n == trunc(n) {
            n = Double(s.ref("aev", GoInt(n)))
        }
        for e in standing where jsSame(e.Get("id"), n) {
            targets.append(n)
            break
        }
    }
    if targets.isEmpty {
        return nothing()
    }
    let e = Obj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", "undo", "targets", targets, "at", p.Get("at"), "by", c.By)
    if c.Via != "" {
        e.Set("via", c.Via)
    }
    if c.Key != "" {
        e.Set("key", c.Key)
    }
    push(db, "events", e)
    return Obj("aspiration", aspView(db, asp, false, s), "undone", targets)
}
