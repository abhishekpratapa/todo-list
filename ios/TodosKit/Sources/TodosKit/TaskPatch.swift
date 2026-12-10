// A set of edits to a task: only the fields that change. Encodes to the body of
// PATCH /tasks/{id}, where a missing field means "leave alone" and null means "clear".

import Foundation

/// A new value for a field that can also be emptied.
public enum Clearable<Value: Sendable & Equatable>: Sendable, Equatable {
    case clear
    case set(Value)

    public init(_ value: Value?) {
        self = value.map(Clearable.set) ?? .clear
    }

    public var value: Value? {
        if case .set(let value) = self { return value }
        return nil
    }
}

/// The fields of a task that can be edited.
public enum TaskField: String, Sendable, CaseIterable, Codable {
    case title, notes, status, priority, assignee, tags, due, project
    case repeats = "repeat"
    case remindAt
    /// From API revision 8.
    case dependsOn, startDate
    case estimate = "estimateMinutes"
    case waitingOn, links
    /// From API revision 11.
    case key

    public var label: String {
        switch self {
        case .title: "Title"
        case .notes: "Notes"
        case .status: "Status"
        case .priority: "Priority"
        case .assignee: "Assignee"
        case .tags: "Tags"
        case .due: "Due date"
        case .project: "Project"
        case .repeats: "Repeat"
        case .remindAt: "Reminder"
        case .dependsOn: "Depends on"
        case .startDate: "Start date"
        case .estimate: "Estimate"
        case .waitingOn: "Waiting on"
        case .links: "Links"
        case .key: "Key"
        }
    }
}

public struct TaskPatch: Sendable, Equatable {
    public var title: String?
    public var notes: String?
    public var status: TaskStatus?
    public var priority: TaskPriority?
    public var assignee: TaskAssignee?
    public var tags: [String]?
    public var due: Clearable<Day>?
    public var project: Clearable<String>?
    public var repeats: Clearable<TaskRepeat>?
    public var remindAt: Clearable<Date>?
    /// The whole list of what the task depends on; [] empties it.
    public var dependsOn: [Int]?
    public var startDate: Clearable<Day>?
    /// In minutes.
    public var estimate: Clearable<Int>?
    public var waitingOn: Clearable<String>?
    /// The whole list of links; [] empties it.
    public var links: [String]?
    public var key: Clearable<String>?

    public init(
        title: String? = nil, notes: String? = nil, status: TaskStatus? = nil, priority: TaskPriority? = nil,
        assignee: TaskAssignee? = nil, tags: [String]? = nil, due: Clearable<Day>? = nil, project: Clearable<String>? = nil,
        repeats: Clearable<TaskRepeat>? = nil, remindAt: Clearable<Date>? = nil, dependsOn: [Int]? = nil, startDate: Clearable<Day>? = nil,
        estimate: Clearable<Int>? = nil, waitingOn: Clearable<String>? = nil, links: [String]? = nil,
        key: Clearable<String>? = nil
    ) {
        self.title = title
        self.notes = notes
        self.status = status
        self.priority = priority
        self.assignee = assignee
        self.tags = tags
        self.due = due
        self.project = project
        self.repeats = repeats
        self.remindAt = remindAt
        self.dependsOn = dependsOn
        self.startDate = startDate
        self.estimate = estimate
        self.waitingOn = waitingOn
        self.links = links
        self.key = key
    }

    /// The edits that turn `old` into `new`. Fields that are equal are left out.
    public init(from old: TodoTask, to new: TodoTask) {
        if new.title != old.title { title = new.title }
        if new.notes != old.notes { notes = new.notes }
        if new.status != old.status { status = new.status }
        if new.priority != old.priority { priority = new.priority }
        if new.assignee != old.assignee { assignee = new.assignee }
        if new.tags != old.tags { tags = new.tags }
        if new.due != old.due { due = Clearable(new.due) }
        if new.project != old.project { project = Clearable(new.project) }
        if new.repeats != old.repeats { repeats = Clearable(new.repeats) }
        if new.remindAt != old.remindAt { remindAt = Clearable(new.remindAt) }
        if new.dependsOn != old.dependsOn { dependsOn = new.dependsOn }
        if new.startDate != old.startDate { startDate = Clearable(new.startDate) }
        if new.estimateMinutes != old.estimateMinutes { estimate = Clearable(new.estimateMinutes) }
        if new.waitingOn != old.waitingOn { waitingOn = Clearable(new.waitingOn) }
        if new.links != old.links { links = new.links }
        if new.key != old.key { key = Clearable(new.key) }
    }

    public var fields: [TaskField] {
        var out: [TaskField] = []
        if title != nil { out.append(.title) }
        if notes != nil { out.append(.notes) }
        if status != nil { out.append(.status) }
        if priority != nil { out.append(.priority) }
        if assignee != nil { out.append(.assignee) }
        if tags != nil { out.append(.tags) }
        if due != nil { out.append(.due) }
        if project != nil { out.append(.project) }
        if repeats != nil { out.append(.repeats) }
        if remindAt != nil { out.append(.remindAt) }
        if dependsOn != nil { out.append(.dependsOn) }
        if startDate != nil { out.append(.startDate) }
        if estimate != nil { out.append(.estimate) }
        if waitingOn != nil { out.append(.waitingOn) }
        if links != nil { out.append(.links) }
        if key != nil { out.append(.key) }
        return out
    }

    public var isEmpty: Bool { fields.isEmpty }

    /// The task as it will look once these edits are applied, for showing them straight away.
    /// `rev`, the history and the completion time are the Mac's to set and are left alone.
    /// When it starts or stops waiting, when that was is shown as now until the Mac says.
    public func applied(to task: TodoTask) -> TodoTask {
        var t = task
        if let title { t.title = title }
        if let notes { t.notes = notes }
        if let status { t.status = status }
        if let priority { t.priority = priority }
        if let assignee { t.assignee = assignee }
        if let tags { t.tags = tags }
        if let due { t.due = due.value }
        if let project { t.project = project.value }
        if let repeats { t.repeats = repeats.value }
        if let remindAt { t.remindAt = remindAt.value }
        if let dependsOn { t.dependsOn = dependsOn }
        if let startDate { t.startDate = startDate.value }
        if let estimate { t.estimateMinutes = estimate.value }
        if let waitingOn {
            if waitingOn.value == nil { t.waitingSince = nil } else if task.waitingOn == nil { t.waitingSince = Date() }
            t.waitingOn = waitingOn.value
        }
        if let links { t.links = links }
        if let key { t.key = key.value }
        return t
    }
}

extension TaskPatch: Codable {
    private typealias Key = TaskField

    private struct Keys: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(_ field: TaskField) { stringValue = field.rawValue }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(title, forKey: Keys(.title))
        try c.encodeIfPresent(notes, forKey: Keys(.notes))
        try c.encodeIfPresent(status, forKey: Keys(.status))
        try c.encodeIfPresent(priority, forKey: Keys(.priority))
        try c.encodeIfPresent(assignee, forKey: Keys(.assignee))
        try c.encodeIfPresent(tags, forKey: Keys(.tags))
        try Self.encode(due, .due, into: &c)
        try Self.encode(project, .project, into: &c)
        try Self.encode(repeats, .repeats, into: &c)
        try Self.encode(remindAt, .remindAt, into: &c)
        try c.encodeIfPresent(dependsOn, forKey: Keys(.dependsOn))
        try Self.encode(startDate, .startDate, into: &c)
        try Self.encode(estimate, .estimate, into: &c)
        try Self.encode(waitingOn, .waitingOn, into: &c)
        try c.encodeIfPresent(links, forKey: Keys(.links))
        try Self.encode(key, .key, into: &c)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        title = try c.decodeIfPresent(String.self, forKey: Keys(.title))
        notes = try c.decodeIfPresent(String.self, forKey: Keys(.notes))
        status = try c.decodeIfPresent(TaskStatus.self, forKey: Keys(.status))
        priority = try c.decodeIfPresent(TaskPriority.self, forKey: Keys(.priority))
        assignee = try c.decodeIfPresent(TaskAssignee.self, forKey: Keys(.assignee))
        tags = try c.decodeIfPresent([String].self, forKey: Keys(.tags))
        due = try Self.decode(Day.self, .due, from: c)
        project = try Self.decode(String.self, .project, from: c)
        repeats = try Self.decode(TaskRepeat.self, .repeats, from: c)
        remindAt = try Self.decode(Date.self, .remindAt, from: c)
        dependsOn = try c.decodeIfPresent([Int].self, forKey: Keys(.dependsOn))
        startDate = try Self.decode(Day.self, .startDate, from: c)
        estimate = try Self.decode(Int.self, .estimate, from: c)
        waitingOn = try Self.decode(String.self, .waitingOn, from: c)
        links = try c.decodeIfPresent([String].self, forKey: Keys(.links))
        key = try Self.decode(String.self, .key, from: c)
    }

    private static func encode<V: Encodable>(_ value: Clearable<V>?, _ field: TaskField, into c: inout KeyedEncodingContainer<Keys>) throws {
        switch value {
        case nil: break
        case .clear: try c.encodeNil(forKey: Keys(field))
        case .set(let v): try c.encode(v, forKey: Keys(field))
        }
    }

    private static func decode<V: Decodable>(_ type: V.Type, _ field: TaskField, from c: KeyedDecodingContainer<Keys>) throws -> Clearable<V>? {
        let key = Keys(field)
        guard c.contains(key) else { return nil }
        return try c.decodeNil(forKey: key) ? .clear : .set(c.decode(V.self, forKey: key))
    }
}
