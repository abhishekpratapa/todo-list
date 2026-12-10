// Aspirations worked out: whether a wish matches one already said, and how a
// pre-habit's rounds are going. Ported from cli/internal/fold/trials.go (the Go
// port of src/trials.js). Everything here is a pure function of an aspiration's
// rounds, its events and which day is "today"; nothing here is stored.

import Foundation

// The fixed rules (src/trials.js, RULES): the ones that are not settings.
let ruleFloor = 3 // a rate under a condition needs this many days on each side
let ruleDayStart = "03:00" // days are habit days
let dayMinutes = 24 * 60

public let Anchors = ["none", "place", "time", "cue", "either", "both"]
public let Unlogged = ["missed", "skipped"]
public let Stages = ["wish", "prehabit", "habit", "dropped"]
public let Outcomes = ["done", "missed"]

func pct(_ rate: Double) -> String { "\(formatNumber(jsRound(rate * 100)))%" }

func capital(_ s: String) -> String {
    // charAt(0) is one UTF-16 unit: half of a pair is left as it is.
    let r = Array(s.unicodeScalars)
    if r.isEmpty || r[0].value > 0xFFFF {
        return s
    }
    var rest = String.UnicodeScalarView()
    rest.append(contentsOf: r[1...])
    return ToUpper(String(r[0])) + String(rest)
}

func pluralWord(_ n: Int, _ word: String, _ many: String) -> String {
    var many = many
    if many == "" {
        many = word + "s"
    }
    if n == 1 {
        return "\(n) \(word)"
    }
    return "\(n) \(many)"
}

/// Go's %02d.
private func pad2(_ n: Int) -> String { n >= 0 && n < 10 ? "0\(n)" : "\(n)" }

func clockOf(_ m: Int) -> String { "\(pad2(m / 60)):\(pad2(m % 60))" }

func wrapMinutes(_ m: Int) -> Int { ((m % dayMinutes) + dayMinutes) % dayMinutes }

func daysFromTo(_ from: String, _ to: String) -> Int {
    Int(jsRound(Double(utcDay(to).UnixMilli() - utcDay(from).UnixMilli()) / 864e5))
}

// MARK: matching what was said

/// Words that say how a wish was put rather than what it is. (Go fills it in
/// init(); a Swift global is made the first time it is read.)
let filler: [String: Bool] = {
    var out: [String: Bool] = [:]
    for w in Fields("""
        i id im ive me my myself we would like love want wanna should could ought must
        need mean wish hope gonna going will really maybe just actually try trying to be
        start starting begin get getting go into do doing add make some more again regularly
        often every each daily habit habits a an the of in on at for with and it that
        """) {
        out[w] = true
    }
    return out
}()

let consonantPair = MustCompile(#"([b-df-hj-np-tv-z])$"#)

/// w less its last n bytes (the suffixes are ASCII).
private func dropBytes(_ w: String, _ n: Int) -> String { ByteSlice(w, 0, ByteLen(w) - n) }

/// stem is a light stemmer: enough that "typing", "types" and "type" are one
/// word, and "faster" is "fast". Consistent rather than right.
func stem(_ word: String) -> String {
    var w = word
    let was = w
    let n = len16(w)
    if n > 4 && w.hasSuffix("ies") {
        w = dropBytes(w, 3) + "y"
    } else if n > 6 && w.hasSuffix("ation") {
        w = dropBytes(w, 3)
    } else if n > 5 && w.hasSuffix("ing") {
        w = dropBytes(w, 3)
    } else if n > 4 && w.hasSuffix("ed") {
        w = dropBytes(w, 2)
    } else if n > 5 && (w.hasSuffix("er") || w.hasSuffix("ly")) {
        w = dropBytes(w, 2)
    } else if n > 3 && w.hasSuffix("s") && !w.hasSuffix("ss") {
        w = dropBytes(w, 1)
    }
    // jogging -> jogg -> jog
    let b = Array(w.utf8)
    if w != was && len16(w) > 3 && b.count >= 2 {
        let last = b[b.count - 1]
        if b[b.count - 2] == last && consonantPair.MatchString(w) {
            w = dropBytes(w, 1)
        }
    }
    if len16(w) > 3 && w.hasSuffix("e") {
        w = dropBytes(w, 1)
    }
    return w
}

func len16(_ s: String) -> Int { s.utf16.count }

let apostrophes = MustCompile("[’']")
let nonWord = MustCompile(#"[^\p{L}\p{N}]+"#)

/// wordSet is a set of words that keeps the order they came in.
final class wordSet {
    var list: [String]
    var has: [String: Bool]

    init(list: [String] = [], has: [String: Bool] = [:]) {
        self.list = list
        self.has = has
    }

    func add(_ w: String) {
        if !(has[w] ?? false) {
            has[w] = true
            list.append(w)
        }
    }
}

/// wordsOf is the words of a wish that say what it is, stemmed.
func wordsOf(_ text: String) -> wordSet {
    let plain = nonWord.ReplaceAllString(apostrophes.ReplaceAllString(ToLower(text), ""), " ")
    let s = wordSet(has: [:])
    for w in Split(plain, " ") {
        if w != "" && !(filler[w] ?? false) {
            s.add(stem(w))
        }
    }
    return s
}

struct likeness {
    var score: Double = 0
    var match: Bool = false
}

/// similarity is how alike two wordings are: Jaccard, matching at threshold.
func similarity(_ x: wordSet, _ y: wordSet, _ threshold: Double) -> likeness {
    if x.list.isEmpty || y.list.isEmpty {
        return likeness()
    }
    var shared = 0
    for w in x.list {
        if y.has[w] ?? false {
            shared += 1
        }
    }
    let score = Double(shared) / Double(x.list.count + y.list.count - shared)
    // One word inside another wording is too little to go on.
    let least = min(x.list.count, y.list.count)
    let contained = least >= 2 && shared == least
    return likeness(score: jsRound(score * 1e4) / 1e4, match: score >= threshold - 1e-9 || contained)
}

let stageOrder: [String: Int] = ["wish": 0, "prehabit": 0, "habit": 1, "dropped": 2]

func stageRank(_ s: String) -> Int {
    if let r = stageOrder[s] {
        return r
    }
    return 3
}

struct candidate {
    var id: Double
    var stage: String
    var texts: [String]
}

struct match {
    var id: Double
    var stage: String
    var score: Double
    var text: String
}

/// bestMatch is the aspiration a wording is best taken as, or nil. The closest
/// wins; on a tie, one still in play beats one that graduated, which beats one
/// put away, and then the oldest.
func bestMatch(_ text: String, _ candidates: [candidate], _ threshold: Double) -> match? {
    let words = wordsOf(text)
    var best: match?
    for c in candidates {
        for t in c.texts {
            let s = similarity(words, wordsOf(t), threshold)
            if !s.match {
                continue
            }
            var better = best == nil
            if let b = best {
                better = s.score > b.score ||
                    (s.score == b.score && stageRank(c.stage) < stageRank(b.stage)) ||
                    (s.score == b.score && (stageOrder[c.stage] ?? 0) == (stageOrder[b.stage] ?? 0) && hasStage(c.stage) == hasStage(b.stage) && c.id < b.id)
            }
            if better {
                best = match(id: c.id, stage: c.stage, score: s.score, text: t)
            }
        }
    }
    return best
}

/// hasStage: STAGE_ORDER[x] === STAGE_ORDER[y] in JavaScript is true for two
/// unknown stages too (undefined === undefined).
func hasStage(_ s: String) -> Bool { stageOrder[s] != nil }

let titlePrefix = MustCompile(#"(?i)^(i[’']?d (really )?(like|love) to|i would (really )?(like|love) to|i (really )?(want|need|mean|ought|have) to|i wanna|i should|i wish i (could|did)?|i must|i[’']?m going to|i[’']?m gonna)\s+"#)
let titleEnd = MustCompile(#"[.!]+$"#)

/// titleOf is how a wish reads as a title: what was said, less "I'd like to".
func titleOf(_ text: String) -> String {
    var t = Join(Fields(text), " ")
    t = titleEnd.ReplaceAllString(titlePrefix.ReplaceAllString(t, ""), "")
    return capital(t)
}

/// saidDays is the different days something was said on within the window that
/// ends today, counting from since (the day it last became a wish) if given.
func saidDays(_ expressions: [Obj], _ today: String, _ since: Any?, _ window: Int) -> [String] {
    let first = AddDays(today, -(window - 1))
    var from = first
    if let s = since as? String, s > first {
        from = s
    }
    var seen: [String: Bool] = [:]
    var out: [String] = []
    for e in expressions {
        let d = e.Str("day")
        if !(seen[d] ?? false) && d >= from && d <= today {
            seen[d] = true
            out.append(d)
        }
    }
    out.sort(by: goLess)
    return out
}

// MARK: rounds

/// indexAttempts is the attempts of a round that still stand, one per day: the
/// latest logged, by when it happened and then by when it arrived.
func indexAttempts(_ events: [Obj]) -> [String: Obj] {
    let undone = undoneSet(events)
    var byDay: [String: Obj] = [:]
    for e in events {
        let id = e.Get("id") as? Double ?? 0
        if e.Str("kind") != "attempt" || (undone[id] ?? false) {
            continue
        }
        let was = byDay[e.Str("day")]
        if was == nil || e.Str("at") > was!.Str("at") || (e.Str("at") == was!.Str("at") && id > was!.Num("id")) {
            byDay[e.Str("day")] = e
        }
    }
    return byDay
}

func perWeek(_ schedule: Obj?) -> Int {
    switch schedule.Str("kind") {
    case "daily":
        return 7
    case "days":
        return schedule.Arr("days").count
    default:
        return schedule.Int("target")
    }
}

func roundEnd(_ start: String, _ plan: Obj?) -> String { AddDays(start, plan.Int("length") - 1) }

/// asks says whether a plan counted in days asks for a day. A plan counted in
/// weeks asks for none in particular.
func asks(_ plan: Obj?, _ day: String) -> Bool {
    let s = plan.Obj("schedule")
    switch s.Str("kind") {
    case "daily":
        return true
    case "days":
        return containsStr(strs(s.Get("days")), weekdayOf(day))
    default:
        return false
    }
}

struct row {
    var day: String
    var state: String
    var attempt: Obj?
}

func dayRows(_ round: Obj?, _ byDay: [String: Obj], _ today: String, _ last: String) -> [row] {
    var rows: [row] = []
    let plan = round.Obj("plan")
    let weekly = plan.Obj("schedule").Str("kind") == "weekly"
    var day = round.Str("start")
    while day <= last {
        let a = byDay[day]
        var state: String
        if let a {
            state = a.Str("outcome")
        } else if !weekly && !asks(plan, day) {
            state = "off"
        } else if day > today {
            state = "future"
        } else if weekly {
            state = day == today ? "open" : "none"
        } else {
            state = day == today ? "open" : "unlogged"
        }
        rows.append(row(day: day, state: state, attempt: a))
        day = AddDays(day, 1)
    }
    return rows
}

let rowCodes = ["done": "d", "missed": "x", "unlogged": "u", "open": "o", "future": "_", "off": ".", "none": "."]

/// unloggedRule is how a round counts a day asked for that ended with nothing
/// logged: the rule in force when it started.
func unloggedRule(_ round: Obj?) -> String {
    if let t = round.Obj("tuning") {
        if let v = t.Get("count.unlogged") as? String {
            return v
        }
    }
    return "missed"
}

/// floorOf is the fewest days a round must count to graduate: the bar's floor,
/// but never more than the days the round asks for.
func floorOf(_ bar: Obj?, _ total: Int) -> Int {
    var n = 0
    if let v = bar.Get("minAttempts") as? Double {
        n = GoInt(v)
    }
    return min(n, total)
}

struct counts {
    var asked = 0, done = 0, missed = 0, missedLogged = 0, unlogged = 0, total = 0
    var rate: Any? = nil
    var canMeet = false
}

func tally(_ round: Obj?, _ rows: [row], _ today: String) -> counts {
    let plan = round.Obj("plan")
    let minRate = plan.Obj("bar").Num("minRate")
    let skip = unloggedRule(round) == "skipped"
    let yesterday = AddDays(today, -1)
    var done = 0, missed = 0, unlogged = 0, total = 0, possible = 0
    if plan.Obj("schedule").Str("kind") == "weekly" {
        let n = plan.Obj("schedule").Int("target")
        var i = 0
        while i < rows.count {
            let week = Array(rows[i..<min(i + 7, rows.count)])
            func countOf(_ f: (row) -> Bool) -> Int {
                var c = 0
                for r in week where f(r) {
                    c += 1
                }
                return c
            }
            let d = min(n, countOf { $0.state == "done" })
            let x = countOf { $0.state == "missed" }
            let last = week[week.count - 1].day
            total += n
            if last < today {
                // A week that is over asked for n days, however many were logged.
                done += d
                missed += min(x, n - d)
                unlogged += max(0, n - d - x)
                possible += d
                if last == yesterday {
                    possible += min(n - d, countOf { $0.day == yesterday && $0.state == "none" })
                }
            } else {
                done += d
                missed += min(x, n - d)
                let free = countOf { r in
                    (r.day >= today && r.attempt == nil) || (r.day == yesterday && r.attempt == nil)
                }
                possible += d + min(n - d, free)
            }
            i += 7
        }
    } else {
        for r in rows {
            if r.state == "off" {
                continue
            }
            total += 1
            switch r.state {
            case "done":
                done += 1
            case "missed":
                missed += 1
            case "unlogged":
                unlogged += 1
            default:
                break
            }
            // What could still be done: today, the days to come, and yesterday.
            if r.state == "done" || r.state == "open" || r.state == "future" || (r.state == "unlogged" && r.day == yesterday) {
                possible += 1
            }
        }
    }
    var asked = done + missed
    if !skip {
        asked += unlogged
    }
    let open = possible - done
    var best: Double = 0
    var most = total
    if skip {
        if let v = ratio(Double(done + open), Double(done + missed + open)) as? Double {
            best = v
        }
        most = done + missed + open
    } else if total > 0 {
        best = Double(possible) / Double(total)
    }
    let floor = floorOf(plan.Obj("bar"), total)
    var c = counts(asked: asked, done: done, missedLogged: missed, unlogged: unlogged, total: total)
    c.missed = missed
    if !skip {
        c.missed += unlogged
    }
    c.rate = ratio(Double(done), Double(asked))
    c.canMeet = total > 0 && best >= minRate - 1e-9 && most >= floor
    return c
}

// MARK: what helped

struct side {
    var done: Int
    var of: Int
    var rate: Any?

    func obj() -> Obj? {
        Obj("done", Double(done), "of", Double(of), "rate", rate)
    }
}

func sideOf(_ rows: [row]) -> side {
    var d = 0
    for r in rows where r.state == "done" {
        d += 1
    }
    return side(done: d, of: rows.count, rate: ratio(Double(d), Double(rows.count)))
}

func rateOf(_ v: Any?) -> Double { v as? Double ?? 0 }

let weekdayPlural = ["sun": "Sundays", "mon": "Mondays", "tue": "Tuesdays", "wed": "Wednesdays", "thu": "Thursdays", "fri": "Fridays", "sat": "Saturdays"]

func sentence(_ kind: String, _ name: String, _ w: side, _ wo: side) -> String {
    let a = "\(w.done) of \(w.of)"
    let b = "\(wo.done) of \(wo.of)"
    switch kind {
    case "condition":
        return "When “\(name)”: \(a). Otherwise: \(b)."
    case "tag":
        return "Tagged \(name): \(a). Otherwise: \(b)."
    case "place":
        return "At \(name): \(a). Elsewhere: \(b)."
    default:
        return "On \(weekdayPlural[name] ?? ""): \(a). Other days: \(b)."
    }
}

struct finding {
    var kind: String
    var name: String
    var with: side
    var wo: side
    var diff: Double
    var text: String

    func obj() -> Obj? {
        Obj("kind", kind, "name", name, "with", with.obj(), "without", wo.obj(), "diff", diff, "text", text)
    }
}

/// localeCompare orders text as String.prototype.localeCompare does for the
/// names this sees: letters before case, then lower case first.
func localeCompare(_ a: String, _ b: String) -> Int {
    let la = ToLower(a), lb = ToLower(b)
    if goLess(la, lb) {
        return -1
    }
    if goLess(lb, la) {
        return 1
    }
    if !goLess(a, b) && !goLess(b, a) {
        return 0
    }
    if goLess(b, a) { // lower case sorts first, and is the higher byte
        return -1
    }
    return 1
}

/// conditionalRates is the rate when something was so and when it wasn't, for
/// each condition, tag, place and weekday: only where each side has enough
/// days, biggest difference first.
func conditionalRates(_ round: Obj?, _ rows: [row]) -> [finding] {
    var logged: [row] = []
    for r in rows where r.attempt != nil {
        logged.append(r)
    }
    var counted = ["done", "missed", "unlogged"]
    if unloggedRule(round) == "skipped" {
        counted = ["done", "missed"]
    }
    var decided: [row] = []
    for r in rows where containsStr(counted, r.state) {
        decided.append(r)
    }
    var found: [finding] = []
    func consider(_ kind: String, _ name: String, _ pool: [row], _ has: (row) -> Bool, _ known: ((row) -> Bool)?) {
        var w: [row] = [], wo: [row] = []
        for r in pool {
            if let known, !known(r) {
                continue
            }
            if has(r) {
                w.append(r)
            } else {
                wo.append(r)
            }
        }
        if w.count < ruleFloor || wo.count < ruleFloor {
            return
        }
        let ws = sideOf(w), wos = sideOf(wo)
        found.append(finding(kind: kind, name: name, with: ws, wo: wos, diff: jsRound((rateOf(ws.rate) - rateOf(wos.rate)) * 1e4) / 1e4, text: sentence(kind, name, ws, wos)))
    }
    let conds = wordSet(has: [:])
    for c in strs(round.Obj("plan").Get("conditions")) {
        conds.add(c)
    }
    for r in logged {
        for k in r.attempt.Obj("conditions").Keys() {
            conds.add(k)
        }
    }
    for name in conds.list {
        consider("condition", name, logged,
                 { r in (r.attempt.Obj("conditions").Get(name) as? Bool) == true },
                 { r in r.attempt.Obj("conditions").Get(name) is Bool })
    }
    let tags = wordSet(has: [:])
    for r in logged {
        for t in strs(r.attempt.Get("tags")) {
            tags.add(t)
        }
    }
    for tag in tags.list {
        consider("tag", tag, logged, { r in containsStr(strs(r.attempt.Get("tags")), tag) }, nil)
    }
    var attempts: [Obj] = []
    for r in logged {
        attempts.append(r.attempt!)
    }
    for place in placeNames(attempts) {
        consider("place", place, logged, { r in samePlace(r.attempt.Str("place"), place) }, nil)
    }
    var pool = decided
    if round.Obj("plan").Obj("schedule").Str("kind") == "weekly" {
        pool = logged
    }
    let days = wordSet(has: [:])
    for r in pool {
        days.add(weekdayOf(r.day))
    }
    for d in days.list {
        consider("weekday", d, pool, { r in weekdayOf(r.day) == d }, nil)
    }
    let order = ["condition", "tag", "place", "weekday"]
    func indexOfKind(_ k: String) -> Int {
        order.firstIndex(of: k) ?? -1
    }
    // With two places (or two weekdays) each is the other's "otherwise": say it once.
    func mirror(_ x: finding, _ y: finding) -> Bool {
        x.kind == y.kind && x.with.done == y.wo.done && x.with.of == y.wo.of && x.wo.done == y.with.done && x.wo.of == y.with.of
    }
    var fuller = found
    SliceStable(&fuller) { a, b in
        if a.with.of != b.with.of {
            return a.with.of > b.with.of
        }
        return a.diff > b.diff
    }
    var kept: [finding] = []
    for (i, x) in fuller.enumerated() {
        var dup = false
        for y in fuller[..<i] where mirror(x, y) {
            dup = true
            break
        }
        if !dup {
            kept.append(x)
        }
    }
    SliceStable(&kept) { a, b in
        if abs(a.diff) != abs(b.diff) {
            return abs(a.diff) > abs(b.diff)
        }
        if indexOfKind(a.kind) != indexOfKind(b.kind) {
            return indexOfKind(a.kind) < indexOfKind(b.kind)
        }
        return localeCompare(a.name, b.name) < 0
    }
    return kept
}

// MARK: where and when it worked

func samePlace(_ a: String, _ b: String) -> Bool {
    a != "" && b != "" && ToLower(a) == ToLower(b)
}

/// placeNames is place names as first written, one per place whatever the capitals.
func placeNames(_ attempts: [Obj]) -> [String] {
    var seen: [String: Bool] = [:]
    var out: [String] = []
    for a in attempts {
        let p = a.Str("place")
        if p != "" && !(seen[ToLower(p)] ?? false) {
            seen[ToLower(p)] = true
            out.append(p)
        }
    }
    return out
}

struct placeCount {
    var name: String
    var count: Int
    var share: Any?
}

struct places {
    var total = 0, placed = 0
    var list: [placeCount] = []

    func top() -> placeCount? {
        list.first
    }

    func obj() -> Obj? {
        var list: [Any?] = []
        for x in self.list {
            list.append(Obj("name", x.name, "count", Double(x.count), "share", x.share))
        }
        var top: Any? = nil
        if !list.isEmpty {
            top = list[0]
        }
        return Obj("total", Double(total), "placed", Double(placed), "places", list, "top", top)
    }
}

func placeConsistency(_ successes: [Obj]) -> places {
    var list: [placeCount] = []
    for name in placeNames(successes) {
        var n = 0
        for a in successes where samePlace(a.Str("place"), name) {
            n += 1
        }
        list.append(placeCount(name: name, count: n, share: ratio(Double(n), Double(successes.count))))
    }
    SliceStable(&list) { a, b in
        if a.count != b.count {
            return a.count > b.count
        }
        return localeCompare(a.name, b.name) < 0
    }
    var placed = 0
    for a in successes where a.Str("place") != "" {
        placed += 1
    }
    return places(total: successes.count, placed: placed, list: list)
}

func clockDistance(_ a: Double, _ b: Double) -> Double {
    let d = fmod(abs(a - b), Double(dayMinutes))
    return min(d, Double(dayMinutes) - d)
}

/// hypot is Math.hypot as V8 works it out, so both reach the same last bit.
func hypot(_ x: Double, _ y: Double) -> Double {
    let ax = abs(x), ay = abs(y)
    let m = max(ax, ay)
    if m == 0 {
        return 0
    }
    var sum = 0.0, comp = 0.0
    for v in [ax, ay] {
        let n = v / m
        let summand = n * n - comp
        let prelim = sum + summand
        comp = (prelim - sum) - summand
        sum = prelim
    }
    return sqrt(sum) * m
}

/// circularMean is the mean of times on the clock face, and how tightly they gather.
func circularMean(_ points: [Double]) -> (Double, Double) {
    var x = 0.0, y = 0.0
    for p in points {
        let a = (2 * Double.pi * p) / Double(dayMinutes)
        x += cos(a)
        y += sin(a)
    }
    let r = hypot(x, y) / Double(points.count)
    let mean = Double(wrapMinutes(GoInt(jsRound(snapMinute((atan2(y, x) * Double(dayMinutes)) / (2 * Double.pi))))))
    return (mean, r)
}

/// snapMinute: to a millionth of a minute, before rounding to a minute. Sin, cos
/// and atan2 differ in their last bits between JavaScript, Go and Swift, which at
/// half a minute would round two ways (src/trials.js, snap).
func snapMinute(_ m: Double) -> Double { jsRound(m * 1e6) / 1e6 }

/// spread is the circular standard deviation of times of day, in minutes.
func spread(_ points: [Double]) -> Any? {
    if points.count < 2 {
        if points.count == 1 {
            return 0.0
        }
        return nil
    }
    let (_, r) = circularMean(points)
    if r <= 1e-9 {
        return nil
    }
    return jsRound(snapMinute((sqrt(-2 * log(min(1, r))) * Double(dayMinutes)) / (2 * Double.pi)))
}

struct window {
    var centre: Double = 0, from: Double = 0, until: Double = 0
    var members: [Double] = []
}

/// clusterTimes groups times of day into at most max windows of ±width minutes.
func clusterTimes(_ points: [Double], _ width: Double, _ most: Int) -> [window] {
    var left = points
    var windows: [window] = []
    while !left.isEmpty && windows.count < most {
        var best: window?
        var bestCost = 0.0
        for c in left {
            var members: [Double] = []
            var cost = 0.0
            for p in left where clockDistance(p, c) <= width {
                members.append(p)
            }
            for p in members {
                cost += clockDistance(p, c)
            }
            if best == nil || members.count > best!.members.count || (members.count == best!.members.count && cost < bestCost) {
                best = window(centre: c, members: members)
                bestCost = cost
            }
        }
        var chosen = best!
        let (mean, _) = circularMean(chosen.members)
        var again: [Double] = []
        for p in left where clockDistance(p, mean) <= width {
            again.append(p)
        }
        if again.count >= chosen.members.count {
            chosen = window(centre: mean, members: again)
        }
        chosen.from = Double(wrapMinutes(GoInt(chosen.centre - width)))
        chosen.until = Double(wrapMinutes(GoInt(chosen.centre + width)))
        windows.append(chosen)
        left = without(left, chosen.members)
    }
    return windows
}

/// without is points less taken, counting repeats.
func without(_ points: [Double], _ taken: [Double]) -> [Double] {
    var count: [Double: Int] = [:]
    for p in taken {
        count[p, default: 0] += 1
    }
    var out: [Double] = []
    for p in points {
        if (count[p] ?? 0) == 0 {
            out.append(p)
            continue
        }
        count[p]! -= 1
    }
    return out
}

/// minuteOf is when an attempt happened, as minutes from the start of its day;
/// -1 when it was logged on another day than the one it counts for.
func minuteOf(_ a: Obj?) -> Int {
    let zone = a.Str("zone")
    let (ms, ok) = parseTime(a.Get("at"))
    if zone == "" || !ok || HabitDay(ms, zone, ruleDayStart) != a.Str("day") {
        return -1
    }
    let (_, clock) = localParts(ms, zone)
    return wrapMinutes(minutesOfTime(clock) - minutesOfTime(ruleDayStart))
}

func atClock(_ m: Int) -> String { clockOf(wrapMinutes(m + minutesOfTime(ruleDayStart))) }

struct timeWindow {
    var centre: String, from: String, until: String, first: String, last: String
    var count: Int
    var share: Any?
}

struct timeAnchor {
    var met = false
    var windows = 0, count = 0
    var share: Any? = nil
}

struct times {
    var total = 0, untimed = 0
    var windows: [timeWindow] = []
    var spread: Any? = nil
    var anchor = timeAnchor()

    func obj() -> Obj? {
        var list: [Any?] = []
        for w in windows {
            list.append(Obj("centre", w.centre, "from", w.from, "until", w.until, "first", w.first, "last", w.last, "count", Double(w.count), "share", w.share))
        }
        return Obj("total", Double(total), "untimed", Double(untimed), "windows", list, "spread", spread,
                   "anchor", Obj("met", anchor.met, "windows", Double(anchor.windows), "count", Double(anchor.count), "share", anchor.share))
    }
}

func timeConsistency(_ successes: [Obj], _ bar: Obj?) -> times {
    var points: [Double] = []
    for a in successes {
        let m = minuteOf(a)
        if m >= 0 {
            points.append(Double(m))
        }
    }
    let width = bar.Num("windowMinutes")
    var tw: [timeWindow] = []
    for w in clusterTimes(points, width, bar.Int("maxWindows")) {
        // A centre on a five-minute mark, so a reminder made from it reads 08:35.
        let centre = GoInt(jsRound(w.centre / 5) * 5)
        var lo = Double.infinity, hi = -Double.infinity
        for p in w.members {
            var d = Double(wrapMinutes(GoInt(p - w.centre)))
            if d > Double(dayMinutes) / 2 {
                d -= Double(dayMinutes)
            }
            lo = min(lo, d)
            hi = max(hi, d)
        }
        tw.append(timeWindow(
            centre: atClock(centre), from: atClock(centre - GoInt(width)), until: atClock(centre + GoInt(width)),
            first: atClock(GoInt(w.centre + lo)), last: atClock(GoInt(w.centre + hi)),
            count: w.members.count, share: ratio(Double(w.members.count), Double(points.count))
        ))
    }
    return times(total: points.count, untimed: successes.count - points.count, windows: tw, spread: spread(points), anchor: anchorOf(tw, points.count, bar))
}

/// anchorOf is the fewest windows that hold anchorShare of the timed successes,
/// or how close the most of them come.
func anchorOf(_ windows: [timeWindow], _ total: Int, _ bar: Obj?) -> timeAnchor {
    var count = 0
    var k = 1
    while k <= windows.count {
        count += windows[k - 1].count
        if total > 0 && Double(count) / Double(total) >= bar.Num("anchorShare") {
            return timeAnchor(met: true, windows: k, count: count, share: ratio(Double(count), Double(total)))
        }
        k += 1
    }
    return timeAnchor(met: false, windows: windows.count, count: count, share: ratio(Double(count), Double(total)))
}

struct cue {
    var name: Any? = nil
    var count = 0, of = 0
    var share: Any? = nil
}

func cueConsistency(_ successes: [Obj], _ name: Any?) -> cue {
    guard let n = name as? String, n != "" else {
        return cue(name: nil, count: 0, of: successes.count, share: nil)
    }
    var c = 0
    for a in successes where (a.Obj("conditions").Get(n) as? Bool) == true {
        c += 1
    }
    return cue(name: n, count: c, of: successes.count, share: ratio(Double(c), Double(successes.count)))
}

// MARK: the graduation check

func listed(_ items: [String]) -> String {
    if items.count < 3 {
        return Join(items, " and ")
    }
    return Join(Array(items[..<(items.count - 1)]), ", ") + " and " + items[items.count - 1]
}

/// analysis is one round worked out (analyzeRound). Go embeds its counts; here
/// they are a field, read through the properties below as the Go reads them.
final class analysis {
    var n: Any? = nil
    var start = "", end = ""
    var plan: Obj? = nil
    var outcome: Any? = nil, closedOn: Any? = nil, why: Any? = nil
    var day = 0, left = 0
    var complete = false
    var counts = TodosFold.counts()
    var calendar = ""
    var days: [Any?] = []
    var findings: [finding] = []
    var places = TodosFold.places()
    var times = TodosFold.times()
    var cue = TodosFold.cue()
    var check: Obj? = nil
    var met = false
    var suggested: Obj? = nil
    var suggestion: Any? = nil

    var asked: Int { get { counts.asked } set { counts.asked = newValue } }
    var done: Int { get { counts.done } set { counts.done = newValue } }
    var missed: Int { get { counts.missed } set { counts.missed = newValue } }
    var missedLogged: Int { get { counts.missedLogged } set { counts.missedLogged = newValue } }
    var unlogged: Int { get { counts.unlogged } set { counts.unlogged = newValue } }
    var total: Int { get { counts.total } set { counts.total = newValue } }
    var rate: Any? { get { counts.rate } set { counts.rate = newValue } }
    var canMeet: Bool { get { counts.canMeet } set { counts.canMeet = newValue } }

    /// obj is the analysis as the API shows it (a round in full).
    func obj() -> Obj? {
        var findings: [Any?] = []
        for f in self.findings {
            findings.append(f.obj())
        }
        let o = Obj(
            "n", n, "start", start, "end", end, "plan", plan, "outcome", outcome, "closedOn", closedOn, "why", why,
            "day", Double(day), "left", Double(left), "complete", complete,
            "asked", Double(asked), "done", Double(done), "missed", Double(missed), "missedLogged", Double(missedLogged),
            "unlogged", Double(unlogged), "total", Double(total), "rate", rate, "canMeet", canMeet,
            "calendar", calendar, "days", days, "conditions", findings,
            "places", places.obj(), "times", times.obj(),
            "cue", Obj("name", cue.name, "count", Double(cue.count), "of", Double(cue.of), "share", cue.share),
            "check", check, "met", met, "suggestedHabit", suggested, "suggestion", suggestion
        )
        return o
    }

    /// summaryObj is the round summary a view shows (ROUND_SUMMARY, and its line).
    func summaryObj() -> Obj? {
        Obj("n", n, "start", start, "end", end, "day", Double(day), "left", Double(left), "complete", complete,
            "outcome", outcome, "asked", Double(asked), "done", Double(done), "missed", Double(missed),
            "unlogged", Double(unlogged), "total", Double(total), "rate", rate, "met", met, "canMeet", canMeet,
            "calendar", calendar, "line", roundLine(self))
    }
}

/// graduationCheck is each thing the bar asks for, met or not, with its numbers.
func graduationCheck(_ a: analysis) -> Obj? {
    let bar = a.plan.Obj("bar")
    let minRate = bar.Num("minRate")
    let share = bar.Num("anchorShare")
    var list: [Obj] = []
    let length = a.plan.Int("length")
    var text = "The round is complete: day \(a.day) of \(length)."
    if a.complete {
        text = "The round is complete (\(length) days)."
    }
    list.append(Obj("id", "complete", "met", a.complete, "day", Double(a.day), "length", a.plan.Get("length"), "text", text))
    let rateV = a.rate as? Double
    let hasRate = rateV != nil
    let rate = rateV ?? 0
    if hasRate {
        text = "A rate of \(pct(minRate)): \(a.done) of \(a.asked), \(pct(rate))."
    } else {
        text = "A rate of \(pct(minRate)): nothing counted yet."
    }
    list.append(Obj("id", "rate", "met", hasRate && rate >= minRate, "rate", a.rate, "minRate", bar.Get("minRate"), "done", Double(a.done), "asked", Double(a.asked), "text", text))
    let floor = floorOf(bar, a.total)
    if floor > 0 {
        var more = ""
        if a.asked < floor {
            more = " so far"
        }
        list.append(Obj("id", "attempts", "met", a.asked >= floor, "asked", Double(a.asked), "need", Double(floor),
                        "text", "At least \(floor) days counted: \(a.asked)\(more)."))
    }
    func place() -> Obj {
        let top = a.places.top()
        let met = top != nil && rateOf(top!.share) >= share
        var name: Any? = nil, sh: Any? = nil
        var count = 0
        var text = "One place for \(pct(share)) of successes: no place logged yet."
        if let top {
            name = top.name
            count = top.count
            sh = top.share
            text = "One place for \(pct(share)) of successes: \(top.count) of \(a.places.total) at \(top.name)."
        }
        return Obj("id", "place", "met", met, "place", name, "count", Double(count), "of", Double(a.places.total), "share", sh, "need", bar.Get("anchorShare"), "text", text)
    }
    func timeReq() -> Obj {
        let t = a.times.anchor
        var used: [String] = []
        for w in a.times.windows[..<min(t.windows, a.times.windows.count)] {
            used.append(w.centre)
        }
        var within = "within ±\(jsString(bar.Get("windowMinutes"))) minutes of at most \(jsString(bar.Get("maxWindows"))) times"
        if bar.Int("maxWindows") == 1 {
            within = "within ±\(jsString(bar.Get("windowMinutes"))) minutes of one time"
        }
        var text: String
        if a.times.total > 0 {
            var around = ""
            if !used.isEmpty {
                around = " around " + listed(used)
            }
            text = "\(capital(within)) for \(pct(share)) of successes: \(t.count) of \(a.times.total)\(around)."
        } else {
            text = "\(capital(within)) for \(pct(share)) of successes: no times yet."
        }
        return Obj("id", "time", "met", t.met, "windows", Double(t.windows), "times", strList(used), "count", Double(t.count), "of", Double(a.times.total), "share", t.share, "need", bar.Get("anchorShare"), "text", text)
    }
    func cueReq() -> Obj {
        let c = a.cue
        let name = c.name as? String
        let named = name != nil
        let met = named && c.of > 0 && rateOf(c.share) >= share
        var text: String
        if !named {
            text = "A cue for \(pct(share)) of successes: the plan names no cue."
        } else if c.of > 0 {
            text = "After “\(name!)” for \(pct(share)) of successes: \(c.count) of \(c.of)."
        } else {
            text = "After “\(name!)” for \(pct(share)) of successes: no successes yet."
        }
        return Obj("id", "cue", "met", met, "cue", c.name, "count", Double(c.count), "of", Double(c.of), "share", c.share, "need", bar.Get("anchorShare"), "text", text)
    }
    let anchor = bar.Str("anchor")
    if anchor == "place" || anchor == "both" {
        list.append(place())
    }
    if anchor == "time" || anchor == "both" {
        list.append(timeReq())
    }
    if anchor == "cue" {
        list.append(cueReq())
    }
    if anchor == "either" {
        let hasCue = a.cue.name is String
        var kinds: [Obj] = [place(), timeReq()]
        if hasCue {
            kinds.append(cueReq())
        }
        var hit: Obj?
        for k in kinds where k.Bool("met") {
            hit = k
            break
        }
        var what = "A place or a time"
        if hasCue {
            what = "A place, a time or a cue"
        }
        var texts: [String] = []
        for k in kinds {
            texts.append(k.Str("text"))
        }
        var text = Join(texts, " ")
        if let hit {
            text = hit.Str("text")
        }
        let req = Obj("id", "anchor", "met", hit != nil, "place", kinds[0], "time", kinds[1])
        if hasCue {
            req.Set("cue", kinds[2])
        }
        req.Set("text", what + ": " + text)
        list.append(req)
    }
    var met = true, metNow = true
    var reqs: [Any?] = []
    for r in list {
        reqs.append(r)
        if !r.Bool("met") {
            met = false
            if r.Str("id") != "complete" {
                metNow = false
            }
        }
    }
    return Obj("met", met, "metNow", metNow, "requirements", reqs)
}

// MARK: suggestions

let dayParts: [(from: Int, name: String)] = [(5 * 60, "Morning"), (12 * 60, "Afternoon"), (17 * 60, "Evening"), (21 * 60, "Night")]

func partOfDay(_ clock: String) -> String {
    let m = minutesOfTime(clock)
    var name = "Night"
    for p in dayParts where m >= p.from {
        name = p.name
    }
    return name
}

/// suggestHabit is the habit a round would graduate into: slots from the time
/// windows that hold its successes; or, with no such times, the plan's number of
/// days a week. The place and the bar go in the note.
func suggestHabit(_ title: String, _ a: analysis) -> Obj? {
    let plan = a.plan
    let bar = plan.Obj("bar")
    let share = bar.Num("anchorShare")
    var notes: [String] = []
    var schedule: Obj?
    if a.times.anchor.met {
        var names: [String: Int] = [:]
        var used = Array(a.times.windows[..<min(a.times.anchor.windows, a.times.windows.count)])
        SliceStable(&used) { x, y in minutesOfTime(x.from) < minutesOfTime(y.from) }
        var slots: [Any?] = []
        for w in used {
            let part = partOfDay(w.centre)
            names[part, default: 0] += 1
            var name = part
            let n = names[part]!
            if n > 1 {
                name = "\(part) \(n)"
            }
            slots.append(Obj("name", name, "remind", w.from, "from", w.from, "until", w.until))
        }
        let s = plan.Obj("schedule")
        switch s.Str("kind") {
        case "days":
            schedule = Obj("kind", "days", "days", Clone(s.Get("days")), "slots", slots)
        case "weekly":
            schedule = Obj("kind", "weekly", "target", s.Get("target"), "remind", nil)
        default:
            schedule = Obj("kind", "daily", "slots", slots)
        }
    } else {
        schedule = Obj("kind", "weekly", "target", Double(perWeek(plan.Obj("schedule"))), "remind", nil)
    }
    if let top = a.places.top(), rateOf(top.share) >= share {
        notes.append("At \(top.name).")
    }
    if let name = a.cue.name as? String, a.cue.of > 0 && rateOf(a.cue.share) >= share {
        notes.append("After “\(name)”.")
    }
    let m = plan.Str("minimum")
    if m != "" {
        notes.append("At least: \(m).")
    }
    if let r = a.rate as? Double {
        notes.append("Round \(jsString(a.n)): \(a.done) of \(a.asked), \(pct(r)); the bar was \(pct(bar.Num("minRate"))).")
    }
    return Obj("name", title, "schedule", schedule, "note", Join(notes, " "))
}

func downsize(_ s: Obj?) -> Obj? {
    switch s.Str("kind") {
    case "daily":
        return Obj("kind", "weekly", "target", 4.0)
    case "days":
        let n = s.Arr("days").count
        if n > 1 {
            return Obj("kind", "weekly", "target", Double(n - 1))
        }
        return nil
    default:
        break
    }
    let t = s.Int("target")
    if t > 1 {
        return Obj("kind", "weekly", "target", Double(t - 1))
    }
    return nil
}

func lengthFor(_ schedule: Obj?, _ length: Int) -> Int {
    if schedule.Str("kind") == "weekly" {
        return max(7, GoInt(ceil(Double(length) / 7)) * 7)
    }
    return length
}

/// withField is a copy of a plan with one field changed, as { ...plan, k: v }.
func withField(_ plan: Obj?, _ kv: Any?...) -> Obj? {
    let out = Obj()
    for k in plan.Keys() {
        out.Set(k, plan.Get(k))
    }
    var i = 0
    while i + 1 < kv.count {
        out.Set(kv[i] as! String, kv[i + 1])
        i += 2
    }
    return out
}

/// suggestRevision is what to try next after a round that missed its bar: the
/// condition, tag or place where it went best, else the time that worked, else
/// smaller. A suggestion; never applied by itself.
func suggestRevision(_ a: analysis) -> Obj? {
    let plan = a.plan
    let minRate = plan.Obj("bar").Num("minRate")
    var helped: [finding] = []
    for c in a.findings where c.diff > 0 && c.kind != "weekday" && rateOf(c.with.rate) >= minRate {
        helped.append(c)
    }
    SliceStable(&helped) { x, y in
        if rateOf(x.with.rate) != rateOf(y.with.rate) {
            return rateOf(x.with.rate) > rateOf(y.with.rate)
        }
        return x.diff > y.diff
    }
    if !helped.isEmpty {
        let h = helped[0]
        if h.kind == "place" {
            return Obj("kind", "place", "text", "It went best at \(h.name): \(h.with.done) of \(h.with.of). Try it there.",
                       "plan", withField(plan, "place", h.name), "basis", h.obj())
        }
        var what = "“\(h.name)”"
        if h.kind == "tag" {
            what = "tagged " + h.name
        }
        let conds = wordSet(has: [:])
        for c in strs(plan.Get("conditions")) {
            conds.add(c)
        }
        if h.kind == "condition" {
            conds.add(h.name)
        }
        return Obj("kind", h.kind, "text", "It went best when \(what): \(h.with.done) of \(h.with.of). Plan for that.",
                   "plan", withField(plan, "conditions", strList(conds.list)), "basis", h.obj())
    }
    if !a.times.windows.isEmpty {
        let top = a.times.windows[0]
        if top.count >= ruleFloor && rateOf(top.share) >= 0.5 {
            let basis = Obj("centre", top.centre, "from", top.from, "until", top.until, "first", top.first, "last", top.last, "count", Double(top.count), "share", top.share)
            return Obj("kind", "time", "text", "\(top.count) of \(a.times.total) successes were around \(top.centre). Try it at \(top.from).",
                       "plan", withField(plan, "time", top.from), "basis", basis)
        }
    }
    var next: Obj?
    if let smaller = downsize(plan.Obj("schedule")) {
        next = withField(plan, "schedule", smaller, "length", Double(lengthFor(smaller, plan.Int("length"))))
    } else {
        next = withField(plan, "length", Double(lengthFor(plan.Obj("schedule"), max(7, plan.Int("length") / 2))))
    }
    return Obj("kind", "smaller", "text", "Nothing stands out. Make it smaller: less each time, or fewer days.", "plan", next, "basis", nil)
}

// MARK: a round, worked out

/// analyzeRound is everything about one round as of now: its days, counts and
/// rate, whether its bar is met or can still be, what helped, where and when it
/// worked, the checklist and, where it applies, a suggestion. A round closed
/// early has `stopped`, the last day it ran, and is read as of the day after.
func analyzeRound(_ round: Obj?, _ events: [Obj], _ now: String, _ title: String) -> analysis {
    let end = round.Str("end")
    var last = end
    let stoppedV = round.Get("stopped") as? String
    let isStopped = stoppedV != nil
    let stopped = stoppedV ?? ""
    if isStopped && stopped != "" && stopped < end {
        last = stopped
    }
    var today = now
    if isStopped && stopped != "" && AddDays(stopped, 1) < now {
        today = AddDays(stopped, 1)
    }
    let byDay = indexAttempts(events)
    let plan = round.Obj("plan")
    let rows = dayRows(round, byDay, today, last)
    let c = tally(round, rows, today)
    let complete = today > end
    let length = plan.Int("length")
    var day = length
    if !complete {
        day = min(length, max(0, daysFromTo(round.Str("start"), today) + 1))
    }
    var successes: [Obj] = []
    var codes = ""
    var days: [Any?] = []
    for r in rows {
        if r.state == "done" {
            successes.append(r.attempt!)
        }
        codes += rowCodes[r.state] ?? ""
        let d = Obj("day", r.day, "state", r.state)
        if let at = r.attempt {
            d.Set("attempt", at.Get("id"))
        }
        days.append(d)
    }
    let a = analysis()
    a.n = round.Get("n")
    a.start = round.Str("start")
    a.end = end
    a.plan = plan
    a.closedOn = round.Get("closedOn")
    a.why = round.Get("why")
    a.day = day
    a.complete = complete
    a.counts = c
    a.calendar = codes
    a.days = days
    a.findings = conditionalRates(round, rows)
    a.places = placeConsistency(successes)
    a.times = timeConsistency(successes, plan.Obj("bar"))
    a.cue = cueConsistency(successes, plan.Get("cue"))
    a.outcome = round.Get("outcome")
    if a.outcome == nil && complete {
        a.outcome = "ended"
    }
    if !complete {
        a.left = max(0, daysFromTo(today, end) + 1)
    }
    a.check = graduationCheck(a)
    a.met = a.check.Bool("metNow")
    a.suggested = suggestHabit(title, a)
    // Only a round that has ended, or can no longer make it, needs a revision suggested.
    if (complete && !a.check.Bool("met")) || (!complete && !c.canMeet) {
        a.suggestion = suggestRevision(a)
    }
    return a
}

/// roundLine is how a round's status reads: "Round 2 · day 6 of 14 · 83%".
func roundLine(_ a: analysis) -> String {
    var parts = ["Round " + jsString(a.n)]
    if a.complete {
        parts.append("ended " + a.end)
    } else {
        parts.append("day \(a.day) of \(a.plan.Int("length"))")
    }
    if let r = a.rate as? Double {
        parts.append(pct(r))
    }
    return Join(parts, " · ")
}

/// planLine is how a plan reads: "every day for 14 days", "4 times a week for 3 weeks".
func planLine(_ plan: Obj?) -> String {
    let s = plan.Obj("schedule")
    var how: String
    switch s.Str("kind") {
    case "daily":
        how = "every day"
    case "days":
        var names: [String] = []
        for d in strs(s.Get("days")) {
            names.append(capital(d))
        }
        how = "on " + listed(names)
    default:
        let t = s.Int("target")
        switch t {
        case 1:
            how = "once a week"
        case 2:
            how = "twice a week"
        default:
            how = "\(t) times a week"
        }
    }
    let length = plan.Num("length")
    var long = pluralWord(GoInt(length), "day", "")
    if s.Str("kind") == "weekly" {
        long = "\(formatNumber(length / 7)) \(length / 7 == 1 ? "week" : "weeks")"
    }
    return how + " for " + long
}
