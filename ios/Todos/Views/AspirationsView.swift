// The Aspirations screen, reached only from the quiet row at the foot of the Habits
// tab: the wishes, how often each has been said, saying one, the pre-habits, those
// that graduated or were dropped, the questions waiting, and the way to Tuning.
// Wishes live here and nowhere else, so they never nag.

import SwiftUI
import TodosKit

/// Where the Habits tab can go.
enum HabitRoute: Hashable {
    case habit(Int)
    case aspiration(Int)
    case aspirations
    case tuning
}

struct AspirationsView: View {
    @Environment(AppModel.self) private var model
    @State private var wish = ""
    @State private var preview: HubClient.WishPreview?
    @State private var promoting: Aspiration?
    @State private var deleting: Aspiration?
    @State private var failure: String?
    @State private var showingFaded = false
    @FocusState private var typing: Bool

    var body: some View {
        Group {
            if model.aspirationsSupported == false {
                ContentUnavailableView {
                    Label("Update Todos on Your Mac", systemImage: "arrow.down.circle")
                } description: {
                    Text("Wishes and pre-habits need a newer version of Todos on your Mac\(model.macVersion.map { " than \($0)" } ?? ""). Your tasks and habits work as before.")
                }
            } else {
                list
            }
        }
        .navigationTitle("Aspirations")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $promoting) { PlanFormView(aspiration: $0, purpose: .promote) }
        .confirmationDialog("Delete “\(deleting?.title ?? "")”?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                if let deleting { Task { failure = await model.delete(deleting) } }
            }
        } message: {
            Text("It and everything said of it go. Dropping keeps them.")
        }
        .task(id: wish) {
            // What saying it would do, once typing pauses.
            let text = wish.trimmingCharacters(in: .whitespaces)
            guard !text.isEmpty else { preview = nil; return }
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            preview = await model.previewWish(text)
        }
    }

    private var list: some View {
        List {
            Section {
                HStack {
                    TextField("I’d like to…", text: $wish)
                        .focused($typing)
                        .submitLabel(.done)
                        .onSubmit(say)
                    Button("Say", action: say)
                        .disabled(wish.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                if let line = preview?.line, !wish.isEmpty {
                    Text(line).font(.footnote).foregroundStyle(.secondary)
                }
            } header: {
                Text("A wish")
            } footer: {
                Text("Say it whenever it comes to mind. Said on three days within two months, it becomes a pre-habit: a small trial.")
            }
            if let failure {
                Section { Text(failure).foregroundStyle(.red) }
            }
            let questions = model.questions
            if !questions.isEmpty {
                Section("Questions") {
                    ForEach(questions) { QuestionCard(question: $0) }
                }
            }
            if !model.prehabits.isEmpty {
                Section("Pre-habits") {
                    ForEach(model.prehabits) { aspiration in
                        NavigationLink(value: HabitRoute.aspiration(aspiration.id)) {
                            HStack(spacing: 12) {
                                TrialIcon(size: 30)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(aspiration.title)
                                    Text(AspirationText.progress(aspiration)).font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
            Section("Wishes · \(model.wishes.count)") {
                if model.wishes.isEmpty {
                    Text("None yet.").foregroundStyle(.secondary)
                }
                ForEach(model.wishes) { wishRow($0) }
                if !model.fadedWishes.isEmpty {
                    DisclosureGroup("Faded · \(model.fadedWishes.count)", isExpanded: $showingFaded) {
                        ForEach(model.fadedWishes) { wishRow($0) }
                    }
                }
            }
            if !model.graduated.isEmpty {
                Section("Graduated") {
                    ForEach(model.graduated) { aspiration in
                        NavigationLink(value: HabitRoute.aspiration(aspiration.id)) {
                            Label(aspiration.title, systemImage: "graduationcap")
                        }
                    }
                }
            }
            if !model.dropped.isEmpty {
                Section("Dropped") {
                    ForEach(model.dropped) { aspiration in
                        NavigationLink(value: HabitRoute.aspiration(aspiration.id)) {
                            Text(aspiration.title).foregroundStyle(.secondary)
                        }
                        .swipeActions {
                            Button("Bring Back") { Task { await model.bringBack(aspiration) } }.tint(.teal)
                        }
                    }
                }
            }
            if !model.otherStages.isEmpty {
                // Stages a newer Mac has: listed so nothing goes missing, with nothing to do but look.
                Section("Newer on your Mac") {
                    ForEach(model.otherStages) { aspiration in
                        NavigationLink(value: HabitRoute.aspiration(aspiration.id)) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(aspiration.title)
                                Text(AspirationText.unknownStage).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            Section {
                NavigationLink(value: HabitRoute.tuning) {
                    Label("Tuning", systemImage: "slider.horizontal.3")
                }
            } footer: {
                Text("The rules wishes and rounds follow, what the feedback suggests changing, and the questions.")
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { await model.refreshAspirations() }
    }

    private func wishRow(_ aspiration: Aspiration) -> some View {
        NavigationLink(value: HabitRoute.aspiration(aspiration.id)) {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(aspiration.title)
                    if model.hasWaitingChanges(aspiration: aspiration.id) {
                        Image(systemName: "clock").font(.footnote).foregroundStyle(.secondary)
                            .accessibilityLabel("Waiting to be sent to your Mac")
                    }
                }
                Text(AspirationText.said(aspiration)).font(.footnote).foregroundStyle(.secondary)
                if let waiting = AspirationText.waiting(aspiration) {
                    Text(waiting).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .swipeActions(edge: .leading) {
            if aspiration.planIsEditable { Button("Pre-habit") { promoting = aspiration }.tint(.teal) }
        }
        .swipeActions(edge: .trailing) {
            Button("Delete", role: .destructive) { deleting = aspiration }
            Button("Drop") { Task { failure = await model.drop(aspiration) } }.tint(.gray)
        }
        .contextMenu {
            if aspiration.planIsEditable { Button("Make It a Pre-habit Now…") { promoting = aspiration } }
            Button("Say It Again") { Task { await model.sayWish(aspiration.title, id: aspiration.id) } }
            Button("Drop") { Task { failure = await model.drop(aspiration) } }
            Button("Delete…", role: .destructive) { deleting = aspiration }
        }
    }

    private func say() {
        let text = wish.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        wish = ""
        preview = nil
        typing = false
        Task {
            if await !model.sayWishChecked(text) {
                wish = text // the Mac is too old for wishes: nothing was saved, and the words stay
                failure = AspirationText.macTooOldForWishes
            }
        }
    }
}
