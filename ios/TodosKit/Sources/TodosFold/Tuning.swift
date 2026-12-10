// The settings of aspirations: each number the feature decides with, as a named
// parameter the owner can change and see the history of. Ported from
// cli/internal/fold/tuning.go (the Go port of src/tuning.js). The values in use
// live in aspirations.tuning: { values, history, nextChange }, where values holds
// only what differs from the default. A round keeps the values it started with
// to its end.

import Foundation

public let TuningSources = ["owner", "feedback", "claude"]

/// param is one setting. obj is how it reads in the settings view, its fields in
/// the order src/tuning.js writes them.
struct param {
    var key = "", kind = "", unit = "", tune = "", applies = ""
    var def: Any? = nil
    var min = 0.0, max = 0.0, step = 0.0
    var choices: [String] = []
    var obj: Obj? = nil
}

func intParam(_ key: String, _ label: String, _ def: Double, _ lo: Double, _ hi: Double, _ step: Double, _ unit: String, _ tune: String, _ applies: String, _ what: String) -> param {
    numParam("int", key, label, def, lo, hi, step, unit, tune, applies, what)
}

func numParam(_ kind: String, _ key: String, _ label: String, _ def: Double, _ lo: Double, _ hi: Double, _ step: Double, _ unit: String, _ tune: String, _ applies: String, _ what: String) -> param {
    param(key: key, kind: kind, unit: unit, tune: tune, applies: applies, def: def, min: lo, max: hi, step: step,
          obj: Obj("key", key, "label", label, "kind", kind, "default", def, "min", lo, "max", hi, "step", step, "unit", unit, "tune", tune, "applies", applies, "what", what))
}

func choiceParam(_ key: String, _ label: String, _ def: String, _ choices: [String], _ tune: String, _ applies: String, _ what: String) -> param {
    param(key: key, kind: "choice", tune: tune, applies: applies, def: def, choices: choices,
          obj: Obj("key", key, "label", label, "kind", "choice", "default", def, "choices", strList(choices), "unit", nil, "tune", tune, "applies", applies, "what", what))
}

func boolParam(_ key: String, _ label: String, _ def: Bool, _ tune: String, _ applies: String, _ what: String) -> param {
    param(key: key, kind: "bool", tune: tune, applies: applies, def: def,
          obj: Obj("key", key, "label", label, "kind", "bool", "default", def, "unit", nil, "tune", tune, "applies", applies, "what", what))
}

/// Params are the settings, in the order they are shown.
let Params: [param] = [
    intParam("promote.days", "Days said before testing", 3, 1, 7, 1, "days", "feedback", "promotion",
             "How many different days a wish must be said on, within the window, before it becomes a pre-habit."),
    intParam("promote.window", "Window for those days", 60, 15, 180, 15, "days", "hand", "promotion",
             "The days a wish was said on count only within this many days of today."),
    intParam("queue.max", "Pre-habits at once", 2, 1, 5, 1, "pre-habits", "hand", "promotion",
             "At most this many pre-habits run at once. A wish promoted beyond that waits its turn, and starts when one finishes."),
    intParam("wish.fade", "Wishes fade after", 60, 0, 365, 15, "days", "hand", "now",
             "A wish not said again for this many days fades from the list of wishes. It is kept, not deleted, and saying it again brings it back. 0: never."),
    numParam("number", "match.similarity", "Wish matching", 0.5, 0.3, 0.8, 0.05, "share of words", "learned", "now",
             "How many of their words two wordings must share to count as the same wish. Learned from corrections, never asked about."),
    intParam("round.length", "Round length", 14, 7, 42, 7, "days", "feedback", "round",
             "How long a new pre-habit’s first round runs."),
    intParam("round.perWeek", "Attempts a week", 7, 1, 7, 1, "days a week", "feedback", "round",
             "How often a new pre-habit asks for an attempt: 7 is every day, fewer is that many days a week, whichever they are."),
    numParam("number", "bar.minRate", "Graduation rate", 0.8, 0.5, 0.95, 0.05, "share", "feedback", "round",
             "The share of the days asked for that must be done for a round to graduate."),
    intParam("bar.minAttempts", "Fewest days counted", 10, 3, 30, 1, "days", "hand", "round",
             "A round can graduate only once at least this many days have counted: a rate over a few tries is noise."),
    choiceParam("count.unlogged", "Days with nothing logged", "missed", Unlogged, "feedback", "round",
                "Whether a day asked for that ends with nothing logged counts as missed, or is left out of the rate (skipped)."),
    choiceParam("bar.anchor", "Anchor required", "none", Anchors, "hand", "round",
                "Whether graduating also needs the successes to share a place, a time, a cue, either one, or both a place and a time."),
    numParam("number", "bar.anchorShare", "Anchor share", 0.7, 0.5, 0.95, 0.05, "share", "hand", "round",
             "When an anchor is required, the share of successes it must hold."),
    intParam("bar.windowMinutes", "Time window", 30, 10, 90, 5, "minutes either side", "hand", "round",
             "How near one time successes must be to count as the same time of day."),
    intParam("bar.maxWindows", "Times of day", 3, 1, 6, 1, "windows", "hand", "round",
             "A time anchor may be spread over at most this many times of day."),
    boolParam("reminder.on", "Pre-habit reminders", true, "hand", "now",
              "Whether a pre-habit with an intended time reminds you of it."),
    intParam("reminder.lead", "Remind before", 0, 0, 60, 5, "minutes", "hand", "now",
             "How long before a pre-habit’s intended time the reminder comes."),
    intParam("questions.perDay", "Questions a day", 1, 0, 3, 1, "questions", "hand", "now",
             "At most this many feedback questions are shown a day. 0 asks none."),
    boolParam("questions.paused", "Pause all questions", false, "hand", "now",
              "Asks no feedback questions at all until turned off."),
    boolParam("tuning.auto", "Apply small changes automatically", false, "hand", "now",
              "Applies a proposed one-step change on its own, with a notice and an undo, instead of waiting for you to accept it."),
]

/// Go returns a pointer into Params; nothing changes a param through it, so a copy does.
func paramOf(_ key: Any?) throws -> param {
    let k = jsText(key)
    for p in Params where p.key == k {
        return p
    }
    let keys = Params.map { $0.key }
    throw TodoError(Msg: "Unknown setting \"\(k)\". Settings: \(Join(keys, ", ")).")
}

func round4(_ v: Double) -> Double { jsRound(v * 1e4) / 1e4 }

/// jsSame is === for the values a setting holds.
func jsSame(_ a: Any?, _ b: Any?) -> Bool {
    switch a {
    case let x as Double:
        guard let y = b as? Double else { return false }
        return x == y
    case let x as String:
        guard let y = b as? String else { return false }
        return x == y
    case let x as Bool:
        guard let y = b as? Bool else { return false }
        return x == y
    case nil:
        return b == nil
    default:
        return false
    }
}

/// checkValue is a value for a setting, checked against its kind, bounds and step.
func checkValue(_ key: Any?, _ value: Any?) throws -> Any? {
    let p = try paramOf(key)
    let k = p.key
    switch p.kind {
    case "bool":
        guard value is Bool else {
            throw TodoError(Msg: "\"\(k)\" must be true or false.")
        }
        return value
    case "choice":
        var v = ""
        if value != nil {
            v = ToLower(TrimSpace(jsString(value)))
        }
        if !containsStr(p.choices, v) {
            throw TodoError(Msg: "\"\(k)\" must be one of: \(Join(p.choices, ", ")).")
        }
        return v
    default:
        break
    }
    let lo = formatNumber(p.min), hi = formatNumber(p.max)
    guard let v = value as? Double, !v.isInfinite, !v.isNaN else {
        throw TodoError(Msg: "\"\(k)\" must be a number from \(lo) to \(hi).")
    }
    if p.kind == "int" && v != trunc(v) {
        throw TodoError(Msg: "\"\(k)\" must be a whole number from \(lo) to \(hi).")
    }
    if v < p.min - 1e-9 || v > p.max + 1e-9 {
        var unit = ""
        if p.unit != "" {
            unit = " (" + p.unit + ")"
        }
        throw TodoError(Msg: "\"\(k)\" must be from \(lo) to \(hi)\(unit).")
    }
    let steps = (v - p.min) / p.step
    if abs(steps - jsRound(steps)) > 1e-6 && v != p.max {
        throw TodoError(Msg: "\"\(k)\" moves in steps of \(formatNumber(p.step)) from \(lo).")
    }
    if p.kind == "int" {
        return v
    }
    return round4(v)
}

/// stepFrom is the value one step from value in direction (+1 or -1), or nil
/// past the bounds.
func stepFrom(_ key: String, _ value: Any?, _ direction: Int) -> Any? {
    guard let p = try? paramOf(key), p.kind != "bool" else {
        return nil
    }
    if p.kind == "choice" {
        var i = -1
        for (j, c) in p.choices.enumerated() where jsSame(c, value) {
            i = j
        }
        i += direction
        if i >= 0 && i < p.choices.count {
            return p.choices[i]
        }
        return nil
    }
    let v = value as? Double ?? 0
    let next = round4(v + Double(direction) * p.step)
    if next < p.min - 1e-9 || next > p.max + 1e-9 {
        return nil
    }
    return next
}

/// settingsOf is every setting's value in force: what was set, else the default.
func settingsOf(_ db: Obj?) -> Obj? {
    let out = Obj()
    for p in Params {
        out.Set(p.key, p.def)
    }
    let set = db.Obj("tuning").Obj("values")
    for k in set.Keys() where out.Has(k) {
        out.Set(k, set.Get(k))
    }
    return out
}

/// planFrom is the plan a new pre-habit starts with, from the settings.
func planFrom(_ s: Obj?) -> Obj? {
    let n = s.Num("round.perWeek")
    let schedule: Obj
    var length = s.Get("round.length")
    if n >= 7 {
        schedule = Obj("kind", "daily")
    } else {
        schedule = Obj("kind", "weekly", "target", s.Get("round.perWeek"))
        length = Swift.max(7, ceil(s.Num("round.length") / 7) * 7)
    }
    return Obj("schedule", schedule, "length", length, "time", nil, "place", nil, "conditions", [Any?](), "cue", nil, "minimum", nil, "bar", barFrom(s))
}

func barFrom(_ s: Obj?) -> Obj? {
    Obj("minRate", s.Get("bar.minRate"), "minAttempts", s.Get("bar.minAttempts"), "anchor", s.Get("bar.anchor"),
        "anchorShare", s.Get("bar.anchorShare"), "windowMinutes", s.Get("bar.windowMinutes"), "maxWindows", s.Get("bar.maxWindows"))
}

/// roundSnapshot is what a round records of the settings it started with.
func roundSnapshot(_ s: Obj?) -> Obj? {
    let out = Obj()
    for p in Params where p.applies == "round" {
        out.Set(p.key, s.Get(p.key))
    }
    return out
}

let pluralS = MustCompile(#"s\b"#)

/// formatValue is how a value reads: "80%", "14 days", "every day", "left out".
func formatValue(_ key: String, _ value: Any?) -> String {
    guard let p = try? paramOf(key) else {
        return jsString(value)
    }
    let num = value as? Double
    let n = num ?? 0, isNum = num != nil
    if p.kind == "bool" {
        if truthy(value) {
            return "on"
        }
        return "off"
    } else if key == "count.unlogged" {
        if value as? String == "skipped" {
            return "left out"
        }
        return "counted as missed"
    } else if key == "round.perWeek" {
        if isNum && n >= 7 {
            return "every day"
        }
        return jsString(value) + " days a week"
    } else if key == "wish.fade" && isNum && n == 0 {
        return "never"
    } else if key == "reminder.lead" && isNum && n == 0 {
        return "at the time"
    } else if p.kind == "choice" {
        return jsString(value)
    } else if p.unit == "share" || p.unit == "share of words" {
        return pct(n)
    } else if p.unit != "" {
        var unit = p.unit
        if isNum && n == 1 {
            if let loc = pluralS.FindStringIndex(unit) {
                unit = String(unit[..<loc.lowerBound]) + String(unit[loc.upperBound...])
            }
        }
        return jsString(value) + " " + unit
    }
    return jsString(value)
}

// MARK: changing them

/// tuningOf is the tuning of a file, made if it isn't there yet.
func tuningOf(_ db: Obj?) -> Obj? {
    var t = db.Obj("tuning")
    if t == nil {
        t = Obj("values", Obj(), "history", [Any?](), "nextChange", 1.0)
        db.Set("tuning", t)
    }
    if t.Get("values") == nil {
        t.Set("values", Obj())
    }
    if t.Get("history") == nil {
        t.Set("history", [Any?]())
    }
    if t.Get("nextChange") == nil {
        t.Set("nextChange", 1.0)
    }
    return t
}

struct changeOpts {
    var reason: Any? = nil
    var source: Any? = nil // nil when not given: "owner"
    var by = "", via = ""
    var evidence: Any? = nil
    var auto = false
    var undoes: Any? = nil
}

/// changeParam sets a value inside a change. Returns the history entry, or nil
/// when the value is already that.
func changeParam(_ db: Obj?, _ key: Any?, _ value: Any?, _ o: changeOpts, _ s: scope) throws -> Obj? {
    let p = try paramOf(key)
    var source = o.source
    if source == nil {
        source = "owner"
    }
    let src = source as? String ?? ""
    if !(source is String) || !containsStr(TuningSources, src) {
        throw TodoError(Msg: "Invalid source \"\(jsText(source))\". Expected one of: \(Join(TuningSources, ", "))")
    }
    let to = try checkValue(p.key, value)
    let from = settingsOf(db).Get(p.key)
    if jsSame(from, to) {
        return nil
    }
    let t = tuningOf(db)
    if jsSame(to, p.def) {
        t.Obj("values").Delete(p.key)
    } else {
        t.Obj("values").Set(p.key, to)
    }
    var by = o.by
    if by == "" {
        by = "me"
    }
    var reason: Any? = nil
    if o.reason != nil {
        let r = cut(TrimSpace(jsString(o.reason)), 500)
        if r != "" {
            reason = r
        }
    }
    let id = takeNext(t, "nextChange")
    let entry = Obj("id", id, "key", p.key, "from", from, "to", to, "reason", reason, "source", src, "by", by)
    if o.via != "" {
        entry.Set("via", o.via)
    }
    if truthy(o.evidence) {
        entry.Set("evidence", o.evidence)
    }
    if o.auto {
        entry.Set("auto", true)
    }
    if truthy(o.undoes) {
        entry.Set("undoes", o.undoes)
    }
    entry.Set("at", ISO(s.now))
    t.Set("history", t.Arr("history") + [entry])
    // More room for pre-habits lets the wishes waiting start.
    if p.key == "queue.max" {
        _ = startQueued(db, by, o.via, s)
    }
    return entry
}

/// settingsView is the settings as clients show them, without the proposals.
func settingsView(_ db: Obj?) -> [Any?] {
    let values = settingsOf(db)
    let history = objs(db.Obj("tuning").Arr("history"))
    var out: [Any?] = []
    for p in Params {
        let v = CloneObj(p.obj)
        let value = values.Get(p.key)
        v.Set("value", value)
        v.Set("isDefault", jsSame(value, p.def))
        v.Set("shown", formatValue(p.key, value))
        v.Set("shownDefault", formatValue(p.key, p.def))
        var mine: [Any?] = []
        for h in history where h.Get("key") as? String == p.key {
            mine.append(h)
        }
        v.Set("history", mine)
        out.append(v)
    }
    return out
}

func initTuning() {
    defineKind("setting.set", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let db = state.Obj("aspirations")
        let t = tuningOf(db)
        if c.Key != "" {
            for h in objs(t.Arr("history")) where h.Get("idem") as? String == c.Key {
                return Unchanged(value: Obj("change", h, "settings", settingsOf(db)))
            }
        }
        let change = try changeParam(db, undefinedOr(p, "key"), p.Get("value"), changeOpts(reason: p.Get("reason"), source: undefinedOr(p, "source"), by: c.By, via: c.Via), scopeOf(c))
        guard let change else {
            return Unchanged(value: Obj("change", nil, "settings", settingsOf(db)))
        }
        if c.Key != "" {
            change.Set("idem", c.Key)
        }
        return Obj("change", change, "settings", settingsOf(db))
    }))
    defineKind("setting.reset", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let db = state.Obj("aspirations")
        var changes: [Any?] = []
        for x in Params {
            let change = try changeParam(db, x.key, x.def, changeOpts(reason: "Reset all to default", source: undefinedOr(p, "source"), by: c.By, via: c.Via), scopeOf(c))
            if let change {
                changes.append(change)
            }
        }
        if changes.isEmpty {
            return Unchanged(value: Obj("changes", changes, "settings", settingsOf(db)))
        }
        return Obj("changes", changes, "settings", settingsOf(db))
    }))
    defineKind("setting.undo", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let db = state.Obj("aspirations")
        let t = tuningOf(db)
        var entry: Obj? = nil
        for h in objs(t.Arr("history")) where jsSame(h.Get("id"), p.Get("change")) {
            entry = h
            break
        }
        guard let entry else {
            throw TodoError(Msg: "No settings change #\(jsUndef(p.Get("change"), p.Has("change"))).")
        }
        for h in objs(t.Arr("history")) where jsSame(h.Get("undoes"), entry.Get("id")) {
            return Unchanged(value: Obj("change", nil, "settings", settingsOf(db)))
        }
        let key = entry.Str("key")
        if !jsSame(settingsOf(db).Get(key), entry.Get("to")) {
            throw TodoError(Msg: "\"\(key)\" has changed again since change #\(jsString(entry.Get("id"))); change it directly instead.")
        }
        let change = try changeParam(db, key, entry.Get("from"), changeOpts(reason: "Undid change #" + jsString(entry.Get("id")), source: "owner", by: c.By, via: c.Via, undoes: entry.Get("id")), scopeOf(c))
        var v: Any? = nil
        if let change {
            v = change
        }
        return Obj("change", v, "settings", settingsOf(db))
    }))
}

/// undefinedOr is a payload field, or nil when it isn't there: a default
/// applies only then, not to a null (as a JavaScript default argument).
func undefinedOr(_ p: Obj?, _ k: String) -> Any? {
    if !p.Has(k) {
        return nil
    }
    if let v = p.Get(k) {
        return v
    }
    return jsNull()
}

/// jsNull is a null that was given, where nil means "not given".
struct jsNull {}

/// jsText is String(v) where nil is undefined and jsNull is null.
func jsText(_ v: Any?) -> String {
    switch v {
    case nil:
        return "undefined"
    case is jsNull:
        return "null"
    default:
        return jsString(v)
    }
}
