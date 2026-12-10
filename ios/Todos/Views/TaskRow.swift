// One task in the list.

import SwiftUI
import TodosKit

struct TaskRow: View {
    @Environment(AppModel.self) private var model
    var task: TodoTask
    /// This iPhone has changes to it that haven't reached the Mac.
    var isWaiting = false
    /// One of those changes can't go further until the user decides.
    var needsAttention = false

    var body: some View {
        let today = Day.today()
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Button {
                Task {
                    if task.status == .done { await model.update(task.id, TaskPatch(status: .todo)) } else { await model.complete(task.id) }
                }
            } label: {
                Image(systemName: task.status.symbol)
                    .font(.title3)
                    .foregroundStyle(task.status.tint)
            }
            .buttonStyle(.borderless)
            .accessibilityHidden(true) // VoiceOver gets "Done" as an action on the row instead

            VStack(alignment: .leading, spacing: 4) {
                Text(task.title)
                    .font(.body)
                    .strikethrough(task.status == .done)
                    .foregroundStyle(task.status == .done ? .secondary : .primary)
                if let details = details(today) {
                    details
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            if task.copyCount > 0 {
                // Another version of its title or notes, kept by sync, to choose from.
                Image(systemName: "square.on.square")
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
            if needsAttention {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(.orange)
            } else if isWaiting {
                Image(systemName: "clock")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if task.priority == .high, task.status.isOpen {
                Image(systemName: "exclamationmark")
                    .font(.footnote.weight(.bold))
                    .foregroundStyle(.red)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(TaskSpeech.summary(task, today: today, blockedBy: model.taskIndex.blockedBy(task)) + (task.copyCount > 0 ? ", has another version to choose from" : "") + (needsAttention ? ", a change needs your decision" : isWaiting ? ", changes waiting to be sent" : ""))
    }

    /// The small print under the title, as one piece of text so it wraps at large type sizes.
    private func details(_ today: Day) -> Text? {
        var parts: [Text] = []
        // What holds it up: other tasks, someone or something outside the list, or a start date still to come.
        if task.status.isOpen {
            let blockers = model.taskIndex.blockedBy(task)
            if !blockers.isEmpty {
                parts.append(Text("\(Image(systemName: "lock")) Blocked by \(blockers.count == 1 ? "#\(blockers[0])" : "\(blockers.count)")").foregroundStyle(.red))
            }
            if task.waitingOn != nil {
                let days = TaskSpeech.daysWaiting(task, today: today)
                parts.append(Text("\(Image(systemName: "hourglass")) Waiting\(days > 0 ? " \(days)d" : "")").foregroundStyle(.orange))
            }
            if task.isScheduled(today: today), let start = task.startDate {
                parts.append(Text("\(Image(systemName: "clock")) Starts \(start.label(relativeTo: today))"))
            }
        }
        if let due = task.due {
            let text = Text("\(Image(systemName: "calendar")) \(due.label(relativeTo: today))")
            parts.append(task.isOverdue(on: today) ? text.foregroundStyle(.red) : text)
        }
        if task.remindAt != nil, task.remindedAt == nil, task.status.isOpen { parts.append(Text(Image(systemName: "bell"))) }
        if task.repeats != nil { parts.append(Text(Image(systemName: "repeat"))) }
        if let project = task.project { parts.append(Text("#\(project)")) }
        if !task.subtasks.isEmpty { parts.append(Text("\(Image(systemName: "checklist")) \(task.subtasksDone)/\(task.subtasks.count)")) }
        if task.commentCount > 0 { parts.append(Text("\(Image(systemName: "bubble")) \(task.commentCount)")) }
        if task.assignee == .claude { parts.append(Text("\(Image(systemName: "sparkles")) Claude").foregroundStyle(Color.accentColor)) }
        guard var line = parts.first else { return nil }
        for part in parts.dropFirst() { line = Text("\(line)  ·  \(part)") }
        return line
    }
}

enum TaskSpeech {
    /// Whole days a task has been waiting, counted in local days.
    static func daysWaiting(_ task: TodoTask, today: Day) -> Int {
        task.waitingSince.map { today.days(since: Day($0)) } ?? 0
    }

    /// What VoiceOver reads for a task in the list. `blockedBy` is the unfinished tasks it waits on.
    static func summary(_ task: TodoTask, today: Day, blockedBy: [Int] = []) -> String {
        var parts = [task.title, task.status.label]
        if task.status.isOpen {
            if !blockedBy.isEmpty { parts.append(blockedBy.count == 1 ? "waits on task \(blockedBy[0])" : "waits on \(blockedBy.count) tasks") }
            if let waitingOn = task.waitingOn { parts.append("waiting on \(waitingOn)") }
            if task.isScheduled(today: today), let start = task.startDate { parts.append("starts \(start.label(relativeTo: today))") }
        }
        if task.priority != .medium { parts.append("\(task.priority.label) priority") }
        if let due = task.due {
            parts.append((task.isOverdue(on: today) ? "overdue, was due " : "due ") + due.label(relativeTo: today))
        }
        if let project = task.project { parts.append("project \(project)") }
        if !task.subtasks.isEmpty { parts.append("\(task.subtasksDone) of \(task.subtasks.count) subtasks done") }
        if task.commentCount > 0 { parts.append(task.commentCount == 1 ? "1 comment" : "\(task.commentCount) comments") }
        if task.repeats != nil { parts.append("repeats") }
        if task.assignee == .claude { parts.append("assigned to Claude") }
        return parts.joined(separator: ", ")
    }
}
