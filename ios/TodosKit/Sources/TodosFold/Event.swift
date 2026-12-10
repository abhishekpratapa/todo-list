// One event of a device's log, the total order of all events, and the hybrid
// logical clock (docs/SYNC.md, sections 2 and 3). Ported from cli/internal/fold/event.go.

import Foundation

/// The layout of the history this code reads and writes: the envelope, the kinds,
/// their payloads and the rules (docs/SYNC.md, section 13). The same number as
/// LAYOUT in src/fold.js and fold.Layout in Go.
public let Layout = 1

/// One event of a device's log. M is the event as JSON, exactly as it was read or
/// will be written; the other fields are read from it.
public final class Event: @unchecked Sendable {
    public let M: Obj
    /// M's payload, the same object.
    public let P: Obj
    public let D: String
    public let S: Int
    public let T: Int64
    public let C: Int
    public let K: String
    public let At: String
    public let Z: String
    public let By: String
    public let Via: String
    public let Key: String
    public let Pin: Int64?

    init(M: Obj, P: Obj, D: String, S: Int, T: Int64, C: Int, K: String, At: String, Z: String, By: String, Via: String, Key: String, Pin: Int64?) {
        self.M = M; self.P = P; self.D = D; self.S = S; self.T = T; self.C = C; self.K = K
        self.At = At; self.Z = Z; self.By = By; self.Via = Via; self.Key = Key; self.Pin = Pin
    }

    /// The event's id everywhere: device:sequence.
    public func UID() -> String { D + ":" + String(S) }

    /// The event as one line of a log.
    public func Line() -> Data { Marshal(M) }

    /// The event's wall clock in milliseconds.
    public func AtMs() -> Int64 {
        guard let t = try? GoParse(RFC3339Nano, At) else { return T }
        return t.UnixMilli()
    }
}

/// Reads one line of a log.
public func ParseEvent(_ line: Data) throws -> Event {
    guard let m = try Decode(line) as? Obj else { throw GoError("not a JSON object") }
    return try EventFrom(m)
}

/// Reads an event from its JSON object, which it keeps (not a copy).
public func EventFrom(_ m: Obj) throws -> Event {
    let (s, ok) = intOf(m.Get("s"))
    guard ok else { throw GoError("event without a sequence number") }
    guard let t = asNum(m.Get("t")) else { throw GoError("event without a time") }
    let (c, _) = intOf(m.Get("c"))
    let pin = asNum(m.Get("pin")).map { Int64($0) }
    var p = m.Obj("p")
    if p == nil {
        p = Obj()
        m.Set("p", p)
    }
    return Event(M: m, P: p!, D: m.Str("d"), S: s, T: Int64(t), C: c, K: m.Str("k"), At: m.Str("at"), Z: m.Str("z"),
                 By: m.Str("by"), Via: m.Str("via"), Key: m.Str("key"), Pin: pin)
}

/// The total order of every event, the same on every device: the hybrid logical
/// clock (t, then c), then the device id as text, then the sequence number.
public func Compare(_ a: Event, _ b: Event) -> Int {
    if a.T != b.T { return a.T < b.T ? -1 : 1 }
    if a.C != b.C { return a.C < b.C ? -1 : 1 }
    if a.D != b.D { return a.D < b.D ? -1 : 1 } // Go compares bytes, as JavaScript compares these ASCII ids
    if a.S != b.S { return a.S < b.S ? -1 : 1 }
    return 0
}

/// Milliseconds as JavaScript's toISOString writes them.
public func ISO(_ ms: Int64) -> String {
    GoUnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}

/// A hybrid logical clock reading.
public struct Stamp: Sendable, Equatable {
    public var T: Int64
    public var C: Int

    public init(T: Int64, C: Int) {
        self.T = T
        self.C = C
    }

    /// The stamp for a new event: the wall clock when it is past the last stamp
    /// seen, otherwise the last stamp's counter plus one. So nothing a device
    /// writes is ever earlier than anything it has seen.
    public func Next(_ now: Int64) -> Stamp {
        now > T ? Stamp(T: now, C: 0) : Stamp(T: T, C: C + 1)
    }

    /// Whether s is later than o.
    public func After(_ o: Stamp) -> Bool { T > o.T || (T == o.T && C > o.C) }
}
