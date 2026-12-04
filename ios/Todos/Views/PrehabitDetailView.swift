// One pre-habit, as the Mac's panel shows it: the plan, how the round stands as
// numbers and as a row of days, today and yesterday to log, what it still needs to
// graduate, what helps, how consistent the place and time have been, the rounds
// before, and the decisions: revise, graduate (anyway, after a confirmation) or drop.
// It also serves for a wish, a graduate or a dropped one, with what fits each.

import SwiftUI
import TodosKit

struct PrehabitDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let id: Int

    private enum Sheet: Identifiable {
        case details(yesterday: Bool)
        case plan(PlanFormView.Purpose, AspirationPlan?)
        case graduate(force: Bool)
        case edit

        var id: String {
            switch self {
            case .details(let yesterday): "details-\(yesterday)"
            case .plan(let purpose, _): "plan-\(purpose)"
            case .graduate(let force): "graduate-\(force)"
            case .edit: "edit"
            }
        }
    }

    @State private var sheet: Sheet?
    @State private var confirmingForce = false
    @State private var confirmingDrop = false
    @State private var confirmingDelete = false
    @State private var dropWhy = ""
    /// Set once the Mac has refused and the owner is asked to tap again to graduate anyway.
    @State private var forceNext = false
    @State private var failure: String?

    var body: some View {
        Group {
            if let aspiration = model.aspiration(id) {
                content(aspiration)
                    .navigationTitle(aspiration.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        if aspiration.stage != .habit {
                            ToolbarItem(placement: .topBarTrailing) { Button("Edit") { sheet = .edit } }
                        }
                    }
                    .sheet(item: $sheet) { sheet in
                        switch sheet {
                        case .details(let yesterday): AttemptDetailsView(aspiration: aspiration, yesterday: yesterday)
                        case .plan(let purpose, let plan): PlanFormView(aspiration: aspiration, purpose: purpose, plan: plan)
                        case .graduate(let force): graduation(aspiration, force: force)
                        case .edit: AspirationEditView(aspiration: aspiration)
                        }
                    }
                    .confirmationDialog("Graduate anyway?", isPresented: $confirmingForce, titleVisibility: .visible) {
                        Button("Graduate Anyway") { sheet = .graduate(force: true) }
                    } message: {
                        Text(unmetMessage(aspiration))
                    }
                    .alert("Drop “\(aspiration.title)”?", isPresented: $confirmingDrop) {
                        TextField("Why (optional)", text: $dropWhy)
                        Button("Drop", role: .destructive) { Task { failure = await model.drop(aspiration, why: dropWhy); dropWhy = "" } }
                        Button("Cancel", role: .cancel) { dropWhy = "" }
                    } message: {
                        Text("It stops being asked about. Its rounds are kept, and it can be brought back as a wish.")
                    }
                    .confirmationDialog("Delete “\(aspiration.title)” and its whole history?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                        Button("Delete", role: .destructive) {
                            Task {
                                failure = await model.delete(aspiration)
                                if failure == nil { dismiss() }
                            }
                        }
                    } message: {
                        Text("Every round and attempt goes with it. Dropping keeps them.")
                    }
            } else {
                ContentUnavailableView("Not Found", systemImage: "flask", description: Text("It may have been deleted on your Mac."))
            }
        }
        .task(id: id) { await model.open(aspiration: id) }
    }

    @ViewBuilder
    private func content(_ aspiration: Aspiration) -> some View {
        let round = model.fullRound(aspiration) ?? aspiration.round
        List {
            header(aspiration)
            if let failure {
                Section { Text(failure).foregroundStyle(.red) }
            }
            if aspiration.isPrehabit, let round {
                roundSection(aspiration, round)
                logSection(aspiration, round)
            }
            let questions = model.questions(about: aspiration.id)
            if !questions.isEmpty {
                Section("A question") {
                    ForEach(questions) { QuestionCard(question: $0) }
                }
            }
            if aspiration.isPrehabit, let round {
                checklist(aspiration, round)
                if let suggestion = round.suggestion {
                    Section("Suggested") {
                        Text(suggestion.text)
                        if let plan = suggestion.plan, plan.isKnown, aspiration.planIsEditable {
                            Button("Revise with This") { sheet = .plan(.revise, plan) }
                        }
                    }
                }
                conditionsSection(round)
                consistency(aspiration, round)
            }
            if aspiration.isWish {
                Section("Said") {
                    Text(AspirationText.said(aspiration))
                    if let waiting = AspirationText.waiting(aspiration) { Text(waiting).foregroundStyle(.secondary) }
                    if aspiration.phrasings.count > 1 {
                        Text("Also said as " + aspiration.phrasings.filter { $0 != aspiration.title }.map { "“\($0)”" }.formatted(.list(type: .or)))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            earlierRounds(aspiration, current: round)
            attemptsSection(aspiration, round)
            actions(aspiration, round)
        }
        .listStyle(.insetGrouped)
        .refreshable { await model.refreshAspirations() }
    }

    // MARK: The parts

    private func header(_ aspiration: Aspiration) -> some View {
        Section {
            HStack(alignment: .top, spacing: 12) {
                TrialIcon(size: 44)
                VStack(alignment: .leading, spacing: 4) {
                    Text(aspiration.title).font(.headline)
                    Text(stageLine(aspiration)).font(.subheadline).foregroundStyle(.secondary)
                    if let plan = aspiration.currentPlan, aspiration.isPrehabit {
                        Text(AspirationText.plan(plan)).font(.subheadline)
                        if let details = AspirationText.details(plan) {
                            Text(details).font(.subheadline).foregroundStyle(.secondary)
                        }
                        if let minimum = plan.minimum {
                            Text("At least: \(minimum)").font(.subheadline)
                        }
                    }
                }
            }
            if let note = aspiration.note, !note.isEmpty {
                Text(note).font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    private func stageLine(_ aspiration: Aspiration) -> String {
        switch aspiration.stage {
        case .wish: aspiration.isFaded ? "A wish, faded" : "A wish"
        case .prehabit: "A pre-habit, on trial"
        case .habit: "Graduated: now a habit"
        case .dropped: "Dropped"
        case .other: AspirationText.unknownStage
        }
    }

    private func roundSection(_ aspiration: Aspiration, _ round: Round) -> some View {
        Section {
            HStack(spacing: 0) {
                tile(round.rate.map(AspirationText.percent) ?? "–", "rate", of: "needs \(AspirationText.percent(round.plan?.bar.minRate ?? aspiration.currentPlan?.bar.minRate ?? 0.8))")
                tile("\(round.done)", "done", of: "of \(round.total) counted")
                tile(round.complete ? "–" : "\(round.left ?? 0)", "days left", of: "of \(round.plan?.length ?? round.calendar.count)")
            }
            RoundDays(round: round)
            if let line = round.line { Text(line).font(.footnote).foregroundStyle(.secondary) }
        } header: {
            Text(AspirationText.roundLine(round))
        } footer: {
            if round.countsUnloggedAsMissed, round.unlogged > 0 {
                Text("Days left empty count as missed.")
            } else if round.unlogged > 0 {
                Text("Days left empty aren’t counted.")
            }
        }
    }

    private func tile(_ value: String, _ label: String, of detail: String) -> some View {
        VStack(spacing: 2) {
            Text(value).font(.title2.weight(.semibold)).monospacedDigit()
            Text(label).font(.caption)
            Text(detail).font(.caption2).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func logSection(_ aspiration: Aspiration, _ round: Round) -> some View {
        if round.awaitsDecision {
            Section {
                Text("The round is over. Revise it for another round, graduate it into a habit, or drop it.")
                HStack {
                    if aspiration.planIsEditable {
                        Button("Revise") { sheet = .plan(.revise, nil) }
                        Spacer()
                    }
                    Button("Graduate") { graduate(aspiration, round) }
                    Spacer()
                    Button("Drop", role: .destructive) { confirmingDrop = true }
                }
                .buttonStyle(.bordered)
            }
        } else {
            Section {
                dayRow("Today", aspiration, .today)
                if aspiration.yesterday?.asked == true {
                    dayRow("Yesterday", aspiration, .yesterday)
                }
            } footer: {
                Text("Yesterday can be logged until today ends. Tap a lit button to take it back.")
            }
        }
    }

    private func dayRow(_ title: String, _ aspiration: Aspiration, _ day: HabitRow.Which) -> some View {
        HStack {
            Text(title).font(.headline)
            Spacer()
            AttemptButtons(aspiration: aspiration, day: day, labelled: true) { _, yesterday in
                sheet = .details(yesterday: yesterday)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private func checklist(_ aspiration: Aspiration, _ round: Round) -> some View {
        if let check = round.check, !check.requirements.isEmpty {
            Section {
                ForEach(check.requirements) { requirement in
                    Label {
                        Text(requirement.text)
                    } icon: {
                        Image(systemName: requirement.met ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(requirement.met ? Color.teal : Color.secondary)
                    }
                    .accessibilityValue(requirement.met ? "Met" : "Not yet")
                }
            } header: {
                Text("To graduate")
            } footer: {
                if let bar = round.plan?.bar ?? aspiration.currentPlan?.bar { Text(AspirationText.bar(bar)) }
            }
        }
    }

    @ViewBuilder
    private func conditionsSection(_ round: Round) -> some View {
        if let conditions = round.conditions, !conditions.isEmpty {
            Section("What helps") {
                ForEach(conditions) { rate in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(rate.text)
                        Text("With: \(tally(rate.with)) · without: \(tally(rate.without))")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private func tally(_ tally: Tally) -> String {
        "\(tally.done) of \(tally.of)" + (tally.rate.map { " (\(AspirationText.percent($0)))" } ?? "")
    }

    @ViewBuilder
    private func consistency(_ aspiration: Aspiration, _ round: Round) -> some View {
        let hasPlaces = (round.places?.placed ?? 0) > 0
        let hasTimes = (round.times?.total ?? 0) > 0
        if hasPlaces || hasTimes || round.cue != nil {
            Section("Consistency") {
                if let places = round.places, hasPlaces {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Place").font(.subheadline.weight(.semibold))
                        ForEach(places.places, id: \.name) { share in
                            HStack {
                                Text(share.name)
                                Spacer()
                                Text("\(share.count) · \(AspirationText.percent(share.share))").foregroundStyle(.secondary).monospacedDigit()
                            }
                            .font(.subheadline)
                        }
                        if places.placed < places.total {
                            Text("\(places.total - places.placed) without a place").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if let times = round.times, hasTimes {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Time").font(.subheadline.weight(.semibold))
                        TimeStrip(times: times, successes: successTimes(aspiration, round))
                        ForEach(Array(times.windows.enumerated()), id: \.offset) { _, window in
                            Text("\(window.count) around \(window.centre.formatted()) (\(window.from.formatted())–\(window.until.formatted())) · \(AspirationText.percent(window.share))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if let cue = round.cue, let name = cue.name {
                    LabeledContent("After \(name)", value: "\(cue.count) of \(cue.of)" + (cue.share.map { " · \(AspirationText.percent($0))" } ?? ""))
                }
            }
        }
    }

    private func successTimes(_ aspiration: Aspiration, _ round: Round) -> [ClockTime] {
        (aspiration.attempts ?? []).filter { $0.round == round.n && $0.outcome == .done && $0.undone != true }.map {
            ClockTime($0.at, zone: $0.zone.flatMap(TimeZone.init(identifier:)) ?? .current)
        }
    }

    @ViewBuilder
    private func earlierRounds(_ aspiration: Aspiration, current: Round?) -> some View {
        let earlier = (aspiration.rounds ?? []).filter { $0.n != current?.n || aspiration.stage != .prehabit }.sorted { $0.n > $1.n }
        if !earlier.isEmpty {
            Section(aspiration.isPrehabit ? "Earlier rounds" : "Rounds") {
                ForEach(earlier) { round in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(AspirationText.roundLine(round))
                        if let plan = round.plan { Text(AspirationText.plan(plan)).font(.caption).foregroundStyle(.secondary) }
                        if let outcome = round.outcome {
                            Text(outcome.capitalized + (round.why.map { ": \($0)" } ?? "")).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func attemptsSection(_ aspiration: Aspiration, _ round: Round?) -> some View {
        let attempts = (aspiration.attempts ?? []).filter { $0.round == round?.n && $0.undone != true }.sorted { $0.at > $1.at }.prefix(10)
        if aspiration.isPrehabit, !attempts.isEmpty {
            Section("This round’s attempts") {
                ForEach(Array(attempts)) { attempt in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(attempt.day.label(relativeTo: .today())).font(.caption).foregroundStyle(.secondary)
                        Text(AspirationText.attempt(attempt)).font(.subheadline)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func actions(_ aspiration: Aspiration, _ round: Round?) -> some View {
        Section {
            switch aspiration.stage {
            case .prehabit:
                if round?.awaitsDecision != true {
                    if aspiration.planIsEditable { Button("Revise the Plan…") { sheet = .plan(.revise, nil) } }
                    Button("Graduate into a Habit…") { if let round { graduate(aspiration, round) } }
                    Button("Drop…", role: .destructive) { confirmingDrop = true }
                }
            case .wish:
                if aspiration.planIsEditable { Button("Make It a Pre-habit Now…") { sheet = .plan(.promote, nil) } }
                Button("Drop…", role: .destructive) { confirmingDrop = true }
            case .dropped:
                Button("Bring Back as a Wish") { Task { await model.bringBack(aspiration) } }
            case .habit:
                if let habit = aspiration.habitId, model.habits.contains(where: { $0.id == habit }) {
                    Button("Open the Habit") { model.requestedHabit = habit }
                }
            case .other:
                EmptyView() // a stage only a newer Mac knows: nothing here could be sure what it does
            }
            Button("Delete…", role: .destructive) { confirmingDelete = true }
        } footer: {
            if !aspiration.planIsEditable { Text(AspirationText.updateToEdit) }
            else if aspiration.stage != .wish { Text("Changing the plan or the stage needs your Mac. Logging an attempt doesn’t.") }
        }
    }

    // MARK: Graduating

    /// Opens the form for the habit; first asks, if the bar isn't met yet.
    private func graduate(_ aspiration: Aspiration, _ round: Round) {
        if round.check?.met == true || round.check?.metNow == true {
            sheet = .graduate(force: false)
        } else {
            confirmingForce = true
        }
    }

    private func unmetMessage(_ aspiration: Aspiration) -> String {
        let unmet = (model.fullRound(aspiration) ?? aspiration.round)?.check?.unmet.map(\.text) ?? []
        let what = unmet.isEmpty ? "It hasn’t met its bar yet." : "Not met yet: " + unmet.joined(separator: "; ") + "."
        return what + " It can graduate anyway; the rounds stay with it."
    }

    private func graduation(_ aspiration: Aspiration, force: Bool) -> some View {
        let suggested = (model.fullRound(aspiration) ?? aspiration.round)?.suggestedHabit
        var draft = HabitDraft.everyDay()
        draft.name = suggested?.name ?? aspiration.title
        if let schedule = suggested?.schedule { draft.schedule = schedule }
        return HabitEditorView(draft: draft, title: "Graduate", confirm: "Graduate",
                               note: suggested?.note ?? "It becomes a habit with a streak. Its rounds stay with it.") { habit in
            switch await model.graduate(aspiration, habit: habit, force: force || forceNext) {
            case .made:
                forceNext = false
                return nil
            case .barNotMet(let message):
                // The bar looked met here, but the Mac says not: the second tap is the confirmation.
                forceNext = true
                return message + " Tap Graduate again to graduate it anyway."
            case .failed(let message): return message
            }
        }
    }
}

/// The title and note of a wish or pre-habit.
struct AspirationEditView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let aspiration: Aspiration
    @State private var title = ""
    @State private var note = ""
    @State private var failure: String?
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Title") { TextField("Title", text: $title) }
                Section("Note") { TextField("Note", text: $note, axis: .vertical).lineLimit(3...10) }
                if let failure { Section { Text(failure).foregroundStyle(.red) } }
            }
            .navigationTitle("Edit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task {
                            saving = true
                            failure = await model.edit(aspiration, title: title.trimmingCharacters(in: .whitespaces), note: note)
                            saving = false
                            if failure == nil { dismiss() }
                        }
                    } label: {
                        if saving { ProgressView() } else { Text("Save") }
                    }
                    .disabled(saving || title.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                title = aspiration.title
                note = aspiration.note ?? ""
            }
        }
    }
}
