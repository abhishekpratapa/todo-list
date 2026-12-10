// The cases the app's rules (src/query.js), the Go and this all pass:
// test/fixtures/query-cases.json. Ported from cli/internal/query/query_test.go.

import Foundation
import Testing
@testable import TodosFold

private func readFixture() throws -> Obj {
    let raw = try Data(contentsOf: repositoryRoot().appendingPathComponent("test/fixtures/query-cases.json"))
    return try #require(try Decode(raw) as? Obj)
}

/// A task as the fixture writes it: the app's JSON, with null where it has none.
private func fixtureTask(_ f: Obj) -> Query.Task {
    var t = Query.Task(ID: f.Int("id"), Title: f.Str("title"), Notes: f.Str("notes"), Status: f.Str("status"), Priority: f.Str("priority"),
                       Assignee: f.Str("assignee"), Due: f.Str("due"), Project: f.Str("project"), Tags: strs(f.Get("tags")),
                       CreatedAt: f.Str("createdAt"), UpdatedAt: f.Str("updatedAt"), CompletedAt: f.Str("completedAt"),
                       DependsOn: ints(f.Get("dependsOn")), StartDate: f.Str("startDate"), WaitingOn: f.Str("waitingOn"),
                       WaitingSince: f.Str("waitingSince"), Key: f.Str("key"))
    for s in f.Arr("subtasks") {
        t.Subtasks.append((s as? Obj).Str("title"))
    }
    return t
}

private func load() throws -> ([String: [Query.Task]], String, [Obj]) {
    let file = try readFixture()
    let defaults = file.Obj("defaults")
    var sets: [String: [Query.Task]] = [:]
    let given = file.Obj("taskSets")
    for name in given.Keys() {
        for x in given.Arr(name) {
            let merged = Obj()
            for k in defaults.Keys() { merged.Set(k, defaults.Get(k)) }
            let own = x as! Obj
            for k in own.Keys() { merged.Set(k, own.Get(k)) }
            sets[name, default: []].append(fixtureTask(merged))
        }
    }
    return (sets, file.Str("today"), file.Arr("cases").map { $0 as! Obj })
}

private func ids(_ list: [Query.Task]) -> [Int] { list.map(\.ID) }

private func same(_ t: Query.Task) -> Query.Task { t }

private func stringMap(_ o: Obj?) -> [String: String] {
    var out: [String: String] = [:]
    for k in o.Keys() { out[k] = o.Str(k) }
    return out
}

@Suite struct QueryTests {
    @Test func sharedCases() throws {
        let (sets, today, cases) = try load()
        try #require(cases.count >= 50, "only \(cases.count) cases")
        for c in cases {
            let name = c.Str("name")
            var set = c.Str("tasks")
            if set == "" {
                set = "board"
            }
            // Backwards, so nothing can pass by leaving the tasks in the order they came.
            let tasks = Array((sets[set] ?? []).reversed())
            var day = c.Str("today")
            if day == "" {
                day = today
            }
            let filterText = stringMap(c.Obj("filter"))
            switch c.Str("error") {
            case "sort":
                #expect(throws: Query.Error.self, "\(name): sort \(c.Str("sort"))") { try Query.ParseSort(c.Str("sort")) }
                continue
            case "filter":
                #expect(throws: Query.Error.self, "\(name): filter \(filterText)") { try Query.ParseFilter(filterText) }
                continue
            case "":
                break
            default:
                Issue.record("\(name): an error is \"sort\" or \"filter\", not \(Quote(c.Str("error")))")
                continue
            }
            if c.Str("view") == "today" {
                let want = c.Obj("expect")
                let view = Query.Today(tasks, same, day, Query.TodaySort)
                for (group, got) in [("overdue", ids(view.Overdue)), ("today", ids(view.Today)), ("waiting", ids(view.Waiting)), ("held", ids(view.Held))] {
                    #expect(got == ints(want.Get(group)), "\(name): \(group)")
                }
                continue
            }
            if c.Str("view") != "" {
                Issue.record("\(name): the only view is \"today\", not \(Quote(c.Str("view")))")
                continue
            }
            if let readiness = c.Obj("readiness") {
                let idx = Query.NewIndex(tasks, same)
                let dependents = Query.Dependents(tasks, same)
                for id in readiness.Keys() {
                    let want = readiness.Obj(id)
                    let task = idx[Atoi(id).0] ?? Query.Task()
                    #expect(idx.BlockedBy(task) == ints(want.Get("blockedBy")), "\(name) #\(id): blockedBy")
                    #expect((dependents[task.ID] ?? []) == ints(want.Get("dependents")), "\(name) #\(id): dependents")
                    #expect(Query.IsScheduled(task, day) == want.Bool("scheduled"), "\(name) #\(id): scheduled")
                    #expect(idx.IsReady(task, day) == want.Bool("ready"), "\(name) #\(id): ready")
                }
                continue
            }
            let sort = try Query.ParseSort(c.Str("sort"))
            let filter = try Query.ParseFilter(filterText)
            #expect(ids(Query.Select(tasks, same, filter, sort, day)) == ints(c.Get("expect")), "\(name)")
        }
    }

    @Test func sharedEstimates() throws {
        let file = try readFixture()
        let estimates = file.Arr("estimates"), formats = file.Arr("formats")
        try #require(estimates.count >= 20 && formats.count >= 5, "only \(estimates.count) estimates and \(formats.count) formats")
        for x in estimates {
            let c = x as! Obj
            let text = c.Str("text")
            if c.Bool("error") {
                #expect(throws: Query.Error.self, "\(Quote(text)): want it refused") { try Query.ParseEstimate(text) }
                continue
            }
            do {
                let got = try Query.ParseEstimate(text)
                let want = c.IsNull("minutes") ? 0 : c.Int("minutes")
                #expect(got == want, "\(Quote(text))")
            } catch {
                Issue.record("\(Quote(text)): \(errorText(error))")
            }
        }
        for x in formats {
            let c = x as! Obj
            let minutes = c.Int("minutes"), text = c.Str("text")
            #expect(Query.FormatEstimate(minutes) == text, "\(minutes)")
            #expect((try? Query.ParseEstimate(text)) == minutes, "\(Quote(text)) reads back")
        }
        #expect(throws: (any Error).self) { try Query.ParseEstimate("90") }
        do {
            _ = try Query.ParseEstimate("90")
        } catch {
            #expect(errorText(error) == #"Invalid estimate "90". Expected a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours)."#, "the refusal is the app's own")
        }
    }

    @Test func readyNeedsTheWholeList() async {
        // Matches without an index stops the program when it needs one.
        await #expect(processExitsWith: .failure) {
            let f = try! Query.ParseFilter(["ready": "true"])
            _ = f.Matches(Query.Task(ID: 1, Status: "todo"), "2026-10-16", nil)
        }
    }

    @Test func sortText() throws {
        let s = try Query.ParseSort(" Due , -PRIORITY ")
        #expect(s.String() == "due,-priority" && !s.IsDefault(), "ParseSort: \(s)")
        let d = try Query.ParseSort("")
        #expect(d.IsDefault() && d.String() == "default", "nothing is the default order: \(d)")
        do {
            _ = try Query.ParseSort("due,dew")
            Issue.record("due,dew should be refused")
        } catch {
            #expect(errorText(error) == #"Unknown sort key "dew". Sort by any of: default, status, priority, due, start, waiting, created, updated, completed, title, project, id. Separate keys with commas, and put - in front of one to reverse it, as in "due,-priority"."#, "the refusal is the app's own")
        }
    }

    @Test func inTodayIsTheViewsGroups() throws {
        let (sets, today, _) = try load()
        for set in ["board", "planning"] {
            let list = sets[set] ?? []
            let view = Query.Today(list, same, today, Query.TodaySort)
            let inView = Set((view.Overdue + view.Today).map(\.ID))
            let idx = Query.NewIndex(list, same)
            for task in list {
                #expect(Query.InToday(task, today, idx) == inView.contains(task.ID), "\(set) #\(task.ID)")
            }
        }
    }
}
