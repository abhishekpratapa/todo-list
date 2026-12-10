// LocalAPI is API v1 answered in-process from this iPhone's own log and fold:
// the parts of API v1 the app uses, with no sign-in, answered so that they work
// with or without the Mac (docs/SYNC.md, section 17). Plus the sync routes a
// device has: its status, sync now, setup, repair and off. HubClient reaches it
// with `HubClient(local:)`, so the app talks to its own list exactly as it
// talks to the Mac's.
//
// Ported from cli/internal/server (the Go todosd's API): server.go here,
// habits.go in LocalAPI+Habits.swift, views.go in LocalAPI+Views.swift. Answers
// are the Go's byte for byte: the same status, the same JSON (fold's Marshal,
// with its newline), the same error shape { error: { code, message, … } }, ETag
// and Location.
//
// Where it differs from the Go:
// - **No /events.** The app hears of changes through `onChange`, called with the
//   parts a change touched ("todos", "habits", "aspirations") after each change
//   made here, where the Go's Changed broadcasts to its streams. /events answers
//   404 not_here.
// - **Sync is a protocol** (LocalSync, which the app answers with HubSync). With
//   none set, /sync/status and POST /sync and /sync/off answer the status of a
//   device whose sync is off (as the Go does when sync isn't set up), /sync/setup
//   answers 404 ("Sync isn't available here.", the Go's words with no client),
//   /sync/repair answers 400 not_set_up (what the Go's repair says when there is
//   no hub), and new things keep their provisional numbers at once. The Go's
//   timeouts on sync now (2 min), setup (2 min) and repair (5 min) are the
//   LocalSync's own affair.
// - **A habit or an aspiration may also be named -2 in a path**, as a task may
//   (the Go takes only 2 and ~2 there): HubClient names them by their Int ids,
//   and a provisional id is negative.
// - Reads of the store's device, clock and zone are made holding the store
//   (Store.Do), where the Go reads them bare: Swift's store can reload its
//   device when another process repaired the logs.
// - Headers are named as Go's net/http writes them (Content-Type, Cache-Control,
//   Etag, Location).

import Foundation
import TodosFold

public final class LocalAPI: @unchecked Sendable {
    /// APIRevision is the revision of API v1 this serves (src/api-v1.js, API_REVISION).
    public static let APIRevision = 11

    /// NumberWait is how long a new task waits for the hub to number it before
    /// the answer goes back with a provisional number, in seconds.
    nonisolated(unsafe) public static var NumberWait: Double = 1.5

    /// The device's history. Every read is made holding it (Store.Do) and every
    /// change through Store.Commit, which hold the store's lock: nothing else reads
    /// or changes it meanwhile.
    public let store: Store
    /// What /meta and /health say this app is.
    public let appName: String
    public let version: String

    private let mu = NSLock() // sync and onChange
    private var _sync: (any LocalSync)?
    private var _onChange: (@Sendable (Set<String>) -> Void)?

    /// What syncs this device with the Mac; nil when nothing does.
    public var sync: (any LocalSync)? {
        get { mu.withLock { _sync } }
        set { mu.withLock { _sync = newValue } }
    }

    /// Called after each change made through the API with the parts it touched
    /// ("todos", "habits", "aspirations"): what the Go's Changed broadcasts.
    public var onChange: (@Sendable (Set<String>) -> Void)? {
        get { mu.withLock { _onChange } }
        set { mu.withLock { _onChange = newValue } }
    }

    public init(store: Store, version: String = LocalAPI.bundleVersion, appName: String = "todosd",
                sync: (any LocalSync)? = nil, onChange: (@Sendable (Set<String>) -> Void)? = nil) {
        self.store = store
        self.version = version
        self.appName = appName
        _sync = sync
        _onChange = onChange
    }

    /// This app's version, from its bundle.
    public static var bundleVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
    }

    /// Answers one request, as the Go's Handler does.
    public func handle(_ request: URLRequest) async -> (Data, HTTPURLResponse) {
        let r = Req(request)
        let w = Writer()
        do {
            try await serve(w, r)
        } catch {
            writeError(w, error)
        }
        return w.response(request.url)
    }
}

// ---------- answers ----------

struct apiError: Error, @unchecked Sendable, CustomStringConvertible { // extra holds JSON values, never shared
    var status: Int
    var code: String
    var message: String
    var extra: [(String, Any?)] = []

    var description: String { message }
}

func refuse(_ status: Int, _ code: String, _ message: String) -> apiError {
    apiError(status: status, code: code, message: message)
}

/// Writer is what a route writes: the Go's http.ResponseWriter.
final class Writer {
    var status = 200
    var headers: [String: String] = [:]
    var body = Data()
    var wrote = false

    func header(_ name: String, _ value: String) {
        if !wrote { headers[name] = value }
    }

    func writeHeader(_ status: Int) {
        if wrote { return }
        self.status = status
        wrote = true
    }

    func writeJSON(_ status: Int, _ v: Any?) {
        header("Content-Type", "application/json; charset=utf-8")
        header("Cache-Control", "no-store")
        writeHeader(status)
        body.append(Marshal(v))
        body.append(0x0A)
    }

    func response(_ url: URL?) -> (Data, HTTPURLResponse) {
        let url = url ?? URL(string: "https://device.local/")!
        let http = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (body, http)
    }
}

func writeError(_ w: Writer, _ err: Error) {
    var a: apiError
    switch err {
    case let e as apiError:
        a = e
    case let conflict as ConflictError:
        var msg = conflict.Msg
        if msg == "" {
            msg = "This task was changed since you loaded it. Here is the current version."
        }
        a = apiError(status: 409, code: "conflict", message: msg, extra: [("current", conflict.Task)])
    case let notFound as NotFoundError:
        a = apiError(status: 404, code: "not_found", message: notFound.Msg)
    case let coded as CodedError:
        // Habits and aspirations give some refusals a code of their own, and
        // graduating before the bar is met says what isn't met.
        a = apiError(status: 400, code: coded.Code, message: coded.Msg)
        if coded.Code == "not_found" {
            a.status = 404
        }
        if coded.Check != nil {
            a.extra = [("check", coded.Check)]
        }
    case let todo as TodoError:
        a = apiError(status: 400, code: "invalid", message: todo.Msg)
    default:
        a = apiError(status: 500, code: "internal", message: errorText(err))
    }
    let e = Obj("code", a.code, "message", a.message)
    for (k, v) in a.extra {
        e.Set(k, v)
    }
    w.writeJSON(a.status, Obj("error", e))
}

// ---------- reading a request ----------

/// Req is what a route reads of a request: the Go's *http.Request.
struct Req {
    var method: String
    var path: String // decoded, as Go's URL.Path
    var query: Values
    var body: Data
    let request: URLRequest

    init(_ request: URLRequest) {
        self.request = request
        method = request.httpMethod ?? "GET"
        let parts = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        let raw = parts?.percentEncodedPath ?? "/"
        path = raw.removingPercentEncoding ?? raw
        query = Values(parts?.percentEncodedQuery ?? "")
        if let data = request.httpBody {
            body = data
        } else if let stream = request.httpBodyStream {
            body = Req.read(stream)
        } else {
            body = Data()
        }
    }

    static func read(_ stream: InputStream) -> Data {
        var out = Data()
        stream.open()
        defer { stream.close() }
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            out.append(buffer, count: n)
        }
        return out
    }

    /// The header's first value, or nil when it wasn't sent (Go's r.Header[name]).
    func header(_ name: String) -> String? {
        request.value(forHTTPHeaderField: name)
    }

    /// The header's value, or "" (Go's r.Header.Get).
    func get(_ name: String) -> String { header(name) ?? "" }
}

/// Values is a parsed query, as Go's url.Values.
struct Values {
    var m: [String: [String]] = [:]

    /// As url.ParseQuery: pairs split on &, + is a space, and a pair that can't be
    /// unescaped is left out.
    init(_ raw: String) {
        for pair in raw.split(separator: "&", omittingEmptySubsequences: true) {
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            func unescape(_ s: Substring) -> String? {
                s.replacingOccurrences(of: "+", with: " ").removingPercentEncoding
            }
            guard let k = unescape(kv[0]), let v = kv.count > 1 ? unescape(kv[1]) : "" else { continue }
            m[k, default: []].append(v)
        }
    }

    subscript(_ k: String) -> [String]? { m[k] }

    func Get(_ k: String) -> String { m[k]?.first ?? "" }
}

func readBody(_ r: Req, _ textOK: Bool) throws -> Obj {
    let raw = r.body
    if raw.count > 1_000_000 {
        throw refuse(413, "too_large", "The request body is too large.")
    }
    if textOK && !r.get("Content-Type").contains("json") {
        return Obj("text", String(decoding: raw, as: UTF8.self))
    }
    if TrimSpace(String(decoding: raw, as: UTF8.self)).isEmpty {
        throw refuse(400, "invalid", "Expected a JSON object.")
    }
    let v: Any?
    do {
        v = try Decode(raw)
    } catch {
        throw refuse(400, "invalid", "The body is not valid JSON.")
    }
    guard let o = v as? Obj else {
        throw refuse(400, "invalid", "Expected a JSON object.")
    }
    return o
}

func hasBody(_ r: Req) -> Bool { !r.body.isEmpty }

/// only refuses fields the route doesn't take.
func only(_ body: Obj?, _ allowed: [String]) throws {
    var unknown: [String] = []
    for k in body.Keys() where !allowed.contains(k) {
        unknown.append(k)
    }
    if !unknown.isEmpty {
        let s = unknown.count > 1 ? "s" : ""
        throw refuse(400, "unknown_field", "Unknown field\(s): \(unknown.joined(separator: ", ")). Allowed: \(allowed.joined(separator: ", ")).")
    }
}

func only(_ body: Obj?, _ allowed: String...) throws {
    try only(body, allowed)
}

// [0-9] and the ASCII classes below, not \d, \w and \s: Go's are ASCII only,
// NSRegularExpression's take any script.
let revRE = MustCompile(#"^(?:W/)?"?([0-9]+)"?$"#)

/// expectedRev is the revision a change is based on: If-Match, or rev in the
/// body or query. * overwrites regardless; leaving it out is refused.
func expectedRev(_ r: Req, _ fallback: Any?) throws -> Int? {
    var raw = ""
    if let h = r.header("If-Match") {
        raw = TrimSpace(h)
    } else if fallback != nil {
        raw = TrimSpace(Sprint(fallback))
        if let f = fallback as? Double {
            raw = FormatFloatF(f)
        }
    }
    if raw == "" {
        throw refuse(428, "precondition_required", #"Say which revision you are changing: send If-Match with the task's rev (or "rev" in the body). If-Match: * overwrites regardless."#)
    }
    if raw == "*" {
        return nil
    }
    guard let m = revRE.FindStringSubmatch(raw) else {
        throw refuse(400, "invalid", #"The revision must be the task's rev, for example If-Match: "3"."#)
    }
    return Atoi(m[1]).0
}

let keyRE = MustCompile(#"^[0-9A-Za-z_-]{8,64}$"#)

func idempotencyKey(_ r: Req) throws -> String {
    guard let h = r.header("Idempotency-Key") else {
        return ""
    }
    let key = TrimSpace(h)
    if !keyRE.MatchString(key) {
        throw refuse(400, "invalid", "Idempotency-Key must be 8 to 64 letters, digits, hyphens or underscores.")
    }
    return key
}

let labelBad = MustCompile(#"[^0-9A-Za-z_ .,()'’·-]"#)
let spaces = MustCompile(#"[\t\n\f\r ]+"#)

func cleanLabel(_ s: String) -> String {
    var s = TrimSpace(spaces.ReplaceAllString(labelBad.ReplaceAllString(s, ""), " "))
    let r = Array(s.unicodeScalars)
    if r.count > 40 {
        var u = String.UnicodeScalarView()
        u.append(contentsOf: r[..<40])
        s = String(u)
    }
    return s
}

/// claudeRE is Go's ^(Claude|Cowork)\b, with Go's ASCII word boundary.
func claudeRE(_ label: String) -> Bool {
    for name in ["Claude", "Cowork"] where label.hasPrefix(name) {
        let rest = label.unicodeScalars.dropFirst(name.unicodeScalars.count)
        guard let next = rest.first else { return true }
        let word = next.isASCII && (next.properties.isAlphabetic || ("0"..."9").contains(next) || next == "_")
        if !word { return true }
    }
    return false
}

/// author is who a change is by: "me", unless the request says it comes from a
/// Claude session.
func author(_ r: Req) -> String {
    guard let raw = r.header("X-Todos-Claude-Session") else {
        return "me"
    }
    var label = TrimSpace(spaces.ReplaceAllString(labelBad.ReplaceAllString(raw, ""), " "))
    let rs = Array(label.unicodeScalars)
    if rs.count > 60 {
        var u = String.UnicodeScalarView()
        u.append(contentsOf: rs[..<60])
        label = String(u)
    }
    if claudeRE(label) {
        return label
    }
    return "me"
}

/// opts is what every change records: who, through what, and its key.
func opts(_ r: Req) throws -> Opts {
    let key = try idempotencyKey(r)
    var via = cleanLabel(r.get("X-Todos-Client"))
    if via == "" {
        via = "command line"
    }
    return Opts(By: author(r), Via: via, Key: key)
}

// ---------- routing ----------

extension LocalAPI {
    func serve(_ w: Writer, _ r: Req) async throws {
        let path = r.path
        if path == "/health" {
            if r.method != "GET" {
                throw refuse(405, "method_not_allowed", "Use GET.")
            }
            w.writeJSON(200, health())
            return
        }
        if !path.hasPrefix("/api/v1/") {
            throw refuse(404, "not_found", "No such route: \(r.method) \(path)")
        }
        try await route(w, r, TrimPrefix(path, "/api/v1"))
    }

    func health() -> Obj {
        Obj("status", "ok", "appVersion", version, "apiVersion", Obj("version", 1.0, "revision", Double(Self.APIRevision)))
    }

    func route(_ w: Writer, _ r: Req, _ path: String) async throws {
        let parts = Split(path.trimmingCharacters(in: CharacterSet(charactersIn: "/")), "/")
        let m = r.method
        func `is`(_ method: String, _ n: Int) -> Bool { m == method && parts.count == n }
        switch parts[0] {
        case "health":
            if `is`("GET", 1) {
                w.writeJSON(200, Obj("status", "ok"))
                return
            }
        case "meta":
            if `is`("GET", 1) {
                w.writeJSON(200, Obj("api", Obj("version", 1.0, "revision", Double(Self.APIRevision)), "app", Obj("name", appName, "version", version)))
                return
            }
        case "info":
            if `is`("GET", 1) {
                let out = health()
                out.Set("layout", Double(Layout))
                out.Set("role", "device")
                out.Set("device", store.Do { store.Device.ID })
                out.Set("minClientVersions", Obj("cli", "0.1.0"))
                w.writeJSON(200, out)
                return
            }
        case "events":
            if `is`("GET", 1) {
                // The app hears of changes through onChange.
                throw refuse(404, "not_here", "Live updates aren't served here: this device's app hears of changes itself.")
            }
        case "tasks":
            return try await tasksRoute(w, r, parts)
        case "capture":
            if `is`("POST", 1) {
                return try await capture(w, r, false)
            }
            if `is`("POST", 2) && parts[1] == "preview" {
                return try await capture(w, r, true)
            }
        case "due":
            if `is`("GET", 1) {
                return due(w)
            }
        case "today":
            if `is`("GET", 1) {
                return today(w)
            }
        case "summary":
            if `is`("GET", 1) {
                return summary(w)
            }
        case "sync":
            return try await syncRoute(w, r, parts)
        case "habits":
            return try await habitsRoute(w, r, parts)
        case "aspirations":
            return try await aspirationsRoute(w, r, parts)
        default:
            break
        }
        throw refuse(404, "not_found", "No such route: \(m) /api/v1\(path)")
    }
}

// ---------- tasks ----------

let editable = ["title", "notes", "status", "priority", "due", "project", "tags", "assignee", "repeat", "remindAt",
                "dependsOn", "startDate", "estimate", "estimateMinutes", "waitingOn", "links", "key"]

/// taskNumber reads a task's number from a path: 23, ~4 or -4.
func taskNumber(_ raw: String) -> (Int, Bool) {
    let raw = TrimPrefix(raw, "%23")
    if raw.hasPrefix("~") || raw.hasPrefix("%7E") || raw.hasPrefix("%7e") {
        let (n, ok) = Atoi(TrimPrefix(TrimPrefix(TrimPrefix(raw, "~"), "%7E"), "%7e"))
        return (-n, ok && n > 0)
    }
    return Atoi(TrimPrefix(raw, "#"))
}

func nilIfEmpty(_ s: String) -> Any? {
    s == "" ? nil : s
}

extension LocalAPI {
    /// Call inside Store.Do.
    func clock() -> TodosFold.Clock { TodosFold.Clock(Now: store.Now(), Loc: store.Loc) }

    /// Call inside Store.Do.
    func todayDate() -> String { clock().Now.In(store.Loc).Format("2006-01-02") }

    /// resolve is the task a number names now: a provisional one this device gave
    /// leads to the hub's number once there is one. Call inside Store.Do.
    func resolve(_ n: Int) -> Int {
        if n >= 0 {
            return n
        }
        let aliases = store.State().Obj("meta").Obj("aliases")
        if let v = aliases.Get(store.Device.ID + ":task:" + String(n)) as? Double {
            return GoInt(v)
        }
        return n
    }

    func resolveLocked(_ n: Int) -> Int {
        store.Do { resolve(n) }
    }

    /// Call inside Store.Do.
    func findTask(_ raw: String) throws -> Obj {
        let (n0, ok) = taskNumber(raw)
        if ok {
            let n = resolve(n0)
            for t in tasksOf(store.State()) where t.Int("id") == n {
                return t
            }
        }
        throw NotFoundError(Msg: "No todo with id #\(TrimPrefix(raw, "#"))")
    }

    /// Call inside Store.Do.
    func describer() -> TodosKit.describer {
        TodosKit.describer(store.State(), store.Device.ID, todayDate())
    }

    /// sendTask answers with a task, described, with its revision as the ETag.
    /// extra holds what goes with it, in order; a list of tasks is sent brief.
    func sendTask(_ w: Writer, _ status: Int, _ n: Int, _ extra: [(String, Any?)] = []) throws {
        try store.Do {
            var task: Obj?
            for t in tasksOf(store.State()) where t.Int("id") == resolve(n) {
                task = t
            }
            guard let task else {
                throw NotFoundError(Msg: "No todo with id #\(Ref(n))")
            }
            let d = describer()
            let out = Obj("task", withConflicts(d.describe(task)))
            for (k, v0) in extra {
                var v = v0
                if let t = v as? Obj, t.Has("id"), k == "next" {
                    v = d.describe(t)
                }
                if let list = v as? [Obj] {
                    v = briefs(d, list)
                }
                out.Set(k, v)
            }
            w.header("Etag", "\"\(task.Int("rev"))\"")
            if status == 201 {
                w.header("Location", "/api/v1/tasks/" + Ref(task.Int("id")))
            }
            w.writeJSON(status, out)
        }
    }

    /// withConflicts adds a task's conflict copies, when it has any (revision 10),
    /// as the Mac does. Call inside Store.Do.
    func withConflicts(_ t: Obj) -> Obj {
        let copies = store.State().Obj("meta").Obj("conflicts").Arr(String(t.Int("id")))
        if !copies.isEmpty {
            t.Set("conflicts", Clone(copies))
        }
        return t
    }

    /// The versions of the parts of the list, to tell what a change touched.
    func versions() -> [String: Double] {
        store.Do {
            var out: [String: Double] = [:]
            for name in Domains {
                out[name] = store.State().Obj(name).Get("version") as? Double ?? 0
            }
            return out
        }
    }

    /// commit makes a change, and returns what it returned. When it made a task
    /// and the hub can be reached, it waits a moment for the hub to number it.
    /// onChange hears of it first, as the Go's streams do.
    func commit(_ kind: String, _ p: Obj?, _ o: Opts) async throws -> Any? {
        let before = versions()
        let value: Any?
        let ev: Event?
        do {
            (value, ev) = try store.Commit(kind, p, o)
        } catch let refused as ErrRefused {
            throw refused.Err
        }
        guard let ev else {
            return value
        }
        if let onChange {
            let after = versions()
            let touched = Set(Domains.filter { before[$0] != after[$0] })
            if !touched.isEmpty {
                onChange(touched)
            }
        }
        if ev.P.Has("prov"), let sync {
            await sync.waitForNumbers(seconds: Self.NumberWait)
        }
        return value
    }

    func tasksRoute(_ w: Writer, _ r: Req, _ parts: [String]) async throws {
        let m = r.method
        if parts.count == 1 {
            switch m {
            case "GET":
                return try list(w, r)
            case "POST":
                return try await create(w, r)
            default:
                throw refuse(405, "method_not_allowed", "Use GET or POST.")
            }
        }
        let id = parts[1]
        let n = parts.count
        if n == 2 && m == "GET" {
            let num = try store.Do { try findTask(id).Int("id") }
            return try sendTask(w, 200, num)
        }
        if n == 2 && m == "PATCH" {
            let body = try readBody(r, false)
            try only(body, editable + ["rev"])
            let rev = body.Get("rev")
            body.Delete("rev")
            let ifRev = try expectedRev(r, rev)
            return try await update(w, r, id, body, ifRev, 200)
        }
        if n == 2 && m == "DELETE" {
            let ifRev = try expectedRev(r, nilIfEmpty(r.query.Get("rev")))
            var o = try opts(r)
            o.IfRev = ifRev
            o.Key = ""
            let (num, ok) = taskNumber(id)
            if !ok {
                throw NotFoundError(Msg: "No todo with id #" + id)
            }
            _ = try await commit("task.delete", Obj("task", Double(num)), o)
            w.writeHeader(204)
            return
        }
        if n == 3 && parts[2] == "complete" && m == "POST" {
            var body = Obj()
            if hasBody(r) {
                let b = try readBody(r, false)
                try only(b, "comment")
                body = b
            }
            let patch = Obj("status", "done")
            if body.Has("comment") {
                patch.Set("comment", body.Get("comment"))
            }
            return try await update(w, r, id, patch, nil, 200)
        }
        if n == 3 && parts[2] == "dependencies" && m == "POST" {
            let body = try readBody(r, false)
            try only(body, "id", "ids")
            var ids: [Any?] = []
            if body.Get("id") != nil {
                ids.append(body.Get("id"))
            }
            for x in body.Arr("ids") where x != nil {
                ids.append(x)
            }
            if ids.isEmpty {
                throw refuse(400, "invalid", #"Send "id", or "ids" as a list: the tasks this one depends on."#)
            }
            return try await update(w, r, id, Obj("add_depends_on", ids), nil, 201)
        }
        if n == 4 && parts[2] == "dependencies" && m == "DELETE" {
            let (dep, _) = taskNumber(parts[3])
            try store.Do {
                let t = try findTask(id)
                var found = false
                for d in t.Arr("dependsOn") where GoInt((d as? Double) ?? 0) == resolve(dep) {
                    found = true
                }
                if !found {
                    throw NotFoundError(Msg: "Task #\(Ref(t.Int("id"))) doesn't depend on #\(parts[3])")
                }
            }
            return try await update(w, r, id, Obj("remove_depends_on", [Double(resolveLocked(dep))]), nil, 200)
        }
        if n == 3 && parts[2] == "subtasks" && m == "POST" {
            let body = try readBody(r, false)
            try only(body, "title", "titles")
            var titles: [Any?] = []
            for x in [body.Get("title")] + body.Arr("titles") {
                if let t = x as? String, TrimSpace(t) != "" {
                    titles.append(t)
                }
            }
            if titles.isEmpty {
                throw refuse(400, "invalid", #"Send "title", or "titles" as a list."#)
            }
            return try await update(w, r, id, Obj("add_subtasks", titles), nil, 201)
        }
        if n == 4 && parts[2] == "subtasks" && (m == "PATCH" || m == "DELETE") {
            let (sub, ok) = Atoi(parts[3])
            if ok {
                try store.Do {
                    let t = try findTask(id)
                    for x in t.Arr("subtasks") where (x as? Obj).Int("id") == sub {
                        return
                    }
                    throw NotFoundError(Msg: "Task #\(Ref(t.Int("id"))) has no subtask \(parts[3])")
                }
            } else {
                throw NotFoundError(Msg: "No subtask " + parts[3])
            }
            if m == "DELETE" {
                return try await update(w, r, id, Obj("remove_subtasks", [Double(sub)]), nil, 200)
            }
            let body = try readBody(r, false)
            try only(body, "title", "done")
            let patch = Obj()
            if body.Has("title") {
                patch.Set("rename_subtask", Obj("id", Double(sub), "title", body.Get("title")))
            }
            switch body.Get("done") {
            case let done as Bool where done:
                patch.Set("check_subtasks", [Double(sub)])
            case let done as Bool where !done:
                patch.Set("uncheck_subtasks", [Double(sub)])
            default:
                if body.Has("done") {
                    throw refuse(400, "invalid", #""done" must be true or false."#)
                }
            }
            return try await update(w, r, id, patch, nil, 200)
        }
        if n == 3 && parts[2] == "comments" && m == "POST" {
            let body = try readBody(r, false)
            try only(body, "text")
            let text = body.Get("text") as? String ?? ""
            if TrimSpace(text) == "" {
                throw refuse(400, "invalid", #"A comment needs "text"."#)
            }
            return try await update(w, r, id, Obj("comment", text), nil, 201)
        }
        if n == 3 && parts[2] == "activity" && m == "GET" {
            let kind = r.query.Get("kind")
            if kind != "" && kind != "comment" && kind != "event" {
                throw refuse(400, "invalid", "kind must be comment or event.")
            }
            return try store.Do {
                let t = try findTask(id)
                var list: [Any?] = []
                for a in t.Arr("activity") where kind == "" || (a as? Obj).Str("kind") == kind {
                    list.append(a)
                }
                w.writeJSON(200, Obj("activity", list))
            }
        }
        if n == 3 && parts[2] == "restore" && m == "POST" {
            let o = try opts(r)
            let (num, ok) = taskNumber(id)
            if !ok {
                throw NotFoundError(Msg: "No deleted todo #" + id)
            }
            let v = try await commit("task.restore", Obj("task", Double(num)), o)
            return try sendTask(w, 200, (v as? Obj).Int("id"))
        }
        if n >= 3 && parts[2] == "conflicts" && m == "POST" {
            return try await settle(w, r, id, Array(parts[3...]))
        }
        if n == 3 && parts[2] == "claude-session" {
            throw refuse(404, "not_here", "Start a Claude session from the Mac: this device's todosd doesn't start them.")
        }
        throw refuse(404, "not_found", "No such route: \(m) \(r.path)")
    }

    /// update makes a task.set from a patch, as updateTodo in src/store.js does,
    /// and answers with the task.
    func update(_ w: Writer, _ r: Req, _ id: String, _ patch: Obj, _ ifRev: Int?, _ status: Int) async throws {
        var o = try opts(r)
        o.IfRev = ifRev
        let fields = try CleanFields(patch, store.Do { clock() })
        let (n, ok) = taskNumber(id)
        if !ok {
            throw NotFoundError(Msg: "No todo with id #" + id)
        }
        let p = Obj("task", Double(n), "fields", fields)
        let c = TrimSpace(str(patch.Get("comment")))
        if c != "" {
            p.Set("comment", c)
        }
        let subs = try CleanSubtaskOps(patch)
        if subs.Len() > 0 {
            p.Set("subs", subs)
        }
        let ops = Obj()
        if patch.Has("add_depends_on") {
            ops.Set("add", try CleanIDs(patch.Get("add_depends_on"), "add_depends_on"))
        }
        if patch.Has("remove_depends_on") {
            ops.Set("remove", try CleanIDs(patch.Get("remove_depends_on"), "remove_depends_on"))
        }
        if ops.Len() > 0 {
            p.Set("ops", ops)
        }
        let v = try await commit("task.set", p, o)
        guard let res = v as? SetResult else {
            throw GoError("task.set returned no task")
        }
        var extra: [(String, Any?)] = []
        if patch.Get("status") as? String == "done" || patch.Has("status") {
            extra.append(("next", res.Next))
            extra.append(("unblocked", res.Unblocked))
        }
        try sendTask(w, status, res.Todo.Int("id"), extra)
    }

    func create(_ w: Writer, _ r: Req) async throws {
        let body = try readBody(r, false)
        try only(body, editable + ["subtasks"])
        if !body.Has("title") {
            throw refuse(400, "invalid", "A task needs a title.")
        }
        let o = try opts(r)
        let fields = try CleanFields(body, store.Do { clock() })
        let p = Obj("fields", fields)
        if body.Has("subtasks") {
            let subs = try CleanSubtaskTitles(body.Get("subtasks"))
            if !subs.isEmpty {
                p.Set("subtasks", subs)
            }
        }
        let v = try await commit("task.create", p, o)
        try sendTask(w, 201, (v as? Obj).Int("id"))
    }

    func capture(_ w: Writer, _ r: Req, _ preview: Bool) async throws {
        let body = try readBody(r, true)
        try only(body, "text", "at")
        var clock = store.Do { self.clock() }
        var pin: Int64?
        if let at = body.Get("at") {
            guard let t = try? GoParse(RFC3339Nano, str(at)) else {
                throw refuse(400, "invalid", #""at" must be a timestamp, for example 2026-10-12T18:30:00Z."#)
            }
            if t.After(clock.Now.Add(5 * Minute)) {
                throw refuse(400, "invalid", #""at" is when the line was typed, so it cannot be in the future."#)
            }
            clock.Now = t
            pin = t.UnixMilli()
        }
        let text = body.Get("text") as? String ?? ""
        if !preview && TrimSpace(text) == "" {
            throw refuse(400, "invalid", #"Send the line to capture as "text"."#)
        }
        let parsed = ParseQuickAdd(text, clock)
        let answer = Obj("title", parsed.Title, "fields", parsed.Fields)
        if preview {
            w.writeJSON(200, answer)
            return
        }
        if parsed.Title == "" {
            throw refuse(400, "invalid", "That line has no title, only dates and markers.")
        }
        var o = try opts(r)
        o.Pin = pin
        let input = parsed.Fields.map { CloneObj($0) } ?? Obj()
        input.Set("title", parsed.Title)
        let fields = try CleanFields(input, clock)
        let v = try await commit("task.create", Obj("fields", fields), o)
        try sendTask(w, 201, (v as? Obj).Int("id"), [("parsed", answer)])
    }

    // ---------- lists and views ----------

    func list(_ w: Writer, _ r: Req) throws {
        let q = r.query
        if q.Get("deleted") == "true" {
            return deleted(w)
        }
        var fields: [String: String] = [:]
        for name in Query.FilterFields {
            if let v = q[name], !v.isEmpty {
                fields[name] = v[0]
            }
        }
        if fields["status", default: ""] == "" {
            fields["status"] = "open"
        }
        let filter: Query.Filter
        let order: Query.Sort
        do {
            filter = try Query.ParseFilter(fields)
            order = try Query.ParseSort(q.Get("sort"))
        } catch {
            throw refuse(400, "invalid", errorText(error))
        }
        func number(_ name: String, _ fallback: Int, _ most: Int) throws -> Int {
            let raw = q.Get(name)
            if raw == "" {
                return fallback
            }
            let (n, ok) = Atoi(raw)
            if !ok || n < 0 {
                throw refuse(400, "invalid", "\(name) must be a whole number.")
            }
            return min(n, most)
        }
        let limit = try number("limit", 200, 500)
        var offset = try number("offset", 0, 1 << 30)
        store.Do {
            let list = tasksOf(store.State())
            let today = todayDate()
            let matching = Query.Select(list, view, filter, order, today)
            let total = matching.count
            offset = min(offset, total)
            let end = min(offset + limit, total)
            w.writeJSON(200, Obj(
                "tasks", briefs(describer(), Array(matching[offset..<end])), "total", Double(total),
                "summary", summarize(list, today, store.Now()), "version", store.State().Obj("todos").Get("version")
            ))
        }
    }

    /// deleted lists the deleted tasks, newest first (revision 10).
    func deleted(_ w: Writer) {
        store.Do {
            let gone = store.State().Obj("meta").Obj("deleted")
            var list: [Obj] = []
            for k in gone.Keys() {
                let d = gone.Obj(k)
                let t = d.Obj("task")
                let e = Obj("id", t.Get("id"), "ref", Ref(t.Int("id")), "title", t.Get("title"), "deletedAt", d.Get("at"), "by", d.Get("by"))
                if d.Has("via") {
                    e.Set("via", d.Get("via"))
                }
                if d.Get("where") != nil {
                    e.Set("where", d.Get("where"))
                }
                e.Set("edits", Double(d.Arr("after").count))
                list.append(e)
            }
            sortDeleted(&list)
            w.writeJSON(200, Obj("deleted", list.map { $0 as Any? }, "total", Double(list.count)))
        }
    }

    func settle(_ w: Writer, _ r: Req, _ id: String, _ rest: [String]) async throws {
        var body = Obj()
        if hasBody(r) {
            body = try readBody(r, false)
        }
        let o = try opts(r)
        let (n, ok) = taskNumber(id)
        if !ok {
            throw NotFoundError(Msg: "No todo with id #" + id)
        }
        let p = Obj("task", Double(n))
        switch rest.count {
        case 1: // POST /tasks/{id}/conflicts/{n}: { keep: true } or { drop: true }
            try only(body, "keep", "drop")
            let (c, ok) = Atoi(rest[0])
            if !ok {
                throw NotFoundError(Msg: "No conflict copy " + rest[0])
            }
            if body.Get("keep") as? Bool == true {
                p.Set("keep", Double(c))
            } else if body.Get("drop") as? Bool == true {
                p.Set("drop", [Double(c)])
            } else {
                throw refuse(400, "invalid", #"Send { "keep": true } to make this copy the value, or { "drop": true } to drop it."#)
            }
        case 0: // POST /tasks/{id}/conflicts: { field, keep: "current" }
            try only(body, "field", "keep")
            let field = body.Get("field") as? String ?? ""
            if field != "title" && field != "notes" {
                throw refuse(400, "invalid", #"Say which field's copies to settle: "title" or "notes"."#)
            }
            if body.Get("keep") as? String != "current" {
                throw refuse(400, "invalid", #"Send { "field": ""# + field + #"", "keep": "current" } to keep the value it has and drop its copies."#)
            }
            p.Set("field", field)
            p.Set("keep", "current")
        default:
            throw refuse(404, "not_found", "No such route")
        }
        _ = try await commit("task.settle", p, o)
        try sendTask(w, 200, n)
    }

    func due(_ w: Writer) {
        store.Do {
            let list = tasksOf(store.State())
            let today = todayDate()
            let week = store.Now().In(store.Loc).AddDate(0, 0, 7).Format("2006-01-02")
            let groups = dueGroups(list, today, week)
            let d = describer()
            let out = Obj()
            let counts = Obj()
            for name in ["overdue", "today", "upcoming", "undated", "later"] {
                out.Set(name, briefs(d, groups[name] ?? []))
                counts.Set(name, Double(groups[name]?.count ?? 0))
            }
            out.Set("counts", counts)
            out.Set("date", today)
            w.writeJSON(200, out)
        }
    }

    func today(_ w: Writer) {
        store.Do {
            let list = tasksOf(store.State())
            let today = todayDate()
            let v = Query.Today(list, view, today, [])
            let d = describer()
            let counts = Obj("overdue", Double(v.Overdue.count), "today", Double(v.Today.count), "total", Double(v.Overdue.count + v.Today.count),
                             "waiting", Double(v.Waiting.count), "held", Double(v.Held.count))
            w.writeJSON(200, Obj("overdue", briefs(d, v.Overdue), "today", briefs(d, v.Today), "waiting", briefs(d, v.Waiting), "held", briefs(d, v.Held),
                                 "counts", counts, "date", today))
        }
    }

    func summary(_ w: Writer) {
        store.Do {
            let list = tasksOf(store.State())
            let today = todayDate()
            let (title, body, tasks) = dailySummary(list, today)
            var daily: Any?
            if let tasks {
                daily = Obj("title", title, "body", body, "tasks", tasks.map { brief($0) as Any? })
            }
            w.writeJSON(200, Obj("counts", summarize(list, today, store.Now()), "daily", daily, "date", today))
        }
    }
}

func sortDeleted(_ list: inout [Obj]) {
    if list.count < 2 { return }
    for i in 1..<list.count {
        var j = i
        while j > 0 {
            let a = list[j - 1], b = list[j]
            if goLess(a.Str("deletedAt"), b.Str("deletedAt")) || (a.Str("deletedAt") == b.Str("deletedAt") && a.Int("id") < b.Int("id")) {
                list[j - 1] = b
                list[j] = a
            }
            j -= 1
        }
    }
}

// ---------- sync ----------

extension LocalAPI {
    func syncRoute(_ w: Writer, _ r: Req, _ parts: [String]) async throws {
        let m = r.method
        let sync = self.sync
        if parts.count == 1 && m == "POST" { // sync now
            // With sync off, the status, as the Go answers when it isn't set up.
            if let sync {
                w.writeJSON(200, statusObj(await sync.syncNow()))
            } else {
                w.writeJSON(200, statusObj(offStatus()))
            }
            return
        }
        if parts.count == 2 && parts[1] == "status" && m == "GET" {
            if let sync {
                w.writeJSON(200, statusObj(await sync.status()))
            } else {
                w.writeJSON(200, statusObj(offStatus()))
            }
            return
        }
        if parts.count == 2 && parts[1] == "setup" && m == "POST" {
            let body = try readBody(r, false)
            try only(body, "address", "token")
            guard let sync else {
                throw refuse(404, "not_found", "Sync isn't available here.")
            }
            do {
                w.writeJSON(200, statusObj(try await sync.setup(address: str(body.Get("address")), token: str(body.Get("token")))))
            } catch {
                throw syncRefusal(error)
            }
            return
        }
        if parts.count == 2 && parts[1] == "repair" && (m == "GET" || m == "POST") {
            var yes = false
            if m == "POST" && hasBody(r) {
                let body = try readBody(r, false)
                try only(body, "yes")
                yes = body.Get("yes") as? Bool == true
            }
            guard let sync else {
                // What the Go's repair says when there is no hub to ask.
                throw syncRefusal(SyncError(code: "not_set_up", message: "Sync isn't set up: \(SyncWords.iPhone.setUp)."))
            }
            do {
                w.writeJSON(200, repairObj(try await sync.repair(yes: yes)))
            } catch {
                throw syncRefusal(error)
            }
            return
        }
        if parts.count == 2 && parts[1] == "off" && m == "POST" {
            if let sync {
                w.writeJSON(200, statusObj(await sync.off()))
            } else {
                w.writeJSON(200, statusObj(offStatus()))
            }
            return
        }
        throw refuse(404, "not_found", "No such route: \(m) \(r.path)")
    }

    /// offStatus is the status of a device whose sync is off, as hubsync's Status
    /// says it when sync isn't set up.
    func offStatus() -> HubSync.Status {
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
        var s = HubSync.Status(state: .off, device: device, toSend: toSend, conflicts: conflicts,
                               deletedWhileEdited: deletedEdited, unnumbered: unnumbered)
        s.line = SyncLine.line(s, now: store.Do { store.Now() }.date, here: SyncWords.iPhone.here)
        return s
    }
}

func syncRefusal(_ err: Error) -> Error {
    if let e = err as? SyncError {
        var status = 400
        switch e.code {
        case "unreachable":
            status = 502
        case "token_refused":
            status = 401
        default:
            break
        }
        if status == 401 {
            // Not 401 to the command: it would take it for its own token being refused.
            status = 403
        }
        return refuse(status, e.code, e.message)
    }
    return err
}

/// statusObj is a status as the Go writes hubsync.Status: every field, null
/// where there is none; pushed and pulled only when not 0.
func statusObj(_ s: HubSync.Status) -> Obj {
    let o = Obj("state", s.state.rawValue, "role", s.role, "device", s.device, "hub", s.hub,
                "lastSync", s.lastSync, "lastTry", s.lastTry, "nextTry", s.nextTry,
                "toSend", Double(s.toSend), "conflicts", Double(s.conflicts), "deletedWhileEdited", Double(s.deletedWhileEdited),
                "unnumbered", Double(s.unnumbered), "clock", Obj("skewMs", Double(s.clock.skewMs)),
                "problem", s.problem.map(problemObj), "line", s.line)
    if s.pushed != 0 { o.Set("pushed", Double(s.pushed)) }
    if s.pulled != 0 { o.Set("pulled", Double(s.pulled)) }
    return o
}

/// problemObj is a problem as the Go writes hubsync.Problem.
func problemObj(_ p: HubSync.Problem) -> Obj {
    let o = Obj("code", p.code)
    if p.message != "" { o.Set("message", p.message) }
    if p.action != "" { o.Set("action", p.action) }
    if p.log != "" { o.Set("log", p.log) }
    if p.s != 0 { o.Set("s", Double(p.s)) }
    if let skew = p.skewMs { o.Set("skewMs", Double(skew)) }
    return o
}

/// repairObj is what repair found, and did, as the Go writes it. The new device
/// token (Swift only) is the app's to keep, and isn't sent.
func repairObj(_ r: HubSync.RepairResult) -> Obj {
    let o = Obj("problem", r.problem.map(problemObj), "plan", r.plan.map { $0 as Any? }, "done", r.done)
    if r.backup != "" { o.Set("backup", r.backup) }
    if let s = r.status { o.Set("status", statusObj(s)) }
    return o
}

// ---------- HubClient ----------

extension HubClient {
    /// The address a HubClient on LocalAPI stands at. Nothing is sent there: the
    /// transport hands each request to the LocalAPI.
    public static let localAddress = try! HubAddress("device.local")

    /// A client whose requests LocalAPI answers in-process: the app's own list,
    /// through the same calls as the Mac's.
    public init(local api: LocalAPI, clientName: String = HubClient.defaultClientName) {
        let credentials = try! HubCredentials(address: Self.localAddress, token: "local")
        self.init(credentials: credentials, clientName: clientName, session: URLSession.shared) { request in
            let (data, response) = await api.handle(request)
            return (data, response)
        }
    }
}
