// A change made on this iPhone that the Mac has not accepted yet.
//
// Every change goes through here, online or not: it is saved, shown straight away
// on top of the last list the Mac sent, and then sent. If the Mac can't be
// reached it waits; nothing is ever dropped without the user deciding so.

import Foundation

public struct PendingChange: Codable, Sendable, Identifiable, Equatable {
    public enum Kind: Codable, Sendable, Equatable {
        /// A line of quick capture. The Mac reads it when it arrives, so there is one parser.
        case capture(line: String)
        /// Edited fields. `base` holds the same fields as they were before the edit, which
        /// is what lets a later conflict be told apart from an unrelated change.
        case update(task: Int, baseRev: Int, base: TaskPatch, patch: TaskPatch)
        case complete(task: Int)
        case delete(task: Int, baseRev: Int)
        case comment(task: Int, text: String)
        /// `localID` stands in for the subtask's id until the Mac assigns one. It is negative.
        case addSubtask(task: Int, title: String, localID: Int)
        case setSubtask(task: Int, subtask: Int, done: Bool)
        case renameSubtask(task: Int, subtask: Int, title: String)
        case removeSubtask(task: Int, subtask: Int)
        /// Put back a task that was deleted on the Mac while this iPhone had changes for it.
        case restore(task: TodoTask)
        /// A new task with a title and notes exactly as given, not parsed as a line: what the share sheet adds.
        case add(title: String, notes: String)
        /// A habit, or one slot of it, checked in. `day` is the habit day it is for; `at`
        /// and `zone` are when and where it was tapped, so the Mac can judge it as of then.
        /// `name` is the habit's, for saying what is waiting.
        case checkIn(habit: Int, name: String, slot: String?, day: Day, at: Date, zone: String, source: HabitSource, backfilled: Bool)
        /// Check-ins taken back: ones the Mac has (`checkins`) and ones made here that it
        /// may not have yet (`keys`, the ids of those changes).
        case undoCheckIn(habit: Int, name: String, slot: String?, day: Day, checkins: [Int], keys: [UUID], at: Date)
        /// A rest day (for a habit counted in weeks, a rest week).
        case skipHabit(habit: Int, name: String, day: Day, at: Date, zone: String, reason: String?)
        case undoSkip(habit: Int, name: String, day: Day, at: Date, zone: String)
        /// A pre-habit tried, done or missed, on `day`; `at` and `zone` are when and where it
        /// was logged, and `details` the place, conditions, tags and note, if any. Like a
        /// check-in it is only ever added: the latest for a day is the one that counts.
        case attempt(aspiration: Int, name: String, outcome: AttemptOutcome, day: Day, at: Date, zone: String, details: AttemptDetails, backfilled: Bool)
        /// Attempts taken back: ones the Mac has (`attempts`) and ones made here that it may
        /// not have yet (`keys`, the ids of those changes).
        case undoAttempt(aspiration: Int, name: String, day: Day, attempts: [Int], keys: [UUID], at: Date)
        /// "I'd like to …": a wish said, counted towards `aspiration` if one is named, else
        /// towards whichever the Mac matches it to. The Mac's answer is kept to be shown.
        case wish(text: String, aspiration: Int?, at: Date, zone: String)
    }

    public enum State: Codable, Sendable, Equatable {
        /// Not sent yet, or the Mac couldn't be reached.
        case waiting
        /// The task changed on the Mac in a way that overlaps this change. `theirs` is the Mac's task.
        case conflict(theirs: TodoTask)
        /// The task was deleted on the Mac. `last` is the task as this iPhone last saw it.
        case taskDeleted(last: TodoTask?)
        /// The Mac refused the change. `message` is its explanation.
        case rejected(message: String)
    }

    /// Also the change's idempotency key: sending it twice changes things once.
    public let id: UUID
    /// When the change was made. Changes are sent in this order.
    public let createdAt: Date
    public var kind: Kind
    public var state: State

    public init(id: UUID = UUID(), createdAt: Date = Date(), kind: Kind, state: State = .waiting) {
        self.id = id
        self.createdAt = createdAt
        self.kind = kind
        self.state = state
    }

    /// The task this change is for. Nil for a capture, which makes a new one.
    public var taskID: Int? {
        switch kind {
        case .capture, .restore, .add, .checkIn, .undoCheckIn, .skipHabit, .undoSkip, .attempt, .undoAttempt, .wish: nil
        case .update(let task, _, _, _), .complete(let task), .delete(let task, _), .comment(let task, _),
             .addSubtask(let task, _, _), .setSubtask(let task, _, _), .renameSubtask(let task, _, _), .removeSubtask(let task, _): task
        }
    }

    /// The habit this change is for, if it is about a habit.
    public var habitID: Int? {
        switch kind {
        case .checkIn(let habit, _, _, _, _, _, _, _), .undoCheckIn(let habit, _, _, _, _, _, _),
             .skipHabit(let habit, _, _, _, _, _), .undoSkip(let habit, _, _, _, _): habit
        default: nil
        }
    }

    /// The habit's name, as it was when the change was made.
    public var habitName: String? {
        switch kind {
        case .checkIn(_, let name, _, _, _, _, _, _), .undoCheckIn(_, let name, _, _, _, _, _),
             .skipHabit(_, let name, _, _, _, _), .undoSkip(_, let name, _, _, _): name
        default: nil
        }
    }

    /// The aspiration this change is for, if it is about one already on the Mac.
    public var aspirationID: Int? {
        switch kind {
        case .attempt(let aspiration, _, _, _, _, _, _, _), .undoAttempt(let aspiration, _, _, _, _, _): aspiration
        case .wish(_, let aspiration, _, _): aspiration
        default: nil
        }
    }

    /// The aspiration's title, as it was when the change was made; for a wish, what was said.
    public var aspirationName: String? {
        switch kind {
        case .attempt(_, let name, _, _, _, _, _, _), .undoAttempt(_, let name, _, _, _, _): name
        case .wish(let text, _, _, _): text
        default: nil
        }
    }

    /// True for a wish, an attempt or an attempt taken back: changes that are neither a task's nor a habit's.
    public var isAboutAspirations: Bool {
        switch kind {
        case .attempt, .undoAttempt, .wish: true
        default: false
        }
    }

    public var isWaiting: Bool { state == .waiting }

    /// True when it can't go any further until the user decides something.
    public var needsAttention: Bool { !isWaiting }

    /// The line of a capture.
    public var capturedLine: String? {
        if case .capture(let line) = kind { return line }
        return nil
    }

    /// What the change does, in a few words: "Edit title and due date", "Add a comment".
    public var summary: String {
        switch kind {
        case .capture(let line): "Add “\(line)”"
        case .update(_, _, _, let patch): "Edit " + patch.fields.map { $0.label.lowercased() }.formatted(.list(type: .and))
        case .complete: "Mark as done"
        case .delete: "Delete"
        case .comment: "Add a comment"
        case .addSubtask(_, let title, _): "Add subtask “\(title)”"
        case .setSubtask(_, _, let done): done ? "Check off a subtask" : "Uncheck a subtask"
        case .renameSubtask: "Rename a subtask"
        case .removeSubtask: "Remove a subtask"
        case .restore(let task): "Put back “\(task.title)”"
        case .add(let title, _): "Add “\(title)”"
        case .checkIn(_, _, let slot, _, _, _, _, let backfilled): "Check in\(slot.map { " (\($0))" } ?? "")\(backfilled ? " for yesterday" : "")"
        case .undoCheckIn: "Undo a check-in"
        case .skipHabit: "Skip a day"
        case .undoSkip: "Undo a skipped day"
        case .attempt(_, _, let outcome, _, _, _, _, let backfilled): "Log \(outcome == .done ? "done" : "missed")\(backfilled ? " for yesterday" : "")"
        case .undoAttempt: "Take back an attempt"
        case .wish(let text, _, _, _): "Say a wish: “\(text)”"
        }
    }
}

/// What an attempt can say besides done or missed. All of it is optional.
public struct AttemptDetails: Codable, Sendable, Hashable {
    public var place: String?
    /// Tracked conditions, yes or no: "slept well": true.
    public var conditions: [String: Bool]
    /// Free tags: what got in the way, or anything else going on.
    public var tags: [String]
    public var note: String?

    public init(place: String? = nil, conditions: [String: Bool] = [:], tags: [String] = [], note: String? = nil) {
        self.place = place
        self.conditions = conditions
        self.tags = tags
        self.note = note
    }

    public var isEmpty: Bool { place == nil && conditions.isEmpty && tags.isEmpty && note == nil }
}

extension TodoTask {
    /// This task with a waiting change applied, the way it will look once the Mac accepts it.
    /// Returns nil if the change deletes the task.
    func applying(_ change: PendingChange, clientName: String) -> TodoTask? {
        var task = self
        switch change.kind {
        case .capture, .restore, .add, .checkIn, .undoCheckIn, .skipHabit, .undoSkip, .attempt, .undoAttempt, .wish:
            break
        case .update(_, _, _, let patch):
            task = patch.applied(to: task)
        case .complete:
            task.status = .done
        case .delete:
            return nil
        case .comment(_, let text):
            task.activity?.append(ActivityEntry(at: change.createdAt, by: "me", kind: .comment, text: text, via: clientName))
            if task.comments != nil || task.activity == nil { task.comments = (task.comments ?? 0) + 1 }
        case .addSubtask(_, let title, let localID):
            task.subtasks.append(Subtask(id: localID, title: title, done: false))
        case .setSubtask(_, let subtask, let done):
            if let index = task.subtasks.firstIndex(where: { $0.id == subtask }) { task.subtasks[index].done = done }
        case .renameSubtask(_, let subtask, let title):
            if let index = task.subtasks.firstIndex(where: { $0.id == subtask }) { task.subtasks[index].title = title }
        case .removeSubtask(_, let subtask):
            task.subtasks.removeAll { $0.id == subtask }
        }
        return task
    }
}

extension [TodoTask] {
    /// The list as it should be shown: what the Mac last sent, with this iPhone's waiting
    /// changes on top. Changes that need attention (a conflict, a refusal) are left off,
    /// so the task shows the Mac's version until the user decides.
    public func applying(_ changes: [PendingChange], clientName: String = HubClient.defaultClientName) -> [TodoTask] {
        var byTask: [Int: [PendingChange]] = [:]
        for change in changes where change.isWaiting {
            if let id = change.taskID { byTask[id, default: []].append(change) }
        }
        guard !byTask.isEmpty else { return self }
        return compactMap { task in
            guard let mine = byTask[task.id] else { return task }
            var shown: TodoTask? = task
            for change in mine { shown = shown?.applying(change, clientName: clientName) }
            return shown
        }
    }
}

extension TodoTask {
    /// One task as it should be shown. Nil if a waiting change deletes it.
    public func applying(_ changes: [PendingChange], clientName: String = HubClient.defaultClientName) -> TodoTask? {
        [self].applying(changes, clientName: clientName).first
    }
}
