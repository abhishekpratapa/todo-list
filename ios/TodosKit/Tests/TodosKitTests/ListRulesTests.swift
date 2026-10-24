import Foundation
import Testing
@testable import TodosKit

/// The cases the Mac's rules (src/query.js) and the command-line client's pass too,
/// in test/fixtures/query-cases.json at the top of the repository.
enum SharedCases {
    struct Case: Decodable, CustomTestStringConvertible {
        var name: String
        var tasks: String?
        var today: String?
        var filter: [String: String]?
        var sort: String?
        var view: String?
        var error: String?
        var expect: Expectation?
        var readiness: [String: Readiness]?

        var testDescription: String { name }
    }

    enum Expectation: Decodable {
        case ids([Int])
        case groups([String: [Int]])

        init(from decoder: Decoder) throws {
            if let ids = try? decoder.singleValueContainer().decode([Int].self) {
                self = .ids(ids)
            } else {
                self = .groups(try decoder.singleValueContainer().decode([String: [Int]].self))
            }
        }
    }

    /// What is worked out about one task.
    struct Readiness: Decodable, Equatable {
        var blockedBy: [Int]
        var dependents: [Int]
        var scheduled: Bool
        var ready: Bool
    }

    /// Texts and the minutes each reads as (nil when it is refused); minutes and how each is written.
    struct Estimates: Decodable {
        struct Reading: Decodable { var text: String; var minutes: Int?; var error: Bool? }
        struct Writing: Decodable { var minutes: Int; var text: String }
        var estimates: [Reading]
        var formats: [Writing]
    }

    static let file = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() // up to TodosKit
        .deletingLastPathComponent().deletingLastPathComponent() // up to the repository
        .appendingPathComponent("test/fixtures/query-cases.json")

    struct Fixture {
        var today: Day
        var sets: [String: [TodoTask]]
        var cases: [Case]
    }

    static let fixture: Fixture = {
        let data = try! Data(contentsOf: file)
        let json = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
        let defaults = json["defaults"] as! [String: Any]
        var sets: [String: [TodoTask]] = [:]
        for (name, list) in json["taskSets"] as! [String: [[String: Any]]] {
            sets[name] = list.map { own in
                // Each task is the defaults with its own fields on top, then read as the Mac's JSON.
                let task = defaults.merging(own) { _, mine in mine }
                return try! HubJSON.decoder().decode(TodoTask.self, from: JSONSerialization.data(withJSONObject: task))
            }
        }
        struct Cases: Decodable { var cases: [Case] }
        let cases = try! JSONDecoder().decode(Cases.self, from: data).cases
        return Fixture(today: Day(json["today"] as! String)!, sets: sets, cases: cases)
    }()
}

@Suite("The rules every client shares")
struct ListRulesTests {
    @Test("the shared cases", arguments: SharedCases.fixture.cases)
    func sharedCase(_ c: SharedCases.Case) throws {
        let fixture = SharedCases.fixture
        // Backwards, so nothing can pass by leaving the tasks in the order they came.
        let tasks = Array(fixture.sets[c.tasks ?? "board"]!.reversed())
        let today = c.today.flatMap(Day.init) ?? fixture.today
        switch c.error {
        case "sort":
            #expect(throws: ListRuleError.self) { try TaskSort(c.sort ?? "") }
            return
        case "filter":
            #expect(throws: ListRuleError.self) { try ListFilter(text: c.filter ?? [:]) }
            return
        case nil: break
        default: Issue.record("an error is \"sort\" or \"filter\", not \(c.error!)")
        }
        if let readiness = c.readiness {
            let index = TaskIndex(tasks)
            let dependents = index.dependents
            for (id, want) in readiness {
                let task = index.tasks[Int(id)!]!
                let got = SharedCases.Readiness(blockedBy: index.blockedBy(task), dependents: dependents[task.id] ?? [], scheduled: task.isScheduled(today: today), ready: index.isReady(task, today: today))
                #expect(got == want, "#\(id)")
            }
            return
        }
        switch (c.view, c.expect) {
        case ("today", .groups(let groups)?):
            // The Today view is built on DueOverview, which the widget shows.
            let due = DueOverview(tasks: tasks, on: today)
            let sections = due.todaySections
            for kind in [DueOverview.Kind.overdue, .today, .waiting] {
                #expect(sections.first { $0.kind == kind }?.tasks.map(\.id) ?? [] == groups[kind.rawValue], "\(kind)")
            }
            #expect(due.held.map(\.id) == groups["held"])
        case (nil, .ids(let ids)?):
            let filter = try ListFilter(text: c.filter ?? [:])
            let sort = try TaskSort(c.sort ?? "")
            #expect(tasks.filtered(by: filter, today: today).sorted(by: sort).map(\.id) == ids)
        default:
            Issue.record("a case is a list with ids, the \"today\" view with its groups, or readiness")
        }
    }

    @Test("the shared estimates")
    func estimates() throws {
        let file = try JSONDecoder().decode(SharedCases.Estimates.self, from: Data(contentsOf: SharedCases.file))
        #expect(file.estimates.count > 20 && file.formats.count > 5)
        for reading in file.estimates {
            if reading.error == true {
                #expect(throws: ListRuleError.self, "\(reading.text)") { try Estimate.parse(reading.text) }
            } else {
                #expect(try Estimate.parse(reading.text) == reading.minutes, "\(reading.text)")
            }
        }
        for writing in file.formats {
            #expect(Estimate.format(writing.minutes) == writing.text)
            #expect(try Estimate.parse(writing.text) == writing.minutes, "\(writing.text) reads back")
        }
        #expect(throws: ListRuleError(description: #"Invalid estimate "90". Expected a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours)."#)) {
            try Estimate.parse("90")
        }
    }

    @Test("there are enough cases for this to mean something")
    func enough() {
        #expect(SharedCases.fixture.cases.count > 50)
    }

    @Test("a sort reads and writes its text form, and is kept as that")
    func sortText() throws {
        let sort = try TaskSort(" Due , -PRIORITY ")
        #expect(sort.description == "due,-priority" && !sort.isDefault)
        #expect(try TaskSort("").isDefault && TaskSort.default.description == "default")
        let saved = try JSONEncoder().encode(sort)
        #expect(String(decoding: saved, as: UTF8.self) == #""due,-priority""#)
        #expect(try JSONDecoder().decode(TaskSort.self, from: saved) == sort)
        #expect(throws: ListRuleError(description: #"Unknown sort key "dew". Sort by any of: default, status, priority, due, start, waiting, created, updated, completed, title, project, id. Separate keys with commas, and put - in front of one to reverse it, as in "due,-priority"."#)) {
            try TaskSort("due,dew")
        }
    }
}
