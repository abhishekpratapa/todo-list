// This iPhone's side of sync with the hub (docs/SYNC.md, sections 11 to 15):
// ported from cli/internal/hubsync/hubsync.go, itself the port of
// src/sync-client.js, in the same steps.
//
//  1. hello: how much of every log this device has, and the hash there. The
//     hub answers with its own counts, and a problem if anything is wrong.
//  2. push: what the hub lacks of this device's own log, in order.
//  3. pull: what this device lacks of every other log, the hub's own first.
//
// It is quiet when the hub can't be reached: it retries after 30 s, then twice
// as long each time, up to every 30 minutes.
//
// Where it differs from the Go, for the iPhone:
// - **The token is not in a file.** The app keeps it in the Keychain, and gives
//   the client a closure that reads it (`token`). `setup` and `repair` (when it
//   makes this install a device of its own) answer with the new device token for
//   the app to save; until the closure gives that token back, the client keeps
//   using it from memory, so a sync right after either works. `off` stops and
//   forgets any such token; the app clears the Keychain.
// - **Scheduling is an actor's tasks** instead of goroutine timers: a sync on
//   `start`, one a second after `poke` (several changes going together), every
//   5 minutes, and on demand (`sync`), with the backoff while the hub can't be
//   reached. How it sleeps can be replaced, for tests.
// - **The words are this iPhone's** (`SyncWords.iPhone`): "this iPhone",
//   "Settings → Sync → Repair" where the Go says "this laptop", "todos sync repair".
//   `SyncWords.laptop` is the Go's, word for word.
// - Before each sync it takes in what the widget, the share extension or
//   Shortcuts appended to the logs (Store.Refresh), so they are pushed too.
// - Names are Swift's (`sync()`, `status()`), in a `HubSync` namespace; JSON
//   is read and written with TodosFold's Obj, so numbers and lines are as the
//   Go and Node read them.

import Foundation
import TodosFold

/// What the client says, in this device's words.
public struct SyncWords: Sendable, Equatable {
    /// This device in a sentence: "this iPhone".
    public var here: String
    /// What to do when the Mac's Todos is newer.
    public var update: String
    /// Where repair is.
    public var repair: String
    /// How to sync again.
    public var syncAgain: String
    /// How to set sync up again.
    public var setUp: String
    /// Where to look for more.
    public var status: String
    /// X-Todos-Client, and hello's `app`.
    public var client: String
    public var app: String

    public init(here: String, update: String, repair: String, syncAgain: String, setUp: String, status: String, client: String, app: String) {
        self.here = here
        self.update = update
        self.repair = repair
        self.syncAgain = syncAgain
        self.setUp = setUp
        self.status = status
        self.client = client
        self.app = app
    }

    public static let iPhone = SyncWords(here: "this iPhone", update: "update Todos on this iPhone", repair: "Settings → Sync → Repair",
                                         syncAgain: "Sync Now", setUp: "pair with the Mac in Settings → Sync", status: "see Settings → Sync",
                                         client: "iPhone", app: "Todos (iPhone)")
    /// The Go service's words, exactly.
    public static let laptop = SyncWords(here: "this laptop", update: "update todosd on this laptop", repair: "todos sync repair",
                                         syncAgain: "todos sync", setUp: "todos sync setup <address>", status: "todos sync status",
                                         client: "todosd", app: "todosd (Go)")
}

/// Something that stopped a sync. Never holds a token.
public struct SyncError: Error, Sendable, Equatable, CustomStringConvertible {
    public var code: String
    public var message: String
    public var problem: HubSync.Problem?

    public init(code: String, message: String, problem: HubSync.Problem? = nil) {
        self.code = code
        self.message = message
        self.problem = problem
    }

    public var description: String { message }
}

func fail(_ code: String, _ message: String) -> SyncError { SyncError(code: code, message: message) }

/// Syncs one device's store with its hub.
public actor HubSync {
    /// Sends one request and returns the whole response. Replaced in tests.
    public typealias Transport = HubClient.Transport
    /// Waits, as Task.sleep does. Replaced in tests.
    public typealias Sleep = @Sendable (Swift.Duration) async throws -> Void
    /// Reads this device's token, from the Keychain on the iPhone. Nil or empty when there is none.
    public typealias TokenSource = @Sendable () -> String?

    static let dayMs: Int64 = 86_400_000
    static let firstWait = 30.0
    static let longestWait = 30.0 * 60
    /// How often it syncs while all is well.
    public static let every = Swift.Duration.seconds(5 * 60)
    static let timeout: TimeInterval = 15
    // Under the hub's 4 MB, with room for the JSON around the lines.
    static let pushEvents = 500
    static let pushBytes = 3_500_000

    /// How long to wait after the nth failure in a row: 30 s, then twice as long
    /// each time, up to 30 minutes.
    public static func backoff(_ failures: Int) -> Swift.Duration {
        let d = firstWait * pow(2, Double(max(0, failures - 1)))
        return .milliseconds(Int64(min(d, longestWait) * 1000))
    }

    public let store: Store
    public let words: SyncWords
    let tokenSource: TokenSource
    let transport: Transport
    /// Sent with every request (tests: what `tailscale serve` adds).
    let headers: [String: String]
    /// Lets plain HTTP reach this machine (tests).
    let allowLoopback: Bool
    let sleep: Sleep
    /// Called after each sync that reached the hub.
    let onSynced: (@Sendable () -> Void)?

    var hub = HubFile()
    var state = State.ok
    var running: Task<Status, Never>?
    var timer: Task<Void, Never>?
    var soon: Task<Void, Never>?
    var stopped = false
    /// A device token that setup or repair got, used until the token source gives it back.
    var tokenOverride: String?
    /// Set by off, until setup: the app is clearing the token.
    var forgotten = false

    /// The client for a store, reading sync/hub.json.
    public init(store: Store, words: SyncWords = .iPhone, token: @escaping TokenSource, transport: Transport? = nil,
                headers: [String: String] = [:], allowLoopback: Bool = false, sleep: Sleep? = nil, onSynced: (@Sendable () -> Void)? = nil) {
        self.store = store
        self.words = words
        tokenSource = token
        self.transport = transport ?? HubSync.urlSessionTransport()
        self.headers = headers
        self.allowLoopback = allowLoopback
        self.sleep = sleep ?? { try await Task.sleep(for: $0) }
        self.onSynced = onSynced
        let file = (store.SyncDir as NSString).appendingPathComponent("hub.json")
        if let raw = FileManager.default.contents(atPath: file), let o = (try? Decode(raw)) as? Obj {
            hub = HubFile(o)
        }
        if hub.problem != nil { state = .stopped }
    }

    /// An ephemeral session that keeps nothing, takes no proxy, and follows no redirect.
    public static func urlSessionTransport() -> Transport {
        let c = HubClient.configuration()
        c.connectionProxyDictionary = [:]
        c.timeoutIntervalForRequest = timeout
        c.timeoutIntervalForResource = timeout
        let session = URLSession(configuration: c, delegate: RefuseRedirects(), delegateQueue: nil)
        return { try await session.data(for: $0) }
    }

    var hubFile: String { (store.SyncDir as NSString).appendingPathComponent("hub.json") }

    func save() {
        try? WriteFile(hubFile, Data((MarshalString(hub.obj()) + "\n").utf8), 0o600)
    }

    /// The token to send: one setup or repair just got, until the source has it too.
    func currentToken() -> String {
        if forgotten { return "" }
        let stored = (tokenSource() ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let o = tokenOverride {
            if stored == o { tokenOverride = nil }
            return o
        }
        return stored
    }

    /// Whether sync is set up: an address and a token.
    public func isOn() -> Bool {
        hub.address != "" && currentToken() != ""
    }

    // MARK: Reaching the hub

    /// A Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48).
    static func inTailnet(_ ip: [UInt8]) -> Bool {
        if ip.count == 4 { return ip[0] == 100 && ip[1] >= 64 && ip[1] < 128 }
        return ip.count == 16 && Array(ip.prefix(6)) == [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0]
    }

    static func isLoopback(_ ip: [UInt8]) -> Bool {
        if ip.count == 4 { return ip[0] == 127 }
        return ip == [UInt8](repeating: 0, count: 15) + [1]
    }

    /// The bytes of an IP address (4 or 16), or nil for a name.
    static func parseIP(_ host: String) -> [UInt8]? {
        var h = host
        if h.hasPrefix("["), h.hasSuffix("]") { h = String(h.dropFirst().dropLast()) }
        var v4 = in_addr()
        if inet_pton(AF_INET, h, &v4) == 1 { return withUnsafeBytes(of: &v4) { Array($0) } }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, h, &v6) == 1 {
            let bytes = withUnsafeBytes(of: &v6) { Array($0) }
            // An IPv4 address written as IPv6 (::ffff:a.b.c.d) is that IPv4 address, as Go reads it.
            if bytes.prefix(12) == [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff] { return Array(bytes.suffix(4)) }
            return bytes
        }
        return nil
    }

    /// Allows HTTPS anywhere, and plain HTTP only to a Tailscale address.
    public nonisolated func checkAddress(_ address: String) throws -> URLComponents {
        try Self.checkAddress(address, allowLoopback: allowLoopback)
    }

    static func checkAddress(_ address: String, allowLoopback: Bool) throws -> URLComponents {
        guard let u = URLComponents(string: address), let host = u.host, host != "" else {
            throw fail("bad_address", "\(address) is not an address, such as https://studio.tail1234.ts.net.")
        }
        let scheme = u.scheme?.lowercased()
        if scheme == "https" { return u }
        if scheme == "http" {
            if let ip = parseIP(host), inTailnet(ip) || (allowLoopback && isLoopback(ip)) { return u }
            if allowLoopback, host == "localhost" { return u }
        }
        throw fail("bad_address", "The Mac is reached over HTTPS (tailscale serve), or over plain HTTP only at a Tailscale address.")
    }

    struct Answer {
        var status: Int
        var body: Obj?

        func refusal() -> SyncError {
            let e = body.Obj("error")
            var code = e.Str("code")
            var message = e.Str("message")
            if code == "" { code = "refused" }
            if message == "" { message = "The Mac answered \(status)." }
            return SyncError(code: code, message: message, problem: Problem(code: code, message: message, s: intOf(e.Get("s")).0))
        }
    }

    func call(_ method: String, _ path: String, _ body: Obj?, _ token: String) async throws -> Answer {
        let address = hub.address
        var token = token
        if token == "" { token = currentToken() }
        if address == "" {
            throw fail("not_set_up", "Sync isn't set up: \(words.setUp).")
        }
        if token == "" {
            throw fail("not_set_up", "There is no token for the Mac: \(words.setUp).")
        }
        var target = try checkAddress(address)
        var p = path
        var query: String?
        if let q = path.firstIndex(of: "?") {
            p = String(path[..<q])
            query = String(path[path.index(after: q)...])
        }
        var basePath = target.percentEncodedPath
        while basePath.hasSuffix("/") { basePath.removeLast() }
        target.percentEncodedPath = basePath + p
        target.percentEncodedQuery = query
        target.fragment = nil
        guard let url = target.url else { throw fail("bad_address", "\(address) is not an address, such as https://studio.tail1234.ts.net.") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.httpMethod = method
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        // The token goes in this header and nowhere else: not in the address, not in an error.
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue(words.client, forHTTPHeaderField: "X-Todos-Client")
        if let body {
            request.httpBody = Marshal(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport(request)
        } catch {
            throw fail("unreachable", "The Mac can't be reached.")
        }
        guard let res = response as? HTTPURLResponse else { throw fail("unreachable", "The Mac can't be reached.") }
        if data.count > 64 << 20 {
            throw fail("unreachable", "The Mac's answer was cut off.")
        }
        var a = Answer(status: res.statusCode, body: nil)
        if res.statusCode == 401 {
            throw SyncError(code: "token_refused", message: "The Mac no longer accepts this device's token.")
        }
        if res.statusCode >= 300, res.statusCode < 400 {
            throw fail("unreachable", "The Mac's address answered with a redirect (\(res.statusCode)), which isn't followed.")
        }
        if !data.isEmpty {
            // "null" is no body, as Go reads it into a map; anything but an object isn't Todos.
            let v: Any?
            do {
                v = try Decode(data)
            } catch {
                throw fail("unreachable", "Something at \(address) answered that isn't Todos (\(res.statusCode)).")
            }
            if v != nil, !(v is Obj) {
                throw fail("unreachable", "Something at \(address) answered that isn't Todos (\(res.statusCode)).")
            }
            a.body = v as? Obj
        }
        if a.body == nil, res.statusCode != 204 {
            throw fail("unreachable", "Something at \(address) answered that isn't Todos (\(res.statusCode)).")
        }
        return a
    }

    /// Puts a problem in this device's words, with what to do about it.
    func word(_ p: Problem) -> Problem {
        var p = p
        let theMac = "the Mac"
        let here = words.here
        switch p.code {
        case "layout_hub_newer":
            (p.message, p.action) = (theMac + " has a newer Todos", words.update)
        case "layout_device_newer":
            (p.message, p.action) = (here + "'s Todos is newer than " + theMac + "'s", "update Todos on the Mac")
        case "diverged", "restored", "device_taken":
            (p.message, p.action) = (here + "'s history and " + theMac + "'s differ (a copy or a restored backup)", words.repair)
        case "clock_ahead":
            let skew = p.skewMs ?? Self.dayMs
            var days = Int((Double(skew) / Double(Self.dayMs)).rounded())
            if days == 0 { days = 1 }
            let s = skew >= 2 * Self.dayMs ? "s" : ""
            (p.message, p.action) = ("\(here)'s clock is \(days) day\(s) ahead", "set it right, then \(words.syncAgain) (or \(words.repair))")
        case "clock_behind":
            (p.message, p.action) = (here + "'s clock is more than a day behind", "set it right, then \(words.syncAgain)")
        case "token_refused":
            (p.message, p.action) = (theMac + " no longer accepts " + here + "'s token", words.setUp)
        case "wrong_device":
            (p.message, p.action) = ("this token belongs to another device", words.setUp + " with a token of its own")
        default:
            if p.action == "" { p.action = words.status }
        }
        return p
    }

    // MARK: One sync

    struct LogCount {
        var n = 0
        var hash = ""
    }

    struct HelloAnswer {
        var hub = ""
        var name = ""
        var layout = 0
        var now = ""
        var first = false
        var logs: [String: LogCount] = [:]
        var problem: Problem?

        /// Read as Go's encoding/json reads it into its struct: a field of the wrong type is an error.
        init?(_ o: Obj?) {
            guard let o else { return }
            func str(_ k: String) -> String?? {
                switch o.Get(k) {
                case nil: return .some(nil)
                case let s as String: return .some(s)
                default: return nil
                }
            }
            guard let h = str("hub"), let name = str("name"), let now = str("now") else { return nil }
            self.hub = h ?? ""
            self.name = name ?? ""
            self.now = now ?? ""
            switch o.Get("layout") {
            case nil: break
            case let d as Double where d == d.rounded(): layout = Int(d)
            default: return nil
            }
            switch o.Get("first") {
            case nil: break
            case let b as Bool: first = b
            default: return nil
            }
            switch o.Get("logs") {
            case nil: break
            case let l as Obj:
                for id in l.Keys() {
                    let v = l.Get(id)
                    if v != nil, !(v is Obj) { return nil }
                    let c = v as? Obj
                    if c.Get("n") != nil, !(c.Get("n") is Double) { return nil }
                    if c.Get("hash") != nil, !(c.Get("hash") is String) { return nil }
                    logs[id] = LogCount(n: intOf(c.Get("n")).0, hash: c.Str("hash"))
                }
            default: return nil
            }
            switch o.Get("problem") {
            case nil: break
            case let p as Obj: problem = Problem(p)
            default: return nil
            }
        }
    }

    func counts() -> Obj {
        store.Do {
            let out = Obj()
            var ids = Array(store.Logs.keys)
            SliceStable(&ids, goLess) // as Go's encoding/json writes a map
            for id in ids {
                let l = store.Logs[id]!
                out.Set(id, Obj("n", Double(l.Count()), "hash", l.Hash()))
            }
            return out
        }
    }

    func hello() async throws -> HelloAnswer {
        let d = store.Do { store.Device }
        let a = try await call("POST", "/api/v1/sync/hello", Obj(
            "device", d.ID, "name", d.Name, "layout", Double(Layout), "app", words.app,
            "now", ISO(store.Now().UnixMilli()), "logs", counts()
        ), "")
        if a.status != 200 { throw a.refusal() }
        guard let h = HelloAnswer(a.body) else {
            throw fail("unreachable", "The Mac's answer to hello can't be read.")
        }
        if h.name != "" { hub.name = h.name }
        hub.id = h.hub
        if let t = try? GoParse(RFC3339Nano, h.now) {
            hub.skewMs = store.Now().UnixMilli() - t.UnixMilli() // ahead is positive
        }
        // How much of this device's log the hub has, even when it names a problem:
        // repair dates again only what the hub doesn't have, and a push whose answer
        // was lost may have reached it.
        if let own = h.logs[d.ID] { hub.sent = own.n }
        if let p = h.problem {
            throw SyncError(code: p.code, message: p.message, problem: p)
        }
        // Where this device has more of a log than the hub, it checks the hub's
        // hash at the hub's count against its own.
        let diverged: String = store.Do {
            var found = ""
            for id in h.logs.keys.sorted() {
                let theirs = h.logs[id]!
                guard let l = store.Logs[id], theirs.n != 0, l.Count() > theirs.n else { continue }
                if l.HashAt(theirs.n) != theirs.hash { found = id }
            }
            return found
        }
        if diverged != "" {
            throw SyncError(code: "diverged", message: "This device's copy of \(diverged) and the Mac's differ.",
                            problem: Problem(code: "diverged", log: diverged))
        }
        return h
    }

    /// Sends this device's log from `from` on, in batches. It answers how many
    /// the hub took, and what stopped it.
    func push(_ from: Int) async -> (Int, Error?) {
        var from = from
        var pushed = 0
        while true {
            let (lines, count): ([String], Int) = store.Do {
                let own = store.Own()
                let count = own.Count()
                var lines: [String] = []
                var bytes = 0
                for line in own.Lines(from - 1, min(count, from - 1 + Self.pushEvents)) {
                    if !lines.isEmpty, bytes + line.utf8.count > Self.pushBytes { break }
                    lines.append(line)
                    bytes += line.utf8.count + 8
                }
                return (lines, count)
            }
            if from > count { return (pushed, nil) }
            let a: Answer
            do {
                a = try await call("POST", "/api/v1/sync/push", Obj("device", store.Device.ID, "from", Double(from), "events", lines as [Any?]), "")
            } catch {
                return (pushed, error)
            }
            if a.status != 200 {
                let (n, ok) = intOf(a.body.Obj("error").Get("n"))
                if ok { hub.sent = n }
                return (pushed, a.refusal())
            }
            let (n, _) = intOf(a.body.Get("n"))
            hub.sent = n
            pushed += n - from + 1
            from = n + 1
        }
    }

    /// Takes in what this device lacks of every other log (with own, of its own:
    /// repair of a restored backup). It answers how many events it took.
    func pull(_ own: Bool) async -> (Int, Error?) {
        var taken = 0
        var rounds = 0
        while rounds < 10_000 {
            rounds += 1
            let have: [String] = store.Do {
                var have: [String] = []
                for id in store.Logs.keys.sorted() where own || id != store.Device.ID {
                    have.append("\(id):\(store.Logs[id]!.Count())")
                }
                return have
            }
            var path = "/api/v1/sync/pull?have=" + queryEscape(have.joined(separator: ","))
            if own { path += "&own=true" }
            let a: Answer
            do {
                a = try await call("GET", path, nil, "")
            } catch {
                return (taken, error)
            }
            if a.status != 200 { return (taken, a.refusal()) }
            let lines = stringList(a.body.Get("events"))
            let more = a.body.Bool("more")
            let got: Int
            let ahead: String
            do {
                (got, ahead) = try store.Take(lines, own)
            } catch {
                return (taken, SyncError(code: "error", message: errorText(error)))
            }
            taken += got
            if ahead != "" {
                return (taken, SyncError(code: "hub_clock_ahead", message: "Events from \(ahead) are dated more than a day ahead of this device's clock.",
                                         problem: Problem(code: "hub_clock_ahead", message: "the Mac's clock, or this device's, is more than a day out")))
            }
            if !more || (got == 0 && lines.isEmpty) { break }
        }
        hub.logs = store.Do { store.Logs.mapValues { $0.Count() } }
        return (taken, nil)
    }

    /// Syncs once, and answers the status. A sync already under way is waited
    /// for rather than started again. What went wrong is in the status. The sync
    /// itself runs to its end even if whoever asked stops waiting.
    @discardableResult
    public func sync() async -> Status {
        if let running {
            _ = await running.value
            return status()
        }
        let task = Task { await self.syncOnce() }
        running = task
        let s = await task.value
        running = nil
        return s
    }

    func syncOnce() async -> Status {
        state = .syncing
        hub.lastTry = ISO(store.Now().UnixMilli())
        let (pushed, pulled, err) = await exchange()
        if let err {
            let e = err as? SyncError ?? SyncError(code: "error", message: errorText(err))
            if e.code == "unreachable" {
                hub.failures += 1
                hub.nextTry = ISO(store.Now().Add(nanos(Self.backoff(hub.failures))).UnixMilli())
                state = .offline
            } else {
                var p = Problem(code: e.code, message: e.message)
                if let given = e.problem {
                    p = given
                    if p.message == "" { p.message = e.message }
                }
                hub.problem = word(p)
                state = .stopped
            }
        } else {
            hub.lastSync = ISO(store.Now().UnixMilli())
            hub.failures = 0
            hub.problem = nil
            hub.nextTry = ""
            state = .ok
        }
        save()
        if err == nil { onSynced?() }
        var s = status()
        s.pushed = pushed
        s.pulled = pulled
        return s
    }

    func exchange() async -> (Int, Int, Error?) {
        do {
            // What the widget, the share extension or Shortcuts appended, so it goes too.
            try store.Refresh()
            let h = try await hello()
            if h.first { try backUpFirst() }
            let own = h.logs[store.Device.ID]?.n ?? 0
            hub.sent = own
            let (pushed, err) = await push(own + 1)
            if let err { return (pushed, 0, err) }
            let (pulled, err2) = await pull(false)
            return (pushed, pulled, err2)
        } catch {
            return (0, 0, error)
        }
    }

    // MARK: Backups

    func backUpFirst() throws {
        if hub.backedUp != "" { return }
        let dir = try backup("first-sync")
        hub.backedUp = dir
        save()
    }

    /// Copies the data folder to backups/<time>-<label>/: everything but the
    /// backups themselves, checkpoints, locks and the token. It answers the folder.
    public func backup(_ label: String) throws -> String {
        let dataDir = store.Dir
        let stamp = store.Now().UTC().Format(RFC3339).replacingOccurrences(of: ":", with: "-")
        let backups = (dataDir as NSString).appendingPathComponent("backups")
        var dir = (backups as NSString).appendingPathComponent(stamp + "-" + label)
        var i = 2
        while FileManager.default.fileExists(atPath: dir) {
            dir = (backups as NSString).appendingPathComponent("\(stamp)-\(label)-\(i)")
            i += 1
        }
        let skip: Set<String> = ["backups", "sync/fold", "sync/lock", "sync/token"]
        let fm = FileManager.default
        try store.Do {
            try WithLock(store.Lock) {
                try fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                guard let walk = fm.enumerator(atPath: dataDir) else { return }
                while let rel = walk.nextObject() as? String {
                    let type = walk.fileAttributes?[.type] as? FileAttributeType
                    if skip.contains(rel) || rel.hasSuffix(".lock") || rel.hasSuffix(".tmp") || rel.hasSuffix(".sock") {
                        if type == .typeDirectory { walk.skipDescendants() }
                        continue
                    }
                    let to = (dir as NSString).appendingPathComponent(rel)
                    if type == .typeDirectory {
                        try fm.createDirectory(atPath: to, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                        continue
                    }
                    if type != .typeRegular { continue }
                    let data = try Data(contentsOf: URL(fileURLWithPath: (dataDir as NSString).appendingPathComponent(rel)))
                    guard fm.createFile(atPath: to, contents: data, attributes: [.posixPermissions: 0o600]) else {
                        throw fail("error", "\(to) can't be written.")
                    }
                }
            }
        }
        return dir
    }

    // MARK: When to sync

    /// Syncs now, then every five minutes, or by the backoff while the hub can't be reached.
    public func start() {
        stopped = false
        schedule(.zero)
    }

    func schedule(_ d: Swift.Duration) {
        timer?.cancel()
        timer = nil
        if stopped { return }
        timer = Task { [sleep] in
            do { try await sleep(d) } catch { return }
            if Task.isCancelled { return }
            await self.tick()
        }
    }

    func tick() async {
        if !isOn() {
            schedule(Self.every)
            return
        }
        let s = await sync()
        var next = Self.every
        if s.state == .offline { next = Self.backoff(hub.failures) }
        schedule(next)
    }

    /// Syncs within a second of a change, several changes going together. While
    /// the hub can't be reached it tries once, without resetting the backoff.
    public func poke() {
        if soon != nil || stopped || state == .stopped || hub.address == "" { return }
        soon = Task { [sleep] in
            do { try await sleep(.seconds(1)) } catch { return }
            await self.poked()
        }
    }

    func poked() async {
        soon = nil
        let failures = hub.failures
        let s = await sync()
        if s.state == .offline {
            hub.failures = failures
            save()
        } else {
            schedule(Self.every)
        }
    }

    /// Stops syncing by itself.
    public func stop() {
        stopped = true
        timer?.cancel()
        timer = nil
        soon?.cancel()
        soon = nil
    }

    // MARK: Status

    /// How syncing stands, with its line.
    public func status() -> Status {
        let (toSend, conflicts, deletedEdited, unnumbered, device): (Int, Int, Int, Int, String) = store.Do {
            let meta = store.State().Obj("meta")
            var conflicts = 0, deletedEdited = 0
            for k in meta.Obj("conflicts").Keys() where !meta.Obj("conflicts").Arr(k).isEmpty {
                conflicts += 1
            }
            for k in meta.Obj("deleted").Keys() where !meta.Obj("deleted").Obj(k).Arr("after").isEmpty {
                deletedEdited += 1
            }
            return (store.Own().Count(), conflicts, deletedEdited, meta.Obj("unnumbered").Len(), store.Device.ID)
        }
        let on = isOn()
        func opt(_ s: String) -> String? { s == "" ? nil : s }
        var s = Status(state: state, device: device, hub: opt(hub.address), lastSync: opt(hub.lastSync), lastTry: opt(hub.lastTry),
                       nextTry: opt(hub.nextTry), toSend: max(0, toSend - hub.sent), conflicts: conflicts,
                       deletedWhileEdited: deletedEdited, unnumbered: unnumbered, problem: hub.problem)
        if !on { s.state = .off }
        if let skew = hub.skewMs { s.clock.skewMs = skew }
        s.line = SyncLine.line(s, now: store.Now().date, here: words.here)
        return s
    }

    /// Whether the last try to reach the hub failed for want of it.
    public func isOffline() -> Bool { state == .offline }

    /// When it last tried to reach the hub.
    public func lastTry() -> Date? { (try? GoParse(RFC3339Nano, hub.lastTry))?.date }

    // MARK: Setting up, and stopping

    /// What setup gives: the device token, for the app to keep in the Keychain
    /// (the token source must give it from then on), and the first sync's status.
    public struct Setup: Sendable {
        public var token: String
        public var status: Status
    }

    /// Sets sync up with the hub at address, with a device token or the shared
    /// access token, which is traded for a device token and forgotten. The device
    /// token is answered, not kept: the app saves it in the Keychain.
    public func setup(_ address: String, token: String) async throws -> Setup {
        var address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        while address.hasSuffix("/") { address.removeLast() }
        if !address.contains("://") { address = "https://" + address }
        _ = try checkAddress(address)
        var token = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if token == "" { throw fail("invalid", "The token is empty.") }
        let previous = hub.address
        hub.address = address
        if !token.hasPrefix("tdv1_") {
            let a: Answer
            do {
                a = try await call("POST", "/api/v1/sync/devices", Obj("name", store.Device.Name), token)
            } catch let e as SyncError {
                hub.address = previous
                if e.code == "token_refused" {
                    throw fail("token_refused", "The Mac didn't accept that token: copy it again from Todos → Remote Access.")
                }
                throw e
            }
            if a.status != 201 {
                hub.address = previous
                throw a.refusal()
            }
            let made = a.body.Str("token")
            if made == "" { throw fail("refused", "The Mac didn't give a device token.") }
            token = made
        }
        tokenOverride = token
        forgotten = false
        if previous != address {
            hub.sent = 0
            hub.lastSync = ""
            hub.logs = nil
        }
        hub.problem = nil
        hub.failures = 0
        hub.nextTry = ""
        state = .ok
        stopped = false
        save()
        let s = await sync()
        schedule(Self.every)
        return Setup(token: token, status: s)
    }

    /// Stops syncing and forgets any token it was holding; the app removes the
    /// token from the Keychain. The list and its history stay.
    @discardableResult
    public func off() -> Status {
        stop()
        tokenOverride = nil
        forgotten = true
        hub.problem = nil
        hub.failures = 0
        hub.nextTry = ""
        state = .ok
        save()
        return status()
    }
}

/// Refuses every redirect: the answer is the redirect itself, which the client then refuses.
final class RefuseRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

/// Go's url.QueryEscape.
func queryEscape(_ s: String) -> String {
    var out = ""
    for b in s.utf8 {
        switch b {
        case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "0")...UInt8(ascii: "9"),
             UInt8(ascii: "-"), UInt8(ascii: "_"), UInt8(ascii: "."), UInt8(ascii: "~"):
            out.append(Character(UnicodeScalar(b)))
        case UInt8(ascii: " "):
            out.append("+")
        default:
            out += String(format: "%%%02X", b)
        }
    }
    return out
}

/// A JSON list of strings, as Go reads one into []string; anything else is none.
func stringList(_ v: Any?) -> [String] {
    guard let list = v as? [Any?] else { return [] }
    var out: [String] = []
    for x in list {
        guard let s = x as? String else { return [] }
        out.append(s)
    }
    return out
}

/// A Swift duration in Go's nanoseconds.
func nanos(_ d: Swift.Duration) -> TodosFold.Duration {
    d.components.seconds * 1_000_000_000 + d.components.attoseconds / 1_000_000_000
}

// MARK: The status, the problem, and hub.json

extension HubSync {
    public enum State: String, Codable, Sendable {
        case ok, syncing, offline, stopped, off
    }

    /// Why sync stopped, in this device's words, with what to do.
    public struct Problem: Codable, Sendable, Equatable {
        public var code: String
        public var message: String
        public var action: String
        public var log: String
        public var s: Int
        public var skewMs: Int64?

        public init(code: String, message: String = "", action: String = "", log: String = "", s: Int = 0, skewMs: Int64? = nil) {
            self.code = code
            self.message = message
            self.action = action
            self.log = log
            self.s = s
            self.skewMs = skewMs
        }

        init(_ o: Obj) {
            self.init(code: o.Str("code"), message: o.Str("message"), action: o.Str("action"), log: o.Str("log"),
                      s: intOf(o.Get("s")).0, skewMs: asNum(o.Get("skewMs")).map { Int64($0) })
        }

        func obj() -> Obj {
            let o = Obj("code", code)
            if message != "" { o.Set("message", message) }
            if action != "" { o.Set("action", action) }
            if log != "" { o.Set("log", log) }
            if s != 0 { o.Set("s", Double(s)) }
            if let skewMs { o.Set("skewMs", Double(skewMs)) }
            return o
        }

        enum CodingKeys: String, CodingKey { case code, message, action, log, s, skewMs }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            self.init(code: c.lenient(.code, ""), message: c.lenient(.message, ""), action: c.lenient(.action, ""), log: c.lenient(.log, ""),
                      s: c.lenient(.s, 0), skewMs: c.lenient(.skewMs, nil))
        }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(code, forKey: .code)
            if message != "" { try c.encode(message, forKey: .message) }
            if action != "" { try c.encode(action, forKey: .action) }
            if log != "" { try c.encode(log, forKey: .log) }
            if s != 0 { try c.encode(s, forKey: .s) }
            try c.encodeIfPresent(skewMs, forKey: .skewMs)
        }
    }

    public struct Clock: Codable, Sendable, Equatable {
        /// How far this device's clock is ahead of the hub's (negative: behind).
        public var skewMs: Int64 = 0

        public init(skewMs: Int64 = 0) { self.skewMs = skewMs }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            skewMs = c.lenient(.skewMs, 0)
        }
    }

    /// What GET /api/v1/sync/status answers on a device.
    public struct Status: Codable, Sendable, Equatable {
        public var state: State
        public var role = "device"
        public var device = ""
        public var hub: String?
        public var lastSync: String?
        public var lastTry: String?
        public var nextTry: String?
        public var toSend = 0
        public var conflicts = 0
        public var deletedWhileEdited = 0
        public var unnumbered = 0
        public var clock = Clock()
        public var problem: Problem?
        public var line = ""
        /// How many events the sync that answered this pushed and pulled.
        public var pushed = 0
        public var pulled = 0

        public init(state: State, role: String = "device", device: String = "", hub: String? = nil, lastSync: String? = nil, lastTry: String? = nil,
                    nextTry: String? = nil, toSend: Int = 0, conflicts: Int = 0, deletedWhileEdited: Int = 0, unnumbered: Int = 0,
                    clock: Clock = Clock(), problem: Problem? = nil, line: String = "") {
            self.state = state
            self.role = role
            self.device = device
            self.hub = hub
            self.lastSync = lastSync
            self.lastTry = lastTry
            self.nextTry = nextTry
            self.toSend = toSend
            self.conflicts = conflicts
            self.deletedWhileEdited = deletedWhileEdited
            self.unnumbered = unnumbered
            self.clock = clock
            self.problem = problem
            self.line = line
        }

        enum CodingKeys: String, CodingKey {
            case state, role, device, hub, lastSync, lastTry, nextTry, toSend, conflicts, deletedWhileEdited, unnumbered, clock, problem, line, pushed, pulled
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            self.init(state: try c.decode(State.self, forKey: .state), role: c.lenient(.role, ""), device: c.lenient(.device, ""),
                      hub: c.lenient(.hub, nil), lastSync: c.lenient(.lastSync, nil), lastTry: c.lenient(.lastTry, nil), nextTry: c.lenient(.nextTry, nil),
                      toSend: c.lenient(.toSend, 0), conflicts: c.lenient(.conflicts, 0), deletedWhileEdited: c.lenient(.deletedWhileEdited, 0),
                      unnumbered: c.lenient(.unnumbered, 0), clock: c.lenient(.clock, Clock()), problem: c.lenient(.problem, nil), line: c.lenient(.line, ""))
            pushed = c.lenient(.pushed, 0)
            pulled = c.lenient(.pulled, 0)
        }

        /// As the Go writes it: every field, null where there is none; pushed and pulled only when not 0.
        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(state, forKey: .state)
            try c.encode(role, forKey: .role)
            try c.encode(device, forKey: .device)
            try c.encode(hub, forKey: .hub)
            try c.encode(lastSync, forKey: .lastSync)
            try c.encode(lastTry, forKey: .lastTry)
            try c.encode(nextTry, forKey: .nextTry)
            try c.encode(toSend, forKey: .toSend)
            try c.encode(conflicts, forKey: .conflicts)
            try c.encode(deletedWhileEdited, forKey: .deletedWhileEdited)
            try c.encode(unnumbered, forKey: .unnumbered)
            try c.encode(clock, forKey: .clock)
            try c.encode(problem, forKey: .problem)
            try c.encode(line, forKey: .line)
            if pushed != 0 { try c.encode(pushed, forKey: .pushed) }
            if pulled != 0 { try c.encode(pulled, forKey: .pulled) }
        }
    }

    /// sync/hub.json: where the hub is and how syncing with it stands. The token is not in it.
    struct HubFile: Sendable {
        var address = ""
        var id = ""
        var name = ""
        var skewMs: Int64?
        var sent = 0
        var lastSync = ""
        var lastTry = ""
        var nextTry = ""
        var failures = 0
        var problem: Problem?
        var backedUp = ""
        var logs: [String: Int]?

        init() {}

        init(_ o: Obj) {
            address = o.Str("address")
            id = o.Str("id")
            name = o.Str("name")
            skewMs = asNum(o.Get("skewMs")).map { Int64($0) }
            sent = intOf(o.Get("sent")).0
            lastSync = o.Str("lastSync")
            lastTry = o.Str("lastTry")
            nextTry = o.Str("nextTry")
            failures = intOf(o.Get("failures")).0
            problem = o.Obj("problem").map { Problem($0) }
            backedUp = o.Str("backedUp")
            if let l = o.Obj("logs") {
                var logs: [String: Int] = [:]
                for k in l.Keys() { logs[k] = intOf(l.Get(k)).0 }
                self.logs = logs
            }
        }

        /// As Go writes its struct: empty fields left out, but sent always.
        func obj() -> Obj {
            let o = Obj()
            if address != "" { o.Set("address", address) }
            if id != "" { o.Set("id", id) }
            if name != "" { o.Set("name", name) }
            if let skewMs { o.Set("skewMs", Double(skewMs)) }
            o.Set("sent", Double(sent))
            if lastSync != "" { o.Set("lastSync", lastSync) }
            if lastTry != "" { o.Set("lastTry", lastTry) }
            if nextTry != "" { o.Set("nextTry", nextTry) }
            if failures != 0 { o.Set("failures", Double(failures)) }
            if let problem { o.Set("problem", problem.obj()) }
            if backedUp != "" { o.Set("backedUp", backedUp) }
            if let logs, !logs.isEmpty {
                let l = Obj()
                for k in logs.keys.sorted(by: goLess) { l.Set(k, Double(logs[k]!)) }
                o.Set("logs", l)
            }
            return o
        }
    }
}

extension KeyedDecodingContainer {
    /// A field as Go's encoding/json fills one in a status: missing, null or of the wrong type, it keeps its zero value.
    func lenient<T: Decodable>(_ key: Key, _ zero: T) -> T {
        ((try? decodeIfPresent(T.self, forKey: key)) ?? nil) ?? zero
    }
}
