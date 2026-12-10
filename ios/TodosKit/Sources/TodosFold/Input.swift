// Reading what a change asks for, as src/store.js reads it, before the change
// is made: dates in their many forms, reminder times, and the fields of a
// task, cleaned. This runs only where the change is asked for (live); the
// event records what was decided, so the fold never reads these again.
// Ported from cli/internal/fold/input.go.
//
// The regular expressions spell out Go's ASCII classes (\d is [0-9], \s is
// [\t\n\f\r ], . is [^\n]), as NSRegularExpression's take in more of Unicode.

import Foundation

/// Clock is the moment a change is judged as of, and where.
public struct Clock {
    public var Now: GoTime
    public var Loc: TimeZone

    public init(Now: GoTime, Loc: TimeZone) {
        self.Now = Now
        self.Loc = Loc
    }

    func local() -> GoTime { Now.In(Loc) }

    func today() -> String { local().Format("2006-01-02") }

    func addDays(_ n: Int) -> String { local().AddDate(0, 0, n).Format("2006-01-02") }
}

let weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
let months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]

let monthDayRE = MustCompile(#"^([a-z]{3,9})\.?[\t\n\f\r ]+([0-9]{1,2})(?:st|nd|rd|th)?(?:,?[\t\n\f\r ]+([0-9]{4}))?$"#)
let dayMonthRE = MustCompile(#"^([0-9]{1,2})(?:st|nd|rd|th)?[\t\n\f\r ]+([a-z]{3,9})\.?(?:,?[\t\n\f\r ]+([0-9]{4}))?$"#)
let relDaysRE = MustCompile(#"^(?:\+|in[\t\n\f\r ]+)([0-9]+)[\t\n\f\r ]*(d|days?|w|wks?|weeks?)?$"#)
let wordRE = MustCompile(#"^(?:next[\t\n\f\r ]+)?([a-z]+)$"#)
let isoDayRE = MustCompile(#"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"#)

/// validDate is y-m-d when it is a real date.
func validDate(_ y: Int, _ m: Int, _ d: Int) -> (GoTime, Bool) {
    let t = GoDate(y, m, d, 0, 0, 0, 0, UTC)
    return (t, t.Year() == y && t.Month() == m && t.Day() == d)
}

/// parseMonthDay reads "oct 20", "october 20th", "20 oct", optionally with a
/// year. Without one it is the next such date.
func parseMonthDay(_ v: String, _ c: Clock) -> String {
    var name: String, day: String, year: String
    if let m = monthDayRE.FindStringSubmatch(v) {
        (name, day, year) = (m[1], m[2], m[3])
    } else if let m = dayMonthRE.FindStringSubmatch(v) {
        (day, name, year) = (m[1], m[2], m[3])
    } else {
        return ""
    }
    var month = -1
    for (i, mo) in months.enumerated() {
        if mo.hasPrefix(name) {
            month = i
            break
        }
    }
    if month < 0 {
        return ""
    }
    let (dn, _) = Atoi(day)
    var y = c.local().Year()
    if year != "" {
        (y, _) = Atoi(year)
    }
    var (d, ok) = validDate(y, month + 1, dn)
    if ok && year == "" && goLess(d.Format("2006-01-02"), c.today()) {
        (d, ok) = validDate(y + 1, month + 1, dn)
    }
    if !ok {
        return ""
    }
    return d.Format("2006-01-02")
}

/// ParseDue reads a date: YYYY-MM-DD, today, tomorrow, yesterday, +3d, +2w,
/// "in 3 days", "next week", a weekday ("fri", "next friday"), or a month and
/// day ("oct 20"). nil for none. `what` names the date in the error.
public func ParseDue(_ value: Any?, _ what: String, _ c: Clock) throws -> Any? {
    if value == nil {
        return nil
    }
    let v = ToLower(TrimSpace(jsString(value)))
    switch v {
    case "", "none", "null":
        return nil
    case "today":
        return c.addDays(0)
    case "tomorrow", "tmrw", "tmr":
        return c.addDays(1)
    case "yesterday":
        return c.addDays(-1)
    case "next week":
        return c.addDays(7)
    default:
        break
    }
    if let m = relDaysRE.FindStringSubmatch(v) {
        var (n, _) = Atoi(m[1])
        if m[2].hasPrefix("w") {
            n = n &* 7
        }
        return c.addDays(n)
    }
    if let m = wordRE.FindStringSubmatch(v), ByteLen(m[1]) >= 3 {
        for (i, w) in weekdays.enumerated() {
            if w.hasPrefix(m[1]) {
                var diff = (i - c.local().Weekday() + 7) % 7
                if diff == 0 {
                    diff = 7
                }
                return c.addDays(diff)
            }
        }
    }
    if isoDayRE.MatchString(v) {
        let (y, _) = Atoi(ByteSlice(v, 0, 4))
        let (mo, _) = Atoi(ByteSlice(v, 5, 7))
        let (d, _) = Atoi(ByteSlice(v, 8))
        if validDate(y, mo, d).1 {
            return v
        }
    }
    let d = parseMonthDay(v, c)
    if d != "" {
        return d
    }
    throw TodoError("Unrecognized \(what) \"\(jsString(value))\". Use YYYY-MM-DD, today, tomorrow, +3d, a weekday name, or a date like \"oct 20\".")
}

let relTimeRE = MustCompile(#"^(?:\+|in[\t\n\f\r ]+)([0-9]+)[\t\n\f\r ]*(m|min|mins|minutes?|h|hrs?|hours?|d|days?)$"#)
let isoTimeRE = MustCompile(#"^[0-9]{4}-[0-9]{2}-[0-9]{2}t[0-9:.]+(z|[+-][0-9]{2}:?[0-9]{2})$"#)
let dayTimeRE = MustCompile(#"^([^\n]*?)(?:^|[\t\n\f\r ]+at[\t\n\f\r ]+|[\t\n\f\r ]+|t)([0-9]{1,2})(?::([0-9]{2}))?(?::[0-9]{2}(?:\.[0-9]+)?)?[\t\n\f\r ]*(am|pm)?$"#)

/// ParseRemind reads a reminder time: "YYYY-MM-DD HH:MM", a day and a time
/// ("tomorrow 9am", "fri 14:30"), a bare time (today), a bare day (9:00 that
/// day), "+30m", "+2h", "in 2 days", or an ISO time with a zone. nil clears it.
public func ParseRemind(_ value: Any?, _ c: Clock) throws -> Any? {
    if value == nil {
        return nil
    }
    let raw = TrimSpace(jsString(value))
    let v = ToLower(raw)
    if v == "" || v == "none" || v == "null" {
        return nil
    }
    let bad = TodoError("Unrecognized reminder time \"\(jsString(value))\". Use \"YYYY-MM-DD HH:MM\", \"tomorrow 9am\", \"fri 14:30\", or \"+2h\".")

    if let m = relTimeRE.FindStringSubmatch(v) {
        let (n, _) = Atoi(m[1])
        let units: [UInt8: Int64] = [UInt8(ascii: "m"): 60_000, UInt8(ascii: "h"): 3_600_000, UInt8(ascii: "d"): 86_400_000]
        let unit = units[m[2].utf8.first!] ?? 0
        // Go's int64 arithmetic wraps rather than stopping.
        return ISO(c.Now.UnixMilli() &+ Int64(n) &* unit)
    }
    if isoTimeRE.MatchString(v) {
        guard let t = try? parseISO(raw) else {
            throw bad
        }
        return ISO(t.UnixMilli())
    }

    var day = ""
    var hour = 9, minute = 0
    if let m = dayTimeRE.FindStringSubmatch(v), m[3] != "" || m[4] != "" { // a colon or am/pm makes it a time
        if TrimSpace(m[1]) != "" {
            guard let d = try? ParseDue(TrimSpace(m[1]), "due date", c) else {
                throw bad
            }
            day = d as? String ?? ""
        } else {
            day = c.today()
        }
        (hour, _) = Atoi(m[2])
        (minute, _) = Atoi(m[3])
        if m[4] == "pm" && hour < 12 {
            hour += 12
        }
        if m[4] == "am" && hour == 12 {
            hour = 0
        }
    } else {
        guard let d = try? ParseDue(v, "due date", c) else {
            throw bad
        }
        day = d as? String ?? ""
    }
    if day == "" || hour > 23 || minute > 59 {
        throw bad
    }
    let d = (try? GoParse("2006-01-02", day)) ?? zeroTime
    let at = GoDate(d.Year(), d.Month(), d.Day(), hour, minute, 0, 0, c.Loc)
    return ISO(at.UnixMilli())
}

func parseISO(_ str: String) throws -> GoTime {
    let s = ToUpper(ByteSlice(str, 0, 10)) + "T" + ToUpper(ByteSlice(str, 11))
    if let t = try? GoParse(RFC3339Nano, s) {
        return t
    }
    // +0530, without the colon.
    let b = Array(s.utf8)
    let n = b.count
    if n > 5 && (b[n - 5] == UInt8(ascii: "+") || b[n - 5] == UInt8(ascii: "-")) {
        return try GoParse(RFC3339Nano, ByteSlice(s, 0, n - 2) + ":" + ByteSlice(s, n - 2))
    }
    throw GoError("not a time")
}

// ---------- cleaning a task's fields ----------

/// Statuses, priorities and assignees a task can have.
public let Statuses = ["todo", "in_progress", "blocked", "done"]
public let Priorities = ["high", "medium", "low"]
public let Assignees = ["me", "claude"]

let aliases = [
    "med": "medium", "normal": "medium", "doing": "in_progress", "complete": "done", "completed": "done", "open": "todo", "you": "me", "user": "me",
    "every_day": "daily", "every_weekday": "weekdays", "every_week": "weekly", "every_2_weeks": "biweekly", "fortnightly": "biweekly",
    "every_month": "monthly", "every_year": "yearly", "annually": "yearly",
]

let separators = MustCompile(#"[\t\n\f\r -]+"#)

/// OneOf reads one of allowed, with the app's aliases ("med", "doing").
public func OneOf(_ field: String, _ value: Any?, _ allowed: [String]) throws -> String {
    let v = separators.ReplaceAllString(ToLower(TrimSpace(jsString(value))), "_")
    if containsStr(allowed, v) {
        return v
    }
    if let a = aliases[v], containsStr(allowed, a) {
        return a
    }
    throw TodoError("Invalid \(field) \"\(jsString(value))\". Expected one of: \(Join(allowed, ", "))")
}

func cleanText(_ v: Any?) -> String {
    if v == nil {
        return ""
    }
    return TrimSpace(jsString(v))
}

/// cut shortens s to n UTF-16 units, as JavaScript's slice does.
func cut(_ s: String, _ n: Int) -> String {
    let u = Array(s.utf16)
    if u.count <= n {
        return s
    }
    return String(decoding: u[..<n], as: UTF16.self)
}

func cleanTags(_ v: Any?) -> [Any?] {
    var list: [String] = []
    if let a = v as? [Any?] {
        for x in a {
            list.append(jsString(x))
        }
    } else {
        var s = ""
        if v != nil {
            s = jsString(v)
        }
        list = Split(s, ",")
    }
    var out: [Any?] = []
    var seen: [String: Bool] = [:]
    for x in list {
        var t = TrimSpace(x)
        if t.utf8.first == UInt8(ascii: "#") || t.utf8.first == UInt8(ascii: "@") {
            t = ByteSlice(t, 1)
        }
        t = ToLower(t)
        if t != "" && !(seen[t] ?? false) {
            seen[t] = true
            out.append(t)
        }
    }
    return out
}

func cleanRepeat(_ v: Any?) throws -> Any? {
    let s = ToLower(cleanText(v))
    if s == "" || s == "none" || s == "never" || s == "null" {
        return nil
    }
    return try OneOf("repeat", s, Repeats)
}

/// CleanSubtaskTitles reads a list of subtask titles.
public func CleanSubtaskTitles(_ v: Any?) throws -> [Any?] {
    guard let list = v as? [Any?] else {
        throw TodoError("Subtasks must be a list of titles")
    }
    var out: [Any?] = []
    for item in list {
        var x = item
        if let o = x as? Obj {
            x = o.Get("title")
        }
        let t = cut(cleanText(x), 300)
        if t != "" {
            out.append(t)
        }
    }
    return out
}

let idArgRE = MustCompile(#"^(~|-)?([0-9]+)$"#)

/// CleanIDs reads task numbers: a list (12, "12", "#12") or text with commas.
/// On a device, a task it made offline is named "~4" (or -4).
public func CleanIDs(_ v: Any?, _ field: String) throws -> [Any?] {
    if v == nil {
        return []
    }
    var list: [Any?] = []
    if let a = v as? [Any?] {
        list = a
    } else {
        for s in Split(jsString(v), ",") {
            if TrimSpace(s) != "" {
                list.append(s)
            }
        }
    }
    var out: [Any?] = []
    var seen: [Int: Bool] = [:]
    for x in list {
        let s = TrimPrefix(TrimSpace(jsString(x)), "#")
        guard let m = idArgRE.FindStringSubmatch(s) else {
            throw TodoError("Invalid \(field) \"\(jsString(x))\". Expected todo ids, like 12 or #12.")
        }
        var (n, _) = Atoi(m[2])
        if m[1] != "" {
            n = -n
        }
        if !(seen[n] ?? false) {
            seen[n] = true
            out.append(Double(n))
        }
    }
    return out
}

func cleanEstimate(_ v: Any?) throws -> Any? {
    switch v {
    case nil:
        return nil
    case let x as Double:
        if x.isInfinite || x.isNaN || x < 0 {
            throw TodoError("Invalid estimate \(formatNumber(x)). Expected a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours).")
        }
        let whole = GoInt(floor(x + 0.5))
        if whole < 1 {
            throw TodoError("The estimate \"\(formatNumber(x))\" is less than a minute. Use a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours), or null to clear it.")
        }
        if whole > 1_000_000 {
            throw TodoError("The estimate \"\(formatNumber(x))\" is too long.")
        }
        return Double(whole)
    default:
        break
    }
    let n: Int
    do {
        n = try Query.ParseEstimate(jsString(v))
    } catch {
        throw TodoError(errorText(error))
    }
    if n == 0 {
        return nil
    }
    return Double(n)
}

let schemeRE = MustCompile(#"(?i)^(https?|mailto|file):"#)

/// isLink: a URL (http, https, mailto or file) or a path to a file, from / or ~.
func isLink(_ s: String) -> Bool {
    let first = s.utf8.first
    if first == UInt8(ascii: "/") || first == UInt8(ascii: "~") {
        return !s.utf8.contains(UInt8(ascii: "\r")) && !s.utf8.contains(UInt8(ascii: "\n"))
    }
    if !schemeRE.MatchString(s) || s.unicodeScalars.contains(where: { $0 == " " || $0 == "\t" || $0 == "\n" || $0 == "\r" || $0 == "\u{0C}" || $0 == "\u{0B}" }) {
        return false
    }
    let (scheme, ok) = urlParse(s)
    return ok && scheme != ""
}

func cleanLinks(_ v: Any?) throws -> [Any?] {
    if v == nil {
        return []
    }
    var list: [Any?]
    if let a = v as? [Any?] {
        list = a
    } else {
        list = [v]
    }
    var out: [Any?] = []
    var seen: [String: Bool] = [:]
    for x in list {
        let s = cleanText(x)
        if s != "" && !(seen[s] ?? false) {
            seen[s] = true
            out.append(s)
        }
    }
    for x in out {
        let s = x as! String
        if s.utf16.count > 2000 || !isLink(s) {
            throw TodoError("\"\(cut(s, 100))\" isn't a link. Use a URL that starts with https://, http://, mailto: or file://, or a path to a file that starts with / or ~.")
        }
    }
    if out.count > 50 {
        throw TodoError("A todo can have at most 50 links.")
    }
    return out
}

/// cleanKey reads a task's key: a name another program gives the task so that it
/// can find it again ("mail-1799…" for a mail follow-up). One line, at most 200
/// characters (UTF-16 units, as JavaScript counts), any text; empty clears it. No
/// two tasks that aren't deleted share one (see checkKey). Not the idempotency key
/// of a request, which is kept on activity.
func cleanKey(_ v: Any?) throws -> Any? {
    let s = cleanText(v)
    if s == "" {
        return nil
    }
    if s.utf16.count > 200 {
        throw TodoError("A key can be at most 200 characters.")
    }
    if s.unicodeScalars.contains(where: { $0.value <= 0x1f || $0.value == 0x7f }) {
        throw TodoError("A key must be one line of text, with no control characters.")
    }
    return s
}

func either(_ in_: Obj?, _ a: String, _ b: String) -> Any? {
    if in_.Has(a) {
        return in_.Get(a)
    }
    return in_.Get(b)
}

/// CleanFields reads the fields of a task a change asks for, as cleanFields in
/// src/store.js does, in its order. Unknown keys are left out.
public func CleanFields(_ in_: Obj?, _ c: Clock) throws -> Obj? {
    let out = Obj()
    if in_.Has("title") {
        let title = cleanText(in_.Get("title"))
        if title == "" {
            throw TodoError("Title cannot be empty")
        }
        out.Set("title", cut(title, 500))
    }
    if in_.Has("notes") {
        out.Set("notes", cleanText(in_.Get("notes")))
    }
    for f in [(key: "status", allowed: Statuses), (key: "priority", allowed: Priorities), (key: "assignee", allowed: Assignees)] {
        if in_.Has(f.key) {
            let v = try OneOf(f.key, in_.Get(f.key), f.allowed)
            out.Set(f.key, v)
        }
    }
    if in_.Has("due") {
        let v = try ParseDue(in_.Get("due"), "due date", c)
        out.Set("due", v)
    }
    if in_.Has("project") {
        let p = cleanText(in_.Get("project"))
        if p != "" {
            out.Set("project", p)
        } else {
            out.Set("project", nil)
        }
    }
    if in_.Has("tags") {
        out.Set("tags", cleanTags(in_.Get("tags")))
    }
    if in_.Has("repeat") {
        let v = try cleanRepeat(in_.Get("repeat"))
        out.Set("repeat", v)
    }
    if in_.Has("remindAt") || in_.Has("remind_at") {
        var r = in_.Get("remindAt")
        if r == nil {
            r = in_.Get("remind_at")
        }
        let v = try ParseRemind(r, c)
        out.Set("remindAt", v)
    }
    if in_.Has("dependsOn") || in_.Has("depends_on") {
        let v = try CleanIDs(either(in_, "dependsOn", "depends_on"), "depends_on")
        out.Set("dependsOn", v)
    }
    if in_.Has("startDate") || in_.Has("start_date") {
        let v = try ParseDue(either(in_, "startDate", "start_date"), "start date", c)
        out.Set("startDate", v)
    }
    if in_.Has("estimate") {
        let v = try cleanEstimate(in_.Get("estimate"))
        out.Set("estimateMinutes", v)
    } else if in_.Has("estimateMinutes") {
        let v = in_.Get("estimateMinutes")
        if v != nil {
            let f = v as? Double
            if f == nil || f! != trunc(f!) {
                throw TodoError("estimateMinutes must be a whole number of minutes, or null.")
            }
        }
        let e = try cleanEstimate(v)
        out.Set("estimateMinutes", e)
    }
    if in_.Has("waitingOn") || in_.Has("waiting_on") {
        let w = cut(cleanText(either(in_, "waitingOn", "waiting_on")), 300)
        if w != "" {
            out.Set("waitingOn", w)
        } else {
            out.Set("waitingOn", nil)
        }
    }
    if in_.Has("links") {
        let v = try cleanLinks(in_.Get("links"))
        out.Set("links", v)
    }
    if in_.Has("key") {
        let v = try cleanKey(in_.Get("key"))
        out.Set("key", v)
    }
    return out
}

/// CleanSubtaskOps reads the subtask edits of a change, as an event carries them.
public func CleanSubtaskOps(_ patch: Obj?) throws -> Obj? {
    let out = Obj()
    if let v = patch.Get("add_subtasks") {
        let titles = try CleanSubtaskTitles(v)
        out.Set("add_subtasks", titles)
    }
    if let r = patch.Obj("rename_subtask") {
        let title = cut(cleanText(r.Get("title")), 300)
        if title == "" {
            throw TodoError("Subtask title cannot be empty")
        }
        out.Set("rename_subtask", Obj("id", r.Get("id"), "title", title))
    }
    for k in ["check_subtasks", "uncheck_subtasks", "remove_subtasks"] {
        if let v = patch.Get(k) {
            out.Set(k, v)
        }
    }
    return out
}

// ---------- net/url's Parse, as isLink uses it ----------

// What follows is the part of Go's url.Parse (Go 1.27, with the go 1.26
// module's default urlstrictcolons=1) that decides whether it fails, and the
// scheme it reads; isLink asks only that.

private enum urlMode { case host, zone, path, fragment, userPassword }

private func ishex(_ c: UInt8) -> Bool {
    (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46)
}

private func unhex(_ c: UInt8) -> UInt8 {
    switch c {
    case 0x30...0x39: return c - 0x30
    case 0x61...0x66: return c - 0x61 + 10
    case 0x41...0x46: return c - 0x41 + 10
    default: return 0
    }
}

/// shouldEscape for the host and zone modes, the only ones unescape asks it of.
private func hostShouldEscape(_ c: UInt8) -> Bool {
    if (c >= 0x61 && c <= 0x7A) || (c >= 0x41 && c <= 0x5A) || (c >= 0x30 && c <= 0x39) {
        return false
    }
    return !Array("!$&'()*+,;=:[]<>\"-_.~".utf8).contains(c)
}

/// unescape: the bytes s stands for, or nil where Go's unescape fails.
private func urlUnescape(_ s: [UInt8], _ mode: urlMode) -> [UInt8]? {
    var i = 0
    while i < s.count {
        switch s[i] {
        case UInt8(ascii: "%"):
            if i + 2 >= s.count || !ishex(s[i + 1]) || !ishex(s[i + 2]) {
                return nil
            }
            let isPct25 = s[i + 1] == UInt8(ascii: "2") && s[i + 2] == UInt8(ascii: "5")
            if mode == .host && unhex(s[i + 1]) < 8 && !isPct25 {
                return nil
            }
            if mode == .zone {
                let v = unhex(s[i + 1]) << 4 | unhex(s[i + 2])
                if !isPct25 && v != UInt8(ascii: " ") && hostShouldEscape(v) {
                    return nil
                }
            }
            i += 3
        default:
            if (mode == .host || mode == .zone) && s[i] < 0x80 && hostShouldEscape(s[i]) {
                return nil
            }
            i += 1
        }
    }
    var out: [UInt8] = []
    i = 0
    while i < s.count {
        if s[i] == UInt8(ascii: "%") {
            out.append(unhex(s[i + 1]) << 4 | unhex(s[i + 2]))
            i += 3
        } else {
            out.append(s[i])
            i += 1
        }
    }
    return out
}

private func firstIndex(_ s: [UInt8], _ c: Character) -> Int? { s.firstIndex(of: c.asciiValue!) }
private func lastIndex(_ s: [UInt8], _ c: Character) -> Int? { s.lastIndex(of: c.asciiValue!) }

private func validOptionalPort(_ port: [UInt8]) -> Bool {
    if port.isEmpty {
        return true
    }
    if port[0] != UInt8(ascii: ":") {
        return false
    }
    return port.dropFirst().allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
}

private func validUserinfo(_ s: [UInt8]) -> Bool {
    for r in String(decoding: s, as: UTF8.self).unicodeScalars {
        if (r >= "A" && r <= "Z") || (r >= "a" && r <= "z") || (r >= "0" && r <= "9") {
            continue
        }
        if "-._:~!$&'()*+,;=%@".unicodeScalars.contains(r) {
            continue
        }
        return false
    }
    return true
}

/// netip.ParseAddr, as parseHost uses it: nil when it fails, else whether it is IPv4.
private func parseAddrIs4(_ s: String) -> Bool? {
    if s.contains(":") {
        var addr = s
        if let p = s.firstIndex(of: "%") {
            if s.index(after: p) == s.endIndex { return nil } // an empty zone
            addr = String(s[..<p])
        }
        var buf = in6_addr()
        return inet_pton(AF_INET6, addr, &buf) == 1 ? false : nil
    }
    var buf = in_addr()
    // netip refuses leading zeros, which inet_pton takes.
    for part in s.split(separator: ".", omittingEmptySubsequences: false) where part.count > 1 && part.hasPrefix("0") {
        return nil
    }
    return inet_pton(AF_INET, s, &buf) == 1 ? true : nil
}

private func parseHost(_ scheme: String, _ host: [UInt8]) -> Bool {
    let open = lastIndex(host, "[")
    if let open, open > 0 {
        return false // invalid IP-literal
    } else if open == 0 {
        guard let close = lastIndex(host, "]") else { return false }
        let colonPort = Array(host[(close + 1)...])
        if !validOptionalPort(colonPort) || urlUnescape(colonPort, .host) == nil {
            return false
        }
        let hostname = Array(host[1..<max(1, close)])
        var unescaped: [UInt8]
        let text = String(decoding: hostname, as: UTF8.self)
        let zone = Index(text, "%25")
        if zone >= 0 {
            guard let a = urlUnescape(Array(hostname[..<zone]), .host), let b = urlUnescape(Array(hostname[zone...]), .zone) else { return false }
            unescaped = a + b
        } else {
            guard let a = urlUnescape(hostname, .host) else { return false }
            unescaped = a
        }
        guard let is4 = parseAddrIs4(String(decoding: unescaped, as: UTF8.self)) else { return false }
        return !is4
    } else if var i = firstIndex(host, ":") {
        let lastColon = lastIndex(host, ":")!
        if lastColon != i && scheme != "http" && scheme != "https" {
            i = lastColon
        }
        if !validOptionalPort(Array(host[i...])) {
            return false
        }
    }
    return urlUnescape(host, .host) != nil
}

private func parseAuthority(_ scheme: String, _ authority: [UInt8]) -> Bool {
    let i = lastIndex(authority, "@")
    if !parseHost(scheme, i == nil ? authority : Array(authority[(i! + 1)...])) {
        return false
    }
    guard let i else { return true }
    let userinfo = Array(authority[..<i])
    if !validUserinfo(userinfo) {
        return false
    }
    if let colon = firstIndex(userinfo, ":") {
        return urlUnescape(Array(userinfo[..<colon]), .userPassword) != nil && urlUnescape(Array(userinfo[(colon + 1)...]), .userPassword) != nil
    }
    return urlUnescape(userinfo, .userPassword) != nil
}

/// url.Parse(raw): the scheme it reads (lowercased), and false where it fails.
func urlParse(_ raw: String) -> (String, Bool) {
    let all = Array(raw.utf8)
    var u = all
    var frag: [UInt8] = []
    if let h = firstIndex(all, "#") {
        u = Array(all[..<h])
        frag = Array(all[(h + 1)...])
    }
    // parse(u, false)
    if u.contains(where: { $0 < 0x20 || $0 == 0x7F }) {
        return ("", false)
    }
    var scheme = ""
    var rest = u
    if u != Array("*".utf8) {
        // getScheme
        loop: for (i, c) in u.enumerated() {
            switch c {
            case 0x61...0x7A, 0x41...0x5A:
                continue
            case 0x30...0x39, UInt8(ascii: "+"), UInt8(ascii: "-"), UInt8(ascii: "."):
                if i == 0 { break loop }
            case UInt8(ascii: ":"):
                if i == 0 { return ("", false) } // missing protocol scheme
                scheme = String(decoding: u[..<i], as: UTF8.self).lowercased()
                rest = Array(u[(i + 1)...])
                break loop
            default:
                break loop
            }
        }
        let questions = rest.filter { $0 == UInt8(ascii: "?") }.count
        if rest.last == UInt8(ascii: "?") && questions == 1 {
            rest.removeLast()
        } else if let q = firstIndex(rest, "?") {
            rest = Array(rest[..<q])
        }
        let slash = rest.first == UInt8(ascii: "/")
        var opaque = false
        if !slash {
            if scheme != "" {
                opaque = true
            } else {
                let segment = firstIndex(rest, "/").map { Array(rest[..<$0]) } ?? rest
                if segment.contains(UInt8(ascii: ":")) {
                    return ("", false) // first path segment in URL cannot contain colon
                }
            }
        }
        if !opaque {
            let triple = rest.starts(with: Array("///".utf8))
            if (scheme != "" || !triple) && rest.starts(with: Array("//".utf8)) {
                var authority = Array(rest[2...])
                rest = []
                if let i = firstIndex(authority, "/") {
                    rest = Array(authority[i...])
                    authority = Array(authority[..<i])
                }
                if !parseAuthority(scheme, authority) {
                    return ("", false)
                }
            }
            if urlUnescape(rest, .path) == nil {
                return ("", false)
            }
        }
    }
    if !frag.isEmpty && urlUnescape(frag, .fragment) == nil {
        return ("", false)
    }
    return (scheme, true)
}
