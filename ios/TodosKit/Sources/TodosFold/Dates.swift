// Local dates, as src/store.js works them out with JavaScript's Date in the
// event's time zone. Ported from cli/internal/fold/dates.go.

import Foundation

/// YMD is t's date in loc, YYYY-MM-DD.
public func YMD(_ t: GoTime, _ loc: TimeZone) -> String { t.In(loc).Format("2006-01-02") }

/// Today is the date in loc at ms.
public func Today(_ ms: Int64, _ loc: TimeZone) -> String { YMD(GoUnixMilli(ms), loc) }

/// LocalStamp is "2026-10-05 09:58", an ISO time in loc.
public func LocalStamp(_ iso: String, _ loc: TimeZone) -> String {
    guard let t = try? GoParse(RFC3339Nano, iso) else {
        return iso
    }
    return t.In(loc).Format("2006-01-02 15:04")
}

/// Go's zero time.Time, which a failed time.Parse returns: January 1, year 1, UTC.
let zeroTime = GoDate(1, 1, 1, 0, 0, 0, 0, UTC)

func parseYMD(_ s: String) -> (GoTime, Bool) {
    guard let t = try? GoParse("2006-01-02", s) else { return (zeroTime, false) }
    return (t, true)
}

/// addMonths is the same day of the month n months later, clamped to the
/// month's length (Jan 31 -> Feb 28).
func addMonths(_ d: GoTime, _ n: Int, _ day: Int) -> GoTime {
    let first = GoDate(d.Year(), d.Month() + n, 1, 0, 0, 0, 0, UTC)
    let last = GoDate(first.Year(), first.Month() + 1, 0, 0, 0, 0, 0, UTC).Day()
    return GoDate(first.Year(), first.Month(), min(day, last), 0, 0, 0, 0, UTC)
}

/// Repeats are the ways a task can repeat.
public let Repeats = ["daily", "weekdays", "weekly", "biweekly", "monthly", "yearly"]

/// RepeatLabels say each in a sentence.
public let RepeatLabels = ["daily": "daily", "weekdays": "every weekday", "weekly": "weekly", "biweekly": "every 2 weeks", "monthly": "monthly", "yearly": "yearly"]

/// NextDue is the next due date of a repeating task: one interval after `from`
/// (its due date, or today if it had none), stepping on until it is after today,
/// so a long-overdue task doesn't come back already overdue.
public func NextDue(_ from: String, _ repeat_: String, _ today: String) throws -> String {
    var start = from
    if start == "" {
        start = today
    }
    let parsed = parseYMD(start)
    var d = parsed.0
    if !parsed.1 {
        throw TodoError("Invalid date \(Quote(start))")
    }
    let anchor = d.Day()
    while true {
        switch repeat_ {
        case "daily":
            d = d.AddDate(0, 0, 1)
        case "weekdays":
            while true {
                d = d.AddDate(0, 0, 1)
                if d.Weekday() != Sunday && d.Weekday() != Saturday {
                    break
                }
            }
        case "weekly":
            d = d.AddDate(0, 0, 7)
        case "biweekly":
            d = d.AddDate(0, 0, 14)
        case "monthly":
            d = addMonths(d, 1, anchor)
        case "yearly":
            d = addMonths(d, 12, anchor)
        default:
            throw TodoError("Invalid repeat \(Quote(repeat_))")
        }
        let s = d.Format("2006-01-02")
        if goLess(today, s) {
            return s
        }
    }
}

/// daysBetween is how many days from a to b, both YYYY-MM-DD.
func daysBetween(_ a: String, _ b: String) -> Int {
    let (x, _) = parseYMD(a)
    let (y, _) = parseYMD(b)
    return Int(y.Sub(x).Hours() / 24)
}

/// addDays is Query.AddDays: the day n days after day.
func addDays(_ day: String, _ n: Int) -> String { Query.AddDays(day, n) }
