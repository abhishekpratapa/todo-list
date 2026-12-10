// The task model, as the Todos app on the Mac sends it (docs/openapi.json).

import Foundation

public enum TaskStatus: String, Codable, Sendable, CaseIterable, Hashable {
    case todo
    case inProgress = "in_progress"
    case blocked
    case done

    public var label: String {
        switch self {
        case .todo: "To do"
        case .inProgress: "In progress"
        case .blocked: "Blocked"
        case .done: "Done"
        }
    }

    public var isOpen: Bool { self != .done }
}

public enum TaskPriority: String, Codable, Sendable, CaseIterable, Hashable {
    case high, medium, low

    public var label: String { rawValue.capitalized }
}

public enum TaskAssignee: String, Codable, Sendable, CaseIterable, Hashable {
    case me, claude

    public var label: String { self == .me ? "Me" : "Claude" }
}

public enum TaskRepeat: String, Codable, Sendable, CaseIterable, Hashable {
    case daily, weekdays, weekly, biweekly, monthly, yearly

    public var label: String {
        switch self {
        case .daily: "Daily"
        case .weekdays: "Every weekday"
        case .weekly: "Weekly"
        case .biweekly: "Every 2 weeks"
        case .monthly: "Monthly"
        case .yearly: "Yearly"
        }
    }
}

public struct Subtask: Codable, Sendable, Hashable, Identifiable {
    public var id: Int
    public var title: String
    public var done: Bool

    public init(id: Int, title: String, done: Bool) {
        self.id = id
        self.title = title
        self.done = done
    }
}

/// One line of a task's history: a change ("event") or a comment.
public struct ActivityEntry: Codable, Sendable, Hashable {
    public enum Kind: String, Codable, Sendable {
        case event, comment
    }

    public var at: Date
    /// "me", or the Claude session that did it, e.g. "Claude Code · my-repo".
    public var by: String
    public var kind: Kind
    public var text: String
    /// The device or client, when the change did not come from the Mac app itself.
    public var via: String?

    public init(at: Date, by: String, kind: Kind, text: String, via: String? = nil) {
        self.at = at
        self.by = by
        self.kind = kind
        self.text = text
        self.via = via
    }

    /// "You", "You · iPhone", "Claude Code · my-repo".
    public var author: String {
        let who = by == "me" ? "You" : by
        return via.map { "\(who) · \($0)" } ?? who
    }
}

/// A task. Named TodoTask because Swift's own `Task` is taken.
public struct TodoTask: Codable, Sendable, Hashable, Identifiable {
    public var id: Int
    /// Goes up by one with every change to the task, whoever makes it.
    public var rev: Int
    public var title: String
    /// Markdown.
    public var notes: String
    public var status: TaskStatus
    public var priority: TaskPriority
    public var due: Day?
    public var project: String?
    public var tags: [String]
    public var assignee: TaskAssignee
    public var subtasks: [Subtask]
    public var repeats: TaskRepeat?
    public var remindAt: Date?
    public var remindedAt: Date?
    public var createdBy: String
    public var createdAt: Date
    public var updatedAt: Date
    public var completedAt: Date?
    /// The history. Lists leave it out and send `comments` instead.
    public var activity: [ActivityEntry]?
    /// How many comments there are. Only in lists.
    public var comments: Int?
    /// The tasks this one waits on: it isn't ready until each is done. From API revision 8,
    /// like the four fields after it; a Mac before that sends none of them.
    public var dependsOn: [Int]
    /// The day work can start. Until then the task is scheduled, not ready.
    public var startDate: Day?
    /// How long it should take, in minutes (see Estimate).
    public var estimateMinutes: Int?
    /// Someone or something outside the list the task waits for, and since when.
    public var waitingOn: String?
    public var waitingSince: Date?
    /// URLs, and paths to files on the Mac.
    public var links: [String]
    /// A name another program gave the task so it can find it again ("mail-1799…").
    /// From API revision 11; nil when it has none.
    public var key: String?
    /// How this iPhone names the task: "23", or "~4" while the Mac hasn't numbered it
    /// (`id` is then -4). From API revision 10, on a device only.
    public var ref: String?
    /// The provisional number ("~4") it had here before the Mac numbered it.
    public var was: String?
    /// Values of its title or notes that a later edit on another device replaced
    /// without knowing of them, kept to be settled (docs/SYNC.md, section 6).
    public var conflicts: [ConflictCopy]
    /// How many conflict copies it has: lists send this rather than the copies.
    public var copies: Int?

    enum CodingKeys: String, CodingKey {
        case id, rev, title, notes, status, priority, due, project, tags, assignee, subtasks
        case repeats = "repeat"
        case remindAt, remindedAt, createdBy, createdAt, updatedAt, completedAt, activity, comments
        case dependsOn, startDate, estimateMinutes, waitingOn, waitingSince, links, key
        case ref, was, conflicts, copies
    }

    /// Whether the Mac hasn't numbered it yet.
    public var isProvisional: Bool { id < 0 }

    /// "#23", or "~4" while it waits for its number.
    public var label: String { id < 0 ? "~\(-id)" : "#\(id)" }

    /// How many conflict copies wait to be settled.
    public var copyCount: Int { max(copies ?? 0, conflicts.count) }

    public init(
        id: Int, rev: Int = 1, title: String, notes: String = "", status: TaskStatus = .todo, priority: TaskPriority = .medium,
        due: Day? = nil, project: String? = nil, tags: [String] = [], assignee: TaskAssignee = .me, subtasks: [Subtask] = [],
        repeats: TaskRepeat? = nil, remindAt: Date? = nil, remindedAt: Date? = nil, createdBy: String = "me",
        createdAt: Date = Date(timeIntervalSince1970: 0), updatedAt: Date = Date(timeIntervalSince1970: 0), completedAt: Date? = nil,
        activity: [ActivityEntry]? = nil, comments: Int? = nil, dependsOn: [Int] = [], startDate: Day? = nil, estimateMinutes: Int? = nil,
        waitingOn: String? = nil, waitingSince: Date? = nil, links: [String] = [], key: String? = nil
    ) {
        self.id = id
        self.rev = rev
        self.title = title
        self.notes = notes
        self.status = status
        self.priority = priority
        self.due = due
        self.project = project
        self.tags = tags
        self.assignee = assignee
        self.subtasks = subtasks
        self.repeats = repeats
        self.remindAt = remindAt
        self.remindedAt = remindedAt
        self.createdBy = createdBy
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.completedAt = completedAt
        self.activity = activity
        self.comments = comments
        self.dependsOn = dependsOn
        self.startDate = startDate
        self.estimateMinutes = estimateMinutes
        self.waitingOn = waitingOn
        self.waitingSince = waitingSince
        self.links = links
        self.key = key
        ref = nil
        was = nil
        conflicts = []
        copies = nil
    }

    // Written out so the fields that came with API revision 8 can be missing: from a Mac
    // before it, and in a list this iPhone kept on disk before it learned of them.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        rev = try c.decode(Int.self, forKey: .rev)
        title = try c.decode(String.self, forKey: .title)
        notes = try c.decode(String.self, forKey: .notes)
        status = try c.decode(TaskStatus.self, forKey: .status)
        priority = try c.decode(TaskPriority.self, forKey: .priority)
        due = try c.decodeIfPresent(Day.self, forKey: .due)
        project = try c.decodeIfPresent(String.self, forKey: .project)
        tags = try c.decode([String].self, forKey: .tags)
        assignee = try c.decode(TaskAssignee.self, forKey: .assignee)
        subtasks = try c.decode([Subtask].self, forKey: .subtasks)
        repeats = try c.decodeIfPresent(TaskRepeat.self, forKey: .repeats)
        remindAt = try c.decodeIfPresent(Date.self, forKey: .remindAt)
        remindedAt = try c.decodeIfPresent(Date.self, forKey: .remindedAt)
        createdBy = try c.decode(String.self, forKey: .createdBy)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        updatedAt = try c.decode(Date.self, forKey: .updatedAt)
        completedAt = try c.decodeIfPresent(Date.self, forKey: .completedAt)
        activity = try c.decodeIfPresent([ActivityEntry].self, forKey: .activity)
        comments = try c.decodeIfPresent(Int.self, forKey: .comments)
        dependsOn = try c.decodeIfPresent([Int].self, forKey: .dependsOn) ?? []
        startDate = try c.decodeIfPresent(Day.self, forKey: .startDate)
        estimateMinutes = try c.decodeIfPresent(Int.self, forKey: .estimateMinutes)
        waitingOn = try c.decodeIfPresent(String.self, forKey: .waitingOn)
        waitingSince = try c.decodeIfPresent(Date.self, forKey: .waitingSince)
        links = try c.decodeIfPresent([String].self, forKey: .links) ?? []
        key = try c.decodeIfPresent(String.self, forKey: .key)
        ref = try c.decodeIfPresent(String.self, forKey: .ref)
        was = try c.decodeIfPresent(String.self, forKey: .was)
        conflicts = try c.decodeIfPresent([ConflictCopy].self, forKey: .conflicts) ?? []
        copies = try c.decodeIfPresent(Int.self, forKey: .copies)
    }

    // Written out so a task kept from before revision 10 reads back the same: the new
    // fields are left out when they hold nothing.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(rev, forKey: .rev)
        try c.encode(title, forKey: .title)
        try c.encode(notes, forKey: .notes)
        try c.encode(status, forKey: .status)
        try c.encode(priority, forKey: .priority)
        try c.encodeIfPresent(due, forKey: .due)
        try c.encodeIfPresent(project, forKey: .project)
        try c.encode(tags, forKey: .tags)
        try c.encode(assignee, forKey: .assignee)
        try c.encode(subtasks, forKey: .subtasks)
        try c.encodeIfPresent(repeats, forKey: .repeats)
        try c.encodeIfPresent(remindAt, forKey: .remindAt)
        try c.encodeIfPresent(remindedAt, forKey: .remindedAt)
        try c.encode(createdBy, forKey: .createdBy)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(completedAt, forKey: .completedAt)
        try c.encodeIfPresent(activity, forKey: .activity)
        try c.encodeIfPresent(comments, forKey: .comments)
        try c.encode(dependsOn, forKey: .dependsOn)
        try c.encodeIfPresent(startDate, forKey: .startDate)
        try c.encodeIfPresent(estimateMinutes, forKey: .estimateMinutes)
        try c.encodeIfPresent(waitingOn, forKey: .waitingOn)
        try c.encodeIfPresent(waitingSince, forKey: .waitingSince)
        try c.encode(links, forKey: .links)
        try c.encodeIfPresent(key, forKey: .key)
        try c.encodeIfPresent(ref, forKey: .ref)
        try c.encodeIfPresent(was, forKey: .was)
        if !conflicts.isEmpty { try c.encode(conflicts, forKey: .conflicts) }
        try c.encodeIfPresent(copies, forKey: .copies)
    }

    /// How many comments the task has. A list says so directly; otherwise they are counted from the history.
    public var commentCount: Int {
        comments ?? activity?.filter { $0.kind == .comment }.count ?? 0
    }

    public var subtasksDone: Int { subtasks.filter(\.done).count }

    public func isOverdue(on today: Day) -> Bool {
        guard let due, status.isOpen else { return false }
        return due < today
    }

    public func isDueToday(_ today: Day) -> Bool {
        status.isOpen && due == today
    }
}

/// A value of a task's title or notes that another device set, replaced by a later
/// edit made without knowing of it (API revision 10, docs/SYNC.md section 6).
public struct ConflictCopy: Codable, Sendable, Hashable, Identifiable {
    public var id: Int
    /// "title" or "notes".
    public var field: String
    /// The value that was replaced.
    public var value: String
    public var by: String?
    public var via: String?
    /// The device it was set on.
    public var device: String?
    public var at: Date?
    public var uid: String?

    public init(id: Int, field: String, value: String, by: String? = nil, via: String? = nil, device: String? = nil, at: Date? = nil, uid: String? = nil) {
        self.id = id
        self.field = field
        self.value = value
        self.by = by
        self.via = via
        self.device = device
        self.at = at
        self.uid = uid
    }

    /// "You · iPhone", "Claude Code · my-repo".
    public var author: String {
        let who = by == nil || by == "me" ? "You" : by!
        return via.map { "\(who) · \($0)" } ?? who
    }
}

/// A deleted task, as `GET /tasks?deleted=true` lists it (API revision 10).
public struct DeletedTask: Codable, Sendable, Hashable, Identifiable {
    public var id: Int
    public var title: String
    public var deletedAt: Date?
    public var by: String?
    public var via: String?
    /// Changes made to it elsewhere after it was deleted.
    public var edits: Int?
}

/// The counts on the Mac dashboard's tiles.
public struct Counts: Codable, Sendable, Equatable {
    public var open: Int
    public var inProgress: Int
    public var blocked: Int
    public var overdue: Int
    public var dueToday: Int
    public var claude: Int
    public var doneThisWeek: Int

    enum CodingKeys: String, CodingKey {
        case open, blocked, overdue, claude
        case inProgress = "in_progress"
        case dueToday = "due_today"
        case doneThisWeek = "done_7d"
    }

    public init(open: Int, inProgress: Int, blocked: Int, overdue: Int, dueToday: Int, claude: Int, doneThisWeek: Int) {
        self.open = open
        self.inProgress = inProgress
        self.blocked = blocked
        self.overdue = overdue
        self.dueToday = dueToday
        self.claude = claude
        self.doneThisWeek = doneThisWeek
    }
}

/// How the Mac read a line of quick capture: the title, and only the fields the line set.
public struct ParsedCapture: Codable, Sendable, Equatable {
    public struct Fields: Codable, Sendable, Equatable {
        public var due: Day?
        public var priority: TaskPriority?
        public var project: String?
        public var tags: [String]?
        public var assignee: TaskAssignee?
        public var repeats: TaskRepeat?
        public var remindAt: Date?

        enum CodingKeys: String, CodingKey {
            case due, priority, project, tags, assignee, remindAt
            case repeats = "repeat"
        }
    }

    public var title: String
    public var fields: Fields
}
