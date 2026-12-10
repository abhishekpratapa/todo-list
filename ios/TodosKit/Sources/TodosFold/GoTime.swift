// The little of Go's time package the fold uses, with Go's names and rules, so
// the date arithmetic ports line for line: a moment and the zone it is read in,
// fields worked out by the proleptic Gregorian calendar, and Go's way of
// normalising a date (month 13 is next January, day 0 is the last of the month
// before) and of choosing an offset across a daylight-saving change.

import Foundation

public typealias Location = TimeZone

public let UTC = TimeZone(identifier: "UTC")!

/// Where the machine is: TimeZone.current, read once (as Go's time.Local is).
nonisolated(unsafe) public var Local = TimeZone.current

/// A length of time in nanoseconds, as Go's time.Duration.
public typealias Duration = Int64

public let Nanosecond: Duration = 1
public let Millisecond: Duration = 1_000_000
public let Second: Duration = 1_000_000_000
public let Minute: Duration = 60 * Second
public let Hour: Duration = 60 * Minute

public extension Duration {
    func Hours() -> Double { Double(self) / Double(Hour) }
    func Minutes() -> Double { Double(self) / Double(Minute) }
    func Seconds() -> Double { Double(self) / Double(Second) }
    func Milliseconds() -> Int64 { self / Millisecond }
}

/// Go's time.Weekday: Sunday is 0.
public typealias Weekday = Int
public let Sunday: Weekday = 0
public let Saturday: Weekday = 6

/// A moment, and the zone it is read in.
public struct GoTime: Sendable, Equatable {
    /// Seconds since 1970 in UTC, and the nanoseconds after.
    public var sec: Int64
    public var nsec: Int64
    public var loc: TimeZone

    public init(sec: Int64, nsec: Int64, loc: TimeZone) {
        var s = sec, n = nsec
        if n < 0 || n >= 1_000_000_000 {
            s += floorDiv(n, 1_000_000_000)
            n = floorMod(n, 1_000_000_000)
        }
        self.sec = s
        self.nsec = n
        self.loc = loc
    }

    public static func == (a: GoTime, b: GoTime) -> Bool { a.sec == b.sec && a.nsec == b.nsec && a.loc == b.loc }

    public func In(_ loc: TimeZone) -> GoTime { GoTime(sec: sec, nsec: nsec, loc: loc) }
    public func UTC() -> GoTime { In(TodosFold.UTC) }
    public func Location() -> TimeZone { loc }

    public func UnixMilli() -> Int64 { sec * 1000 + nsec / 1_000_000 }
    public func Unix() -> Int64 { sec }
    public func UnixNano() -> Int64 { sec * 1_000_000_000 + nsec }

    /// The offset from UTC in seconds at this moment, in its zone.
    public var offset: Int { loc.secondsFromGMT(for: Date(timeIntervalSince1970: TimeInterval(sec))) }

    /// Local seconds: the moment as if its local wall clock were UTC.
    var local: Int64 { sec + Int64(offset) }

    private var civil: (y: Int, m: Int, d: Int) { civilFromDays(floorDiv(local, 86400)) }

    public func Year() -> Int { civil.y }
    public func Month() -> Int { civil.m }
    public func Day() -> Int { civil.d }
    public func Hour() -> Int { Int(floorMod(local, 86400) / 3600) }
    public func Minute() -> Int { Int(floorMod(local, 3600) / 60) }
    public func Second() -> Int { Int(floorMod(local, 60)) }
    public func Nanosecond() -> Int { Int(nsec) }
    public func Weekday() -> Weekday { Int(floorMod(floorDiv(local, 86400) + 4, 7)) } // 1970-01-01 was a Thursday
    public func YearDay() -> Int { Int(floorDiv(local, 86400) - daysFromCivil(civil.y, 1, 1)) + 1 }

    /// The same wall clock years, months and days later, normalised as Go does.
    public func AddDate(_ years: Int, _ months: Int, _ days: Int) -> GoTime {
        let c = civil
        return GoDate(c.y + years, c.m + months, c.d + days, Hour(), Minute(), Second(), Int(nsec), loc)
    }

    public func Add(_ d: Duration) -> GoTime {
        GoTime(sec: sec + d / 1_000_000_000, nsec: nsec + d % 1_000_000_000, loc: loc)
    }

    /// t-u; as in Go, it saturates at the longest Duration either way (about 292 years).
    public func Sub(_ u: GoTime) -> Duration {
        let (s, o1) = (sec - u.sec).multipliedReportingOverflow(by: 1_000_000_000)
        let (d, o2) = s.addingReportingOverflow(nsec - u.nsec)
        if !o1 && !o2 { return d }
        return Before(u) ? Int64.min : Int64.max
    }

    public func Before(_ u: GoTime) -> Bool { sec < u.sec || (sec == u.sec && nsec < u.nsec) }
    public func After(_ u: GoTime) -> Bool { sec > u.sec || (sec == u.sec && nsec > u.nsec) }
    public func Equal(_ u: GoTime) -> Bool { sec == u.sec && nsec == u.nsec }

    /// The moment truncated to whole days of its own wall clock is not Go's
    /// Truncate; these are the layouts the fold writes.
    public func Format(_ layout: String) -> String {
        let c = civil
        func two(_ n: Int) -> String { n < 10 ? "0\(n)" : "\(n)" }
        func year(_ y: Int) -> String {
            if y < 0 { return "-" + year(-y) }
            let s = String(y)
            return String(repeating: "0", count: max(0, 4 - s.count)) + s
        }
        let date = "\(year(c.y))-\(two(c.m))-\(two(c.d))"
        let clock = "\(two(Hour())):\(two(Minute()))"
        func zone() -> String {
            let off = offset
            if off == 0 { return "Z" }
            let a = abs(off)
            return (off < 0 ? "-" : "+") + two(a / 3600) + ":" + two((a % 3600) / 60)
        }
        func fraction(_ fixed: Bool) -> String {
            if fixed { return "." + String(format: "%03d", Int(nsec / 1_000_000)) }
            guard nsec > 0 else { return "" }
            var s = String(format: "%09d", Int(nsec))
            while s.hasSuffix("0") { s.removeLast() }
            return "." + s
        }
        switch layout {
        case "2006-01-02": return date
        case "15:04": return clock
        case "2006-01-02 15:04": return date + " " + clock
        case "2006-01-02T15:04:05.000Z": return date + "T" + clock + ":" + two(Second()) + fraction(true) + "Z"
        case RFC3339: return date + "T" + clock + ":" + two(Second()) + zone()
        case RFC3339Nano: return date + "T" + clock + ":" + two(Second()) + fraction(false) + zone()
        case "2006-01-02T15:04Z07:00": return date + "T" + clock + zone()
        default: fatalError("GoTime.Format: layout \(layout) is not ported")
        }
    }
}

public let RFC3339 = "2006-01-02T15:04:05Z07:00"
public let RFC3339Nano = "2006-01-02T15:04:05.999999999Z07:00"

/// Go's time.Date: the moment of that wall clock in loc, normalising
/// out-of-range months, days and times.
public func GoDate(_ year: Int, _ month: Int, _ day: Int, _ hour: Int, _ min: Int, _ sec: Int, _ nsec: Int, _ loc: TimeZone) -> GoTime {
    // Normalise the month into the year, then count everything else in seconds.
    var y = year, m = month - 1
    y += Int(floorDiv(Int64(m), 12))
    m = Int(floorMod(Int64(m), 12)) + 1
    let days = daysFromCivil(y, m, 1) + Int64(day - 1)
    var nano = Int64(nsec)
    var s = Int64(sec) + floorDiv(nano, 1_000_000_000)
    nano = floorMod(nano, 1_000_000_000)
    let local = days * 86400 + Int64(hour) * 3600 + Int64(min) * 60 + s
    // As Go: look up the offset for the local time as if it were UTC; if the UTC
    // moment that gives falls outside that offset's period, look again there.
    let first = Int64(loc.secondsFromGMT(for: Date(timeIntervalSince1970: TimeInterval(local))))
    var offset = first
    if first != 0 {
        let utc = local - first
        if !samePeriod(loc, local, utc) {
            offset = Int64(loc.secondsFromGMT(for: Date(timeIntervalSince1970: TimeInterval(utc))))
        }
    }
    s = local - offset
    return GoTime(sec: s, nsec: nano, loc: loc)
}

/// Whether no change of offset falls between two moments.
private func samePeriod(_ loc: TimeZone, _ a: Int64, _ b: Int64) -> Bool {
    let lo = min(a, b), hi = max(a, b)
    // The period holding lo: it runs to the next transition.
    guard let next = loc.nextDaylightSavingTimeTransition(after: Date(timeIntervalSince1970: TimeInterval(lo))) else { return true }
    return Int64(next.timeIntervalSince1970) > hi
}

public func GoUnixMilli(_ ms: Int64) -> GoTime {
    GoTime(sec: floorDiv(ms, 1000), nsec: floorMod(ms, 1000) * 1_000_000, loc: Local)
}

public func GoUnix(_ sec: Int64, _ nsec: Int64) -> GoTime { GoTime(sec: sec, nsec: nsec, loc: Local) }

/// The moment now, in the machine's zone.
public func GoNow() -> GoTime {
    let t = Date().timeIntervalSince1970
    let s = Int64(t.rounded(.down))
    return GoTime(sec: s, nsec: Int64((t - Double(s)) * 1e9), loc: Local)
}

public func GoFromDate(_ d: Date, _ loc: TimeZone = Local) -> GoTime {
    let ms = Int64((d.timeIntervalSince1970 * 1000).rounded(.down))
    return GoUnixMilli(ms).In(loc)
}

public extension GoTime {
    var date: Date { Date(timeIntervalSince1970: TimeInterval(sec) + TimeInterval(nsec) / 1e9) }
}

public struct TimeParseError: Error, CustomStringConvertible {
    public var description: String
}

/// Go's time.Parse, for the layouts the fold reads: a date, and RFC 3339 with or
/// without seconds. A time without a zone is in UTC, as Go reads it.
public func GoParse(_ layout: String, _ s: String) throws -> GoTime {
    try GoParseInLocation(layout, s, UTC)
}

public func GoParseInLocation(_ layout: String, _ s: String, _ loc: TimeZone) throws -> GoTime {
    let fail = TimeParseError(description: "parsing time \"\(s)\" as \"\(layout)\": cannot parse")
    let u = Array(s.utf8)
    var i = 0
    func digits(_ n: Int) throws -> Int {
        guard i + n <= u.count else { throw fail }
        var v = 0
        for k in 0..<n {
            let b = u[i + k]
            guard b >= 0x30, b <= 0x39 else { throw fail }
            v = v * 10 + Int(b - 0x30)
        }
        i += n
        return v
    }
    func expect(_ c: Character) throws {
        guard i < u.count, u[i] == c.asciiValue! else { throw fail }
        i += 1
    }
    func date() throws -> (Int, Int, Int) {
        let y = try digits(4)
        try expect("-")
        let m = try digits(2)
        try expect("-")
        let d = try digits(2)
        guard (1...12).contains(m) else { throw TimeParseError(description: "parsing time \"\(s)\": month out of range") }
        guard d >= 1, d <= daysIn(m, y) else { throw TimeParseError(description: "parsing time \"\(s)\": day out of range") }
        return (y, m, d)
    }
    switch layout {
    case "2006-01-02":
        let (y, m, d) = try date()
        guard i == u.count else { throw fail }
        return GoDate(y, m, d, 0, 0, 0, 0, loc)
    case RFC3339, RFC3339Nano, "2006-01-02T15:04Z07:00":
        let (y, m, d) = try date()
        try expect("T")
        let hh = try digits(2)
        try expect(":")
        let mm = try digits(2)
        var ss = 0
        var ns = 0
        if layout != "2006-01-02T15:04Z07:00" {
            try expect(":")
            ss = try digits(2)
            // Go reads a fraction after the seconds whatever the layout says.
            if i < u.count, u[i] == UInt8(ascii: ".") || u[i] == UInt8(ascii: ",") {
                i += 1
                var n = 0, places = 0
                while i < u.count, u[i] >= 0x30, u[i] <= 0x39 {
                    if places < 9 { n = n * 10 + Int(u[i] - 0x30); places += 1 }
                    i += 1
                }
                guard places > 0 else { throw fail }
                for _ in places..<9 { n *= 10 }
                ns = n
            }
        }
        guard hh < 24, mm < 60, ss < 60 else { throw TimeParseError(description: "parsing time \"\(s)\": hour, minute or second out of range") }
        guard i < u.count else { throw fail }
        var offset = 0
        if u[i] == UInt8(ascii: "Z") {
            i += 1
        } else if u[i] == UInt8(ascii: "+") || u[i] == UInt8(ascii: "-") {
            let sign = u[i] == UInt8(ascii: "-") ? -1 : 1
            i += 1
            let oh = try digits(2)
            try expect(":")
            let om = try digits(2)
            guard oh < 24, om < 60 else { throw TimeParseError(description: "parsing time \"\(s)\": time zone offset out of range") }
            offset = sign * (oh * 3600 + om * 60)
        } else {
            throw fail
        }
        guard i == u.count else { throw fail }
        let local = daysFromCivil(y, m, d) * 86400 + Int64(hh * 3600 + mm * 60 + ss)
        let t = GoTime(sec: local - Int64(offset), nsec: Int64(ns), loc: UTC)
        // A time with its offset is that moment; Go keeps it in a zone of that
        // offset, which reads the same as UTC moved by it.
        return offset == 0 ? t : t.In(TimeZone(secondsFromGMT: offset) ?? UTC)
    default:
        fatalError("GoParse: layout \(layout) is not ported")
    }
}

/// Go's time.LoadLocation: an IANA zone name, or an error.
public func LoadLocation(_ name: String) -> TimeZone? {
    if name == "" || name == "UTC" { return UTC }
    if name == "Local" { return Local }
    return TimeZone(identifier: name)
}

// MARK: The calendar

func floorDiv(_ a: Int64, _ b: Int64) -> Int64 {
    let q = a / b
    return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q
}

func floorMod(_ a: Int64, _ b: Int64) -> Int64 {
    let r = a % b
    return (r != 0 && (r < 0) != (b < 0)) ? r + b : r
}

/// Days since 1970-01-01 of a date in the proleptic Gregorian calendar.
func daysFromCivil(_ year: Int, _ month: Int, _ day: Int) -> Int64 {
    let y = Int64(month <= 2 ? year - 1 : year)
    let era = floorDiv(y, 400)
    let yoe = y - era * 400
    let m = Int64(month)
    let doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + Int64(day) - 1
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    return era * 146097 + doe - 719468
}

func civilFromDays(_ days: Int64) -> (y: Int, m: Int, d: Int) {
    let z = days + 719468
    let era = floorDiv(z, 146097)
    let doe = z - era * 146097
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
    let mp = (5 * doy + 2) / 153
    let d = doy - (153 * mp + 2) / 5 + 1
    let m = mp < 10 ? mp + 3 : mp - 9
    return (Int(yoe + era * 400 + (m <= 2 ? 1 : 0)), Int(m), Int(d))
}

func daysIn(_ month: Int, _ year: Int) -> Int {
    switch month {
    case 2: return (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)) ? 29 : 28
    case 4, 6, 9, 11: return 30
    default: return 31
    }
}
