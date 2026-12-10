// Ported from cli/internal/fold/streaks.go.
//
// Streaks for habits, worked out from check-in events: the Go port of
// src/streaks.js. Everything here is a pure function of a habit, its events and
// which day is "today", so every device that asks gets the same numbers.
//
// A habit day runs from the habit's day start (03:00 unless changed) to the
// next one, and is named by the date it starts on. A day is "open" while it can
// still change: today, and yesterday until today ends. Days a habit isn't
// scheduled, is paused or was skipped are passed over.
//
// Days ("2026-10-12") and clocks ("07:30") are ASCII, so Swift's < on them is
// Go's byte order.

import Foundation

// Rest days can't keep a streak alive forever: at most max skipped days in any
// stretch of that many days. Longer breaks are a pause.
let skipLimits: [(days: Int, max: Int)] = [(7, 2), (30, 6)]

// And for a habit counted in weeks: one skipped week in any four.
let skipWeeks: (weeks: Int, max: Int) = (4, 1)

let weekdayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

// MARK: dates

func utcDay(_ day: String) -> GoTime {
    guard let t = try? GoParse("2006-01-02", day) else {
        return GoUnix(0, 0).UTC()
    }
    return t
}

func minutesOfTime(_ clock: String) -> Int {
    if ByteLen(clock) < 5 {
        return 0
    }
    let (h, _) = Atoi(ByteSlice(clock, 0, 2))
    let (m, _) = Atoi(ByteSlice(clock, 3, 5))
    return h * 60 + m
}

/// AddDays is the day n days after day.
public func AddDays(_ day: String, _ n: Int) -> String { utcDay(day).AddDate(0, 0, n).Format("2006-01-02") }

func weekdayOf(_ day: String) -> String { weekdayNames[utcDay(day).Weekday()] }

/// WeekStart is the Monday of the week a day is in.
public func WeekStart(_ day: String) -> String {
    AddDays(day, -((utcDay(day).Weekday() + 6) % 7))
}

/// IsZone says whether name is a time zone this machine knows.
public func IsZone(_ name: String) -> Bool {
    if name == "" {
        return false
    }
    return LoadLocation(name) != nil
}

/// localParts is what a clock on the wall says at an instant in a zone.
func localParts(_ ms: Int64, _ zone: String) -> (String, String) {
    let t = GoUnixMilli(ms).In(loadZone(zone))
    return (t.Format("2006-01-02"), t.Format("15:04"))
}

/// HabitDay is the habit day an instant belongs to.
public func HabitDay(_ ms: Int64, _ zone: String, _ dayStart: String) -> String {
    let (date, clock) = localParts(ms, zone)
    if goLess(clock, dayStart) {
        return AddDays(date, -1)
    }
    return date
}

/// zonedInstant is the instant a wall-clock time on a date happens in a zone,
/// found as src/streaks.js finds it, so a time the clocks skip lands the same.
func zonedInstant(_ date: String, _ clock: String, _ zone: String) -> Int64 {
    let wanted = utcDay(date).UnixMilli() + Int64(minutesOfTime(clock)) * 60_000
    var at = wanted
    for _ in 0..<3 {
        let (d, c) = localParts(at, zone)
        let reading = utcDay(d).UnixMilli() + Int64(minutesOfTime(c)) * 60_000
        if reading == wanted {
            break
        }
        at += wanted - reading
    }
    return at
}

func dayEnd(_ day: String, _ zone: String, _ dayStart: String) -> Int64 { zonedInstant(AddDays(day, 1), dayStart, zone) }

// MARK: events

/// slotChecks is a day's check-ins by slot, in the order the slots were first checked.
final class slotChecks {
    var keys: [String] = []
    var m: [String: [Obj]] = [:]

    func get(_ slot: String) -> [Obj] { m[slot] ?? [] }

    func size() -> Int { keys.count }
}

/// A day nobody checked in on reads as none, as a nil *slotChecks does in Go.
extension Optional where Wrapped == slotChecks {
    func get(_ slot: String) -> [Obj] { self?.get(slot) ?? [] }
    func size() -> Int { self?.size() ?? 0 }
}

final class habitIndex {
    var done: [String: slotChecks] = [:]
    var skips: [String: Obj] = [:]
    var order: [String] = [] // the days skipped, in the order first seen
}

func undoneSet(_ events: [Obj]) -> [Double: Bool] {
    var out: [Double: Bool] = [:]
    for e in events {
        if e.Str("kind") == "undo" {
            for x in e.Arr("targets") {
                if let n = x as? Double {
                    out[n] = true
                }
            }
        }
    }
    return out
}

/// indexEvents is the check-ins and skips that still stand, by day.
func indexEvents(_ events: [Obj]) -> habitIndex {
    let undone = undoneSet(events)
    let idx = habitIndex()
    for e in events {
        if let id = e.Get("id") as? Double, undone[id] ?? false {
            continue
        }
        let day = e.Str("day")
        switch e.Str("kind") {
        case "done":
            var s = idx.done[day]
            if s == nil {
                s = slotChecks()
                idx.done[day] = s
            }
            let checks = s!
            let slot = e.Str("slot") // a habit without slots: ""
            if checks.m[slot] == nil {
                checks.keys.append(slot)
            }
            checks.m[slot, default: []].append(e)
        case "skip":
            if idx.skips[day] == nil {
                idx.skips[day] = e
                idx.order.append(day)
            }
        default:
            break
        }
    }
    return idx
}

func historyOf(_ habit: Obj?) -> [Obj] {
    var out: [Obj] = []
    for x in habit.Arr("history") {
        if let o = x as? Obj {
            out.append(o)
        }
    }
    return out
}

func firstFrom(_ habit: Obj?) -> String {
    let h = historyOf(habit)
    if h.isEmpty {
        return ""
    }
    return h[0].Str("from")
}

func ruleOn(_ habit: Obj?, _ day: String) -> Obj? {
    let h = historyOf(habit)
    var i = h.count - 1
    while i >= 0 {
        if h[i].Str("from") <= day {
            return h[i]
        }
        i -= 1
    }
    return nil
}

func pausedOn(_ habit: Obj?, _ day: String) -> Bool {
    if let a = habit.Get("archivedDay") as? String, day >= a {
        return true
    }
    for x in habit.Arr("pauses") {
        guard let p = x as? Obj else {
            continue
        }
        let toValue = p.Get("to") as? String
        let open = toValue != nil
        let to = toValue ?? ""
        if p.Str("from") <= day && (!open || day < to) {
            return true
        }
    }
    return false
}

// MARK: habits with slots

struct slotState {
    var id: String
    var checkins: [Obj]
}

struct dayInfo {
    var state = "" // off, done, skipped, open, partial, missed
    var done = 0, total = 0
    var missing: [String] = []
    var slots: [slotState] = []
}

/// dayState is how one day stands (see src/streaks.js).
func dayState(_ habit: Obj?, _ idx: habitIndex, _ day: String, _ today: String) -> dayInfo {
    let rule = ruleOn(habit, day)
    let off = dayInfo(state: "off", missing: [])
    if rule == nil || pausedOn(habit, day) {
        return off
    }
    if let days = rule.Get("days") as? [Any?], !containsStr(strs(days), weekdayOf(day)) {
        return off
    }
    let checked = idx.done[day]
    var info = dayInfo(missing: [])
    for id in strs(rule.Get("slots")) {
        let s = slotState(id: id, checkins: checked.get(id))
        info.slots.append(s)
        if s.checkins.isEmpty {
            info.missing.append(id)
        }
    }
    info.total = info.slots.count
    info.done = info.total - info.missing.count
    let skipped = idx.skips[day] != nil
    if info.missing.isEmpty {
        info.state = "done"
    } else if skipped {
        info.state = "skipped"
    } else if day >= AddDays(today, -1) {
        info.state = "open"
    } else if info.done > 0 {
        info.state = "partial"
    } else {
        info.state = "missed"
    }
    return info
}

struct runItem {
    var key: String, state: String
}

struct runs {
    var current = 0, best = 0, atWatch = 0
    var previous: (length: Int, last: String)?
}

func countRuns(_ items: [runItem], _ counts: [String], _ breaks: [String], _ watch: String) -> runs {
    var r = runs()
    var run = 0
    var last = ""
    for it in items {
        if it.key == watch {
            r.atWatch = run
        }
        if containsStr(counts, it.state) {
            run += 1
            last = it.key
            r.best = max(r.best, run)
        } else if containsStr(breaks, it.state) && run > 0 {
            r.previous = (run, last)
            run = 0
        }
    }
    r.current = run
    return r
}

/// jsRound rounds as JavaScript's Math.round does: halves up, towards +∞.
func jsRound(_ x: Double) -> Double {
    var r = floor(x)
    if x - r >= 0.5 {
        r += 1
    }
    return r
}

/// ratio is num/den to four places, or nil without a denominator.
func ratio(_ num: Double, _ den: Double) -> Any? {
    if den == 0 {
        return nil
    }
    return jsRound(num / den * 1e4) / 1e4
}

let rateWindows: [(name: String, days: Int)] = [("d7", 7), ("d30", 30), ("d365", 365)]

func slotView(_ s: slotState) -> Obj? {
    if s.checkins.isEmpty {
        return Obj("id", s.id, "done", false)
    }
    let first = s.checkins[0]
    let out = Obj("id", s.id, "done", true, "at", first.Get("at"), "by", first.Get("by"))
    let v = first.Str("via")
    if v != "" {
        out.Set("via", v)
    }
    out.Set("source", first.Get("source"))
    var ids: [Any?] = []
    for e in s.checkins {
        ids.append(e.Get("id"))
    }
    out.Set("checkins", ids)
    return out
}

func dayViewOf(_ day: String, _ d: dayInfo) -> Obj? {
    var slots: [Any?] = []
    for s in d.slots {
        slots.append(slotView(s))
    }
    return Obj("day", day, "state", d.state, "done", Double(d.done), "total", Double(d.total), "slots", slots)
}

/// summary is what summarize() works out: today and yesterday as clients see
/// them, and the numbers.
struct summary {
    var today: Any?, yesterday: Any?, week: Any?, lastWeek: Any?
    var streak: Obj?, rates: Obj?
    var skipsLeft = 0
}

func daySummary(_ habit: Obj?, _ idx: habitIndex, _ today: String, _ zone: String) -> summary {
    var items: [runItem] = []
    var infos: [dayInfo] = []
    var last = ""
    var day = firstFrom(habit)
    while day != "" && day <= today {
        let s = dayState(habit, idx, day, today)
        items.append(runItem(key: day, state: s.state))
        infos.append(s)
        last = s.state
        day = AddDays(day, 1)
    }
    let yesterday = AddDays(today, -1)
    let r = countRuns(items, ["done"], ["missed", "partial"], yesterday)
    let y = dayState(habit, idx, yesterday, today)

    let rates = Obj()
    for w in rateWindows {
        let since = AddDays(today, -(w.days - 1))
        var num = 0, den = 0
        for (i, it) in items.enumerated() {
            if it.key < since {
                continue
            }
            let s = infos[i]
            if s.state == "off" || s.state == "skipped" {
                continue
            }
            num += s.done
            if s.state == "open" {
                den += s.done
            } else {
                den += s.total
            }
        }
        rates.Set(w.name, ratio(Double(num), Double(den)))
    }

    let streak = Obj("current", Double(r.current), "best", Double(r.best), "unit", "days")
    if y.state == "open" && r.atWatch > 0 {
        var missing: [Any?] = []
        for m in y.missing {
            missing.append(m)
        }
        streak.Set("atRisk", Obj("day", yesterday, "missing", missing, "until", ISO(dayEnd(today, zone, habit.Str("dayStart")))))
    } else {
        streak.Set("atRisk", nil)
    }
    if let previous = r.previous {
        streak.Set("previous", Obj("length", Double(previous.length), "lastDay", previous.last))
    } else {
        streak.Set("previous", nil)
    }
    return summary(
        today: dayViewOf(today, dayState(habit, idx, today, today)),
        yesterday: dayViewOf(yesterday, y),
        streak: streak,
        rates: rates,
        skipsLeft: skipsLeft(habit, idx, today, last)
    )
}

// MARK: habits counted in weeks

struct weekInfo {
    var state = "" // met, skipped, open, missed, off
    var count = 0, target = 0
    var days: [String] = []
    var whole = false
}

func weekState(_ habit: Obj?, _ idx: habitIndex, _ week: String, _ today: String) -> weekInfo {
    let rule = ruleOn(habit, AddDays(week, 6))
    var w = weekInfo()
    w.days = []
    var active = 0
    let from = firstFrom(habit)
    for i in 0..<7 {
        let day = AddDays(week, i)
        if day >= from && !pausedOn(habit, day) {
            active += 1
        }
        if idx.done[day].size() > 0 {
            w.days.append(day)
        }
    }
    w.count = w.days.count
    if rule != nil {
        w.target = rule.Int("target")
    }
    let skipped = idx.skips[week] != nil
    if rule == nil || active == 0 {
        w.state = "off"
    } else if w.count >= w.target {
        w.state = "met"
    } else if skipped {
        w.state = "skipped"
    } else if today <= AddDays(week, 7) {
        w.state = "open"
    } else if active == 7 {
        w.state = "missed"
    } else {
        w.state = "off"
    }
    w.whole = active == 7
    return w
}

func weekView(_ start: String, _ w: weekInfo) -> Obj? {
    Obj("start", start, "state", w.state, "count", Double(w.count), "target", Double(w.target), "days", strList(w.days), "whole", w.whole)
}

func strList(_ list: [String]) -> [Any?] {
    list.map { $0 as Any? }
}

func weekSummary(_ habit: Obj?, _ idx: habitIndex, _ today: String, _ zone: String) -> summary {
    struct item {
        var key = ""
        var w = weekInfo()
    }
    var items: [item] = []
    let thisWeek = WeekStart(today)
    let from = firstFrom(habit)
    if from != "" {
        var week = WeekStart(from)
        while week <= thisWeek {
            items.append(item(key: week, w: weekState(habit, idx, week, today)))
            week = AddDays(week, 7)
        }
    }
    let lastWeek = AddDays(thisWeek, -7)
    var list: [runItem] = []
    for it in items {
        list.append(runItem(key: it.key, state: it.w.state))
    }
    let r = countRuns(list, ["met"], ["missed"], lastWeek)
    var last: item?
    for i in items.indices {
        if items[i].key == lastWeek {
            last = items[i]
            break
        }
    }
    let sunday = AddDays(lastWeek, 6)
    let savable = last != nil && last!.w.state == "open" && r.atWatch > 0 && last!.w.count == last!.w.target - 1 && !containsStr(last!.w.days, sunday)

    let rates = Obj()
    for w in rateWindows {
        let since = AddDays(today, -(w.days - 1))
        var num = 0, den = 0
        for it in items {
            if AddDays(it.key, 6) < since || it.w.state == "off" || it.w.state == "skipped" {
                continue
            }
            let c = min(it.w.count, it.w.target)
            num += c
            if it.w.state == "open" {
                den += c
            } else {
                den += it.w.target
            }
        }
        rates.Set(w.name, ratio(Double(num), Double(den)))
    }

    let day = { (d: String) -> Obj? in
        var checkins: [Any?] = []
        let s = idx.done[d]
        if let s {
            for k in s.keys {
                for e in s.m[k] ?? [] {
                    checkins.append(e)
                }
            }
        }
        return Obj("day", d, "done", s.size() > 0, "checkins", checkins)
    }
    var current = item()
    if !items.isEmpty {
        current = items[items.count - 1]
    }
    let streak = Obj("current", Double(r.current), "best", Double(r.best), "unit", "weeks")
    if savable {
        streak.Set("atRisk", Obj("day", sunday, "week", lastWeek, "missing", [Any?](), "until", ISO(dayEnd(today, zone, habit.Str("dayStart")))))
    } else {
        streak.Set("atRisk", nil)
    }
    if let previous = r.previous {
        streak.Set("previous", Obj("length", Double(previous.length), "lastWeek", previous.last))
    } else {
        streak.Set("previous", nil)
    }
    var s = summary(
        today: day(today),
        yesterday: day(AddDays(today, -1)),
        week: weekView(current.key, current.w),
        streak: streak,
        rates: rates,
        skipsLeft: skipsLeft(habit, idx, today, current.w.state)
    )
    if let last {
        s.lastWeek = weekView(last.key, last.w)
    }
    return s
}

// MARK: what clients are shown

func isWeekly(_ habit: Obj?) -> Bool { habit.Obj("schedule").Str("kind") == "weekly" }

/// summarize is today, yesterday, the streak, completion rates and how many
/// skips are left.
func summarize(_ habit: Obj?, _ events: [Obj], _ today: String, _ zone: String) -> summary {
    let idx = indexEvents(events)
    if isWeekly(habit) {
        return weekSummary(habit, idx, today, zone)
    }
    return daySummary(habit, idx, today, zone)
}

/// skipRoom is how many rest days (or weeks) could be taken at day, leaving
/// aside whether it is one already: the least room any limit leaves. Only skips
/// that are doing something count.
func skipRoom(_ habit: Obj?, _ idx: habitIndex, _ day: String, _ today: String) -> Int {
    if isWeekly(habit) {
        let week = WeekStart(day)
        var skipped: [String] = []
        for w in idx.order {
            if w != week && weekState(habit, idx, w, today).state == "skipped" {
                skipped.append(w)
            }
        }
        var worst = 0
        for i in 0..<skipWeeks.weeks {
            let from = AddDays(week, -7 * i)
            let to = AddDays(from, 7 * (skipWeeks.weeks - 1))
            var n = 0
            for w in skipped {
                if w >= from && w <= to {
                    n += 1
                }
            }
            worst = max(worst, n)
        }
        return max(0, skipWeeks.max - worst)
    }
    var skipped: [String] = []
    for d in idx.order {
        if d != day && dayState(habit, idx, d, today).state == "skipped" {
            skipped.append(d)
        }
    }
    var room = Int.max
    for l in skipLimits {
        var worst = 0
        for i in 0..<l.days {
            let from = AddDays(day, -i)
            let to = AddDays(from, l.days - 1)
            var n = 0
            for d in skipped {
                if d >= from && d <= to {
                    n += 1
                }
            }
            worst = max(worst, n)
        }
        room = min(room, l.max - worst)
    }
    return max(0, room)
}

func skipsLeft(_ habit: Obj?, _ idx: habitIndex, _ today: String, _ state: String) -> Int {
    var n = skipRoom(habit, idx, today, today)
    if state == "skipped" {
        n -= 1
    }
    return max(0, n)
}

/// calendar is one character per day from `from` to `to`, for drawing one:
/// d done, p partial, x missed, s skipped, o open, . nothing expected, _ to come.
/// For a habit counted in weeks, `weeks` says how each week went.
func calendar(_ habit: Obj?, _ events: [Obj], _ from: String, _ to: String, _ today: String) -> Obj? {
    let idx = indexEvents(events)
    let codes = ["done": "d", "partial": "p", "missed": "x", "skipped": "s", "open": "o", "off": "."]
    var days = ""
    if !isWeekly(habit) {
        var day = from
        while day <= to {
            if day > today {
                days += "_"
            } else {
                days += codes[dayState(habit, idx, day, today).state] ?? ""
            }
            day = AddDays(day, 1)
        }
        return Obj("days", days)
    }
    var weeks: [Any?] = []
    var stateOf: [String: String] = [:]
    var week = WeekStart(from)
    while week <= to {
        if week > today {
            break
        }
        let w = weekState(habit, idx, week, today)
        weeks.append(Obj("start", week, "state", w.state, "count", Double(w.count), "target", Double(w.target)))
        stateOf[week] = w.state
        week = AddDays(week, 7)
    }
    var day = from
    while day <= to {
        if day > today {
            days += "_"
        } else if idx.done[day].size() > 0 {
            days += "d"
        } else if stateOf[WeekStart(day)] == "skipped" {
            days += "s"
        } else {
            days += "."
        }
        day = AddDays(day, 1)
    }
    return Obj("days", days, "weeks", weeks)
}
