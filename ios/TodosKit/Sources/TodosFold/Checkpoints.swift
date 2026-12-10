// Checkpoints (docs/SYNC.md, section 8): the fold after the first pos events
// in order, written to sync/fold/<pos>.json every CheckpointEvery events, so
// that starting up doesn't fold every event since the beginning. As on the
// Mac (src/history.js), one is only ever a shortcut: one that doesn't fit the
// logs (another layout, or logs that differ) is passed over, and failing to
// write one changes nothing. Ported from cli/internal/store/checkpoints.go.
//
// On the iPhone a widget starts from the last one and reads only the tail. Two
// processes may write the same checkpoint; each writes it whole and renames it
// into place, so a reader sees one or the other.

import Foundation

/// CheckpointEvery is how many events go between checkpoints. Tests make it
/// small, as TODO_SYNC_CHECKPOINT_EVERY does for the Mac.
public var CheckpointEvery: Int = {
    let (n, ok) = Atoi(ProcessInfo.processInfo.environment["TODO_SYNC_CHECKPOINT_EVERY"] ?? "")
    return ok && n > 0 ? n : 2000
}()

let checkpointName = MustCompile(#"^(\d+)\.json$"#)

extension Store {
    func foldDir() -> String { (SyncDir as NSString).appendingPathComponent("fold") }

    /// checkpoints are the checkpoint files, newest (furthest) first.
    func checkpoints() -> [String] {
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: foldDir()) else { return [] }
        var names: [String] = []
        for e in entries where checkpointName.MatchString(e) {
            names.append(e)
        }
        func pos(_ name: String) -> Int { Atoi(checkpointName.FindStringSubmatch(name)![1]).0 }
        SliceStable(&names) { pos($0) > pos($1) }
        return names
    }

    /// findCheckpoint is the furthest checkpoint that fits the logs as read, for
    /// events in order.
    func findCheckpoint(_ sorted: [Event]) -> (Int, Obj)? {
        for name in checkpoints() {
            guard let raw = FileManager.default.contents(atPath: (foldDir() as NSString).appendingPathComponent(name)) else {
                continue
            }
            guard let cp = (try? Decode(raw)) as? Obj, cp.Num("layout") == Double(Layout), let state = cp.Obj("state") else {
                continue
            }
            let pos = cp.Int("pos")
            if pos > sorted.count { continue }
            let counts = cp.Obj("counts"), hashes = cp.Obj("hashes")
            var fits = counts != nil && hashes != nil
            var sum = 0
            for d in counts.Keys() {
                let n = counts.Int(d)
                sum += n
                if let l = Logs[d], l.HashAt(n) != "", l.HashAt(n) == hashes.Str(d) {
                    continue
                }
                fits = false
            }
            for e in sorted[..<max(0, pos)] {
                if !fits || e.S > counts.Int(e.D) {
                    fits = false
                    break
                }
            }
            if fits, sum == pos {
                return (pos, state)
            }
        }
        return nil
    }

    /// maybeCheckpoint writes one when enough events have been folded since the last.
    func maybeCheckpoint() {
        if Folder.Order.count - checkpointed >= CheckpointEvery {
            writeCheckpoint()
        }
    }

    func writeCheckpoint() {
        let order = Folder.Order
        let counts = Obj()
        for e in order where e.S > counts.Int(e.D) {
            counts.Set(e.D, Double(e.S))
        }
        let hashes = Obj()
        for d in counts.Keys() {
            if let l = Logs[d] {
                hashes.Set(d, l.HashAt(counts.Int(d)))
            }
        }
        let cp = Obj("layout", Double(Layout), "pos", Double(order.count), "written", ISO(GoNow().UnixMilli()),
                     "counts", counts, "hashes", hashes, "state", Folder.State)
        do {
            try WriteFile((foldDir() as NSString).appendingPathComponent(String(order.count) + ".json"), Marshal(cp), 0o600)
        } catch {
            return
        }
        checkpointed = order.count
        pruneCheckpoints()
    }

    /// pruneCheckpoints keeps the last five, and the newest of each month before them.
    func pruneCheckpoints() {
        var months: [String: Bool] = [:]
        for (i, name) in checkpoints().enumerated() {
            let file = (foldDir() as NSString).appendingPathComponent(name)
            guard let modified = (try? FileManager.default.attributesOfItem(atPath: file))?[.modificationDate] as? Date else {
                continue
            }
            let t = GoFromDate(modified, UTC)
            let month = String(format: "%04d-%02d", t.Year(), t.Month()) // Go's Format("2006-01")
            if i >= 5, months[month] == true {
                try? FileManager.default.removeItem(atPath: file)
                continue
            }
            months[month] = true
        }
    }
}
