// The follow-up after Done or Missed: where it was, whether each of the plan's
// conditions held, what got in the way, a note. The attempt is already logged; this
// logs it again for the same day with the same time and more said, and the latest of
// a day is the one that counts, so nothing is lost if it is never filled in.
//
// The place is named from places named on this iPhone: with leave to use the
// location while the app is open, a spot within 200 m of a named place is called by
// that name, and a new spot can be named. The coordinates never leave the phone;
// only the name is sent. Without leave, the places used before are offered instead.

import CoreLocation
import SwiftUI
import TodosKit

/// One fix of where the iPhone is, asked for only while the follow-up is open.
@MainActor @Observable
final class PlaceFinder: NSObject, CLLocationManagerDelegate {
    enum State: Equatable {
        /// Leave hasn't been asked for yet.
        case notAsked
        case off
        case finding
        case found(PlacePoint)
        case failed
    }

    private(set) var state = State.notAsked
    private let manager = CLLocationManager()

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        state = Self.state(manager.authorizationStatus)
    }

    /// Finds the spot if there is leave; asks for leave only when told to.
    func start(asking: Bool = false) {
        switch manager.authorizationStatus {
        case .notDetermined:
            if asking { manager.requestWhenInUseAuthorization() }
        case .authorizedWhenInUse, .authorizedAlways:
            state = .finding
            manager.requestLocation()
        default:
            state = .off
        }
    }

    private static func state(_ status: CLAuthorizationStatus) -> State {
        switch status {
        case .notDetermined: .notAsked
        case .authorizedWhenInUse, .authorizedAlways: .finding
        default: .off
        }
    }

    // The manager was made on the main thread, so it calls back there.

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        MainActor.assumeIsolated {
            switch status {
            case .authorizedWhenInUse, .authorizedAlways:
                if case .found = state { return }
                state = .finding
                self.manager.requestLocation()
            case .notDetermined: state = .notAsked
            default: state = .off
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let last = locations.last else { return }
        let point = PlacePoint(latitude: last.coordinate.latitude, longitude: last.coordinate.longitude)
        MainActor.assumeIsolated { state = .found(point) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        MainActor.assumeIsolated {
            if case .found = state { return }
            state = .failed
        }
    }
}

struct AttemptDetailsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let aspiration: Aspiration
    let yesterday: Bool

    @State private var outcome = AttemptOutcome.done
    @State private var details = AttemptDetails()
    @State private var newTag = ""
    @State private var naming = ""
    @State private var finder = PlaceFinder()
    @State private var started = false
    /// Whether the place in the field was filled in here from the location, so a fix may replace it.
    @State private var placeFromLocation = false

    private var shown: Aspiration.DayState? { yesterday ? aspiration.yesterday : aspiration.today }
    private var conditions: [String] { aspiration.currentPlan?.conditions ?? [] }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Outcome", selection: $outcome) {
                        Text("Done").tag(AttemptOutcome.done)
                        Text("Missed").tag(AttemptOutcome.missed)
                    }
                    .pickerStyle(.segmented)
                } footer: {
                    Text(yesterday ? "For yesterday." : "For today.")
                }
                placeSection
                if !conditions.isEmpty {
                    Section {
                        ForEach(conditions, id: \.self) { name in
                            Picker(name, selection: Binding(get: { details.conditions[name] }, set: { details.conditions[name] = $0 })) {
                                Text("–").tag(Bool?.none)
                                Text("Yes").tag(Bool?.some(true))
                                Text("No").tag(Bool?.some(false))
                            }
                        }
                    } header: {
                        Text("Conditions")
                    } footer: {
                        Text("Over a round, these show what helps.")
                    }
                }
                if outcome == .missed {
                    Section("What got in the way?") {
                        let offered = Array(Set(model.tagSuggestions(for: aspiration) + details.tags)).sorted()
                        ForEach(offered, id: \.self) { tag in
                            let on = details.tags.contains(tag)
                            Button {
                                if on { details.tags.removeAll { $0 == tag } } else { details.tags.append(tag) }
                            } label: {
                                Label(tag, systemImage: on ? "checkmark.circle.fill" : "circle")
                            }
                            .foregroundStyle(.primary)
                        }
                        HStack {
                            TextField("Something else", text: $newTag)
                                .onSubmit(addTag)
                            Button("Add", action: addTag)
                                .disabled(newTag.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }
                }
                Section("Note") {
                    TextField("Anything worth remembering", text: Binding(get: { details.note ?? "" }, set: { details.note = $0.isEmpty ? nil : $0 }), axis: .vertical)
                        .lineLimit(2...6)
                }
            }
            .navigationTitle(aspiration.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Save") { save() } }
            }
            .onAppear(perform: begin)
            .onChange(of: finder.state) { _, state in
                // A named place nearby fills in the place, unless one was chosen by hand.
                guard case .found(let point) = state, let near = model.places.place(near: point) else { return }
                if details.place == nil || details.place == aspiration.lastPlace || placeFromLocation {
                    details.place = near.name
                    placeFromLocation = true
                }
            }
        }
    }

    @ViewBuilder
    private var placeSection: some View {
        Section {
            TextField("Where", text: Binding(get: { details.place ?? "" }, set: {
                details.place = $0.isEmpty ? nil : $0
                placeFromLocation = false
            }))
            let suggestions = model.placeSuggestions(for: aspiration).filter { $0 != details.place }
            if !suggestions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(suggestions, id: \.self) { name in
                            Button(name) {
                                details.place = name
                                placeFromLocation = false
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
            }
            switch finder.state {
            case .notAsked:
                Button("Use My Location to Name Places") { finder.start(asking: true) }
            case .finding:
                Label("Finding where you are…", systemImage: "location").foregroundStyle(.secondary)
            case .found(let point):
                if let near = model.places.place(near: point) {
                    Label("You’re at \(near.name).", systemImage: "location.fill").foregroundStyle(.secondary)
                } else {
                    HStack {
                        TextField("Name this place", text: $naming)
                        Button("Name") {
                            let name = naming.trimmingCharacters(in: .whitespaces)
                            Task { await model.name(place: name, at: point) }
                            details.place = name
                            placeFromLocation = true
                            naming = ""
                        }
                        .disabled(naming.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            case .off, .failed:
                EmptyView()
            }
        } header: {
            Text("Place")
        } footer: {
            switch finder.state {
            case .off: Text("Location is off for Todos, so places used before are offered instead.")
            case .found, .finding: Text("Places are named on this iPhone and kept on it. Only the name is sent to your Mac.")
            default: EmptyView()
            }
        }
    }

    private func begin() {
        guard !started else { return }
        started = true
        details = model.loggedDetails(aspiration, yesterday: yesterday)
        outcome = shown?.outcome.flatMap { $0.isKnown ? $0 : nil } ?? .done // only Done and Missed are logged here
        finder.start()
    }

    private func addTag() {
        let tag = newTag.trimmingCharacters(in: .whitespaces)
        guard !tag.isEmpty else { return }
        if !details.tags.contains(tag) { details.tags.append(tag) }
        newTag = ""
    }

    private func save() {
        var said = details
        if outcome == .done { said.tags = [] } // what got in the way is for a miss
        let at = model.loggedAt(aspiration, yesterday: yesterday) ?? Date()
        Task { await model.log(aspiration, outcome, yesterday: yesterday, details: said, at: at) }
        dismiss()
    }
}
