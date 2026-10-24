import Foundation
import Testing
@testable import TodosKit

/// Dependencies, start dates, estimates, waiting and links on the iPhone: read from the
/// Mac (and from before the Mac had them), edited, merged, and counted. Which tasks are
/// ready is in the shared cases (ListRulesTests).
@Suite("Dependencies, start dates, estimates, waiting and links")
struct PlanningTests {
    private func json(_ patch: TaskPatch) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: HubJSON.encoder().encode(patch)) as! [String: Any]
    }

    private func task(_ text: String) throws -> TodoTask {
        try HubJSON.decoder().decode(TodoTask.self, from: Data(text.utf8))
    }

    private let olderJSON = #"{"id":7,"rev":2,"title":"From an older Mac","notes":"","status":"todo","priority":"medium","due":null,"project":null,"tags":[],"assignee":"me","subtasks":[],"repeat":null,"remindAt":null,"remindedAt":null,"createdBy":"me","createdAt":"2026-10-01T09:00:00.000Z","updatedAt":"2026-10-01T09:00:00.000Z","completedAt":null}"#

    @Test("a task from a Mac before API revision 8, or kept on this iPhone from before, has none of it")
    func fromOlder() throws {
        let t = try task(olderJSON)
        #expect(t.dependsOn.isEmpty && t.links.isEmpty)
        #expect(t.startDate == nil && t.estimateMinutes == nil && t.waitingOn == nil && t.waitingSince == nil)
        // Kept and read back, as the list on disk is.
        let again = try HubJSON.decoder().decode(TodoTask.self, from: HubJSON.encoder().encode(t))
        #expect(again == t)
    }

    @Test("a task from the Mac with all of it")
    func newer() throws {
        let t = try task(#"{"id":8,"rev":3,"title":"Paint fence","notes":"","status":"todo","priority":"medium","due":"2026-10-20","project":null,"tags":[],"assignee":"me","subtasks":[],"createdBy":"me","createdAt":"2026-10-01T09:00:00.000Z","updatedAt":"2026-10-01T09:00:00.000Z","completedAt":null,"dependsOn":[3,5],"startDate":"2026-10-16","estimateMinutes":90,"waitingOn":"Dry weather","waitingSince":"2026-10-10T09:00:00.000Z","links":["https://example.com/fence"],"blockedBy":[3],"dependents":[],"scheduled":true,"ready":false}"#)
        #expect(t.dependsOn == [3, 5] && t.startDate == Day("2026-10-16") && t.estimateMinutes == 90)
        #expect(t.waitingOn == "Dry weather" && t.waitingSince != nil && t.links == ["https://example.com/fence"])
        #expect(t.isScheduled(today: Day("2026-10-15")!) && !t.isScheduled(today: Day("2026-10-16")!))
    }

    @Test("edits send each field by the Mac's name; null clears, and the lists are sent whole")
    func edits() throws {
        let set = try json(TaskPatch(dependsOn: [3, 5], startDate: .set(Day("2026-10-16")!), estimate: .set(90), waitingOn: .set("Dry weather"), links: ["https://example.com"]))
        #expect(set.keys.sorted() == ["dependsOn", "estimateMinutes", "links", "startDate", "waitingOn"])
        #expect(set["dependsOn"] as? [Int] == [3, 5])
        #expect(set["startDate"] as? String == "2026-10-16")
        #expect(set["estimateMinutes"] as? Int == 90)
        #expect(set["waitingOn"] as? String == "Dry weather")
        #expect(set["links"] as? [String] == ["https://example.com"])

        let cleared = try json(TaskPatch(dependsOn: [], startDate: .clear, estimate: .clear, waitingOn: .clear, links: []))
        #expect(cleared["dependsOn"] as? [Int] == [] && cleared["links"] as? [String] == [])
        #expect(["startDate", "estimateMinutes", "waitingOn"].allSatisfy { cleared[$0] is NSNull })

        // And back, as a change waiting to be sent is kept.
        let patch = TaskPatch(dependsOn: [3], startDate: .clear, estimate: .set(45), waitingOn: .set("Bob"), links: ["/tmp/a"])
        #expect(try HubJSON.decoder().decode(TaskPatch.self, from: HubJSON.encoder().encode(patch)) == patch)
        #expect(patch.fields == [.dependsOn, .startDate, .estimate, .waitingOn, .links])
    }

    @Test("an edit shows at once: waiting starts now, and stops with its date")
    func applied() throws {
        let t = try task(olderJSON)
        let waiting = TaskPatch(waitingOn: .set("Bob"), links: ["https://example.com"]).applied(to: t)
        #expect(waiting.waitingOn == "Bob" && waiting.waitingSince != nil && waiting.links == ["https://example.com"])
        let reworded = TaskPatch(waitingOn: .set("Bob's reply")).applied(to: waiting)
        #expect(reworded.waitingSince == waiting.waitingSince, "rewording keeps when it started")
        let stopped = TaskPatch(waitingOn: .clear).applied(to: reworded)
        #expect(stopped.waitingOn == nil && stopped.waitingSince == nil)
        #expect(TaskPatch(from: t, to: waiting) == TaskPatch(waitingOn: .set("Bob"), links: ["https://example.com"]))
    }

    @Test("dependencies and links changed on both sides are combined, like tags")
    func merge() {
        var theirs = Sample.task
        theirs.dependsOn = [1, 2, 9]
        theirs.links = ["https://a", "https://mac"]
        let base = TaskPatch(dependsOn: [1, 2], links: ["https://a"])
        let mine = TaskPatch(dependsOn: [2, 4], links: ["https://a", "https://phone"])
        let result = ThreeWayMerge.merge(base: base, mine: mine, theirs: theirs)
        #expect(result.isClean)
        #expect(result.apply.dependsOn == [2, 9, 4])
        #expect(result.apply.links == ["https://a", "https://mac", "https://phone"])
    }

    @Test("the counts and the Today view count only what is ready, as the Mac does")
    func counts() {
        let today = Day("2026-10-16")!
        let tasks = [
            TodoTask(id: 1, title: "Buy paint", due: today),
            TodoTask(id: 2, title: "Paint fence", due: today, dependsOn: [1]),
            TodoTask(id: 3, title: "Call plumber", status: .blocked, due: today.adding(days: -1)),
            TodoTask(id: 4, title: "Refund", due: today.adding(days: -2), waitingOn: "Airline", waitingSince: Date(timeIntervalSince1970: 0)),
        ]
        let counts = tasks.counts(today: today)
        #expect(counts.dueToday == 1 && counts.overdue == 0)
        let due = DueOverview(tasks: tasks, on: today)
        #expect(due.dueNow.map(\.id) == [1])
        #expect(due.waiting.map(\.id) == [4])
        #expect(due.held.map(\.id) == [3, 2], "most important, then oldest first")
        #expect(due.todaySections.map(\.kind) == [.today, .waiting])
        // The filter's Due today and Overdue are the same.
        let index = TaskIndex(tasks)
        #expect(tasks.filter { TaskFocus.dueToday.rule.matches($0, today: today, index: index) }.map(\.id) == [1])
        #expect(tasks.filter { TaskFocus.overdue.rule.matches($0, today: today, index: index) }.isEmpty)
    }
}
