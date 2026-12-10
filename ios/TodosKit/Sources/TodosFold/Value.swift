// TodosFold is the list worked out from the events of every device's log: the
// Swift port of cli/internal/fold (itself a port of src/fold.js and the rules in
// src/). It must reach exactly the state the Mac and the laptop reach from the
// same events, byte for byte in its canonical form: spec/conformance/ checks that.
//
// It is ported file for file from the Go, and keeps the Go names (`Obj`, `Get`,
// `ApplyEvent`, `NextDue`), so the three implementations can be read side by side
// and a fix in one found in the others. The state is kept as JSON values rather
// than structs, as the other two keep it: a task imported from an older file may
// carry fields this code has never heard of, and they must survive; and an
// object's keys keep their order, because the rules walk a change's fields in the
// order its writer wrote them, and the activity they write follows that order.
//
// A JSON value here is `Any?`: `Obj`, `[Any?]`, `String`, `Double`, `Bool`, or nil
// for null. Numbers are always Double, as in JavaScript.

import Foundation

/// A JSON object that keeps its keys in the order they were set, as a JavaScript object does.
public final class Obj: @unchecked Sendable {
    public internal(set) var keys: [String] = []
    var m: [String: Any?] = [:]

    public init() {}

    /// An object from key, value pairs, in that order: `Obj("a", 1.0, "b", nil)`.
    public convenience init(_ kv: Any?...) {
        self.init()
        var i = 0
        while i + 1 < kv.count {
            Set(kv[i] as! String, kv[i + 1])
            i += 2
        }
    }

    public func Get(_ k: String) -> Any? {
        guard let v = m[k] else { return nil }
        return v
    }

    public func Has(_ k: String) -> Bool { m[k] != nil }

    public func Set(_ k: String, _ v: Any?) {
        if m[k] == nil { keys.append(k) }
        m.updateValue(norm(v), forKey: k)
    }

    public func Delete(_ k: String) {
        guard m[k] != nil else { return }
        m.removeValue(forKey: k)
        if let i = keys.firstIndex(of: k) { keys.remove(at: i) }
    }

    public func Keys() -> [String] { keys }

    public func Len() -> Int { keys.count }

    public func Obj(_ k: String) -> Obj? { Get(k) as? TodosFold.Obj }

    /// The field as a list; empty when it isn't one (as a nil slice reads in Go).
    public func Arr(_ k: String) -> [Any?] { asArr(Get(k)) ?? [] }

    public func Str(_ k: String) -> String { Get(k) as? String ?? "" }

    public func Num(_ k: String) -> Double { asNum(Get(k)) ?? 0 }

    public func Int(_ k: String) -> Swift.Int { Swift.Int(Num(k)) }

    public func Bool(_ k: String) -> Swift.Bool { Get(k) as? Swift.Bool ?? false }

    /// Whether the field is null or missing.
    public func IsNull(_ k: String) -> Swift.Bool { Get(k) == nil }

    /// Makes the field an object if it isn't one, and returns it.
    public func ObjAt(_ k: String) -> Obj {
        if let v = Obj(k) { return v }
        let v = TodosFold.Obj()
        Set(k, v)
        return v
    }
}

/// Reading a field of an object that may not be there gives the zero value, as a
/// method on a nil *Obj does in Go, so the ported code chains as the Go does.
public extension Optional where Wrapped == Obj {
    func Get(_ k: String) -> Any? { self?.Get(k) ?? nil }
    func Has(_ k: String) -> Bool { self?.Has(k) ?? false }
    func Set(_ k: String, _ v: Any?) { self?.Set(k, v) }
    func Delete(_ k: String) { self?.Delete(k) }
    func Keys() -> [String] { self?.keys ?? [] }
    func Len() -> Int { self?.keys.count ?? 0 }
    func Obj(_ k: String) -> Obj? { self?.Obj(k) ?? nil }
    func Arr(_ k: String) -> [Any?] { self?.Arr(k) ?? [] }
    func Str(_ k: String) -> String { self?.Str(k) ?? "" }
    func Num(_ k: String) -> Double { self?.Num(k) ?? 0 }
    func Int(_ k: String) -> Int { self?.Int(k) ?? 0 }
    func Bool(_ k: String) -> Bool { self?.Bool(k) ?? false }
    func IsNull(_ k: String) -> Bool { self?.IsNull(k) ?? true }
}

/// What is stored: Ints become Doubles, nested optionals are flattened, and lists
/// of anything become [Any?], so every reader sees one shape.
func norm(_ v: Any?) -> Any? {
    guard let v else { return nil }
    switch v {
    case let x as Obj: return x
    case let x as String: return x
    case let x as Bool: return x
    case let x as Double: return x
    case let x as Int: return Double(x)
    case let x as Int64: return Double(x)
    case let x as [Any?]: return x.map(norm)
    case let x as [String]: return x.map { $0 as Any? }
    case let x as [Double]: return x.map { $0 as Any? }
    case let x as [Int]: return x.map { Double($0) as Any? }
    case let x as [Obj]: return x.map { $0 as Any? }
    case let x as [Any]: return x.map { norm($0) }
    default:
        // An Optional wrapped in Any: unwrap it.
        let mirror = Mirror(reflecting: v)
        if mirror.displayStyle == .optional {
            return mirror.children.first.flatMap { norm($0.value) }
        }
        return v
    }
}

/// A value as a list, if it is one.
public func asArr(_ v: Any?) -> [Any?]? {
    switch v {
    case let x as [Any?]: return x
    case let x as [Any]: return x.map { $0 as Any? }
    default: return nil
    }
}

/// A value as a number, if it is one (never a Bool).
public func asNum(_ v: Any?) -> Double? {
    switch v {
    case let x as Double: return x
    case let x as Int: return Double(x)
    case let x as Int64: return Double(x)
    default: return nil
    }
}

// MARK: Decoding

public struct JSONError: Error, CustomStringConvertible {
    public var description: String
}

/// Reads JSON into values: Obj, [Any?], String, Double, Bool and nil.
public func Decode(_ data: Data) throws -> Any? {
    var p = Parser(bytes: [UInt8](data))
    p.space()
    let v = try p.value()
    p.space()
    if p.i != p.bytes.count { throw JSONError(description: "more than one JSON value") }
    return v
}

public func Decode(_ text: String) throws -> Any? { try Decode(Data(text.utf8)) }

private struct Parser {
    let bytes: [UInt8]
    var i = 0

    mutating func space() {
        while i < bytes.count, [0x20, 0x09, 0x0A, 0x0D].contains(bytes[i]) { i += 1 }
    }

    func fail(_ what: String) -> JSONError { JSONError(description: "invalid JSON: \(what) at \(i)") }

    mutating func value() throws -> Any? {
        guard i < bytes.count else { throw fail("unexpected end") }
        switch bytes[i] {
        case UInt8(ascii: "{"):
            i += 1
            let o = Obj()
            space()
            if i < bytes.count, bytes[i] == UInt8(ascii: "}") { i += 1; return o }
            while true {
                space()
                guard i < bytes.count, bytes[i] == UInt8(ascii: "\"") else { throw fail("expected a key") }
                let k = try string()
                space()
                guard i < bytes.count, bytes[i] == UInt8(ascii: ":") else { throw fail("expected :") }
                i += 1
                space()
                o.Set(k, try value())
                space()
                guard i < bytes.count else { throw fail("unexpected end") }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "}") { i += 1; return o }
                throw fail("expected , or }")
            }
        case UInt8(ascii: "["):
            i += 1
            var list: [Any?] = []
            space()
            if i < bytes.count, bytes[i] == UInt8(ascii: "]") { i += 1; return list }
            while true {
                space()
                list.append(try value())
                space()
                guard i < bytes.count else { throw fail("unexpected end") }
                if bytes[i] == UInt8(ascii: ",") { i += 1; continue }
                if bytes[i] == UInt8(ascii: "]") { i += 1; return list }
                throw fail("expected , or ]")
            }
        case UInt8(ascii: "\""):
            return try string()
        case UInt8(ascii: "t"):
            try word("true"); return true
        case UInt8(ascii: "f"):
            try word("false"); return false
        case UInt8(ascii: "n"):
            try word("null"); return nil
        default:
            return try number()
        }
    }

    mutating func word(_ w: String) throws {
        let u = Array(w.utf8)
        guard i + u.count <= bytes.count, Array(bytes[i..<i + u.count]) == u else { throw fail("unexpected word") }
        i += u.count
    }

    mutating func number() throws -> Double {
        let start = i
        if i < bytes.count, bytes[i] == UInt8(ascii: "-") { i += 1 }
        func digits() -> Int {
            let s = i
            while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 { i += 1 }
            return i - s
        }
        guard digits() > 0 else { throw fail("expected a value") }
        if i < bytes.count, bytes[i] == UInt8(ascii: ".") {
            i += 1
            guard digits() > 0 else { throw fail("bad number") }
        }
        if i < bytes.count, bytes[i] == UInt8(ascii: "e") || bytes[i] == UInt8(ascii: "E") {
            i += 1
            if i < bytes.count, bytes[i] == UInt8(ascii: "+") || bytes[i] == UInt8(ascii: "-") { i += 1 }
            guard digits() > 0 else { throw fail("bad number") }
        }
        guard let d = Double(String(decoding: bytes[start..<i], as: UTF8.self)) else { throw fail("bad number") }
        return d
    }

    mutating func hex4() throws -> UInt16 {
        guard i + 4 <= bytes.count, let n = UInt16(String(decoding: bytes[i..<i + 4], as: UTF8.self), radix: 16) else { throw fail("bad escape") }
        i += 4
        return n
    }

    mutating func string() throws -> String {
        i += 1 // the opening quote
        var out = [UInt8]()
        var run = i
        while true {
            guard i < bytes.count else { throw fail("unterminated string") }
            let b = bytes[i]
            if b == UInt8(ascii: "\"") {
                out.append(contentsOf: bytes[run..<i])
                i += 1
                return String(decoding: out, as: UTF8.self)
            }
            if b < 0x20 { throw fail("control character in string") }
            if b != UInt8(ascii: "\\") { i += 1; continue }
            out.append(contentsOf: bytes[run..<i])
            i += 1
            guard i < bytes.count else { throw fail("unterminated string") }
            let e = bytes[i]
            i += 1
            switch e {
            case UInt8(ascii: "\""): out.append(0x22)
            case UInt8(ascii: "\\"): out.append(0x5C)
            case UInt8(ascii: "/"): out.append(0x2F)
            case UInt8(ascii: "b"): out.append(0x08)
            case UInt8(ascii: "f"): out.append(0x0C)
            case UInt8(ascii: "n"): out.append(0x0A)
            case UInt8(ascii: "r"): out.append(0x0D)
            case UInt8(ascii: "t"): out.append(0x09)
            case UInt8(ascii: "u"):
                var units = [try hex4()]
                // A surrogate pair is two escapes; a lone half becomes U+FFFD, as in Go.
                if (0xD800..<0xDC00).contains(units[0]), i + 6 <= bytes.count, bytes[i] == UInt8(ascii: "\\"), bytes[i + 1] == UInt8(ascii: "u") {
                    let save = i
                    i += 2
                    let low = try hex4()
                    if (0xDC00..<0xE000).contains(low) { units.append(low) } else { i = save }
                }
                out.append(contentsOf: Array(String(decoding: units, as: UTF16.self).utf8))
            default:
                throw fail("bad escape")
            }
            run = i
        }
    }
}

// MARK: Copying and comparing

/// Copies a value deeply, as structuredClone does.
public func Clone(_ v: Any?) -> Any? {
    switch v {
    case let o as Obj:
        let c = Obj()
        c.keys = o.keys
        c.m.reserveCapacity(o.m.count)
        for (k, x) in o.m { c.m.updateValue(Clone(x ?? nil), forKey: k) }
        return c
    case let list as [Any?]:
        return list.map(Clone)
    default:
        return v
    }
}

public func CloneObj(_ o: Obj) -> Obj { Clone(o) as! Obj }

/// Whether two values are the same JSON.
public func Same(_ a: Any?, _ b: Any?) -> Bool { Canonical(a) == Canonical(b) }

// MARK: Writing

/// The value as canonical JSON (spec/conformance/README.md): keys sorted by UTF-16
/// code unit at every level, no whitespace, strings and numbers as JavaScript's
/// JSON.stringify writes them.
public func Canonical(_ v: Any?) -> String {
    var out = ""
    writeJSON(&out, v, sorted: true)
    return out
}

/// The value as JSON with its keys in their order, as JSON.stringify writes it:
/// what a device's log lines are.
public func MarshalString(_ v: Any?) -> String {
    var out = ""
    writeJSON(&out, v, sorted: false)
    return out
}

public func Marshal(_ v: Any?) -> Data { Data(MarshalString(v).utf8) }

func writeJSON(_ out: inout String, _ v: Any?, sorted: Bool) {
    switch v {
    case nil:
        out += "null"
    case let o as Obj:
        let keys = sorted ? o.keys.sorted(by: utf16Less) : o.keys
        out += "{"
        var first = true
        for k in keys {
            if !first { out += "," }
            first = false
            writeString(&out, k)
            out += ":"
            writeJSON(&out, o.m[k] ?? nil, sorted: sorted)
        }
        out += "}"
    case let s as String:
        writeString(&out, s)
    case let b as Bool:
        out += b ? "true" : "false"
    case let d as Double:
        out += formatNumber(d)
    case let n as Int:
        out += String(n)
    case let n as Int64:
        out += String(n)
    default:
        if let list = asArr(v) {
            out += "["
            for (i, x) in list.enumerated() {
                if i > 0 { out += "," }
                writeJSON(&out, x, sorted: sorted)
            }
            out += "]"
        } else if let x = norm(v), !(x is Obj), asArr(x) == nil, x as? String == nil, x as? Bool == nil, asNum(x) == nil {
            out += "null"
        } else {
            writeJSON(&out, norm(v), sorted: sorted)
        }
    }
}

/// Orders strings by UTF-16 code unit, as JavaScript's sort does.
public func utf16Less(_ a: String, _ b: String) -> Bool {
    a.utf16.lexicographicallyPrecedes(b.utf16)
}

private let hexDigits = Array("0123456789abcdef")

func writeString(_ out: inout String, _ s: String) {
    out += "\""
    for u in s.unicodeScalars {
        switch u {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\u{08}": out += "\\b"
        case "\u{0C}": out += "\\f"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if u.value < 0x20 {
                out += "\\u00"
                out.append(hexDigits[Int(u.value >> 4)])
                out.append(hexDigits[Int(u.value & 0xF)])
            } else {
                out.unicodeScalars.append(u)
            }
        }
    }
    out += "\""
}

/// A number as JavaScript writes it (Number.prototype.toString).
public func formatNumber(_ f: Double) -> String {
    if f.isNaN || f.isInfinite { return "null" }
    if f == 0 { return "0" }
    if f == f.rounded(.towardZero), abs(f) < 1e15 { return String(Int64(f)) }
    // Swift's description gives the shortest digits that read back the same, as
    // JavaScript's does; only the layout differs.
    let negative = f < 0
    var text = "\(abs(f))"
    var exp = 0
    if let e = text.firstIndex(where: { $0 == "e" || $0 == "E" }) {
        exp = Swift.Int(text[text.index(after: e)...])!
        text = String(text[..<e])
    }
    var digits = text.replacingOccurrences(of: ".", with: "")
    var point = (text.firstIndex(of: ".").map { text.distance(from: text.startIndex, to: $0) } ?? text.count) + exp
    while digits.hasPrefix("0"), digits.count > 1 {
        digits.removeFirst()
        point -= 1
    }
    while digits.hasSuffix("0"), digits.count > 1 { digits.removeLast() }
    let k = digits.count, n = point
    var s: String
    if k <= n && n <= 21 {
        s = digits + String(repeating: "0", count: n - k)
    } else if 0 < n && n <= 21 {
        s = String(digits.prefix(n)) + "." + String(digits.dropFirst(n))
    } else if -6 < n && n <= 0 {
        s = "0." + String(repeating: "0", count: -n) + digits
    } else {
        let e = n - 1
        s = String(digits.prefix(1)) + (k > 1 ? "." + String(digits.dropFirst()) : "") + "e" + (e < 0 ? "-" : "+") + String(abs(e))
    }
    return negative ? "-" + s : s
}

// MARK: Small readers

/// A JSON number as an Int, and whether it was a whole one.
public func intOf(_ v: Any?) -> (Int, Bool) {
    guard let f = asNum(v), f == f.rounded(.towardZero), abs(f) < 9e18 else { return (0, false) }
    return (Int(f), true)
}

/// A list of numbers.
public func ints(_ v: Any?) -> [Int] {
    (asArr(v) ?? []).compactMap { x in
        let (n, ok) = intOf(x)
        return ok ? n : nil
    }
}

public func intList(_ ns: [Int]) -> [Any?] { ns.map { Double($0) } }

public func containsInt(_ list: [Int], _ n: Int) -> Bool { list.contains(n) }
