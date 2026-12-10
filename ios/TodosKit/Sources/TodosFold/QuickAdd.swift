// One-line task entry, ported from src/quickadd.js by way of
// cli/internal/fold/quickadd.go:
// "Renew passport fri !high #personal @errand every month at 9am".
//
//	dates    today, tomorrow, fri, next friday, next week, in 3 days, +2w, oct 20, 2026-10-20
//	times    3pm, 9:30am, 15:00, noon  -> a reminder at that time (and due that day)
//	repeats  every day / weekday / week / 2 weeks / month / year / friday
//	!high !med !low (or !1 !2 !3)      -> priority
//	#name                              -> project
//	@name                              -> tag   (@claude / @me set the assignee)
//
// Dates, times and repeats are picked up anywhere in the line. The ! # @
// markers only count at the start or end of the line, next to other markers or
// dates, so "Reply to @sam about PR #42" keeps its title intact. A leading
// backslash (\friday) keeps any word literal.
//
// The regular expressions spell out Go's ASCII classes (\d is [0-9], \s is
// [\t\n\f\r ], \w is [0-9A-Za-z_]), as NSRegularExpression's take in all of Unicode.

import Foundation

let priorityWords = ["high": "high", "hi": "high", "h": "high", "1": "high", "medium": "medium", "med": "medium", "m": "medium", "2": "medium", "low": "low", "lo": "low", "l": "low", "3": "low"]

let weekdayPat = "(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*"
let monthPat = #"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?"#

let datePhrases: [Regexp] = [
    MustCompile("^(?:today|tomorrow|tmrw|tmr|next week|(?:next )?" + weekdayPat + ")$"),
    MustCompile(#"^(?:in [0-9]+ (?:days?|weeks?)|\+[0-9]+[dw])$"#),
    MustCompile(#"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"#),
    MustCompile("^" + monthPat + " [0-9]{1,2}(?:st|nd|rd|th)?(?: [0-9]{4})?$"),
    MustCompile("^[0-9]{1,2}(?:st|nd|rd|th)? " + monthPat + "(?: [0-9]{4})?$"),
]
let repeatPhrases: [(re: Regexp, repeat_: String)] = [
    (MustCompile("^every day$"), "daily"),
    (MustCompile("^every weekday$"), "weekdays"),
    (MustCompile("^every week$"), "weekly"),
    (MustCompile("^every (?:2|two) weeks$|^every other week$"), "biweekly"),
    (MustCompile("^every month$"), "monthly"),
    (MustCompile("^every year$"), "yearly"),
]
let everyWeekday = MustCompile("^every (" + weekdayPat + ")$")
let timeRE = MustCompile(#"^(?:([0-9]{1,2})(?::([0-9]{2}))?(am|pm)|([0-9]{1,2}):([0-9]{2})|(noon))$"#)
let trailComma = MustCompile(",( |$)")
let nameRE = MustCompile("^[0-9A-Za-z_-]+$")
let digitsRE = MustCompile("^[0-9]+$")
let spaceRE = MustCompile(#"[\t\n\f\r ]+"#)

/// Words that introduce a date or time and go with it.
let leadIn: [String: [String: Bool]] = ["date": ["on": true, "by": true, "due": true], "time": ["at": true, "@": true], "repeat": [:]]

struct item {
    var typ = "" // word, date, repeat, time, marker
    var n = 0
    var text = ""
    var hasText = false
    var due = "", repeat_ = ""
    var hour = 0, minute = 0
    var priority = "", project = ""
    var assignee = "", tag = ""
}

func tryDue(_ phrase: String, _ c: Clock) -> String {
    guard let v = try? ParseDue(phrase, "due date", c) else {
        return ""
    }
    return v as? String ?? ""
}

func classify(_ tokens: [String], _ i: Int, _ c: Clock) -> item {
    let word = tokens[i]
    if word.utf8.first == UInt8(ascii: "\\") && ByteLen(word) > 1 {
        return item(typ: "word", n: 1, text: ByteSlice(word, 1), hasText: true)
    }
    var n = min(3, tokens.count - i)
    while n >= 1 {
        defer { n -= 1 }
        let phrase = trailComma.ReplaceAllString(ToLower(Join(Array(tokens[i..<i + n]), " ")), "$1")
        for r in repeatPhrases {
            if r.re.MatchString(phrase) {
                return item(typ: "repeat", n: n, repeat_: r.repeat_)
            }
        }
        if let m = everyWeekday.FindStringSubmatch(phrase) {
            let due = tryDue(m[1], c)
            if due != "" {
                return item(typ: "repeat", n: n, due: due, repeat_: "weekly")
            }
        }
        for re in datePhrases {
            if re.MatchString(phrase) {
                let due = tryDue(phrase, c)
                if due != "" {
                    return item(typ: "date", n: n, due: due)
                }
                break
            }
        }
    }

    if let t = timeRE.FindStringSubmatch(ToLower(word)) {
        var hour = 0
        if t[6] != "" {
            hour = 12
        } else if t[1] != "" {
            (hour, _) = Atoi(t[1])
        } else {
            (hour, _) = Atoi(t[4])
        }
        var minute = 0
        if t[2] != "" {
            (minute, _) = Atoi(t[2])
        } else if t[5] != "" {
            (minute, _) = Atoi(t[5])
        }
        if t[3] == "pm" && hour < 12 {
            hour += 12
        }
        if t[3] == "am" && hour == 12 {
            hour = 0
        }
        if t[4] != "" && hour >= 1 && hour <= 7 {
            hour += 12 // a bare "3:30" means the afternoon
        }
        var valid = hour <= 23
        if t[3] != "" {
            let (h, _) = Atoi(t[1])
            valid = h >= 1 && h <= 12
        }
        if valid && minute <= 59 {
            return item(typ: "time", n: 1, hour: hour, minute: minute)
        }
    }

    if let first = word.utf8.first {
        // The markers are ASCII, so the name is what follows the first byte.
        switch first {
        case UInt8(ascii: "!"):
            let p = priorityWords[ToLower(ByteSlice(word, 1))] ?? ""
            if p != "" {
                return item(typ: "marker", n: 1, priority: p)
            }
        case UInt8(ascii: "#"):
            let name = ByteSlice(word, 1)
            if nameRE.MatchString(name) && !digitsRE.MatchString(name) {
                return item(typ: "marker", n: 1, project: name)
            }
        case UInt8(ascii: "@"):
            let name = ByteSlice(word, 1)
            if nameRE.MatchString(name) {
                let who = ToLower(name)
                if who == "claude" || who == "me" {
                    return item(typ: "marker", n: 1, assignee: who)
                }
                return item(typ: "marker", n: 1, tag: who)
            }
        default:
            break
        }
    }
    return item(typ: "word", n: 1, text: word, hasText: true)
}

/// Parsed is a line read as a task: its title, and the fields it gave, with
/// the keys a new task takes.
public struct Parsed {
    public var Title: String
    public var Fields: Obj?
}

/// ParseQuickAdd reads one line. The title may be empty if the line was all markers.
public func ParseQuickAdd(_ text: String, _ c: Clock) -> Parsed {
    let tokens = Fields(TrimSpace(text))
    var items: [item] = []
    var i = 0
    while i < tokens.count {
        var it = classify(tokens, i, c)
        if !it.hasText {
            it.text = Join(Array(tokens[i..<i + it.n]), " ")
        }
        if let prev = items.last {
            if prev.typ == "word" && (leadIn[it.typ]?[ToLower(prev.text)] ?? false) {
                items.removeLast()
            }
        }
        items.append(it)
        i += it.n
    }

    // Markers count only in an unbroken run of non-title items at either end of the line.
    var start = 0
    while start < items.count && items[start].typ != "word" {
        start += 1
    }
    var end = items.count
    while end > start && items[end - 1].typ != "word" {
        end -= 1
    }
    for i in items.indices {
        if items[i].typ == "marker" && i >= start && i < end {
            items[i] = item(typ: "word", text: items[i].text)
        }
    }

    let fields = Obj()
    var tags: [Any?] = []
    var seenTag: [String: Bool] = [:]
    var tm: item? = nil
    var explicitDate = false
    for it in items {
        switch it.typ {
        case "date":
            fields.Set("due", it.due)
            explicitDate = true
        case "repeat":
            fields.Set("repeat", it.repeat_)
            if it.due != "" && !explicitDate {
                fields.Set("due", it.due)
            }
        case "time":
            tm = it
        case "marker":
            if it.priority != "" {
                fields.Set("priority", it.priority)
            }
            if it.project != "" {
                fields.Set("project", it.project)
            }
            if it.assignee != "" {
                fields.Set("assignee", it.assignee)
            }
            if it.tag != "" && !(seenTag[it.tag] ?? false) {
                seenTag[it.tag] = true
                tags.append(it.tag)
            }
        default:
            break
        }
    }
    if tags.count > 0 {
        fields.Set("tags", tags)
    }

    // A time means "remind me then". With no date it is today, or tomorrow if that time has passed.
    if let tm {
        var day = fields.Str("due")
        if day == "" {
            day = c.today()
        }
        let d = (try? GoParse("2006-01-02", day)) ?? zeroTime
        var at = GoDate(d.Year(), d.Month(), d.Day(), tm.hour, tm.minute, 0, 0, c.Loc)
        if !fields.Has("due") && at.UnixMilli() <= c.Now.UnixMilli() {
            at = at.AddDate(0, 0, 1)
        }
        if !fields.Has("due") {
            fields.Set("due", at.Format("2006-01-02"))
        }
        if at.UnixMilli() > c.Now.UnixMilli() {
            fields.Set("remindAt", ISO(at.UnixMilli()))
        }
    }

    var words: [String] = []
    for it in items {
        if it.typ == "word" {
            words.append(it.text)
        }
    }
    return Parsed(Title: Join(words, " "), Fields: fields)
}

/// ParseWish says whether a line is a wish rather than a task ("~ …" or "wish: …").
public func ParseWish(_ text: String) -> (String, Bool) {
    let line = TrimSpace(text)
    let m = wishRE.FindString(line)
    if m == "" {
        return ("", false)
    }
    return (TrimSpace(ByteSlice(line, ByteLen(m))), true)
}

let wishRE = MustCompile(#"(?i)^(?:~|wish:)[\t\n\f\r ]*"#)
