// The plan for a round, for making a wish a pre-habit or revising one: the smallest
// version first, then how often and for how long, when, where and after what, the
// conditions to note, and the bar it must clear to graduate. Saving needs the Mac.

import SwiftUI
import TodosKit

struct PlanFormView: View {
    enum Purpose {
        /// A wish made a pre-habit now. Left as it is, the Mac's usual plan is used.
        case promote
        case revise
    }

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let aspiration: Aspiration
    let purpose: Purpose
    private let start: AspirationPlan

    @State private var plan: AspirationPlan
    @State private var why: String
    @State private var newCondition = ""
    @State private var saving = false
    @State private var failure: String?

    /// `plan` starts the form, as a suggestion to revise with does; else the plan as it is.
    init(aspiration: Aspiration, purpose: Purpose, plan: AspirationPlan? = nil, why: String = "") {
        self.aspiration = aspiration
        self.purpose = purpose
        // Never from a plan with a part this app can't read: the buttons that open the form
        // aren't offered then, and a guess would be sent as if it were the Mac's.
        let start = [plan, aspiration.currentPlan].compactMap { $0 }.first ?? AspirationPlan()
        let known = start.isKnown ? start : AspirationPlan()
        self.start = known
        _plan = State(initialValue: known)
        _why = State(initialValue: why)
    }

    private enum Often: Hashable { case daily, days, weekly }

    private var often: Binding<Often> {
        Binding {
            switch plan.schedule {
            case .daily: .daily
            case .days: .days
            case .weekly: .weekly
            case .other: .daily
            }
        } set: { kind in
            switch kind {
            case .daily: plan.schedule = .daily
            case .days: plan.schedule = .days([.mon, .wed, .fri])
            case .weekly:
                plan.schedule = .weekly(target: 3)
                plan.length = max(7, (plan.length + 6) / 7 * 7)
            }
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("e.g. one line of code", text: text(\.minimum), axis: .vertical)
                } header: {
                    Text("The smallest version")
                } footer: {
                    Text("So small it can be done on a bad day. Doing more is welcome; this is what counts.")
                }
                Section("How often") {
                    Picker("How often", selection: often) {
                        Text("Every Day").tag(Often.daily)
                        Text("On Some Days").tag(Often.days)
                        Text("Times a Week").tag(Often.weekly)
                    }
                    .pickerStyle(.segmented)
                    switch plan.schedule {
                    case .daily:
                        EmptyView()
                    case .days(let days):
                        WeekdayPicker(title: "Days", days: Binding(get: { Set(days) }, set: { chosen in
                            plan.schedule = .days(Weekday.allCases.filter(chosen.contains))
                        }))
                    case .weekly(let target):
                        Stepper("\(target) times a week", value: Binding(get: { target }, set: { plan.schedule = .weekly(target: $0) }), in: 1...6)
                    case .other:
                        EmptyView()
                    }
                    if plan.schedule.isWeekly {
                        Stepper("For \(plan.weeks) \(plan.weeks == 1 ? "week" : "weeks")", value: Binding(get: { plan.weeks }, set: { plan.length = $0 * 7 }), in: 1...8)
                    } else {
                        Stepper("For \(plan.length) days", value: $plan.length, in: 7...60)
                    }
                }
                Section {
                    OptionalTimeRow(title: "At a Set Time", time: $plan.time, fallback: ClockTime(hour: 9, minute: 0)!)
                    TextField("Place", text: text(\.place))
                    TextField("After… (e.g. after coffee)", text: text(\.cue))
                } header: {
                    Text("When and where")
                } footer: {
                    Text("Tying it to a time, a place or something you already do helps it stick.")
                }
                Section {
                    ForEach(plan.conditions, id: \.self) { Text($0) }
                        .onDelete { plan.conditions.remove(atOffsets: $0) }
                    HStack {
                        TextField("e.g. slept well", text: $newCondition)
                            .onSubmit(addCondition)
                        Button("Add", action: addCondition)
                            .disabled(newCondition.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                } header: {
                    Text("Conditions to note")
                } footer: {
                    Text("Each is a yes or no when you add details to an attempt. The round then shows how often it was done with and without each.")
                }
                barSection
                if purpose == .revise {
                    Section {
                        TextField("Why", text: $why, axis: .vertical)
                    } footer: {
                        Text("Revising ends this round and starts the next with the new plan. The rounds before are kept.")
                    }
                }
                if let failure {
                    Section { Text(failure).foregroundStyle(.red) }
                }
            }
            .navigationTitle(purpose == .promote ? "Make It a Pre-habit" : "Revise")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button { Task { await save() } } label: {
                        if saving { ProgressView() } else { Text(purpose == .promote ? "Start" : "Revise") }
                    }
                    .disabled(saving || !valid)
                }
            }
        }
    }

    private var barSection: some View {
        Section {
            LabeledContent("Rate", value: AspirationText.percent(plan.bar.minRate))
            Slider(value: $plan.bar.minRate, in: 0.5...0.95, step: 0.05) { Text("Rate") }
            Toggle("At Least Some Days Counted", isOn: Binding(get: { plan.bar.minAttempts != nil }, set: { plan.bar.minAttempts = $0 ? 7 : nil }))
            if let floor = plan.bar.minAttempts {
                Stepper("\(floor) days", value: Binding(get: { floor }, set: { plan.bar.minAttempts = $0 }), in: 1...60)
            }
            Picker("Anchor", selection: $plan.bar.anchor) {
                Text("None").tag(AspirationBar.Anchor.none)
                Text("One Place").tag(AspirationBar.Anchor.place)
                Text("One Time").tag(AspirationBar.Anchor.time)
                Text("The Cue").tag(AspirationBar.Anchor.cue)
                Text("Place, Time or Cue").tag(AspirationBar.Anchor.either)
                Text("Place and Time").tag(AspirationBar.Anchor.both)
            }
            if plan.bar.anchor != .none {
                LabeledContent("Share of successes", value: AspirationText.percent(plan.bar.anchorShare))
                Slider(value: $plan.bar.anchorShare, in: 0.5...0.95, step: 0.05) { Text("Share of successes") }
            }
            if [.time, .either, .both].contains(plan.bar.anchor) {
                Stepper("Within \(plan.bar.windowMinutes) minutes", value: $plan.bar.windowMinutes, in: 10...120, step: 5)
                Stepper("At most \(plan.bar.maxWindows) \(plan.bar.maxWindows == 1 ? "time" : "times") of day", value: $plan.bar.maxWindows, in: 1...6)
            }
        } header: {
            Text("To graduate")
        } footer: {
            Text(AspirationText.bar(plan.bar).prefix(1).uppercased() + AspirationText.bar(plan.bar).dropFirst() + ".")
        }
    }

    private var valid: Bool {
        if case .days(let days) = plan.schedule, days.isEmpty { return false }
        return true
    }

    /// A text field for an optional part of the plan: empty is none.
    private func text(_ path: WritableKeyPath<AspirationPlan, String?>) -> Binding<String> {
        Binding(get: { plan[keyPath: path] ?? "" }, set: { plan[keyPath: path] = $0.isEmpty ? nil : $0 })
    }

    private func addCondition() {
        let name = newCondition.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        if !plan.conditions.contains(name) { plan.conditions.append(name) }
        newCondition = ""
    }

    private func save() async {
        saving = true
        defer { saving = false }
        var sent = plan
        for path in [\AspirationPlan.minimum, \.place, \.cue] {
            sent[keyPath: path] = sent[keyPath: path]?.trimmingCharacters(in: .whitespacesAndNewlines)
            if sent[keyPath: path]?.isEmpty == true { sent[keyPath: path] = nil }
        }
        switch purpose {
        case .promote:
            // Untouched, the Mac's own plan (from its settings) is used.
            let untouched = aspiration.plan == nil && sent == start
            failure = await model.promote(aspiration, plan: untouched ? nil : sent)
        case .revise:
            failure = await model.revise(aspiration, plan: sent, why: why)
        }
        if failure == nil { dismiss() }
    }
}
