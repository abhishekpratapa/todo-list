// Tuning: the rules wishes and rounds follow, each with its value, its default and
// what it controls; what the feedback proposes changing, with the evidence, to
// Apply or Keep; every change made and why, which can be undone; Reset; and which
// questions are asked. All of it is the Mac's, so it is read and changed there.

import SwiftUI
import TodosKit

struct TuningView: View {
    @Environment(AppModel.self) private var model
    @State private var tuning: AspirationTuning?
    @State private var failure: String?
    @State private var confirmingReset = false
    @State private var busy = false

    var body: some View {
        Group {
            if let tuning {
                list(tuning)
            } else if let failure {
                ContentUnavailableView("Can’t Reach Your Mac", systemImage: "wifi.slash", description: Text(failure))
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Tuning")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .confirmationDialog("Put every setting back to its default?", isPresented: $confirmingReset, titleVisibility: .visible) {
            Button("Reset All", role: .destructive) { run { try await $0.resetParam(nil) } }
        } message: {
            Text("Each change is kept in the history and can be undone.")
        }
    }

    private func load() async {
        do {
            tuning = try await model.loadTuning()
            failure = nil
        } catch {
            failure = "The settings are kept on your Mac, and it can’t be reached right now."
        }
    }

    private func list(_ tuning: AspirationTuning) -> some View {
        List {
            if let failure {
                Section { Text(failure).foregroundStyle(.red) }
            }
            if !tuning.notices.isEmpty {
                Section("Changed on its own") {
                    ForEach(tuning.notices) { change in changeRow(change, undo: true) }
                }
            }
            if !tuning.proposals.isEmpty {
                Section("Proposed") {
                    ForEach(tuning.proposals) { proposalRow($0, tuning) }
                }
            }
            Section {
                ForEach(tuning.settings.filter { !$0.key.hasPrefix("questions.") }) { settingRow($0) }
            } header: {
                Text("Settings")
            } footer: {
                Text("A change to how rounds are judged applies from the next round; the rounds under way keep the rules they started with.")
            }
            questionsSection(tuning)
            if !tuning.history.isEmpty {
                Section("History") {
                    ForEach(tuning.history.prefix(30)) { change in changeRow(change, undo: change.undoes == nil) }
                }
            }
            Section {
                Button("Reset All to Defaults", role: .destructive) { confirmingReset = true }
                    .disabled(tuning.settings.allSatisfy(\.isDefault))
            }
        }
        .listStyle(.insetGrouped)
        .disabled(busy)
        .refreshable { await load() }
    }

    // MARK: A setting

    @ViewBuilder
    private func settingRow(_ setting: Setting) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            control(setting)
            Text(setting.what).font(.caption).foregroundStyle(.secondary)
            HStack(spacing: 10) {
                Text(setting.isDefault ? "Default" : "Default: \(setting.shownDefault ?? setting.default?.description ?? "–")")
                if !setting.isDefault {
                    Button("Reset") { run { try await $0.resetParam(setting.key) } }
                        .buttonStyle(.borderless)
                }
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private func control(_ setting: Setting) -> some View {
        switch setting.kind {
        case "bool":
            Toggle(setting.label, isOn: Binding(get: { setting.value.flag ?? false }, set: { on in set(setting, .flag(on)) }))
        case "choice":
            Picker(setting.label, selection: Binding(get: { setting.value.text ?? "" }, set: { set(setting, .text($0)) })) {
                ForEach(setting.choices ?? [], id: \.self) { Text($0.capitalized).tag($0) }
            }
        case "int", "number", "daily", "weekly":
            if let value = setting.value.number {
                let step = setting.step ?? 1
                Stepper(value: Binding(get: { value }, set: { set(setting, .number(($0 / step).rounded() * step)) }),
                        in: (setting.min ?? 0)...(setting.max ?? 1_000), step: step) {
                    LabeledContent(setting.label, value: setting.shown ?? shown(value, setting))
                }
            } else {
                LabeledContent(setting.label, value: setting.shown ?? setting.value.description)
            }
        default:
            LabeledContent(setting.label, value: setting.shown ?? setting.value.description)
        }
    }

    private func shown(_ value: Double, _ setting: Setting) -> String {
        if setting.unit == "share" { return AspirationText.percent(value) }
        let number = value == value.rounded() ? String(Int(value)) : String(format: "%.2f", value)
        return [number, setting.unit].compactMap { $0 }.joined(separator: " ")
    }

    private func set(_ setting: Setting, _ value: TuningValue) {
        guard value != setting.value else { return }
        run { try await $0.setParam(setting.key, to: value, reason: "Changed on iPhone") }
    }

    // MARK: Proposals and history

    private func proposalRow(_ proposal: Proposal, _ tuning: AspirationTuning) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(proposal.change ?? "\(tuning.setting(proposal.key)?.label ?? proposal.key): \(proposal.from?.description ?? "–") → \(proposal.to?.description ?? "–")")
                .font(.subheadline.weight(.semibold))
            Text(proposal.evidence).font(.footnote).foregroundStyle(.secondary)
            HStack(spacing: 12) {
                Button(proposal.apply ?? "Apply") { run { try await $0.decide(proposal: proposal.id, accept: true) } }
                    .buttonStyle(.borderedProminent)
                Button(proposal.keep ?? "Keep") { run { try await $0.decide(proposal: proposal.id, accept: false) } }
                    .buttonStyle(.bordered)
            }
            .controlSize(.small)
        }
        .padding(.vertical, 4)
    }

    private func changeRow(_ change: SettingChange, undo: Bool) -> some View {
        let label = tuning?.setting(change.key)?.label ?? change.key
        return VStack(alignment: .leading, spacing: 3) {
            Text("\(label): \(change.from?.description ?? "–") → \(change.to?.description ?? "–")").font(.subheadline)
            if let reason = change.reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
            if let at = change.at { Text(at.formatted(date: .abbreviated, time: .shortened)).font(.caption2).foregroundStyle(.secondary) }
        }
        .swipeActions {
            if undo { Button("Undo") { run { try await $0.undoChange(change.id) } }.tint(.orange) }
        }
        .contextMenu {
            if undo { Button("Undo This Change") { run { try await $0.undoChange(change.id) } } }
        }
    }

    // MARK: Questions

    @ViewBuilder
    private func questionsSection(_ tuning: AspirationTuning) -> some View {
        Section {
            ForEach(tuning.settings.filter { $0.key.hasPrefix("questions.") }) { settingRow($0) }
            ForEach(tuning.questions.kinds ?? []) { kind in
                Toggle(isOn: Binding(get: { !kind.stopped }, set: { on in asking(kind.ask, on) })) {
                    Text(kind.what).font(.subheadline)
                }
            }
        } header: {
            Text("Questions")
        } footer: {
            Text("Now and then a small question asks whether a rule fits you. The answers, with how rounds go, are what proposals are made from.")
        }
    }

    private func asking(_ ask: String, _ on: Bool) {
        busy = true
        Task {
            defer { busy = false }
            do {
                try await model.client?.asking(ask, on)
                await load()
                await model.refreshAspirations()
            } catch {
                failure = "Your Mac can’t be reached right now."
            }
        }
    }

    private func run(_ change: @escaping (HubClient) async throws -> AspirationTuning) {
        busy = true
        Task {
            let (tuned, failed) = await model.tune(change)
            if let tuned { tuning = tuned }
            failure = failed
            busy = false
        }
    }
}
