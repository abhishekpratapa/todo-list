// What syncing keeps for the owner to settle (docs/SYNC.md, sections 6 and 15): a
// task's title or notes changed in two places at once keeps the other value as a
// copy, shown under the task until one is chosen; a deleted task can be brought back
// from Recently Deleted; and a sync that stopped shows what went wrong, with Repair.

import SwiftUI
import TodosKit

/// The copies of one task's title and notes, each with its choices.
struct ConflictCopiesSection: View {
    @Environment(AppModel.self) private var model
    var task: TodoTask
    @State private var failure: String?

    var body: some View {
        ForEach(["title", "notes"], id: \.self) { field in
            let copies = task.conflicts.filter { $0.field == field }
            if !copies.isEmpty {
                Section {
                    ForEach(copies) { copy in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(copy.value.isEmpty ? "(empty)" : copy.value)
                                .lineLimit(field == "notes" ? 6 : 3)
                            Text(byline(copy)).font(.footnote).foregroundStyle(.secondary)
                            HStack {
                                Button("Use This") { settle { await model.keepCopy(task, copy) } }
                                Spacer()
                                Button("Drop", role: .destructive) { settle { await model.dropCopy(task, copy) } }
                            }
                            .buttonStyle(.borderless)
                            .font(.subheadline)
                        }
                        .padding(.vertical, 2)
                    }
                    Button("Keep the Current \(field == "title" ? "Title" : "Notes")") {
                        settle { await model.keepCurrent(task, field: field) }
                    }
                } header: {
                    Label(copies.count == 1 ? "Another \(field == "title" ? "title" : "version of the notes")" : "\(copies.count) other \(field == "title" ? "titles" : "versions of the notes")",
                          systemImage: "square.on.square")
                } footer: {
                    Text("This was changed in two places at once. Both are kept until you choose.")
                }
            }
        }
        .alert("Couldn’t Settle", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(failure ?? "")
        }
    }

    private func byline(_ copy: ConflictCopy) -> String {
        var parts = [copy.author]
        if let at = copy.at { parts.append(at.formatted(.relative(presentation: .named))) }
        return parts.joined(separator: " · ")
    }

    private func settle(_ f: @escaping () async -> String?) {
        Task { failure = await f() }
    }
}

/// Tasks deleted here or elsewhere, newest first, each of which can be brought back.
struct RecentlyDeletedView: View {
    @Environment(AppModel.self) private var model
    @State private var failure: String?
    @State private var loaded = false

    var body: some View {
        List {
            if model.deletedTasks.isEmpty {
                if loaded {
                    ContentUnavailableView("No Deleted Tasks", systemImage: "trash", description: Text("Tasks you delete stay here, so they can be brought back."))
                }
            } else {
                Section {
                    ForEach(model.deletedTasks) { deleted in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(deleted.title)
                                Text(detail(deleted)).font(.footnote).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Restore") { Task { failure = await model.restore(deleted) } }
                                .buttonStyle(.borderless)
                        }
                        .accessibilityElement(children: .combine)
                    }
                } footer: {
                    Text("Restoring a task brings it back everywhere, with any changes made to it elsewhere after it was deleted.")
                }
            }
        }
        .navigationTitle("Recently Deleted")
        .task {
            await model.loadDeleted()
            loaded = true
        }
        .refreshable { await model.loadDeleted() }
        .alert("Couldn’t Restore", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(failure ?? "")
        }
    }

    private func detail(_ d: DeletedTask) -> String {
        var parts = ["#\(d.id)"]
        if let at = d.deletedAt { parts.append("deleted \(at.formatted(.relative(presentation: .named)))") }
        if let by = d.by, by != "me" { parts.append("by \(by)") }
        if let edits = d.edits, edits > 0 { parts.append(edits == 1 ? "changed once since" : "changed \(edits) times since") }
        return parts.joined(separator: " · ")
    }
}

/// The sync line, what stopped it, and Repair: first what it would do, then, if the
/// owner agrees, doing it.
struct SyncStatusSection: View {
    @Environment(AppModel.self) private var model
    @State private var plan: HubSync.RepairResult?
    @State private var outcome: String?
    @State private var working = false

    var body: some View {
        if let status = model.syncStatus {
            Section {
                if !status.line.isEmpty {
                    LabeledContent("Sync", value: status.line)
                }
                if let problem = status.problem {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(problem.message).font(.subheadline.weight(.semibold))
                        if !problem.action.isEmpty {
                            Text(problem.action).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    Button {
                        Task {
                            working = true
                            let (result, message) = await model.repair(yes: false)
                            working = false
                            if let result { plan = result } else { outcome = message }
                        }
                    } label: {
                        if working { ProgressView() } else { Text("Repair…") }
                    }
                    .disabled(working)
                }
                if model.tasksWithCopies.count > 0 {
                    Text(model.tasksWithCopies.count == 1 ? "1 task has another version to choose from" : "\(model.tasksWithCopies.count) tasks have other versions to choose from")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                NavigationLink("Recently Deleted") { RecentlyDeletedView() }
            } header: {
                Text("This iPhone’s list")
            } footer: {
                Text("Changes made here are saved on this iPhone at once, and sent to your Mac whenever it can be reached.")
            }
            .confirmationDialog("Repair Sync", isPresented: Binding(get: { plan != nil }, set: { if !$0 { plan = nil } }), titleVisibility: .visible) {
                Button("Repair") {
                    plan = nil
                    Task {
                        working = true
                        let (result, message) = await model.repair(yes: true)
                        working = false
                        outcome = result.map { $0.done ? "Repaired. A copy of the list from before was kept on this iPhone." : "Nothing needed repairing." } ?? message
                    }
                }
                Button("Cancel", role: .cancel) { plan = nil }
            } message: {
                Text((plan?.plan ?? []).joined(separator: "\n"))
            }
            .alert("Repair", isPresented: Binding(get: { outcome != nil }, set: { if !$0 { outcome = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(outcome ?? "")
            }
        }
    }
}
