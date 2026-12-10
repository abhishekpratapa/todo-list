// What the Go fold takes from Go's standard library besides time (GoTime.swift),
// with Go's names and meanings: regular expressions, a few string and number
// readers, and %v and %q as fmt writes them. Each is here so the rule files
// port line for line; where the Go already chose JavaScript's behaviour (the
// fold's numbers go through formatNumber), the port keeps that choice.

import Foundation

// MARK: Errors

/// An error carrying only a message, as errors.New and fmt.Errorf make.
public struct GoError: Error, CustomStringConvertible, Equatable {
    public var message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

public func Errorf(_ message: String) -> GoError { GoError(message) }

/// err.Error(), for any error.
public func errorText(_ e: Error) -> String {
    if let d = e as? CustomStringConvertible { return d.description }
    return "\(e)"
}

// MARK: Regular expressions

/// Go's *regexp.Regexp, on NSRegularExpression. The patterns the fold uses are in
/// the syntax both share; offsets are in Swift String indices, not bytes.
public final class Regexp: @unchecked Sendable {
    let re: NSRegularExpression
    public let pattern: String

    public init(_ pattern: String) {
        self.pattern = pattern
        re = try! NSRegularExpression(pattern: Regexp.icu(pattern), options: [])
    }

    /// Go's pattern in ICU's terms. RE2's \d, \s and \w are ASCII, its . leaves out
    /// only \n, and its $ (without the m flag) is the very end; ICU's are Unicode,
    /// leave out every line ending, and allow a final newline.
    static func icu(_ pattern: String) -> String {
        var out = ""
        var chars = Array(pattern)
        var i = 0
        var inClass = false
        var multiline = false
        while i < chars.count {
            let c = chars[i]
            if c == "\\", i + 1 < chars.count {
                let n = chars[i + 1]
                let ascii: [Character: (String, String)] = [
                    "d": ("[0-9]", "0-9"), "D": ("[^0-9]", "\\x00-/:-\\x{10FFFF}"),
                    "s": ("[\\t\\n\\f\\r ]", "\\t\\n\\f\\r "), "S": ("[^\\t\\n\\f\\r ]", "\\x00-\\x08\\x0B\\x0E-\\x1F!-\\x{10FFFF}"),
                    "w": ("[0-9A-Za-z_]", "0-9A-Za-z_"), "W": ("[^0-9A-Za-z_]", "\\x00-/:-@\\[-^`{-\\x{10FFFF}"),
                ]
                if let (outside, inside) = ascii[n] {
                    out += inClass ? inside : outside
                } else if n == "b", !inClass {
                    out += "(?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))"
                } else if n == "z" {
                    out += "\\z"
                } else {
                    out.append(c)
                    out.append(n)
                }
                i += 2
                continue
            }
            if inClass {
                if c == "]" { inClass = false }
                if c == "[" && i + 1 < chars.count && chars[i + 1] == ":" { // [:alpha:] stays as it is
                    out.append(c)
                    i += 1
                    continue
                }
                out.append(c)
                i += 1
                continue
            }
            switch c {
            case "[":
                inClass = true
                out.append(c)
                // A ] straight after [ or [^ is a literal in both.
                if i + 1 < chars.count, chars[i + 1] == "^" { out.append("^"); i += 1 }
                if i + 1 < chars.count, chars[i + 1] == "]" { out += "\\]"; i += 1 }
            case "(":
                if i + 2 < chars.count, chars[i + 1] == "?" {
                    // Flags such as (?i) or (?m): note m, so $ keeps ICU's meaning there.
                    var j = i + 2
                    while j < chars.count, chars[j].isLetter { if chars[j] == "m" { multiline = true }; j += 1 }
                }
                out.append(c)
            case ".":
                out += "[^\\n]"
            case "$":
                out += multiline ? "$" : "\\z"
            default:
                out.append(c)
            }
            i += 1
        }
        chars = []
        return out
    }

    private func ns(_ s: String) -> NSRange { NSRange(s.startIndex..., in: s) }

    public func MatchString(_ s: String) -> Bool {
        re.firstMatch(in: s, options: [], range: ns(s)) != nil
    }

    /// The match and its groups; a group that took no part is "". Nil when there is no match.
    public func FindStringSubmatch(_ s: String) -> [String]? {
        guard let m = re.firstMatch(in: s, options: [], range: ns(s)) else { return nil }
        return groups(m, s)
    }

    /// Which groups took part, alongside FindStringSubmatch's text.
    public func FindStringSubmatchParts(_ s: String) -> [String?]? {
        guard let m = re.firstMatch(in: s, options: [], range: ns(s)) else { return nil }
        return (0..<m.numberOfRanges).map { i in Range(m.range(at: i), in: s).map { String(s[$0]) } }
    }

    public func FindString(_ s: String) -> String {
        guard let m = re.firstMatch(in: s, options: [], range: ns(s)), let r = Range(m.range, in: s) else { return "" }
        return String(s[r])
    }

    /// Where the first match is, as String indices; nil when there is none.
    public func FindStringIndex(_ s: String) -> Range<String.Index>? {
        guard let m = re.firstMatch(in: s, options: [], range: ns(s)) else { return nil }
        return Range(m.range, in: s)
    }

    public func FindAllString(_ s: String, _ n: Int) -> [String] {
        let all = re.matches(in: s, options: [], range: ns(s)).compactMap { Range($0.range, in: s).map { String(s[$0]) } }
        return n < 0 ? all : Array(all.prefix(n))
    }

    public func FindAllStringSubmatch(_ s: String, _ n: Int) -> [[String]] {
        let all = re.matches(in: s, options: [], range: ns(s)).map { groups($0, s) }
        return n < 0 ? all : Array(all.prefix(n))
    }

    /// Replaces every match. `$1` and `${1}` in repl name groups, as in Go.
    public func ReplaceAllString(_ s: String, _ repl: String) -> String {
        ReplaceAllStringFunc(s) { _, groups in Regexp.expand(repl, groups) }
    }

    /// Replaces every match with repl taken literally.
    public func ReplaceAllLiteralString(_ s: String, _ repl: String) -> String {
        ReplaceAllStringFunc(s) { _, _ in repl }
    }

    public func ReplaceAllStringFunc(_ s: String, _ f: (String) -> String) -> String {
        ReplaceAllStringFunc(s) { m, _ in f(m) }
    }

    /// Replaces every match with what f makes of it and its groups.
    public func ReplaceAllStringFunc(_ s: String, _ f: (String, [String]) -> String) -> String {
        var out = ""
        var last = s.startIndex
        for m in re.matches(in: s, options: [], range: ns(s)) {
            guard let r = Range(m.range, in: s) else { continue }
            out += s[last..<r.lowerBound]
            out += f(String(s[r]), groups(m, s))
            last = r.upperBound
        }
        out += s[last...]
        return out
    }

    public func Split(_ s: String, _ n: Int) -> [String] {
        var out: [String] = []
        var last = s.startIndex
        for m in re.matches(in: s, options: [], range: ns(s)) {
            guard let r = Range(m.range, in: s) else { continue }
            if n > 0, out.count == n - 1 { break }
            if r.isEmpty, r.lowerBound == s.startIndex { continue }
            out.append(String(s[last..<r.lowerBound]))
            last = r.upperBound
        }
        out.append(String(s[last...]))
        return out
    }

    private func groups(_ m: NSTextCheckingResult, _ s: String) -> [String] {
        (0..<m.numberOfRanges).map { i in Range(m.range(at: i), in: s).map { String(s[$0]) } ?? "" }
    }

    static func expand(_ template: String, _ groups: [String]) -> String {
        var out = ""
        var chars = Array(template)
        var i = 0
        while i < chars.count {
            if chars[i] == "$", i + 1 < chars.count {
                if chars[i + 1] == "$" { out.append("$"); i += 2; continue }
                var j = i + 1
                var braced = false
                if chars[j] == "{" { braced = true; j += 1 }
                var name = ""
                while j < chars.count, chars[j].isLetter || chars[j].isNumber || chars[j] == "_" { name.append(chars[j]); j += 1 }
                if braced { if j < chars.count, chars[j] == "}" { j += 1 } else { out.append(chars[i]); i += 1; continue } }
                if let n = Int(name) { if n < groups.count { out += groups[n] } }
                i = j
                continue
            }
            out.append(chars[i])
            i += 1
        }
        chars = []
        return out
    }
}

public func MustCompile(_ pattern: String) -> Regexp { Regexp(pattern) }

/// regexp.QuoteMeta.
public func QuoteMeta(_ s: String) -> String { NSRegularExpression.escapedPattern(for: s) }

// MARK: Strings

/// Go's unicode.IsSpace.
public func IsSpace(_ c: Unicode.Scalar) -> Bool {
    switch c.value {
    case 0x09...0x0D, 0x20, 0x85, 0xA0: return true
    default: return c.value > 0xFF && c.properties.isWhitespace
    }
}

/// strings.TrimSpace.
public func TrimSpace(_ s: String) -> String {
    let u = s.unicodeScalars
    guard let a = u.firstIndex(where: { !IsSpace($0) }) else { return "" }
    let b = u.lastIndex(where: { !IsSpace($0) })!
    return String(u[a...b])
}

/// strings.Fields: the runs between white space.
public func Fields(_ s: String) -> [String] {
    var out: [String] = []
    var cur = String.UnicodeScalarView()
    for c in s.unicodeScalars {
        if IsSpace(c) {
            if !cur.isEmpty { out.append(String(cur)); cur = String.UnicodeScalarView() }
        } else {
            cur.append(c)
        }
    }
    if !cur.isEmpty { out.append(String(cur)) }
    return out
}

/// strings.Split, with Go's rules for an empty separator and an empty string.
public func Split(_ s: String, _ sep: String) -> [String] {
    if sep.isEmpty { return s.map(String.init) }
    return s.components(separatedBy: sep)
}

/// strings.ToLower and strings.ToUpper, letter by letter.
public func ToLower(_ s: String) -> String { s.lowercased() }
public func ToUpper(_ s: String) -> String { s.uppercased() }

/// strings.TrimPrefix and strings.TrimSuffix.
public func TrimPrefix(_ s: String, _ p: String) -> String { s.hasPrefix(p) ? String(s.dropFirst(p.count)) : s }
public func TrimSuffix(_ s: String, _ p: String) -> String { s.hasSuffix(p) && !p.isEmpty ? String(s.dropLast(p.count)) : s }

/// strings.Repeat.
public func Repeat(_ s: String, _ n: Int) -> String { String(repeating: s, count: max(0, n)) }

/// strings.Join.
public func Join(_ list: [String], _ sep: String) -> String { list.joined(separator: sep) }

/// strconv.Atoi: an optional sign and decimal digits, nothing else.
public func Atoi(_ s: String) -> (Int, Bool) {
    var u = Substring(s)
    var neg = false
    if u.first == "+" || u.first == "-" { neg = u.first == "-"; u = u.dropFirst() }
    guard !u.isEmpty, u.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(u) else { return (0, false) }
    return (neg ? -n : n, true)
}

public func Itoa(_ n: Int) -> String { String(n) }

/// strconv.ParseFloat(s, 64): Go's syntax, which JSON numbers and plain decimals share.
public func ParseFloat(_ s: String) -> (Double, Bool) {
    let t = s.replacingOccurrences(of: "_", with: "")
    guard !t.isEmpty, t == s || s.contains("_") == false else { return (0, false) }
    if let d = Double(t), !t.hasPrefix("0x"), !t.hasPrefix("-0x"), !t.hasPrefix("+0x") { return (d, true) }
    switch t.lowercased() {
    case "inf", "+inf", "infinity", "+infinity": return (.infinity, true)
    case "-inf", "-infinity": return (-.infinity, true)
    case "nan": return (.nan, true)
    default: return (0, false)
    }
}

/// strconv.FormatFloat(f, 'f', -1, 64): the shortest decimal, never an exponent.
public func FormatFloatF(_ f: Double) -> String {
    if f.isNaN { return "NaN" }
    if f.isInfinite { return f < 0 ? "-Inf" : "+Inf" }
    let (digits, point, neg) = shortest(f)
    var s: String
    if digits == "0" { s = "0" }
    else if point <= 0 { s = "0." + String(repeating: "0", count: -point) + digits }
    else if point >= digits.count { s = digits + String(repeating: "0", count: point - digits.count) }
    else { s = String(digits.prefix(point)) + "." + String(digits.dropFirst(point)) }
    return neg && s != "0" ? "-" + s : s
}

/// strconv.FormatFloat(f, 'f', prec, 64): fixed places, rounded half to even on the exact value.
public func FormatFloatFixed(_ f: Double, _ prec: Int) -> String {
    String(format: "%.\(prec)f", f)
}

/// The shortest digits that read back as f, and where the decimal point goes.
func shortest(_ f: Double) -> (String, Int, Bool) {
    if f == 0 { return ("0", 1, f.sign == .minus) }
    var text = "\(abs(f))"
    var exp = 0
    if let e = text.firstIndex(where: { $0 == "e" || $0 == "E" }) {
        exp = Int(text[text.index(after: e)...])!
        text = String(text[..<e])
    }
    var digits = text.replacingOccurrences(of: ".", with: "")
    var point = (text.firstIndex(of: ".").map { text.distance(from: text.startIndex, to: $0) } ?? text.count) + exp
    while digits.hasPrefix("0"), digits.count > 1 { digits.removeFirst(); point -= 1 }
    while digits.hasSuffix("0"), digits.count > 1 { digits.removeLast() }
    return (digits, point, f < 0)
}

// MARK: fmt

/// fmt's %v for the values the fold holds: numbers as %g (shortest), nil as <nil>,
/// lists as [a b], objects as JSON.
public func Sprint(_ v: Any?) -> String {
    switch v {
    case nil: return "<nil>"
    case let s as String: return s
    case let b as Bool: return b ? "true" : "false"
    case let n as Int: return String(n)
    case let n as Int64: return String(n)
    case let d as Double: return formatG(d)
    case let o as Obj: return MarshalString(o)
    case let e as Error: return errorText(e)
    default:
        if let list = asArr(v) { return "[" + list.map(Sprint).joined(separator: " ") + "]" }
        return "\(v!)"
    }
}

/// Go's %v of a float64 (%g with the shortest digits): an exponent when it is
/// below -4 or 6 and over, so 1e+06 and 1.23456789e+08 but 123456.
public func formatG(_ f: Double) -> String {
    if f.isNaN { return "NaN" }
    if f.isInfinite { return f < 0 ? "-Inf" : "+Inf" }
    if f == 0 { return f.sign == .minus ? "-0" : "0" }
    let (digits, point, neg) = shortest(f)
    let x = point - 1
    var s: String
    if x < -4 || x >= 6 {
        let e = abs(x)
        s = String(digits.prefix(1)) + (digits.count > 1 ? "." + String(digits.dropFirst()) : "") + "e" + (x < 0 ? "-" : "+") + (e < 10 ? "0" : "") + String(e)
    } else if point <= 0 {
        s = "0." + String(repeating: "0", count: -point) + digits
    } else if point >= digits.count {
        s = digits + String(repeating: "0", count: point - digits.count)
    } else {
        s = String(digits.prefix(point)) + "." + String(digits.dropFirst(point))
    }
    return neg ? "-" + s : s
}

/// fmt's %q: a Go string literal, as strconv.Quote writes it.
public func Quote(_ s: String) -> String {
    var out = "\""
    for u in s.unicodeScalars {
        switch u {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\u{07}": out += "\\a"
        case "\u{08}": out += "\\b"
        case "\u{0C}": out += "\\f"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        case "\u{0B}": out += "\\v"
        default:
            if u.value < 0x20 || u.value == 0x7F {
                out += String(format: "\\x%02x", u.value)
            } else if !isPrintable(u) {
                out += u.value > 0xFFFF ? String(format: "\\U%08x", u.value) : String(format: "\\u%04x", u.value)
            } else {
                out.unicodeScalars.append(u)
            }
        }
    }
    return out + "\""
}

/// strconv.IsPrint, near enough: letters, marks, numbers, punctuation, symbols and the ASCII space.
private func isPrintable(_ u: Unicode.Scalar) -> Bool {
    if u == " " { return true }
    switch u.properties.generalCategory {
    case .control, .format, .surrogate, .privateUse, .unassigned, .lineSeparator, .paragraphSeparator, .spaceSeparator: return false
    default: return true
    }
}

// MARK: Sorting

/// sort.SliceStable: a stable sort by less.
public func SliceStable<T>(_ list: inout [T], _ less: (T, T) -> Bool) {
    // Swift's sort is not promised stable; sort the indices to make it so.
    let indexed = list.enumerated().map { ($0.offset, $0.element) }
    list = indexed.sorted { a, b in
        if less(a.1, b.1) { return true }
        if less(b.1, a.1) { return false }
        return a.0 < b.0
    }.map(\.1)
}

// MARK: Strings by byte, as Go indexes them

/// Go's < on strings: by UTF-8 bytes, which is code point order.
public func goLess(_ a: String, _ b: String) -> Bool { a.utf8.lexicographicallyPrecedes(b.utf8) }

/// strings.Index: the byte offset of sub in s, or -1.
public func Index(_ s: String, _ sub: String) -> Int {
    if sub.isEmpty { return 0 }
    let a = Array(s.utf8), b = Array(sub.utf8)
    guard b.count <= a.count else { return -1 }
    for i in 0...(a.count - b.count) where a[i] == b[0] && Array(a[i..<i + b.count]) == b { return i }
    return -1
}

/// strings.LastIndex.
public func LastIndex(_ s: String, _ sub: String) -> Int {
    let a = Array(s.utf8), b = Array(sub.utf8)
    if b.isEmpty { return a.count }
    guard b.count <= a.count else { return -1 }
    for i in stride(from: a.count - b.count, through: 0, by: -1) where Array(a[i..<i + b.count]) == b { return i }
    return -1
}

/// s[from:to] in bytes, as Go slices a string. Offsets must fall between characters.
public func ByteSlice(_ s: String, _ from: Int, _ to: Int? = nil) -> String {
    let u = Array(s.utf8)
    return String(decoding: u[from..<(to ?? u.count)], as: UTF8.self)
}

/// len(s) for a string: its length in bytes.
public func ByteLen(_ s: String) -> Int { s.utf8.count }

/// int(f) as Go on arm64 does it: towards zero, saturating, NaN as 0.
public func GoInt(_ f: Double) -> Int {
    if f.isNaN { return 0 }
    if f >= 9.223372036854775807e18 { return Int.max }
    if f <= -9.223372036854775808e18 { return Int.min }
    return Int(f)
}

/// A context that may not be there reads as none, as a nil *Ctx does in Go.
public extension Optional where Wrapped == Ctx {
    func Ref(_ typ: String, _ n: Int) -> Int { self?.Ref(typ, n) ?? n }
    func Touch(_ name: String) { self?.Touch(name) }
}

public func CloneObj(_ o: Obj?) -> Obj? { o.map(CloneObj) }

/// A Go map[string]any as JSON: encoding/json writes a map's keys sorted by byte.
public func FromMap(_ m: [String: Any?]) -> Obj {
    let o = Obj()
    for k in m.keys.sorted(by: goLess) { o.Set(k, m[k] ?? nil) }
    return o
}
