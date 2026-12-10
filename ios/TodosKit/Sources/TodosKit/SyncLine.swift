// The sync status line, in the same words on every device (docs/SYNC.md,
// section 15): ported from cli/internal/hubsync/line.go, itself the port of
// src/sync-status.js, and checked against test/fixtures/sync-status-lines.json.

import Foundation
import TodosFold

public enum SyncLine {
    /// How long ago, as short as it can be said: "just now", "3m ago".
    public static func ago(_ when: String, now: Date) -> String {
        guard let t = try? GoParse(RFC3339Nano, when) else { return "just now" }
        let ms = GoFromDate(now).UnixMilli() - t.UnixMilli()
        if ms < 60_000 { return "just now" }
        let m = ms / 60_000
        if m < 60 { return "\(m)m ago" }
        let hours = m / 60
        if hours < 48 { return "\(hours)h ago" }
        return "\(hours / 24)d ago"
    }

    static func plural(_ n: Int, _ one: String) -> String {
        n == 1 ? "\(n) \(one)" : "\(n) \(one)s"
    }

    /// JavaScript's Math.round (halves go up).
    static func round(_ x: Double) -> Int64 { Int64((x + 0.5).rounded(.down)) }

    /// How far off a clock is, in words: "5m", "2 days".
    public static func skew(_ ms: Int64) -> String {
        let a = abs(ms)
        if a >= 2 * 86_400_000 { return "\(round(Double(a) / 86_400_000)) days" }
        if a >= 3_600_000 { return plural(Int(round(Double(a) / 3_600_000)), "hour") }
        return "\(max(1, round(Double(a) / 60_000)))m"
    }

    static func extras(_ s: HubSync.Status, _ here: String) -> [String] {
        var out: [String] = []
        if s.conflicts > 0 { out.append(plural(s.conflicts, "task") + " with a conflict copy") }
        if s.deletedWhileEdited > 0 { out.append(plural(s.deletedWhileEdited, "task") + " deleted while edited here") }
        let off = s.clock.skewMs
        let a = abs(off)
        if off != 0, a > 2 * 60_000, a <= 86_400_000 {
            out.append("\(here)'s clock is \(skew(off)) \(off > 0 ? "fast" : "slow")")
        }
        return out
    }

    /// The status line for a device's status at now. here is what the device is
    /// called in a sentence ("this iPhone").
    public static func line(_ s: HubSync.Status, now: Date, here: String) -> String {
        let send = s.toSend > 0 ? "\(s.toSend) to send" : "nothing to send"
        let line: String
        switch s.state {
        case .off:
            return "⇅ sync off"
        case .syncing:
            line = "⇅ syncing…"
        case .offline:
            line = "⇅ Mac unreachable · " + send
        case .stopped:
            var msg = "sync failed", action = ""
            if let p = s.problem {
                if p.message != "" { msg = p.message }
                action = p.action
            }
            if action != "" { return "⇅ stopped: " + msg + ": " + action }
            return "⇅ stopped: " + msg
        case .ok:
            if let last = s.lastSync {
                line = "⇅ synced " + ago(last, now: now)
            } else {
                line = "⇅ not synced yet"
            }
        }
        return ([line] + extras(s, here)).joined(separator: " · ")
    }
}
