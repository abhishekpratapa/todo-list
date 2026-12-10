// The conformance suite (spec/conformance/, docs/SYNC.md section 22), run by the
// Swift fold, as cli/internal/fold/conformance_test.go runs it for Go. Every case
// is folded in every way a device might come to hold its events: one at a time as
// listed, log by log in every order, every event twice, half and half, from a
// checkpoint written out and read back, in random batches with repeats. All must
// reach the same state, which must meet the case's expectations and its hash, and
// answer the case's queries (what a reader is shown) as it says.
//
// AgainstNode goes further where Node is installed: Node makes fresh random
// scenarios (spec/conformance/generate.js) and answers a long list of reads of
// each (spec/conformance/reads.js); the Swift fold must reach the same state and
// give the same answers, byte for byte.

import Foundation
import Testing
@testable import TodosFold

let repoRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardized
let specDir = repoRoot.appendingPathComponent("spec/conformance")

struct ConfCase: CustomStringConvertible {
    var name: String
    var about: String
    var hash: String
    var expect: Obj?
    var queries: [Any?]
    var now: Any?
    var zone: String
    var logs: [String: [Event]] = [:]
    var ids: [String] = []

    var description: String { name }
}

func readCase(_ file: URL) throws -> ConfCase {
    let doc = try Decode(try Data(contentsOf: file)) as! Obj
    var c = ConfCase(name: file.deletingPathExtension().lastPathComponent, about: doc.Str("about"), hash: doc.Str("hash"), expect: doc.Obj("expect"),
                     queries: doc.Arr("queries"), now: doc.Get("now"), zone: doc.Str("zone"))
    let defaults = doc.Obj("defaults")
    let logs = doc.Obj("logs")
    for d in logs.Keys() {
        c.ids.append(d)
        for (i, x) in logs.Arr(d).enumerated() {
            let e = Obj("v", 1.0, "z", "UTC")
            for k in defaults.Keys() { e.Set(k, Clone(defaults.Get(k))) }
            let o = x as! Obj
            for k in o.Keys() { e.Set(k, Clone(o.Get(k))) }
            e.Set("d", d)
            if !e.Has("s") { e.Set("s", Double(i + 1)) }
            if !e.Has("c") { e.Set("c", 0.0) }
            if !e.Has("t") {
                let at = try GoParse(RFC3339Nano, e.Str("at"))
                e.Set("t", Double(at.UnixMilli()))
            }
            if !e.Has("at") { e.Set("at", ISO(Int64(e.Num("t")))) }
            c.logs[d, default: []].append(try EventFrom(e))
        }
    }
    c.ids.sort(by: goLess)
    return c
}

func allEvents(_ c: ConfCase) -> [Event] { c.ids.flatMap { c.logs[$0] ?? [] } }

/// Copies events, so no fold shares a payload with another.
func fresh(_ events: [Event]) -> [Event] { events.map { try! EventFrom(CloneObj($0.M)) } }

func casesIn(_ dir: URL) -> [URL] {
    let walker = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil)!
    return walker.compactMap { $0 as? URL }.filter { $0.pathExtension == "json" }.sorted { $0.path < $1.path }
}

func permutations(_ list: [String]) -> [[String]] {
    if list.count <= 1 { return [list] }
    var out: [[String]] = []
    for (i, x) in list.enumerated() {
        var rest = list
        rest.remove(at: i)
        for p in permutations(rest) { out.append([x] + p) }
    }
    return out
}

/// SplitMix64: a seeded generator, so a failing run can be repeated.
struct Seeded: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
}

/// Folds the case's logs in every way the suite asks for.
func deliveries(_ c: ConfCase, _ seed: UInt64) -> [(String, Obj)] {
    var out: [(String, Obj)] = []
    let events = allEvents(c)
    do {
        let f = Folder()
        f.Every = 3
        for ev in fresh(events) { f.Add([ev]) }
        out.append(("one at a time, as listed", f.State))
    }
    if c.ids.count <= 4 {
        for order in permutations(c.ids) {
            let f = Folder()
            for d in order { f.Add(fresh(c.logs[d]!)) }
            out.append(("log by log: " + order.joined(separator: ", "), f.State))
        }
    }
    do {
        let f = Folder()
        for ev in fresh(events).reversed() { f.Add([ev]) }
        for ev in fresh(events) { f.Add([ev]) }
        out.append(("every event twice, newest first", f.State))
    }
    do {
        let f = Folder()
        for d in c.ids {
            let l = fresh(c.logs[d]!)
            f.Add(Array(l[..<(l.count / 2)]))
        }
        for d in c.ids {
            let l = fresh(c.logs[d]!)
            f.Add(Array(l[(l.count / 2)...]))
        }
        out.append(("each log's first half, then the rest", f.State))
    }
    do {
        var sorted = fresh(events)
        SliceStable(&sorted) { Compare($0, $1) < 0 }
        // At every point of a small history, as the Node runner does; half way otherwise.
        let points = sorted.count <= 30 ? Array(1...max(1, sorted.count)) : [sorted.count / 2]
        for pos in points where pos <= sorted.count {
            let pre = Folder()
            pre.Load(Array(fresh(sorted)[..<pos]))
            // Written out and read back, as a checkpoint on disk is.
            let back = try! Decode(Marshal(pre.State)) as! Obj
            let f = Folder()
            f.LoadFrom(fresh(sorted), pos, back)
            out.append(("from a checkpoint at \(pos)", f.State))
        }
    }
    do {
        var r = Seeded(state: seed)
        let f = Folder()
        f.Every = 7
        var pool = fresh(events)
        while !pool.isEmpty {
            let n = 1 + Int.random(in: 0..<min(pool.count, 6), using: &r)
            var batch: [Event] = []
            for _ in 0..<n {
                let j = Int.random(in: 0..<pool.count, using: &r)
                batch.append(pool[j])
                if Int.random(in: 0..<4, using: &r) > 0 { pool.remove(at: j) }
                if pool.isEmpty { break }
            }
            f.Add(batch)
        }
        out.append(("random batches with duplicates", f.State))
    }
    return out
}

func scratch(_ events: [Event]) -> Obj {
    let f = Folder()
    f.Load(fresh(events))
    return f.State
}

/// Answers a query as spec/conformance/reads.js does: a read of state as of now
/// (ISO time or milliseconds) on a device in zone. A refusal is answered { error, code }.
func askRead(_ state: Obj, _ q: Obj, _ now: Any?, _ zone: String, _ device: String) -> Any? {
    var ms = asNum(now) ?? 0
    if asNum(now) == nil {
        let (t, _) = parseTime(now)
        ms = Double(t)
    }
    let r = Reader(State: state, Now: Int64(ms), Here: zone == "" ? "UTC" : zone, Device: device)
    func text(_ k: String) -> String { q.Get(k) as? String ?? "" }
    do {
        switch q.Str("read") {
        case "habits": return r.ListHabits(truthy(q.Get("archived")))
        case "habit": return try r.Habit(q.Get("id"))
        case "habit.history": return try r.HabitHistory(q.Get("id"), text("from"), text("to"))
        case "aspirations": return try r.ListAspirations(q.Get("stage"), q.Get("faded"))
        case "aspiration": return try r.Aspiration(q.Get("id"))
        case "aspiration.preview": return try r.PreviewExpress(q.Get("text"))
        case "tuning": return r.TuningView()
        case "questions": return r.QuestionsDue()
        default: fatalError("unknown read " + q.Str("read"))
        }
    } catch {
        let out = Obj("error", errorText(error))
        if let c = error as? CodedError, c.Code != "" { out.Set("code", c.Code) }
        return out
    }
}

// MARK: Expectations

final class Problems {
    var list: [String] = []
    func add(_ s: String) { list.append(s) }
}

func checkCase(_ c: ConfCase, seed: UInt64) -> [String] {
    let p = Problems()
    let want = scratch(allEvents(c))
    if Hash(want) != c.hash { p.add("hash \(Hash(want)), want \(c.hash)\n\(Canonical(want))") }
    let canonical = Canonical(want)
    for (name, state) in deliveries(c, seed) where Canonical(state) != canonical {
        p.add("\(name): a different state\n got \(Canonical(state))\nwant \(canonical)")
    }
    checkExpect(p, c, want)
    for (i, x) in c.queries.enumerated() {
        let q = x as! Obj
        var now = c.now, zone = c.zone
        if q.Has("now") { now = q.Get("now") }
        if q.Str("zone") != "" { zone = q.Str("zone") }
        matchValue(p, "query \(i + 1) (\(q.Str("read")))", q.Get("expect"), askRead(want, q, now, zone, ""))
    }
    return p.list
}

func checkExpect(_ p: Problems, _ c: ConfCase, _ state: Obj) {
    guard let e = c.expect else { return }
    let parts = ["tasks": "todos.todos", "habits": "habits.habits", "aspirations": "aspirations.aspirations"]
    for k in ["tasks", "habits", "aspirations"] where e.Has(k) {
        matchValue(p, k, e.Get(k), pathIn(state, parts[k]!))
    }
    for x in e.Arr("activity") {
        let want = x as! Obj
        let id = want.Int("id")
        guard let task = state.Obj("todos").Arr("todos").compactMap({ $0 as? Obj }).first(where: { $0.Int("id") == id }) else {
            p.add("activity: no task #\(id)")
            continue
        }
        matchValue(p, "activity of #\(id)", want.Get("activity"), task.Get("activity"))
    }
    if let s = e.Obj("state") {
        for path in s.Keys() { matchValue(p, path, s.Get(path), pathIn(state, path)) }
    }
    if let o = e.Obj("outcomes") {
        let outcomes = state.Obj("meta").Obj("outcomes")
        for uid in o.Keys() {
            let got = outcomes.Obj(uid)?.Str("outcome") ?? "applied"
            if got != o.Str(uid) { p.add("outcome of \(uid): \(got), want \(o.Str(uid))") }
        }
    }
}

func pathIn(_ v: Any?, _ path: String) -> Any? {
    var v = v
    for k in path.split(separator: ".", omittingEmptySubsequences: false).map(String.init) {
        if let o = v as? Obj {
            v = o.Get(k)
        } else if let list = asArr(v) {
            if k == "length" { v = Double(list.count); continue }
            guard let i = Int(k), i < list.count else { return nil }
            v = list[i]
        } else {
            return nil
        }
    }
    return v
}

/// An expected object is matched on the fields it gives (an empty one expects an
/// empty one); a list in order and in full.
func matchValue(_ p: Problems, _ at: String, _ want: Any?, _ got: Any?) {
    if let w = want as? Obj {
        guard let g = got as? Obj else {
            p.add("\(at): \(Canonical(got)), want an object like \(Canonical(want))")
            return
        }
        if w.Len() == 0, g.Len() != 0 { p.add("\(at): \(Canonical(got)), want {}") }
        for k in w.Keys() { matchValue(p, at + "." + k, w.Get(k), g.Get(k)) }
    } else if let w = asArr(want) {
        guard let g = asArr(got), g.count == w.count else {
            p.add("\(at): \(Canonical(got)), want \(Canonical(want))")
            return
        }
        for i in w.indices { matchValue(p, "\(at).\(i)", w[i], g[i]) }
    } else if !Same(want, got) {
        p.add("\(at): \(Canonical(got)), want \(Canonical(want))")
    }
}

// MARK: The tests

@Suite struct Conformance {
    static let caseFiles = casesIn(specDir.appendingPathComponent("cases"))
    static let randomFiles = casesIn(specDir.appendingPathComponent("random"))

    @Test func suiteIsThere() {
        #expect(Self.caseFiles.count > 20)
        #expect(Self.randomFiles.count == 20)
    }

    @Test(arguments: caseFiles.map(\.lastPathComponent).indices)
    func aCase(_ i: Int) throws {
        let file = Self.caseFiles[i]
        let c = try readCase(file)
        let problems = checkCase(c, seed: 1)
        #expect(problems.isEmpty, "\(file.deletingLastPathComponent().lastPathComponent)/\(c.name): \(c.about)\n\(problems.prefix(5).joined(separator: "\n"))")
    }

    @Test(arguments: randomFiles.indices)
    func aRandomScenario(_ i: Int) throws {
        let file = Self.randomFiles[i]
        let c = try readCase(file)
        let problems = checkCase(c, seed: UInt64(i + 1))
        #expect(problems.isEmpty, "random/\(c.name)\n\(problems.prefix(3).map { String($0.prefix(3000)) }.joined(separator: "\n"))")
    }
}

// MARK: Against Node

/// The Node side of AgainstNode: for each seed, the scenario generate.js makes,
/// and reads.js's answers to every read of it at two moments, one line each. The
/// same script as conformance_test.go's.
let nodeScript = """
const root = process.argv[1];
const seeds = JSON.parse(process.argv[2]);
const G = await import(root + '/spec/conformance/generate.js');
const { ask } = await import(root + '/spec/conformance/reads.js');
const { canonical } = await import(root + '/src/fold.js');
const ZONES = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Tokyo'];
const TEXTS = ['read more', 'run in the morning', 'type faster', 'learn piano', 'cook at home', 'run more', 'drink water', 'I would like to', ''];
for (const seed of seeds) {
  const sc = G.scenario(seed);
  const s = sc.state;
  const queries = [
    { read: 'habits' }, { read: 'habits', archived: true },
    ...s.habits.habits.flatMap((h) => [{ read: 'habit', id: h.id }, { read: 'habit.history', id: h.id }]),
    { read: 'habit', id: 999 },
    { read: 'aspirations' }, { read: 'aspirations', stage: 'all' }, { read: 'aspirations', stage: 'wish' }, { read: 'aspirations', stage: 'wish', faded: true },
    { read: 'aspirations', stage: 'nonsense' },
    ...s.aspirations.aspirations.map((a) => ({ read: 'aspiration', id: a.id })),
    { read: 'aspiration', id: '#999' },
    ...TEXTS.map((text) => ({ read: 'aspiration.preview', text })),
    { read: 'tuning' }, { read: 'questions' },
  ];
  const last = Math.max(...Object.values(sc.logs).flat().map((e) => e.t));
  const moments = [last + 2 * 3600e3, last + 9 * 86400e3].map((now, i) => ({ now, zone: ZONES[(seed + i) % ZONES.length] }));
  const answers = moments.map((m) => queries.map((q) => canonical(ask(s, q, m))));
  console.log(JSON.stringify({ seed, hash: sc.hash, logs: sc.logs, queries, moments, answers }));
}
"""

/// Node, from TODOS_NODE, the PATH, the usual places, or nvm's newest (the test
/// runner may not be given the shell's PATH).
func findNode() -> String? {
    let env = ProcessInfo.processInfo.environment
    if let given = env["TODOS_NODE"], FileManager.default.isExecutableFile(atPath: given) { return given }
    var dirs = (env["PATH"] ?? "").split(separator: ":").map(String.init) + ["/opt/homebrew/bin", "/usr/local/bin"]
    let nvm = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".nvm/versions/node")
    if let versions = try? FileManager.default.contentsOfDirectory(atPath: nvm.path) {
        dirs += versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }.map { nvm.appendingPathComponent($0).appendingPathComponent("bin").path }
    }
    return dirs.map { "\($0)/node" }.first { FileManager.default.isExecutableFile(atPath: $0) }
}

/// Seeds 101 to 140 and three new ones each run (a failure names its seed);
/// CONFORMANCE_SEEDS=from-to asks for others.
@Suite struct AgainstNode {
    @Test func freshScenarios() throws {
        guard let node = findNode() else {
            print("node is not installed: Swift's answers can't be compared with the reference's")
            return
        }
        var seeds = Array(101...140)
        let first = Int.random(in: 100_000..<1_100_000)
        seeds += [first, first + 1, first + 2]
        if let span = ProcessInfo.processInfo.environment["CONFORMANCE_SEEDS"] {
            let parts = span.split(separator: "-").compactMap { Int($0) }
            try #require(parts.count == 2, "CONFORMANCE_SEEDS=\(span): want from-to")
            seeds = Array(parts[0]...parts[1])
        }
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("todos-conformance-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = ["--input-type=module", "-e", nodeScript, "file://" + repoRoot.path, MarshalString(intList(seeds))]
        var env = ProcessInfo.processInfo.environment
        env["TODO_DATA_FILE"] = tmp.appendingPathComponent("data/todos.json").path
        env["TODOS_USER_DATA"] = tmp.appendingPathComponent("user").path
        process.environment = env
        let pipe = Pipe()
        process.standardOutput = pipe
        try process.run()
        let out = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        try #require(process.terminationStatus == 0, "node failed")
        let lines = String(decoding: out, as: UTF8.self).split(separator: "\n")
        try #require(lines.count == seeds.count, "node answered \(lines.count) of \(seeds.count) seeds")
        for line in lines {
            let sc = try Decode(String(line)) as! Obj
            var events: [Event] = []
            let logs = sc.Obj("logs")
            for d in logs.Keys() {
                for x in logs.Arr(d) { events.append(try EventFrom(x as! Obj)) }
            }
            let state = scratch(events)
            let seed = Sprint(sc.Get("seed"))
            guard Hash(state) == sc.Str("hash") else {
                Issue.record("seed \(seed): hash \(Hash(state)), want \(sc.Str("hash"))")
                continue
            }
            let queries = sc.Arr("queries")
            for (m, x) in sc.Arr("moments").enumerated() {
                let moment = x as! Obj
                let answers = asArr(sc.Arr("answers")[m])!
                for (i, q) in queries.enumerated() {
                    let got = Canonical(askRead(state, q as! Obj, moment.Get("now"), moment.Str("zone"), ""))
                    if got != answers[i] as? String {
                        Issue.record("seed \(seed): \(Canonical(q)) at \(ISO(Int64(moment.Num("now")))) in \(moment.Str("zone")):\n got \(got)\nwant \(answers[i] as? String ?? "")")
                    }
                }
            }
        }
    }
}
