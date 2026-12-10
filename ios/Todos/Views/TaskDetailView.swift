// One task: everything about it, and every way to change it. Each control saves as
// soon as it changes, like the drawer in the Mac app.

import SwiftUI
import TodosKit

struct TaskDetailView: View {
    @Environment(AppModel.self) private var model
    var taskID: Int

    var body: some View {
        Group {
            if let task = model.task(taskID) {
                TaskDetailForm(task: task)
            } else {
                ContentUnavailableView("Task Not Found", systemImage: "questionmark.circle", description: Text("It may have been deleted on your Mac. Deleted tasks are kept in Sync → Recently Deleted."))
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.open(taskID) }
    }
}

private struct TaskDetailForm: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var task: TodoTask

    @State private var editingNotes = false
    @State private var newSubtask = ""
    @State private var newComment = ""
    @State private var renaming: Subtask?
    @State private var renamedTitle = ""
    @State private var confirmingDelete = false
    @State private var showingHistory = false
    @State private var choosingDependency = false
    @State private var newLink = ""
    @FocusState private var commentFocused: Bool

    private func update(_ patch: TaskPatch) {
        Task { await model.update(task.id, patch) }
    }

    var body: some View {
        Form {
            if model.needsAttention(task.id) {
                Section {
                    Button { model.isShowingSync = true } label: {
                        Label("A change you made needs your decision", systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                    }
                }
            } else if model.hasWaitingChanges(task.id) {
                Section {
                    Label("Your changes are saved here and will be sent when your Mac can be reached.", systemImage: "clock")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            Section {
                CommitField(prompt: "Title", value: task.title, axis: .vertical) { title in
                    if !title.isEmpty { update(TaskPatch(title: title)) }
                }
                .font(.title3.weight(.semibold))
                .accessibilityLabel("Title")

                Picker(selection: Binding(get: { task.status }, set: { update(TaskPatch(status: $0)) })) {
                    ForEach(TaskStatus.allCases, id: \.self) { Text($0.label).tag($0) }
                } label: {
                    Label("Status", systemImage: task.status.symbol)
                }
                Picker(selection: Binding(get: { task.priority }, set: { update(TaskPatch(priority: $0)) })) {
                    ForEach(TaskPriority.allCases, id: \.self) { Text($0.label).tag($0) }
                } label: {
                    Label("Priority", systemImage: "flag")
                }
                Picker(selection: Binding(get: { task.assignee }, set: { update(TaskPatch(assignee: $0)) })) {
                    ForEach(TaskAssignee.allCases, id: \.self) { Text($0.label).tag($0) }
                } label: {
                    Label("Assigned to", systemImage: "person")
                }
            }

            ConflictCopiesSection(task: task)

            if let notReady {
                Section {
                    Label(notReady, systemImage: "hourglass")
                        .font(.subheadline)
                        .foregroundStyle(.orange)
                }
            }

            Section {
                OptionalDateRow(title: "Due Date", symbol: "calendar", date: task.due?.date(), components: .date, initial: { Date() }) { date in
                    update(TaskPatch(due: Clearable(date.map { Day($0) })))
                }
                OptionalDateRow(title: "Reminder", symbol: "bell", date: task.remindAt, components: [.date, .hourAndMinute], initial: { .tomorrowMorning }) { date in
                    update(TaskPatch(remindAt: Clearable(date)))
                }
                Picker(selection: Binding(get: { task.repeats }, set: { update(TaskPatch(repeats: Clearable($0))) })) {
                    Text("Never").tag(TaskRepeat?.none)
                    ForEach(TaskRepeat.allCases, id: \.self) { Text($0.label).tag(TaskRepeat?.some($0)) }
                } label: {
                    Label("Repeat", systemImage: "repeat")
                }
            } footer: {
                if task.remindAt != nil {
                    Text(Reminders.shared.isEnabled
                        ? "You’ll be reminded on this iPhone."
                        : "Reminders appear on your Mac. To get them here too, turn on Reminders on This iPhone in Settings.")
                }
            }

            Section {
                LabeledContent {
                    CommitField(prompt: "None", value: task.project ?? "", autocapitalization: .never) { project in
                        update(TaskPatch(project: project.isEmpty ? .clear : .set(project)))
                    }
                    .multilineTextAlignment(.trailing)
                } label: {
                    Label("Project", systemImage: "number")
                }
                LabeledContent {
                    CommitField(prompt: "None", value: task.tags.joined(separator: ", "), autocapitalization: .never) { text in
                        update(TaskPatch(tags: TagText.tags(from: text)))
                    }
                    .multilineTextAlignment(.trailing)
                } label: {
                    Label("Tags", systemImage: "tag")
                }
            }

            plan
            dependencies
            links
            notes
            subtasks
            comments
            history
        }
        .contentMargins(.bottom, 88, for: .scrollContent) // room for the capture button
        .navigationTitle(task.label)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if task.status == .done {
                        Button { update(TaskPatch(status: .todo)) } label: { Label("Reopen", systemImage: "arrow.uturn.backward") }
                    } else {
                        Button { Task { await model.complete(task.id) } } label: { Label("Mark as Done", systemImage: "checkmark.circle") }
                    }
                    Button(role: .destructive) { confirmingDelete = true } label: { Label("Delete", systemImage: "trash") }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("More")
            }
        }
        .confirmationDialog("Delete “\(task.title)”?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete Task", role: .destructive) {
                Task {
                    await model.delete(task.id)
                    if model.task(task.id) == nil { dismiss() }
                }
            }
        } message: {
            Text("It will be deleted from your Mac too. This can’t be undone.")
        }
        .sheet(isPresented: $editingNotes) {
            NotesEditor(notes: task.notes) { update(TaskPatch(notes: $0)) }
        }
        .sheet(isPresented: $choosingDependency) {
            DependencyPicker(task: task) { id in update(TaskPatch(dependsOn: task.dependsOn + [id])) }
        }
        .alert("Rename Subtask", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { subtask in
            TextField("Title", text: $renamedTitle)
            Button("Save") {
                let title = renamedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty, title != subtask.title { Task { await model.renameSubtask(task.id, subtask.id, title) } }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    // MARK: Readiness, start date, estimate and waiting

    /// Why an open task can't be worked on yet, when something other than its status
    /// says so (the status already says when it is marked blocked).
    private var notReady: String? {
        guard task.status.isOpen else { return nil }
        let today = Day.today()
        let blockers = model.taskIndex.blockedBy(task)
        var reasons: [String] = []
        if !blockers.isEmpty {
            let names = blockers.map { id in model.task(id).map { "#\(id) \($0.title)" } ?? "#\(id)" }
            reasons.append("waits on " + names.formatted(.list(type: .and)))
        }
        if task.isScheduled(today: today), let start = task.startDate { reasons.append("starts \(start.label(relativeTo: today).lowercased())") }
        if let waitingOn = task.waitingOn { reasons.append("waiting on \(waitingOn) \(waitedText)") }
        return reasons.isEmpty ? nil : "Not ready yet: \(reasons.joined(separator: "; "))."
    }

    /// "for 3 days, since Oct 21", or "since today".
    private var waitedText: String {
        let days = TaskSpeech.daysWaiting(task, today: .today())
        guard days > 0, let since = task.waitingSince else { return "since today" }
        return "for \(days) day\(days == 1 ? "" : "s"), since \(since.formatted(.dateTime.month(.abbreviated).day()))"
    }

    @ViewBuilder
    private var plan: some View {
        if model.planningSupported {
            Section {
                OptionalDateRow(title: "Starts", symbol: "clock", date: task.startDate?.date(), components: .date, initial: { Date() }) { date in
                    let start = date.map { Day($0) }
                    // Checked here too, so the Mac doesn't have to turn it down later.
                    if let start, let due = task.due, start > due {
                        model.notice = AppModel.Notice(text: "A task can’t start after it is due. Change the due date first.", isError: true)
                    } else {
                        update(TaskPatch(startDate: Clearable(start)))
                    }
                }
                LabeledContent {
                    CommitField(prompt: "None", value: task.estimateMinutes.map(Estimate.format) ?? "", autocapitalization: .never) { text in
                        do {
                            update(TaskPatch(estimate: Clearable(try Estimate.parse(text))))
                        } catch {
                            model.notice = AppModel.Notice(text: "\(error)", isError: true)
                        }
                    }
                    .multilineTextAlignment(.trailing)
                } label: {
                    Label("Estimate", systemImage: "timer")
                }
                LabeledContent {
                    CommitField(prompt: "Nobody", value: task.waitingOn ?? "") { text in
                        update(TaskPatch(waitingOn: text.isEmpty ? .clear : .set(text)))
                    }
                    .multilineTextAlignment(.trailing)
                } label: {
                    Label("Waiting On", systemImage: "hourglass")
                }
            } footer: {
                if task.waitingOn != nil {
                    Text("Waiting \(waitedText).")
                } else {
                    Text("Estimates are like 45m, 1h30m or 0.5d (a day is 8 hours).")
                }
            }
        } else if task.startDate != nil || task.estimateMinutes != nil || task.waitingOn != nil {
            Section {
                if let start = task.startDate { LabeledContent("Starts", value: start.label(relativeTo: .today())) }
                if let minutes = task.estimateMinutes { LabeledContent("Estimate", value: Estimate.format(minutes)) }
                if let waitingOn = task.waitingOn { LabeledContent("Waiting On", value: waitingOn) }
            }
        }
    }

    // MARK: Dependencies

    /// A task this one is tied to, which opens when tapped.
    @ViewBuilder
    private func related(_ id: Int) -> some View {
        if let other = model.task(id) {
            NavigationLink(value: id) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Image(systemName: other.status.symbol).foregroundStyle(other.status.tint)
                    Text(other.title)
                        .strikethrough(other.status == .done)
                        .foregroundStyle(other.status == .done ? .secondary : .primary)
                    Spacer(minLength: 8)
                    Text(verbatim: "#\(id)").font(.footnote).foregroundStyle(.secondary)
                }
            }
            .accessibilityLabel("\(other.title), \(other.status.label)")
        } else {
            Text(verbatim: "#\(id)").foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var dependencies: some View {
        let dependents = model.taskIndex.dependents[task.id] ?? []
        if model.planningSupported || !task.dependsOn.isEmpty {
            Section {
                ForEach(task.dependsOn, id: \.self) { id in
                    related(id)
                        .swipeActions(edge: .trailing) {
                            if model.planningSupported {
                                Button(role: .destructive) { update(TaskPatch(dependsOn: task.dependsOn.filter { $0 != id })) } label: {
                                    Label("Remove", systemImage: "minus.circle")
                                }
                            }
                        }
                }
                if model.planningSupported {
                    Button { choosingDependency = true } label: { Label("Add a Task It Waits On", systemImage: "plus") }
                }
            } header: {
                Text("Depends On")
            } footer: {
                if !task.dependsOn.isEmpty { Text("It is ready once each of these is done.") }
            }
        }
        if !dependents.isEmpty {
            Section {
                ForEach(dependents, id: \.self) { related($0) }
            } header: {
                Text("Needed By")
            }
        }
    }

    // MARK: Links

    @ViewBuilder
    private var links: some View {
        if model.planningSupported || !task.links.isEmpty {
            Section {
                ForEach(task.links, id: \.self) { link in
                    Group {
                        if let url = URL(string: link), ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
                            Link(destination: url) { Label(link, systemImage: "link").lineLimit(1).truncationMode(.middle) }
                        } else {
                            // A path to a file on the Mac: something to copy, not to open here.
                            Label(link, systemImage: "doc")
                                .font(.footnote.monospaced())
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .textSelection(.enabled)
                                .contextMenu { Button { UIPasteboard.general.string = link } label: { Label("Copy", systemImage: "doc.on.doc") } }
                        }
                    }
                    .swipeActions(edge: .trailing) {
                        if model.planningSupported {
                            Button(role: .destructive) { update(TaskPatch(links: task.links.filter { $0 != link })) } label: { Label("Remove", systemImage: "trash") }
                        }
                    }
                }
                if model.planningSupported {
                    HStack {
                        Image(systemName: "plus").foregroundStyle(.secondary)
                        TextField("Add a link, or a file path from / or ~", text: $newLink)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit(addLink)
                    }
                }
            } header: {
                Text("Links")
            }
        }
    }

    private func addLink() {
        let link = newLink.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !link.isEmpty else { return }
        // The Mac takes URLs (http, https, mailto, file) and paths from / or ~.
        guard link.hasPrefix("/") || link.hasPrefix("~") || link.range(of: #"^(https?|mailto|file):\S+$"#, options: [.regularExpression, .caseInsensitive]) != nil else {
            model.notice = AppModel.Notice(text: "That isn’t a link. Use a URL that starts with https://, or a file path that starts with / or ~.", isError: true)
            return
        }
        newLink = ""
        if !task.links.contains(link) { update(TaskPatch(links: task.links + [link])) }
    }

    // MARK: Notes

    private var notes: some View {
        Section {
            if task.notes.isEmpty {
                Button { editingNotes = true } label: { Label("Add Notes", systemImage: "note.text") }
            } else {
                MarkdownView(task.notes)
                    .padding(.vertical, 2)
            }
        } header: {
            HStack {
                Text("Notes")
                Spacer()
                if !task.notes.isEmpty {
                    Button("Edit") { editingNotes = true }
                        .font(.footnote)
                        .textCase(nil)
                }
            }
        }
    }

    // MARK: Subtasks

    private var subtasks: some View {
        Section {
            if !task.subtasks.isEmpty {
                ProgressView(value: Double(task.subtasksDone), total: Double(task.subtasks.count)) {
                    Text("\(task.subtasksDone) of \(task.subtasks.count) done")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            ForEach(task.subtasks) { subtask in
                Button {
                    Task { await model.setSubtask(task.id, subtask.id, done: !subtask.done) }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: subtask.done ? "checkmark.square.fill" : "square")
                            .foregroundStyle(subtask.done ? Color.accentColor : Color.secondary)
                        // Explicit colours: inside a button, "primary" would mean the tint.
                        Text(subtask.title)
                            .strikethrough(subtask.done)
                            .foregroundStyle(subtask.done ? Color.secondary : Color.primary)
                            .multilineTextAlignment(.leading)
                    }
                }
                .accessibilityLabel(subtask.title)
                .accessibilityValue(subtask.done ? "Done" : "Not done")
                .accessibilityHint(subtask.done ? "Marks it not done" : "Marks it done")
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) { Task { await model.removeSubtask(task.id, subtask.id) } } label: { Label("Remove", systemImage: "trash") }
                    Button {
                        renamedTitle = subtask.title
                        renaming = subtask
                    } label: {
                        Label("Rename", systemImage: "pencil")
                    }
                }
            }
            HStack {
                Image(systemName: "plus").foregroundStyle(.secondary)
                TextField("Add a subtask", text: $newSubtask)
                    .submitLabel(.done)
                    .onSubmit(addSubtask)
            }
        } header: {
            Text("Subtasks")
        }
    }

    private func addSubtask() {
        let title = newSubtask.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        newSubtask = ""
        Task { await model.addSubtask(task.id, title) }
    }

    // MARK: Comments and history

    private var activity: [ActivityEntry] { task.activity ?? [] }

    private var comments: some View {
        Section {
            ForEach(Array(activity.filter { $0.kind == .comment }.enumerated()), id: \.offset) { _, entry in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(entry.author).font(.subheadline.weight(.semibold))
                        Spacer()
                        Text(entry.at.formatted(.relative(presentation: .named))).font(.caption).foregroundStyle(.secondary)
                    }
                    InlineMarkdown(text: entry.text)
                }
                .padding(.vertical, 2)
                .accessibilityElement(children: .combine)
            }
            if task.activity == nil, task.commentCount > 0 {
                ProgressView()
            }
            HStack(alignment: .bottom) {
                TextField("Add a comment", text: $newComment, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($commentFocused)
                Button(action: addComment) {
                    Image(systemName: "arrow.up.circle.fill").font(.title2)
                }
                .buttonStyle(.borderless)
                .disabled(newComment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityLabel("Post comment")
            }
        } header: {
            Text("Comments")
        }
    }

    private func addComment() {
        let text = newComment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        newComment = ""
        commentFocused = false
        Task { await model.addComment(task.id, text) }
    }

    @ViewBuilder
    private var history: some View {
        let events = activity.filter { $0.kind == .event }
        if !events.isEmpty {
            Section {
                DisclosureGroup(isExpanded: $showingHistory) {
                    ForEach(Array(events.reversed().enumerated()), id: \.offset) { _, entry in
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(entry.author) \(entry.text)").font(.footnote)
                            Text(entry.at.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                } label: {
                    Label("History", systemImage: "clock.arrow.circlepath")
                }
            }
        }
    }
}

/// Picks a task for this one to wait on: an open task other than itself, one it doesn't
/// already wait on, and none that already waits on it (that would be a loop).
private struct DependencyPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var task: TodoTask
    var onPick: (Int) -> Void
    @State private var search = ""

    private var candidates: [TodoTask] {
        let dependents = model.taskIndex.dependents
        var waitingOnIt = Set<Int>()
        var queue = [task.id]
        while let id = queue.popLast() {
            for next in dependents[id] ?? [] where waitingOnIt.insert(next).inserted { queue.append(next) }
        }
        let words = search.lowercased().split(whereSeparator: \.isWhitespace)
        return model.tasks.inListOrder().filter { other in
            other.status.isOpen && other.id != task.id && !task.dependsOn.contains(other.id) && !waitingOnIt.contains(other.id)
                && words.allSatisfy { other.title.lowercased().contains($0) || "#\(other.id)" == $0 }
        }
    }

    var body: some View {
        NavigationStack {
            List(candidates) { other in
                Button {
                    onPick(other.id)
                    dismiss()
                } label: {
                    HStack(alignment: .firstTextBaseline) {
                        Image(systemName: other.status.symbol).foregroundStyle(other.status.tint)
                        Text(other.title).foregroundStyle(.primary)
                        Spacer(minLength: 8)
                        Text(verbatim: "#\(other.id)").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .overlay {
                if candidates.isEmpty { ContentUnavailableView.search(text: search) }
            }
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always))
            .navigationTitle("Waits On")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

/// Plain-text editing of the Markdown notes.
private struct NotesEditor: View {
    @Environment(\.dismiss) private var dismiss
    var notes: String
    var onSave: (String) -> Void
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            TextEditor(text: $text)
                .focused($focused)
                .font(.body.monospaced())
                .padding(.horizontal, 12)
                .navigationTitle("Notes")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            if text != notes { onSave(text.trimmingCharacters(in: .whitespacesAndNewlines)) }
                            dismiss()
                        }
                    }
                }
                .safeAreaInset(edge: .bottom) {
                    Text(verbatim: "Markdown: **bold**, *italic*, `code`, - lists, - [ ] tasks, links")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(8)
                }
        }
        .onAppear {
            text = notes
            focused = true
        }
    }
}
