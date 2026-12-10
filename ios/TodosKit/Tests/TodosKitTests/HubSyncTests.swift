// The sync client against a hub that is only a fake transport: hello's
// problems, a push broken off and finished by the next sync, the backoff and
// its schedule, setup and off. (The real hub is the integration tests' part.)

import CryptoKit
import Foundation
import Testing
import TodosFold
@testable import TodosKit

/// A hub in memory: it keeps what a device pushes, and answers hello, push,
/// pull and /sync/devices as src/sync-hub.js does, as far as these tests need.
final class FakeHub: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = [] // the device's log, as pushed
    private(set) var sent: [URLRequest] = []
    /// Set on hello's answer.
    var problem: [String: Any]?
    /// The hub's claim about the device's log, instead of the truth.
    var claim: (n: Int, hash: String)?
    /// Breaks off the next push after taking it in.
    var breakNextPush = false
    /// Nothing answers.
    var down = false
    var deviceToken = "tdv1_fresh"

    var pushed: [String] { lock.withLock { lines } }
    var requests: [URLRequest] { lock.withLock { sent } }

    static func chain(_ lines: [String]) -> String {
        var h = ""
        for line in lines {
            var s = SHA256()
            s.update(data: Data(h.utf8))
            s.update(data: Data(line.utf8))
            h = s.finalize().map { String(format: "%02x", $0) }.joined()
        }
        return h
    }

    var transport: HubSync.Transport {
        { [self] request in
            let (status, body): (Int, Any) = try lock.withLock {
                sent.append(request)
                if down { throw URLError(.cannotConnectToHost) }
                return try answer(request)
            }
            let data = try JSONSerialization.data(withJSONObject: body)
            return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
        }
    }

    private func answer(_ request: URLRequest) throws -> (Int, Any) {
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch (request.httpMethod!, request.url!.path) {
        case ("POST", "/api/v1/sync/devices"):
            guard request.value(forHTTPHeaderField: "Authorization") == "Bearer shared" else {
                return (401, ["error": ["code": "unauthorized", "message": "no"]])
            }
            return (201, ["token": deviceToken])
        case ("POST", "/api/v1/sync/hello"):
            let theirs = ((body["logs"] as? [String: Any])?[body["device"] as! String] as? [String: Any])?["n"] as? Int ?? 0
            var log: [String: Any] = ["n": lines.count, "hash": Self.chain(Array(lines.prefix(min(lines.count, theirs))))]
            if let claim { log = ["n": claim.n, "hash": claim.hash] }
            var answer: [String: Any] = ["hub": "mac-hub1", "name": "Mac", "layout": 1, "now": ISO8601DateFormatter().string(from: Date()),
                                         "first": lines.isEmpty, "logs": [body["device"] as! String: log]]
            answer["problem"] = problem ?? NSNull()
            return (200, answer)
        case ("POST", "/api/v1/sync/push"):
            let from = body["from"] as! Int
            guard from == lines.count + 1 else { return (409, ["error": ["code": "gap", "message": "gap", "n": lines.count]]) }
            lines += body["events"] as! [String]
            if breakNextPush {
                breakNextPush = false
                throw URLError(.networkConnectionLost)
            }
            return (200, ["n": lines.count])
        case ("GET", "/api/v1/sync/pull"):
            return (200, ["events": [String](), "more": false])
        default:
            return (404, ["error": ["code": "not_found", "message": "no"]])
        }
    }
}

/// A token the test sets, as the Keychain would hold it.
final class TokenBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: String?
    init(_ v: String?) { value = v }
    var token: String? {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

/// Records how long the client asks to sleep, and lets the first few go at once.
actor Sleeps {
    var asked: [Swift.Duration] = []
    let free: Int
    init(free: Int) { self.free = free }

    func ask(_ d: Swift.Duration) -> Bool {
        asked.append(d)
        return asked.count <= free
    }

    nonisolated var sleep: HubSync.Sleep {
        { d in
            if await self.ask(d) { return }
            try await Task.sleep(for: .seconds(3600)) // until stopped
        }
    }
}

@Suite("Sync client")
struct HubSyncTests {
    let dir = (NSTemporaryDirectory() as NSString).appendingPathComponent("hubsync-tests-" + UUID().uuidString)

    func client(_ hub: FakeHub, token: TokenBox = TokenBox("tdv1_mine"), words: SyncWords = .iPhone, sleep: HubSync.Sleep? = nil) throws -> (HubSync, Store) {
        let store = try Open(dir)
        // As setup leaves it, without the network.
        let file = (store.SyncDir as NSString).appendingPathComponent("hub.json")
        if !FileManager.default.fileExists(atPath: file) {
            try WriteFile(file, Data(#"{"address":"https://my-mac.tail1234.ts.net","sent":0}"#.utf8), 0o600)
        }
        return (HubSync(store: store, words: words, token: { token.token }, transport: hub.transport, sleep: sleep), store)
    }

    /// Whether a poke has slept and its sync is over.
    static func idle(_ s: HubSync, _ sleeps: Sleeps) async -> Bool {
        let slept = await !sleeps.asked.isEmpty
        let soon = await s.soon
        let running = await s.running
        return slept && soon == nil && running == nil
    }

    func cleanUp() { try? FileManager.default.removeItem(atPath: dir) }

    @Test("a problem at hello stops sync, in this iPhone's words")
    func helloProblems() async throws {
        defer { cleanUp() }
        let hub = FakeHub()
        let (sync, store) = try client(hub)
        hub.problem = ["code": "layout_hub_newer", "message": "the hub's own words"]
        var s = await sync.sync()
        #expect(s.state == .stopped)
        #expect(s.problem?.message == "the Mac has a newer Todos" && s.problem?.action == "update Todos on this iPhone")
        #expect(s.line == "⇅ stopped: the Mac has a newer Todos: update Todos on this iPhone")
        #expect(hub.pushed.isEmpty)

        hub.problem = ["code": "clock_ahead", "message": "x", "skewMs": 2 * 86_400_000 + 5000]
        s = await sync.sync()
        #expect(s.line == "⇅ stopped: this iPhone's clock is 2 days ahead: set it right, then Sync Now (or Settings → Sync → Repair)")

        // The Go's words, for the laptop.
        let laptop = HubSync(store: store, words: .laptop, token: { "tdv1_mine" }, transport: hub.transport)
        s = await laptop.sync()
        #expect(s.line == "⇅ stopped: this laptop's clock is 2 days ahead: set it right, then todos sync (or todos sync repair)")

        // A hub whose copy of this device's log differs where both have it.
        hub.problem = nil
        _ = try store.Commit("device.name", Obj("name", "iPhone"), Opts())
        hub.claim = (1, "not the hash")
        s = await sync.sync()
        #expect(s.problem?.code == "diverged" && s.problem?.log == store.Device.ID)
        #expect(s.line == "⇅ stopped: this iPhone's history and the Mac's differ (a copy or a restored backup): Settings → Sync → Repair")

        // Stopped, it stays stopped when the app starts again.
        let again = HubSync(store: store, token: { "tdv1_mine" }, transport: hub.transport)
        #expect(await again.status().state == .stopped)
        // A poke doesn't sync while stopped.
        let before = hub.requests.count
        await again.poke()
        #expect(await again.soon == nil && hub.requests.count == before)
    }

    @Test("a push broken off is finished by the next sync, and nothing is sent twice")
    func pushBrokenOff() async throws {
        defer { cleanUp() }
        let hub = FakeHub()
        let (sync, store) = try client(hub)
        _ = try store.Commit("device.name", Obj("name", "iPhone"), Opts())
        _ = try store.Commit("device.name", Obj("name", "My iPhone"), Opts())
        hub.breakNextPush = true
        var s = await sync.sync()
        // The hub took all three, but the answer was lost: as far as this iPhone knows, it's offline.
        #expect(s.state == .offline && hub.pushed.count == 3)
        #expect(s.line == "⇅ Mac unreachable · 3 to send")
        #expect(await sync.hub.failures == 1 && s.nextTry != nil)
        // The first sync backed the data folder up before pushing.
        let backups = try FileManager.default.contentsOfDirectory(atPath: (dir as NSString).appendingPathComponent("backups"))
        #expect(backups.count == 1 && backups[0].hasSuffix("-first-sync"))
        #expect(FileManager.default.fileExists(atPath: (dir as NSString).appendingPathComponent("backups/\(backups[0])/sync/device.json")))

        s = await sync.sync()
        #expect(s.state == .ok && s.toSend == 0 && s.pushed == 0)
        #expect(s.line == "⇅ synced just now")
        #expect(hub.pushed == store.Do { store.Own().Lines(0, 3) })
        #expect(await sync.hub.failures == 0)

        // And a change made later goes in the next push, from where the hub is.
        _ = try store.Commit("device.name", Obj("name", "iPhone"), Opts())
        s = await sync.sync()
        #expect(s.pushed == 1 && hub.pushed.count == 4 && s.toSend == 0)
        let pushes = hub.requests.filter { $0.url!.path == "/api/v1/sync/push" }
        #expect(pushes.count == 2)
        // The token only ever went in the Authorization header.
        for r in hub.requests {
            #expect(r.value(forHTTPHeaderField: "Authorization") == "Bearer tdv1_mine")
            #expect(!r.url!.absoluteString.contains("tdv1_mine"))
            #expect(r.value(forHTTPHeaderField: "X-Todos-Client") == "iPhone")
        }
    }

    @Test("while the Mac can't be reached it waits 30 s, then twice as long each time")
    func backoffSchedule() async throws {
        defer { cleanUp() }
        let hub = FakeHub()
        hub.down = true
        let sleeps = Sleeps(free: 4)
        let (sync, _) = try client(hub, sleep: sleeps.sleep)
        await sync.start()
        var waited = 0
        while await sleeps.asked.count < 5, waited < 500 {
            try await Task.sleep(for: .milliseconds(10))
            waited += 1
        }
        #expect(await sleeps.asked == [Swift.Duration.zero, .seconds(30), .seconds(60), .seconds(120), .seconds(240)])
        var s = await sync.status()
        #expect(s.state == .offline && s.line == "⇅ Mac unreachable · 1 to send")
        #expect(await sync.hub.failures == 4)

        // A change tries once, without resetting the backoff.
        await sync.stop()
        let fresh = Sleeps(free: 1)
        let (poked, _) = try client(hub, sleep: fresh.sleep)
        #expect(await poked.hub.failures == 4)
        await poked.poke()
        waited = 0
        while await !Self.idle(poked, fresh), waited < 500 {
            try await Task.sleep(for: .milliseconds(10))
            waited += 1
        }
        #expect(await fresh.asked == [Swift.Duration.seconds(1)])
        #expect(await poked.hub.failures == 4)

        // Back again: a success resets it.
        hub.down = false
        s = await poked.sync()
        #expect(s.state == .ok && s.nextTry == nil)
        #expect(await poked.hub.failures == 0)
        await poked.stop()
    }

    @Test("setup trades the shared token for a device token, which it answers and doesn't keep")
    func setup() async throws {
        defer { cleanUp() }
        let hub = FakeHub()
        let token = TokenBox(nil)
        let store = try Open(dir)
        let sync = HubSync(store: store, token: { token.token }, transport: hub.transport, sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        #expect(await sync.status().line == "⇅ sync off")

        await #expect(throws: SyncError.self) { try await sync.setup("http://192.168.1.4", token: "shared") }
        do {
            _ = try await sync.setup("my-mac.tail1234.ts.net", token: "wrong")
            Issue.record("a wrong token was taken")
        } catch let e as SyncError {
            #expect(e.code == "token_refused" && e.message == "The Mac didn't accept that token: copy it again from Todos → Remote Access.")
        }
        #expect(await sync.hub.address == "")

        let done = try await sync.setup("my-mac.tail1234.ts.net/", token: " shared\n")
        #expect(done.token == "tdv1_fresh" && done.status.state == .ok && hub.pushed.count == 1)
        #expect(await sync.hub.address == "https://my-mac.tail1234.ts.net")
        // The hello and the push went with the device token; the shared one only asked for it.
        let auth = hub.requests.map { $0.value(forHTTPHeaderField: "Authorization")! }
        #expect(auth.suffix(4) == ["Bearer shared", "Bearer tdv1_fresh", "Bearer tdv1_fresh", "Bearer tdv1_fresh"])
        // Nothing on disk holds it.
        for name in try FileManager.default.subpathsOfDirectory(atPath: dir) {
            let file = (dir as NSString).appendingPathComponent(name)
            if let text = try? String(contentsOfFile: file, encoding: .utf8) { #expect(!text.contains("tdv1_fresh"), "\(name)") }
        }
        // Until the app has saved it, the client keeps using it.
        #expect(await sync.isOn())
        token.token = "tdv1_fresh"
        #expect(await sync.currentToken() == "tdv1_fresh")
        #expect(await sync.tokenOverride == nil)

        // Off: no more syncing, and the line says so.
        let off = await sync.off()
        #expect(off.state == .off && off.line == "⇅ sync off")
        #expect(await sync.timer == nil)
    }

    @Test("repair dates events made under a clock that was ahead as of now, after a backup")
    func repairClockAhead() async throws {
        defer { cleanUp() }
        let hub = FakeHub()
        let (sync, store) = try client(hub)
        store.Now = { GoNow().Add(3 * 24 * Hour) }
        _ = try store.Commit("device.name", Obj("name", "iPhone"), Opts())
        _ = try store.Commit("device.name", Obj("name", "My iPhone"), Opts())
        store.Now = GoNow
        hub.problem = ["code": "clock_ahead", "message": "x", "skewMs": 3 * 86_400_000]
        let plan = try await sync.repair(yes: false)
        #expect(plan.plan == ["Date the 3 events not yet sent as of now, keeping their place in order."] && !plan.done)

        hub.problem = nil
        let done = try await sync.repair(yes: true)
        #expect(done.done && done.backup.hasSuffix("-repair") && done.token == nil)
        #expect(done.status?.state == .ok && hub.pushed.count == 3)
        let limit = GoNow().UnixMilli() + 1000
        let events = store.Do { store.Own().Events }
        #expect(events.allSatisfy { $0.T <= limit } && events.map(\.S) == [1, 2, 3])
        #expect(events[2].P.Str("name") == "My iPhone")
        #expect(try await sync.repair(yes: false).plan == ["Nothing to repair."])
    }

    @Test("repair after a push whose answer was lost dates again only what the Mac doesn't have")
    func repairAfterLostAnswer() async throws {
        defer { cleanUp() }
        let hub = FakeHub()
        let (sync, store) = try client(hub)
        hub.breakNextPush = true // it reaches the Mac; the answer doesn't come back
        _ = await sync.sync()
        let reached = hub.pushed.count
        #expect(reached > 0)
        store.Now = { GoNow().Add(2 * 24 * Hour) }
        _ = try store.Commit("device.name", Obj("name", "Dated ahead"), Opts())
        store.Now = GoNow
        hub.problem = ["code": "clock_ahead", "message": "x", "skewMs": 2 * 86_400_000]
        let plan = try await sync.repair(yes: false)
        #expect(plan.plan == ["Date the event not yet sent as of now, keeping its place in order."])
        hub.problem = nil
        let done = try await sync.repair(yes: true)
        #expect(done.done && done.status?.state == .ok)
        #expect(hub.pushed.count == reached + 1)
        // What the Mac had is untouched: the same lines on both sides.
        #expect(FakeHub.chain(Array(hub.pushed.prefix(reached))) == store.Do { store.Own().HashAt(reached) })
    }

    @Test func statusAsJSON() throws {
        var s = HubSync.Status(state: .offline, device: "iph-abcd", hub: "https://m", toSend: 2, line: "⇅ Mac unreachable · 2 to send")
        s.problem = HubSync.Problem(code: "x")
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(s)) as! [String: Any]
        #expect(json["lastSync"] is NSNull && json["state"] as? String == "offline" && json["pushed"] == nil)
        #expect(try JSONDecoder().decode(HubSync.Status.self, from: JSONEncoder().encode(s)) == s)
    }
}
