// LocalAPI: API v1 answered from this device's own fold, with sync never set
// up. First the Go server's own tests (cli/internal/server/server_test.go and
// habits_test.go), request by request; then HubClient driven through it, every
// call the app makes. The rules themselves are checked by the conformance
// suite (TodosFoldTests); these check the routes around them.

import Foundation
import Testing
import TodosFold
@testable import TodosKit

/// The moment the store says it is: tests move it.
final class TestClock: @unchecked Sendable {
    var now: GoTime
    init(_ now: GoTime) { self.now = now }
}

/// A device's API in a temporary folder.
final class LocalDevice: @unchecked Sendable {
    let dir: String
    let store: Store
    let api: LocalAPI
    let clock: TestClock
    private let lock = NSLock()
    private var heard: [Set<String>] = []

    init() throws {
        dir = (NSTemporaryDirectory() as NSString).appendingPathComponent("localapi-tests-" + UUID().uuidString)
        store = try Open(dir, "laptop")
        // 2:20 PM on the Pacific coast, a Wednesday.
        clock = TestClock(GoDate(2026, 12, 9, 22, 20, 0, 0, UTC))
        let clock = clock
        store.Now = { clock.now }
        api = LocalAPI(store: store, version: "test")
        api.onChange = { [weak self] touched in self?.lock.withLock { self?.heard.append(touched) } }
    }

    deinit { try? FileManager.default.removeItem(atPath: dir) }

    var changes: [Set<String>] { lock.withLock { heard } }

    /// Today where the store is.
    var today: String { clock.now.In(store.Loc).Format("2006-01-02") }

    var client: HubClient { HubClient(local: api, clientName: "a test") }
}

struct Answer {
    var status: Int
    var headers: [String: String]
    var raw: Data
    var body: Obj?

    var task: Obj? { body.Obj("task") }
    var code: String { body.Obj("error").Str("code") }
    var message: String { body.Obj("error").Str("message") }
    func header(_ name: String) -> String? { headers.first { $0.key.lowercased() == name.lowercased() }?.value }
}

func call(_ d: LocalDevice, _ method: String, _ path: String, _ body: String = "", _ headers: [String: String] = [:]) async -> Answer {
    var req = URLRequest(url: URL(string: "http://todos" + path)!)
    req.httpMethod = method
    if !body.isEmpty { req.httpBody = Data(body.utf8) }
    if body.hasPrefix("{") && !path.hasPrefix("/api/v1/capture") {
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
    let (data, response) = await d.api.handle(req)
    var out: [String: String] = [:]
    for (k, v) in response.allHeaderFields {
        if let k = k as? String, let v = v as? String { out[k] = v }
    }
    return Answer(status: response.statusCode, headers: out, raw: data, body: data.isEmpty ? nil : (try? Decode(data)) as? Obj)
}

@Suite("LocalAPI, as the Go server's tests")
struct LocalAPIServerTests {
    @Test func tasks() async throws {
        let d = try LocalDevice()

        var a = await call(d, "GET", "/health")
        #expect(a.status == 200 && a.body.Str("status") == "ok")
        let info = await call(d, "GET", "/api/v1/info")
        #expect(info.body.Str("role") == "device" && info.body.Get("layout") as? Double == 1)
        #expect(info.body.Str("device") == d.store.Device.ID)
        // Byte for byte, as Go's writeJSON writes it.
        let meta = await call(d, "GET", "/api/v1/meta")
        #expect(String(decoding: meta.raw, as: UTF8.self) == #"{"api":{"version":1,"revision":11},"app":{"name":"todosd","version":"test"}}"# + "\n")
        #expect(meta.header("Content-Type") == "application/json; charset=utf-8" && meta.header("Cache-Control") == "no-store")
        let none = await call(d, "GET", "/api/v1/nothing")
        #expect(String(decoding: none.raw, as: UTF8.self) == #"{"error":{"code":"not_found","message":"No such route: GET /api/v1/nothing"}}"# + "\n")

        // Made here, numbered provisionally: id -1, named ~1.
        a = await call(d, "POST", "/api/v1/tasks", #"{"title":"Buy milk","due":"tomorrow","subtasks":["semi","oat"]}"#, ["X-Todos-Client": "a test"])
        let tomorrow = d.clock.now.In(d.store.Loc).AddDate(0, 0, 1).Format("2006-01-02")
        #expect(a.status == 201 && a.task.Get("id") as? Double == -1 && a.task.Str("ref") == "~1" && a.task.Str("due") == tomorrow)
        #expect(a.header("ETag") == #""1""# && a.header("Location") == "/api/v1/tasks/~1")
        #expect((a.task.Arr("activity").first as? Obj).Str("via") == "a test")
        #expect(d.changes.last == ["todos"])

        // Either name leads to it.
        for ref in ["~1", "-1", "%7E1"] {
            let a = await call(d, "GET", "/api/v1/tasks/" + ref)
            #expect(a.status == 200 && a.task.Str("title") == "Buy milk", "\(ref)")
        }

        // A change says which revision it changes.
        #expect(await call(d, "PATCH", "/api/v1/tasks/~1", #"{"priority":"high"}"#).status == 428)
        a = await call(d, "PATCH", "/api/v1/tasks/~1", #"{"priority":"high"}"#, ["If-Match": #""7""#])
        #expect(a.status == 409 && a.code == "conflict" && a.body.Obj("error").Obj("current") != nil)
        a = await call(d, "PATCH", "/api/v1/tasks/~1", #"{"priority":"high"}"#, ["If-Match": #""1""#])
        #expect(a.status == 200 && a.task.Str("priority") == "high")
        a = await call(d, "PATCH", "/api/v1/tasks/~1", #"{"colour":"red","rev":2}"#)
        #expect(a.status == 400 && a.code == "unknown_field")

        // The same key makes a change once.
        for _ in 0..<2 {
            let a = await call(d, "POST", "/api/v1/tasks/~1/comments", #"{"text":"the blue one"}"#, ["Idempotency-Key": "key-00000001"])
            #expect(a.status == 201)
        }
        let act = await call(d, "GET", "/api/v1/tasks/~1/activity?kind=comment")
        #expect(act.body.Arr("activity").count == 1)
        #expect(await call(d, "POST", "/api/v1/tasks/~1/comments", #"{"text":"x"}"#, ["Idempotency-Key": "no"]).status == 400)

        // Capture, read as the app's quick capture reads it, as of when it was typed.
        let c = await call(d, "POST", "/api/v1/capture", #"{"text":"Call Bob fri 3pm !high","at":"2026-12-09T20:00:00Z"}"#, ["Content-Type": "application/json"])
        let three = ISO(GoDate(2026, 12, 11, 15, 0, 0, 0, d.store.Loc).UnixMilli())
        #expect(c.status == 201 && c.task.Str("due") == "2026-12-11" && c.task.Str("remindAt") == three && c.task.Str("ref") == "~2")
        #expect(c.body.Obj("parsed").Str("title") == "Call Bob")
        let p = await call(d, "POST", "/api/v1/capture/preview", "Paint the fence next week")
        #expect(p.status == 200 && p.body.Str("title") == "Paint the fence")

        // Done, with what that leaves.
        let done = await call(d, "POST", "/api/v1/tasks/~1/complete")
        #expect(done.status == 200 && done.task.Str("status") == "done" && done.body.Has("unblocked") && done.body.Has("next"))

        // Lists and views.
        let list = await call(d, "GET", "/api/v1/tasks?status=all&sort=id")
        #expect(list.body.Get("total") as? Double == 2)
        let first = list.body.Arr("tasks").first as? Obj
        #expect(!first.Has("activity") && first.Has("comments"))
        #expect(await call(d, "GET", "/api/v1/tasks?sort=nonsense").status == 400)
        for view in ["/api/v1/due", "/api/v1/today", "/api/v1/summary"] {
            let a = await call(d, "GET", view)
            #expect(a.status == 200 && a.body.Str("date") == d.today, "\(view)")
        }

        // Deleted, listed, and restored.
        #expect(await call(d, "DELETE", "/api/v1/tasks/~2", "", ["If-Match": "*"]).status == 204)
        let gone = await call(d, "GET", "/api/v1/tasks?deleted=true")
        #expect(gone.body.Get("total") as? Double == 1)
        a = await call(d, "POST", "/api/v1/tasks/~2/restore")
        #expect(a.status == 200 && a.task.Str("title") == "Call Bob")
        #expect(await call(d, "POST", "/api/v1/tasks/~2/restore").status == 404)

        // Settling copies the task doesn't have.
        #expect(await call(d, "POST", "/api/v1/tasks/~2/conflicts/1", #"{"keep":true}"#).status == 404)
        #expect(await call(d, "POST", "/api/v1/tasks/~2/conflicts", #"{"field":"due","keep":"current"}"#).status == 400)

        // Not here.
        a = await call(d, "POST", "/api/v1/tasks/~2/claude-session", "{}")
        #expect(a.status == 404 && a.code == "not_here")
        #expect(await call(d, "GET", "/api/v1/sync/hello").status == 404)
        #expect(await call(d, "GET", "/api/v1/events").status == 404)

        // Sync, never set up.
        let st = await call(d, "GET", "/api/v1/sync/status")
        #expect(st.body.Str("state") == "off" && st.body.Str("line") == "⇅ sync off" && st.body.Get("unnumbered") as? Double == 2)
        #expect(st.body.Keys() == ["state", "role", "device", "hub", "lastSync", "lastTry", "nextTry", "toSend", "conflicts",
                                   "deletedWhileEdited", "unnumbered", "clock", "problem", "line"])
        // With nothing to sync with, setup isn't available, and repair says it isn't set up.
        #expect(await call(d, "POST", "/api/v1/sync/setup", #"{"address":"http://192.168.1.4","token":"x"}"#).status == 404)
        a = await call(d, "POST", "/api/v1/sync/repair")
        #expect(a.status == 400 && a.code == "not_set_up")
        #expect(await call(d, "POST", "/api/v1/sync/off").body.Str("state") == "off")
    }

    @Test func keys() async throws {
        let d = try LocalDevice()
        var a = await call(d, "POST", "/api/v1/tasks", #"{"title":"Reply to Raguram","key":"  mail-1799, a  "}"#)
        #expect(a.status == 201 && a.task.Str("key") == "mail-1799, a")
        a = await call(d, "POST", "/api/v1/tasks", #"{"title":"No key"}"#)
        #expect(a.status == 201 && !a.task.Has("key"))
        // A key names one task.
        a = await call(d, "POST", "/api/v1/tasks", #"{"title":"Again","key":"mail-1799, a"}"#)
        #expect(a.status == 400 && a.message == #"#-1 "Reply to Raguram" already has the key "mail-1799, a". A key names one task."#)
        a = await call(d, "PATCH", "/api/v1/tasks/~2", #"{"key":"mail-1799, a"}"#, ["If-Match": "*"])
        #expect(a.status == 400)
        a = await call(d, "PATCH", "/api/v1/tasks/~2", #"{"key":"line\nbreak"}"#, ["If-Match": "*"])
        #expect(a.status == 400 && a.message == "A key must be one line of text, with no control characters.")

        // Found by its key, whole: commas and all, not a prefix.
        var list = await call(d, "GET", "/api/v1/tasks?key=mail-1799%2C%20a")
        #expect(list.body.Arr("tasks").map { ($0 as? Obj).Int("id") } == [-1])
        list = await call(d, "GET", "/api/v1/tasks?key=mail-1799")
        #expect(list.body.Arr("tasks").isEmpty)
        list = await call(d, "GET", "/api/v1/tasks?key=&sort=id")
        #expect(list.body.Get("total") as? Double == 2)

        // Cleared, it is null.
        a = await call(d, "PATCH", "/api/v1/tasks/~1", #"{"key":""}"#, ["If-Match": "*"])
        #expect(a.status == 200 && a.task.Has("key") && a.task.Get("key") == nil)
        #expect((a.task.Arr("activity").last as? Obj).Str("text") == "cleared the key")
    }

    @Test func claudeSessionsAreCredited() async throws {
        let d = try LocalDevice()
        let a = await call(d, "POST", "/api/v1/tasks", #"{"title":"Refactor"}"#, ["X-Todos-Claude-Session": "Claude Code · repo"])
        #expect(a.task.Str("createdBy") == "Claude Code · repo")
        let b = await call(d, "POST", "/api/v1/tasks", #"{"title":"Other"}"#, ["X-Todos-Claude-Session": "Someone else"])
        #expect(b.task.Str("createdBy") == "me")
        let c = await call(d, "POST", "/api/v1/tasks", #"{"title":"Not a word apart"}"#, ["X-Todos-Claude-Session": "Claudette"])
        #expect(c.task.Str("createdBy") == "me")
    }

    @Test func habits() async throws {
        let d = try LocalDevice()

        var a = await call(d, "POST", "/api/v1/habits", #"{"name":"Floss","schedule":{"kind":"daily","slots":[{"name":"Evening"}]}}"#)
        #expect(a.status == 201 && a.header("Location") == "/api/v1/habits/~1" && a.header("ETag") == #""1""#)
        #expect(a.body.Obj("habit").Get("id") as? Double == -1 && a.body.Obj("habit").Str("name") == "Floss")
        #expect(d.changes.last == ["habits"])
        #expect(await call(d, "POST", "/api/v1/habits", #"{"name":"No schedule"}"#).status == 400)
        a = await call(d, "POST", "/api/v1/habits", #"{"name":"x","colour":"red"}"#)
        #expect(a.status == 400 && a.code == "unknown_field")

        // A check-in is made (201); the same slot again changes nothing (200).
        a = await call(d, "POST", "/api/v1/habits/~1/checkins")
        #expect(a.status == 201 && a.body.Obj("checkin") != nil && a.body.Obj("habit").Has("streak"))
        #expect(await call(d, "POST", "/api/v1/habits/~1/checkins").status == 200)
        a = await call(d, "POST", "/api/v1/habits/~1/undo", #"{"day":"today"}"#)
        #expect(a.status == 200 && a.body.Obj("habit") != nil)
        a = await call(d, "POST", "/api/v1/habits/~1/skips", #"{"day":"today","reason":"travel"}"#)
        #expect(a.status == 201 && a.body.Obj("skip") != nil)

        // An edit names the revision it is based on.
        a = await call(d, "PATCH", "/api/v1/habits/~1", #"{"name":"Floss teeth"}"#)
        #expect(a.status == 428 && a.message.contains("habit's rev"))
        a = await call(d, "PATCH", "/api/v1/habits/~1", #"{"name":"Floss teeth","rev":7}"#)
        #expect(a.status == 409 && a.body.Obj("error").Has("current"))
        var rev = await call(d, "GET", "/api/v1/habits/~1").header("ETag") ?? ""
        a = await call(d, "PATCH", "/api/v1/habits/~1", #"{"name":"Floss teeth"}"#, ["If-Match": rev])
        #expect(a.status == 200 && a.body.Obj("habit").Str("name") == "Floss teeth")

        let list = await call(d, "GET", "/api/v1/habits")
        #expect(list.body.Arr("habits").count == 1 && list.body.Str("zone") == d.store.Zone)
        #expect(await call(d, "GET", "/api/v1/habits?archived=maybe").status == 400)
        a = await call(d, "GET", "/api/v1/habits/~1/history?from=2026-12-01")
        #expect(a.status == 200 && a.body.Has("days"))
        a = await call(d, "POST", "/api/v1/habits/zone", #"{"zone":"Europe/Paris"}"#)
        #expect(a.status == 200 && a.body.Str("zone") == "Europe/Paris")
        #expect(await call(d, "POST", "/api/v1/habits/zone", #"{"zone":"Mars/Base"}"#).status == 400)

        #expect(await call(d, "GET", "/api/v1/habits/9").status == 404)
        rev = await call(d, "GET", "/api/v1/habits/~1").header("ETag") ?? ""
        #expect(await call(d, "DELETE", "/api/v1/habits/~1?rev=" + rev.trimmingCharacters(in: CharacterSet(charactersIn: "\""))).status == 204)
        #expect(await call(d, "GET", "/api/v1/habits/~1").status == 404)
    }

    @Test func aspirations() async throws {
        let d = try LocalDevice()

        // A wish, said once, stays a wish, out of the list unless asked for.
        var a = await call(d, "POST", "/api/v1/aspirations", "I'd like to type faster")
        #expect(a.status == 201 && a.body.Get("created") as? Bool == true && a.header("Location") == "/api/v1/aspirations/~1")
        #expect(a.body.Obj("aspiration").Str("stage") == "wish")
        #expect(await call(d, "POST", "/api/v1/aspirations", #"{"text":"  "}"#).status == 400)
        #expect(await call(d, "POST", "/api/v1/aspirations", #"{"text":3}"#).status == 400)
        a = await call(d, "POST", "/api/v1/aspirations/preview", #"{"text":"type faster"}"#)
        #expect(a.status == 200 && a.body.Obj("match") != nil)
        #expect(await call(d, "GET", "/api/v1/aspirations").body.Get("wishes") as? Double == 1)

        // Made a pre-habit by hand, then logged.
        a = await call(d, "POST", "/api/v1/aspirations/~1/promote")
        #expect(a.status == 200 && a.body.Obj("aspiration").Str("stage") == "prehabit")
        a = await call(d, "POST", "/api/v1/aspirations/~1/attempts", #"{"outcome":"done"}"#, ["Idempotency-Key": "attempt-0001"])
        #expect(a.status == 201 && a.body.Obj("attempt") != nil)
        #expect(await call(d, "POST", "/api/v1/aspirations/~1/attempts", #"{"outcome":"done"}"#, ["Idempotency-Key": "attempt-0001"]).status == 200)
        #expect(await call(d, "POST", "/api/v1/aspirations/~1/attempts", #"{"outcome":"maybe"}"#).status == 400)

        // Graduating before the bar is met says what isn't met.
        a = await call(d, "POST", "/api/v1/aspirations/~1/graduate")
        #expect(a.status == 400 && a.code == "bar_not_met" && a.body.Obj("error").Has("check"))
        #expect(await call(d, "POST", "/api/v1/aspirations/~1/graduate", #"{"force":"yes"}"#).status == 400)
        #expect(await call(d, "POST", "/api/v1/aspirations/~1/drop", #"{"why":"busy","rev":7}"#).status == 409)
        a = await call(d, "POST", "/api/v1/aspirations/~1/graduate", #"{"force":true,"habit":{"name":"Typing"}}"#)
        #expect(a.status == 201 && a.body.Obj("habit") != nil && a.body.Obj("aspiration").Str("stage") == "habit")
        #expect(await call(d, "GET", "/api/v1/habits").body.Arr("habits").count == 1)

        let rev = await call(d, "GET", "/api/v1/aspirations/~1").header("ETag") ?? ""
        a = await call(d, "PATCH", "/api/v1/aspirations/~1", #"{"note":"for work"}"#, ["If-Match": rev])
        #expect(a.status == 200 && a.body.Obj("aspiration").Str("note") == "for work")
        #expect(await call(d, "DELETE", "/api/v1/aspirations/~1").status == 428)
        #expect(await call(d, "DELETE", "/api/v1/aspirations/~1", "", ["If-Match": "*"]).status == 204)
    }

    @Test func tuningAndFeedback() async throws {
        let d = try LocalDevice()

        var a = await call(d, "POST", "/api/v1/aspirations/tuning/settings", #"{"key":"round.length","value":21}"#, ["X-Todos-Claude-Session": "Claude Code · repo"])
        let change = a.body.Obj("change")
        #expect(a.status == 200 && change.Str("source") == "claude" && a.body.Has("tuning"))
        #expect(await call(d, "POST", "/api/v1/aspirations/tuning/settings", #"{"key":"round.length","value":20}"#).status == 400)
        a = await call(d, "POST", "/api/v1/aspirations/tuning/undo", #"{"change":"# + MarshalString(change.Get("id")) + "}")
        #expect(a.status == 200 && a.body.Obj("change") != nil)
        _ = await call(d, "POST", "/api/v1/aspirations/tuning/settings", #"{"key":"queue.max","value":3}"#)
        a = await call(d, "POST", "/api/v1/aspirations/tuning/reset", #"{"key":"queue.max"}"#)
        #expect(a.status == 200 && a.body.Arr("changes").count == 1)
        a = await call(d, "POST", "/api/v1/aspirations/tuning/reset")
        #expect(a.status == 200 && a.body.Arr("changes").isEmpty)
        #expect(await call(d, "POST", "/api/v1/aspirations/tuning/proposals", #"{"proposal":"x","decision":"maybe"}"#).status == 400)
        a = await call(d, "GET", "/api/v1/aspirations/tuning")
        #expect(a.status == 200 && a.body.Has("settings"))

        a = await call(d, "GET", "/api/v1/aspirations/feedback")
        #expect(a.status == 200 && a.body.Has("due"))
        a = await call(d, "POST", "/api/v1/aspirations/feedback/asks", #"{"ask":"merge","asking":false}"#)
        #expect(a.status == 200 && a.body.Arr("stopped").count == 1)
        a = await call(d, "POST", "/api/v1/aspirations/feedback", #"{"question":"promote:1:1","choice":"stop"}"#)
        #expect(a.status == 200 && a.body.Arr("stopped").count == 2)
        #expect(await call(d, "POST", "/api/v1/aspirations/feedback/asks", #"{"ask":"nothing","asking":true}"#).status == 400)
    }

    // What the Go's live stream says, onChange hears: habits and aspirations by name.
    @Test func habitEvents() async throws {
        let d = try LocalDevice()
        _ = await call(d, "POST", "/api/v1/habits", #"{"name":"Floss","schedule":{"kind":"daily","slots":[{"name":"Evening"}]}}"#)
        _ = await call(d, "POST", "/api/v1/aspirations", "I'd like to read more")
        #expect(d.changes == [["habits"], ["aspirations"]])
        // A read changes nothing, and nor does a change that turns out to be none.
        _ = await call(d, "GET", "/api/v1/habits")
        _ = await call(d, "POST", "/api/v1/habits/~1/checkins")
        _ = await call(d, "POST", "/api/v1/habits/~1/checkins")
        #expect(d.changes.count == 3)
    }
}

/// A LocalSync that records what it was asked.
actor StubSync: LocalSync {
    var waits: [Double] = []
    var status = HubSync.Status(state: .ok, device: "iph-test", hub: "https://mac.example", line: "⇅ not synced yet")

    func status() async -> HubSync.Status { status }
    func syncNow() async -> HubSync.Status {
        var s = status
        s.pushed = 3
        return s
    }
    func setup(address: String, token: String) async throws -> HubSync.Status {
        throw SyncError(code: "token_refused", message: "The Mac didn't accept that token.")
    }
    func repair(yes: Bool) async throws -> HubSync.RepairResult {
        HubSync.RepairResult(problem: nil, plan: ["Nothing to repair."])
    }
    func off() async -> HubSync.Status {
        var s = status
        s.state = .off
        return s
    }
    func waitForNumbers(seconds: Double) async { waits.append(seconds) }
}

@Suite("LocalAPI's sync routes")
struct LocalAPISyncTests {
    @Test func routesGoToLocalSync() async throws {
        let d = try LocalDevice()
        let sync = StubSync()
        d.api.sync = sync

        var a = await call(d, "GET", "/api/v1/sync/status")
        #expect(a.body.Str("state") == "ok" && a.body.Str("hub") == "https://mac.example" && !a.body.Has("pushed"))
        a = await call(d, "POST", "/api/v1/sync")
        #expect(a.body.Get("pushed") as? Double == 3)
        a = await call(d, "POST", "/api/v1/sync/setup", #"{"address":"mac.example","token":"x"}"#)
        #expect(a.status == 403 && a.code == "token_refused")
        a = await call(d, "POST", "/api/v1/sync/repair", #"{"yes":true}"#)
        #expect(String(decoding: a.raw, as: UTF8.self) == #"{"problem":null,"plan":["Nothing to repair."],"done":false}"# + "\n")
        #expect(await call(d, "POST", "/api/v1/sync/off").body.Str("state") == "off")

        // A new task waits for its number; an edit doesn't.
        _ = await call(d, "POST", "/api/v1/tasks", #"{"title":"Numbered soon"}"#)
        _ = await call(d, "PATCH", "/api/v1/tasks/~1", #"{"title":"Renamed"}"#, ["If-Match": "*"])
        #expect(await sync.waits == [LocalAPI.NumberWait])
    }
}

@Suite("HubClient on LocalAPI")
struct LocalAPIClientTests {
    @Test func meta() async throws {
        let d = try LocalDevice()
        let (meta, result) = try await d.client.checkCompatibility()
        #expect(result == .compatible && meta?.api.revision == LocalAPI.APIRevision)
        #expect(d.client.address.host == "device.local")
    }

    @Test func tasks() async throws {
        let d = try LocalDevice()
        let client = d.client

        // Made here: provisional, -1 and ~1.
        let made = try await client.create(like: TodoTask(id: 0, title: "Water the plants", priority: .high, repeats: .daily))
        #expect(made.id == -1 && made.ref == "~1" && made.isProvisional && made.repeats == .daily)
        #expect(made.activity?.first?.via == "a test")

        // Captured with a date, as of when it was typed.
        let typed = Date(timeIntervalSince1970: TimeInterval(GoDate(2026, 12, 9, 20, 0, 0, 0, UTC).UnixMilli()) / 1000)
        let captured = try await client.capture("Call Bob tomorrow !high", typedAt: typed)
        #expect(captured.task.id == -2 && captured.task.ref == "~2" && captured.parsed.title == "Call Bob")
        let tomorrow = d.clock.now.In(d.store.Loc).AddDate(0, 0, 1).Format("2006-01-02")
        #expect(captured.task.due?.description == tomorrow)
        #expect(try await client.preview("Paint the fence next week").title == "Paint the fence")

        // An edit with the revision it is based on; a stale one is a conflict.
        let edited = try await client.update(-1, rev: made.rev, TaskPatch(title: "Water the ferns"))
        #expect(edited.task.title == "Water the ferns" && edited.task.rev == made.rev + 1)
        await #expect(throws: HubError.self) { _ = try await client.update(-1, rev: made.rev, TaskPatch(title: "Stale")) }
        do {
            _ = try await client.update(-1, rev: made.rev, TaskPatch(title: "Stale"))
        } catch HubError.conflict(let current) {
            #expect(current.title == "Water the ferns")
        }

        // Subtasks and comments.
        var task = try await client.addSubtask(-1, title: "Ferns")
        let sub = try #require(task.subtasks.first)
        task = try await client.setSubtask(-1, subtask: sub.id, done: true)
        #expect(task.subtasks.first?.done == true)
        task = try await client.renameSubtask(-1, subtask: sub.id, title: "The ferns")
        #expect(task.subtasks.first?.title == "The ferns")
        task = try await client.removeSubtask(-1, subtask: sub.id)
        #expect(task.subtasks.isEmpty)
        task = try await client.addComment(-1, text: "the big one", key: UUID())
        #expect(task.activity?.contains { $0.text == "the big one" } == true)

        // A repeating task done: the next one comes with it.
        let done = try await client.complete(-1)
        #expect(done.task.status == .done)
        let next = try #require(done.next)
        #expect(next.id == -3 && next.ref == "~3" && next.title == "Water the ferns" && next.status == .todo)

        // Lists.
        let all = try await client.allTasks()
        #expect(all.tasks.count == 3 && all.version != nil)
        #expect(try await client.task(-2).title == "Call Bob")

        // Deleted, listed, restored.
        let current = try await client.task(-2)
        try await client.delete(-2, rev: current.rev)
        #expect(try await client.deletedTasks().map(\.id) == [-2])
        #expect(try await client.restore(-2).title == "Call Bob")
        await #expect(throws: HubError.self) { _ = try await client.task(-9) }
        await #expect(throws: HubError.self) { try await client.delete(-2, rev: 99) }
    }

    @Test func habits() async throws {
        let d = try LocalDevice()
        let client = d.client
        let today = try #require(Day(d.today))

        let habit = try await client.createHabit(HabitDraft(name: "Floss", schedule: .daily(slots: [HabitSlot(name: "Evening")])))
        #expect(habit.id == -1 && habit.name == "Floss")
        #expect(try await client.habit(-1).name == "Floss")
        #expect(try await client.habits().habits.count == 1)

        let key = UUID()
        let checked = try await client.checkIn(-1, key: key)
        let checkin = try #require(checked.checkin)
        let undone = try await client.undoCheckIns(-1, checkins: [checkin.id], keys: [key])
        #expect(undone.streak.current == 0)

        let skipped = try await client.skip(-1, day: today, reason: "travel")
        #expect(skipped.skip != nil)
        _ = try await client.undoSkip(-1, day: today)

        let history = try await client.habitHistory(-1, from: Day(year: 2026, month: 12, day: 1))
        #expect(history.from == Day(year: 2026, month: 12, day: 1))

        let renamed = try await client.updateHabit(-1, rev: try await client.habit(-1).rev, HabitDraft(name: "Floss teeth", schedule: .daily(slots: [HabitSlot(name: "Evening")])))
        #expect(renamed.name == "Floss teeth")
        await #expect(throws: HubError.self) {
            _ = try await client.updateHabit(-1, rev: 1, HabitDraft(name: "Stale", schedule: .daily(slots: [HabitSlot(name: "Evening")])))
        }
        #expect(try await client.setHabit(-1, paused: true).paused == true)
        try await client.reportZone("Europe/Paris")
        #expect(try await client.habits().zone == "Europe/Paris")
        try await client.deleteHabit(-1)
        #expect(try await client.habits().habits.isEmpty)
    }

    @Test func aspirations() async throws {
        let d = try LocalDevice()
        let client = d.client
        let now = d.clock.now

        // Said on three different days, a wish becomes a pre-habit.
        var said: HubClient.Expressed?
        for back in [2, 1, 0] {
            let at = Date(timeIntervalSince1970: TimeInterval(now.AddDate(0, 0, -back).UnixMilli()) / 1000)
            said = try await client.express("I'd like to type faster", at: at, zone: d.store.Zone)
        }
        let typing = try #require(said)
        #expect(typing.days == 3 && typing.promoted && typing.aspiration.stage == .prehabit && typing.aspiration.id == -1)
        #expect(try await client.previewWish("type faster").match?.id == -1)

        // Another, promoted by hand.
        let reading = try await client.express("I'd like to read more")
        #expect(reading.created && reading.aspiration.stage == .wish)
        let promoted = try await client.promote(reading.aspiration.id)
        // Provisional numbers follow the events that made them (docs/SYNC.md,
        // section 4): each wish said took one, so this one isn't -2.
        let other = reading.aspiration.id
        #expect(other < -1 && promoted.aspiration.id == other)

        // Attempts, logged and taken back.
        let logged = try await client.logAttempt(-1, HubClient.AttemptDraft(outcome: .done), key: UUID())
        let attempt = try #require(logged.attempt)
        _ = try await client.logAttempt(-1, HubClient.AttemptDraft(outcome: .missed))
        let undone = try await client.undoAttempts(-1, attempts: [attempt.id], keys: [])
        #expect(undone.undone == [attempt.id])

        // Edited, graduated, dropped.
        let edited = try await client.editAspiration(-1, rev: try await client.aspiration(-1).rev, note: "for work")
        #expect(edited.note == "for work")
        await #expect(throws: HubError.self) { _ = try await client.graduate(-1) }
        let graduated = try await client.graduate(-1, habit: HabitDraft(name: "Typing", schedule: .daily(slots: [HabitSlot(name: "Morning")])), force: true)
        #expect(graduated.aspiration.stage == .habit && graduated.habit?.name == "Typing")
        let dropped = try await client.drop(other, why: "busy")
        #expect(dropped.aspiration.stage == .dropped)
        #expect(try await client.aspirations(stage: "all").aspirations.count == 2)
        try await client.deleteAspiration(other, rev: try await client.aspiration(other).rev)
    }

    @Test func tuningAndFeedback() async throws {
        let d = try LocalDevice()
        let client = d.client
        let tuning = try await client.tuning()
        #expect(!tuning.settings.isEmpty)
        let set = try await client.setParam("round.length", to: .number(21))
        let change = try #require(set.history.first)
        _ = try await client.undoChange(change.id)
        _ = try await client.resetParam(nil)
        let questions = try await client.questions()
        #expect(questions.due.isEmpty)
        try await client.asking("merge", false)
        #expect(try await client.questions().stopped?.contains("merge") == true)
        await #expect(throws: HubError.self) { try await client.asking("nothing", true) }
        await #expect(throws: HubError.self) { _ = try await client.decide(proposal: "nope", accept: true) }
    }
}
