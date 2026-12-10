// The device's logs on disk: ported from cli/internal/store/store_test.go, with
// tests of what only the iPhone has: an id of its own kind, and several
// processes appending to one log.

import Foundation
import Testing
@testable import TodosFold

/// A folder of its own, removed afterwards.
func tempDir() -> String {
    let dir = (NSTemporaryDirectory() as NSString).appendingPathComponent("store-tests-" + UUID().uuidString)
    try! FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir
}

func cleanUp(_ dir: String) { try? FileManager.default.removeItem(atPath: dir) }

// One at a time: TestCheckpoints changes CheckpointEvery, a global.
@Suite(.serialized) struct StoreTests {
    @Test func aNewDeviceSaysWhoItIs() throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        let s = try Open(dir, "laptop")
        let own = s.Own()
        #expect(own.Count() == 1 && own.Events[0].K == "device.name")
        let attrs = try FileManager.default.attributesOfItem(atPath: (s.LogsDir as NSString).appendingPathComponent(s.Device.ID + ".jsonl"))
        #expect((attrs[.posixPermissions] as? Int) == 0o600)
        // Opened again, it is the same device, and says nothing new.
        let again = try Open(dir, "other name")
        #expect(again.Device.ID == s.Device.ID && again.Own().Count() == 1)
    }

    @Test func anIPhoneIsCalledSo() throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        let s = try Open(dir)
        #expect(s.Device.ID.hasPrefix("iph-") && s.Device.ID.count == 8)
        #expect(s.Device.Name == "iPhone" && s.Device.Role == "device" && s.Device.Layout == Layout)
        #expect(s.Zone == TimeZone.current.identifier)
        #expect(s.Own().Events[0].P.Str("name") == "iPhone")
        let other = try Open(tempDir(), "laptop", "lap")
        defer { cleanUp(other.Dir) }
        #expect(other.Device.ID.hasPrefix("lap-"))
        // device.json, as Go's MarshalIndent writes it.
        let raw = try String(contentsOfFile: (s.SyncDir as NSString).appendingPathComponent("device.json"), encoding: .utf8)
        #expect(raw == "{\n  \"id\": \"\(s.Device.ID)\",\n  \"name\": \"iPhone\",\n  \"role\": \"device\",\n  \"layout\": 1,\n  \"created\": \"\(s.Device.Created)\"\n}\n")
    }

    @Test func aTornLastLineIsDropped() throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        let s = try Open(dir, "laptop")
        _ = try s.Commit("task.create", Obj("fields", Obj("title", "Buy milk")), Opts(By: "me"))
        let file = (s.LogsDir as NSString).appendingPathComponent(s.Device.ID + ".jsonl")
        let f = FileHandle(forWritingAtPath: file)!
        f.seekToEndOfFile()
        f.write(Data((#"{"v":1,"d":""# + s.Device.ID + #"","s":3,"t":"#).utf8)) // the power went
        f.closeFile()
        let again = try Open(dir, "laptop")
        #expect(again.Own().Count() == 2)
        _ = try again.Commit("task.create", Obj("fields", Obj("title", "Post letter")), Opts(By: "me"))
        let raw = try String(contentsOfFile: file, encoding: .utf8)
        let lines = raw.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n")
        #expect(lines.count == 3, "\(raw)")
    }

    @Test func eventsFromADayAheadWait() throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        let s = try Open(dir, "laptop")
        let now = GoNow()
        func line(_ device: String, _ seq: Int, _ at: GoTime) -> String {
            MarshalString(Obj("v", 1.0, "d", device, "s", Double(seq), "t", Double(at.UnixMilli()), "c", 0.0,
                              "at", ISO(at.UnixMilli()), "z", "UTC", "k", "device.name", "p", Obj("name", "Mac")))
        }
        let (taken, ahead) = try s.Take([line("mac-hub1", 1, now), line("mac-hub1", 2, now.Add(25 * Hour))], false)
        #expect(taken == 1 && ahead == "mac-hub1")
        // Its own events come back only to repair a restored backup.
        let (back, _) = try s.Take([line(s.Device.ID, 2, now)], false)
        #expect(back == 0, "took its own event back")
    }

    /// Checkpoints are written every CheckpointEvery events, read back when they
    /// fit the logs, and passed over when they don't.
    @Test func checkpoints() throws {
        let was = CheckpointEvery
        CheckpointEvery = 5
        defer { CheckpointEvery = was }
        let dir = tempDir()
        defer { cleanUp(dir) }
        let s = try Open(dir, "laptop")
        for i in 0..<11 {
            _ = try s.Commit("task.create", Obj("fields", Obj("title", "Task " + String(UnicodeScalar(UInt8(97 + i))))), Opts(By: "me"))
        }
        let want = Hash(s.State())
        let foldDir = (dir as NSString).appendingPathComponent("sync/fold")
        for name in ["5.json", "10.json"] {
            #expect(FileManager.default.fileExists(atPath: (foldDir as NSString).appendingPathComponent(name)), "no checkpoint \(name)")
        }

        // Read back: the same state, from the checkpoint. A checkpoint changed by
        // hand shows that it was the one used.
        let file = (foldDir as NSString).appendingPathComponent("10.json")
        let raw = try String(contentsOfFile: file, encoding: .utf8)
        try raw.replacingFirst(#""Task i""#, #""Task I""#).write(toFile: file, atomically: false, encoding: .utf8)
        var again = try Open(dir, "laptop")
        #expect(MarshalString(again.State()).contains(#""Task I""#), "the checkpoint wasn't used")
        try raw.write(toFile: file, atomically: false, encoding: .utf8)
        again = try Open(dir, "laptop")
        #expect(Hash(again.State()) == want, "not the same state from the checkpoint")

        // Logs that differ from the checkpoint's: it is passed over.
        let cp = try Decode(raw) as! Obj
        cp.Obj("hashes").Set(s.Device.ID, "0000")
        try? FileManager.default.removeItem(atPath: (foldDir as NSString).appendingPathComponent("5.json"))
        try MarshalString(cp).replacingFirst(#""Task i""#, #""Task I""#).write(toFile: file, atomically: false, encoding: .utf8)
        again = try Open(dir, "laptop")
        #expect(Hash(again.State()) == want, "a checkpoint that doesn't fit was used")
    }

    // MARK: Several processes (Swift only)

    /// The widget and the app each open the store; what one appends, the other
    /// takes in before it stamps its own change, so the log carries on and the
    /// stamps go up.
    @Test func twoWritersShareTheLog() throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        let app = try Open(dir)
        let widget = try Open(dir)
        #expect(app.Device.ID == widget.Device.ID)
        var heard: [(Set<String>, Bool)] = []
        app.OnChange = { heard.append(($0, $1)) }

        _ = try widget.Commit("task.create", Obj("fields", Obj("title", "From the widget")), Opts())
        _ = try app.Commit("task.create", Obj("fields", Obj("title", "From the app")), Opts())
        _ = try widget.Commit("task.create", Obj("fields", Obj("title", "From the widget again")), Opts())

        #expect(app.Own().Count() == 3 && widget.Own().Count() == 4)
        #expect(widget.Own().Events.map(\.S) == [1, 2, 3, 4])
        let stamps = widget.Own().Events.map { Stamp(T: $0.T, C: $0.C) }
        for i in 1..<stamps.count { #expect(stamps[i].After(stamps[i - 1])) }
        // The app's own change reported what it took in too.
        #expect(heard.count == 1 && heard[0].0.contains("todos") && heard[0].1)

        // A reader catches up.
        let changed = try app.Refresh()
        #expect(changed.contains("todos") && app.Own().Count() == 4)
        #expect(Hash(app.State()) == Hash(widget.State()))
        #expect(app.Own().Hash() == widget.Own().Hash())
        // Read from nothing, the same.
        let fresh = try Open(dir)
        #expect(Hash(fresh.State()) == Hash(app.State()))
        // Nothing new: nothing changed.
        #expect(try app.Refresh().isEmpty)
    }

    /// A log cut and written again by another process (a repair) is read again whole.
    @Test func aLogRewrittenElsewhereIsReadAgain() throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        let a = try Open(dir)
        _ = try a.Commit("task.create", Obj("fields", Obj("title", "One")), Opts())
        _ = try a.Commit("task.create", Obj("fields", Obj("title", "Two")), Opts())
        let b = try Open(dir)
        // a re-stamps its last event, as repair does for a clock that was ahead.
        try WithLock(a.Lock) {
            let own = a.Own()
            let m = CloneObj(own.Events[2].M)
            m.Set("t", Double(own.Events[2].T + 1))
            let ev = try EventFrom(m)
            try own.Cut(2)
            try own.Append([ev])
        }
        try b.Refresh()
        #expect(b.Own().Hash() == a.Own().Hash())
        _ = try b.Commit("task.create", Obj("fields", Obj("title", "Three")), Opts())
        #expect(b.Own().Count() == 4)
        #expect(try Open(dir).Own().Count() == 4)
    }

    /// Writers in parallel, as the app and its extensions are: every change is
    /// kept, in one unbroken log.
    @Test func writersInParallel() async throws {
        let dir = tempDir()
        defer { cleanUp(dir) }
        _ = try Open(dir)
        try await withThrowingTaskGroup(of: Void.self) { group in
            for w in 0..<4 {
                group.addTask {
                    let s = try Open(dir)
                    for i in 0..<10 {
                        _ = try s.Commit("task.create", Obj("fields", Obj("title", "\(w).\(i)")), Opts())
                    }
                }
            }
            try await group.waitForAll()
        }
        let s = try Open(dir)
        #expect(s.Own().Count() == 41)
        #expect(s.State().Obj("todos").Arr("todos").count == 40)
    }
}

extension String {
    func replacingFirst(_ of: String, _ with: String) -> String {
        guard let r = range(of: of) else { return self }
        return replacingCharacters(in: r, with: with)
    }
}
