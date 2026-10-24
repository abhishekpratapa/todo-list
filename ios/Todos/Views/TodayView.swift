// The Today tab: what is ready and overdue, then ready and due today, each most
// important first and then oldest first, as the Mac's Today view has them; then what is
// waiting on someone or something outside the list, longest first. The tasks are the
// widget's (TodosKit's DueOverview), so the tab's badge is the number the widget and the
// Mac's Dock badge show. What is due now but not ready is named at the bottom.

import SwiftUI
import TodosKit

struct TodayView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let due = model.due
        let sections = due.todaySections
        List {
            ForEach(sections) { section in
                Section {
                    ForEach(section.tasks) { task in
                        NavigationLink(value: task.id) {
                            TaskRow(task: task, isWaiting: model.hasWaitingChanges(task.id), needsAttention: model.needsAttention(task.id))
                        }
                        .swipeActions(edge: .leading, allowsFullSwipe: true) {
                            Button { Task { await model.complete(task.id) } } label: { Label("Done", systemImage: "checkmark") }
                                .tint(.green)
                        }
                    }
                } header: {
                    Text("\(section.kind.label) · \(section.tasks.count)")
                }
            }
            if !due.held.isEmpty {
                Section {
                    ForEach(due.held) { task in
                        NavigationLink(value: task.id) {
                            TaskRow(task: task, isWaiting: model.hasWaitingChanges(task.id), needsAttention: model.needsAttention(task.id))
                        }
                    }
                } header: {
                    Text("Due but Not Ready · \(due.held.count)")
                } footer: {
                    Text("These wait on other tasks, or are marked blocked, so they aren’t counted as due.")
                }
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if !model.hasLoaded {
                ProgressView("Loading from your Mac…")
            } else if sections.isEmpty, due.held.isEmpty {
                ContentUnavailableView("Nothing Due Today", systemImage: "sun.max", description: Text("Nothing is overdue, and nothing is due today."))
            }
        }
        .navigationTitle("Today")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.retry() }
    }
}
