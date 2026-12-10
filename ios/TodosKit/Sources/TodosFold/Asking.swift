// What a server checks and sends for a change to habits or aspirations before
// it is made: the wrappers in src/habits.js, src/aspirations.js and
// src/tuning.js that build an event's payload. Ported from
// cli/internal/fold/asking.go. The rules that decide what the change does are
// the kinds themselves.

import Foundation

// [0-9], not \d: Go's \d is ASCII digits only, NSRegularExpression's is any digit.
let refRE = MustCompile(#"^(#|~)?([0-9]+)$"#)

/// RefNumber is the number a path or a body names: 12, #12, or ~3 for the
/// third thing this device made that the hub hasn't numbered yet (-3).
public func RefNumber(_ v: Any?) -> Any? {
    switch v {
    case let x as Double:
        return x
    case let x as String:
        guard let m = refRE.FindStringSubmatch(TrimSpace(x)) else {
            return nil
        }
        var (n, ok) = Atoi(m[2])
        if !ok {
            // strconv.Atoi gives the largest int, with an error, for digits past its range.
            n = Int.max
        }
        if m[1] == "~" {
            n = -n
        }
        return Double(n)
    default:
        return nil
    }
}

/// ExpressPayload is "I'd like to …": the words said (or `id`, the aspiration
/// they count towards), and when and where, for something said earlier on
/// another device.
public func ExpressPayload(_ text: Any?, _ id: Any?, _ at: Any?, _ zone: Any?) throws -> Obj? {
    let said = cut(squash(text), 200)
    if id == nil && wordsOf(said).list.isEmpty {
        if said != "" {
            throw TodoError(Msg: "\"" + said + "\" doesn’t say what you’d like to do.")
        }
        throw TodoError(Msg: "Say what you’d like to do, for example \"type faster\".")
    }
    let p = Obj("text", said)
    if id != nil {
        p.Set("id", RefNumber(id))
    }
    if at != nil {
        p.Set("at", at)
    }
    if zone != nil {
        p.Set("zone", zone)
    }
    return p
}

/// SettingPayload is a setting changed to value, checked first. Source is
/// "owner", "feedback" or "claude".
public func SettingPayload(_ key: Any?, _ value: Any?, _ reason: Any?, _ source: String) throws -> Obj? {
    _ = try checkValue(key, value)
    let p = Obj("key", key, "value", value)
    if reason != nil {
        p.Set("reason", reason)
    }
    p.Set("source", source)
    return p
}

/// SettingDefault is what a setting is when nobody has changed it.
public func SettingDefault(_ key: String) throws -> Any? {
    let p = try paramOf(key)
    return p.def
}
