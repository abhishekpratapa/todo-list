// Wishes and pre-habits in the app: loading them, saying a wish, logging attempts
// (with and without a connection), and the changes of stage, the settings and the
// questions, which need the Mac.
//
// Attempts and wishes go through the same queue as habit check-ins: saved first,
// shown at once, sent when the Mac can be reached. An attempt is only ever added
// and the latest of a day counts, so it merges like a check-in. Promoting,
// revising, graduating, dropping and tuning need the Mac's answer to mean
// anything, so they are made directly and say so when it can't be reached.

import Foundation
import TodosKit

extension AppModel {
    // MARK: Reading

    /// The pre-habits, in the Mac's order. Wishes are never among them.
    var prehabits: [Aspiration] {
        aspirations.filter(\.isPrehabit)
    }

    /// Wishes, most said first, as the Mac orders them; faded ones aside.
    var wishes: [Aspiration] {
        aspirations.filter { $0.isWish && !$0.isFaded }
    }

    var fadedWishes: [Aspiration] {
        aspirations.filter { $0.isWish && $0.isFaded }
    }

    /// Aspirations that became habits, and ones put away.
    var graduated: [Aspiration] { aspirations.filter { $0.stage == .habit } }
    var dropped: [Aspiration] { aspirations.filter { $0.stage == .dropped } }
    /// Aspirations at a stage only a newer Mac knows.
    var otherStages: [Aspiration] { aspirations.filter { if case .other = $0.stage { true } else { false } } }

    /// One aspiration as shown: read in full if it has been, else as the list has it.
    func aspiration(_ id: Int) -> Aspiration? {
        guard let listed = aspirations.first(where: { $0.id == id }) else { return aspirationDetails[id] }
        guard var full = aspirationDetails[id] else { return listed }
        // The list's summary is the newer word on the round under way; the detail adds the rounds behind it.
        full.round = listed.round
        full.today = listed.today
        full.yesterday = listed.yesterday
        full.stage = listed.stage
        full.title = listed.title
        full.note = listed.note
        full.rev = listed.rev
        full.habitId = listed.habitId
        return full
    }

    /// The round under way as read in full (with the days, rates, place and time), if it has been.
    func fullRound(_ aspiration: Aspiration) -> Round? {
        guard let n = aspiration.round?.n else { return nil }
        return aspirationDetails[aspiration.id]?.rounds?.first { $0.n == n }
    }

    /// Pre-habits whose yesterday was asked for and is still empty: it can be logged until today ends.
    var prehabitsOpenYesterday: [Aspiration] {
        prehabits.filter { $0.yesterday?.asked == true && $0.yesterday?.outcome == nil && $0.round?.complete == false }
    }

    /// The questions about one aspiration, for its own screen.
    func questions(about id: Int) -> [Question] {
        questions.filter { $0.aspiration == id }
    }

    /// Place names to offer for an attempt: where it was done last, the plan's place, and those named here.
    func placeSuggestions(for aspiration: Aspiration) -> [String] {
        let attempts = (aspirationDetails[aspiration.id]?.attempts ?? []).sorted { $0.at > $1.at }.compactMap(\.place)
        let others = prehabits.compactMap(\.lastPlace)
        return places.suggestions(lastUsed: [aspiration.lastPlace].compactMap { $0 } + attempts + others, planned: aspiration.currentPlan?.place)
    }

    /// Tags used before on this pre-habit, for "What got in the way?".
    func tagSuggestions(for aspiration: Aspiration) -> [String] {
        var seen: Set<String> = []
        return (aspirationDetails[aspiration.id]?.attempts ?? []).sorted { $0.at > $1.at }.flatMap { $0.tags ?? [] }.filter { seen.insert($0).inserted }
    }

    /// True while a change to this aspiration is waiting to be sent.
    func hasWaitingChanges(aspiration id: Int) -> Bool {
        changes.contains { $0.aspirationID == id && $0.isWaiting }
    }

    // MARK: Loading

    /// Fetches every aspiration and the questions due. A Mac that has said it speaks a
    /// revision before aspirations isn't asked at all.
    func loadAspirations(with engine: SyncEngine) async throws {
        if let revision = macRevision, revision < HubClient.aspirationsRevision {
            await engine.store.aspirationsUnsupported()
            return
        }
        try await engine.refreshAspirations()
    }

    /// Fetches just the aspirations: for when the Mac says they changed.
    func refreshAspirations() async {
        guard let engine else { return }
        do {
            try await loadAspirations(with: engine)
            for id in aspirationDetails.keys { _ = try await engine.fetchAspiration(id) }
        } catch {
            report(error)
        }
        await reload()
    }

    /// A pre-habit's screen opened: read it in full if the Mac can be reached.
    func open(aspiration id: Int) async {
        guard let engine, issue == nil else { return }
        _ = try? await engine.fetchAspiration(id)
        await reload()
    }

    // MARK: Wishes

    /// Says a wish typed as one. Until the app has heard which API revision the Mac speaks
    /// (right after pairing, say), it asks first, so a wish never goes to a Mac too old to
    /// take it. Returns false, saving nothing, when it is too old: the text stays where it
    /// was typed, for the owner to see. If the Mac can't be reached to ask, the wish is kept
    /// as one and waits; a Mac that turns out too old sets it aside in Sync, in its words.
    func sayWishChecked(_ text: String) async -> Bool {
        if await takesWishes() == false { return false }
        await sayWish(text)
        return true
    }

    /// Says a wish: "I'd like to …". It is saved at once and the Mac counts it when it can
    /// be reached; what the Mac answers ("said on 3 days, now a pre-habit") is shown then.
    /// `id` counts it towards that aspiration, as bringing back a dropped one does.
    func sayWish(_ text: String, id: Int? = nil) async {
        let said = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !said.isEmpty || id != nil else { return }
        guard let change = await make(.wish(text: said, aspiration: id, at: Date(), zone: TimeZone.current.identifier)) else { return }
        if changes.first(where: { $0.id == change.id })?.isWaiting == true {
            notice = Notice(text: AspirationText.savedWish)
        }
    }

    enum WishOutcome: Equatable {
        /// The Mac's answer, in a sentence.
        case said(String)
        case waiting, notPaired
        case refused(String)
    }

    /// A wish from outside the app (Shortcuts, Siri). It is saved at once; this then waits
    /// a few seconds to see whether it reached the Mac, so the answer can say what happened.
    func wishFromOutside(_ text: String, waitingAtMost seconds: Double = 8) async -> WishOutcome {
        await start()
        guard phase == .paired, let store else { return .notPaired }
        // Only what is known already: Siri shouldn't wait on a Mac that may not answer. If it
        // turns out too old, the wish is set aside and that is the answer.
        guard mayWish else { return .refused(AspirationText.macTooOldForWishes) }
        holdingSaid = true
        defer { holdingSaid = false }
        let change = await store.add(.wish(text: text, aspiration: nil, at: Date(), zone: TimeZone.current.identifier))
        await reload()
        let sending = Task { await self.send() }
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline, changes.contains(where: { $0.id == change.id && $0.isWaiting }), issue == nil {
            try? await Task.sleep(for: .milliseconds(100))
        }
        _ = sending
        if let still = changes.first(where: { $0.id == change.id }) {
            if case .rejected(let message) = still.state { return .refused(message) }
            return .waiting
        }
        // Told here, so it isn't told again when the app is next opened. Answers to wishes
        // said earlier, sent with it, are kept for the app to show.
        let said = await store.takeSaid()
        for earlier in said.dropLast() { await store.noteSaid(earlier) }
        return said.last.map(WishOutcome.said) ?? .waiting
    }

    /// What saying `text` would do, for showing while typing. Nil if the Mac can't be asked.
    func previewWish(_ text: String) async -> HubClient.WishPreview? {
        guard issue == nil, aspirationsSupported != false else { return nil }
        return try? await client?.previewWish(text)
    }

    // MARK: Attempts

    /// Logs a pre-habit as done or missed, today or yesterday. It shows at once and is
    /// sent when the Mac can be reached. `at` is when it happened; now, unless a
    /// follow-up is adding details to an attempt logged earlier.
    func log(_ aspiration: Aspiration, _ outcome: AttemptOutcome, yesterday: Bool = false, details: AttemptDetails = AttemptDetails(), at: Date = Date()) async {
        guard let day = yesterday ? aspiration.yesterday : aspiration.today, day.asked else { return }
        await make(.attempt(aspiration: aspiration.id, name: aspiration.title, outcome: outcome, day: day.day, at: at,
                            zone: TimeZone.current.identifier, details: details, backfilled: yesterday))
    }

    /// When the attempt that counts for a day was made, for a follow-up that keeps its time:
    /// the waiting one's, else the Mac's.
    func loggedAt(_ aspiration: Aspiration, yesterday: Bool = false) -> Date? {
        guard let day = (yesterday ? aspiration.yesterday : aspiration.today)?.day else { return nil }
        for change in changes.reversed() where change.isWaiting {
            if case .attempt(aspiration.id, _, _, day, let at, _, _, _) = change.kind { return at }
        }
        let attempts = aspirationDetails[aspiration.id]?.attempts ?? []
        return attempts.filter { $0.day == day && $0.undone != true }.max { $0.at < $1.at }?.at
    }

    /// The details the attempt that counts for a day already has, to start a follow-up from.
    func loggedDetails(_ aspiration: Aspiration, yesterday: Bool = false) -> AttemptDetails {
        guard let day = (yesterday ? aspiration.yesterday : aspiration.today)?.day else { return AttemptDetails() }
        for change in changes.reversed() where change.isWaiting {
            if case .attempt(aspiration.id, _, _, day, _, _, let details, _) = change.kind { return details }
        }
        guard let attempt = (aspirationDetails[aspiration.id]?.attempts ?? []).filter({ $0.day == day && $0.undone != true }).max(by: { $0.at < $1.at }) else { return AttemptDetails() }
        return AttemptDetails(place: attempt.place, conditions: attempt.conditions ?? [:], tags: attempt.tags ?? [], note: attempt.note)
    }

    /// Takes back what was logged for a day: the attempts the Mac has for it, and any made
    /// here that it may not have yet. Naming them means it can't remove one made elsewhere since.
    func undoAttempt(_ aspiration: Aspiration, yesterday: Bool = false) async {
        guard let shown = yesterday ? aspiration.yesterday : aspiration.today else { return }
        let day = shown.day
        let listed = cachedAspirations.aspirations.first { $0.id == aspiration.id }
        var ids = Set([listed?.today, listed?.yesterday].compactMap { $0 }.filter { $0.day == day }.compactMap(\.attempt))
        ids.formUnion((cachedAspirations.details[aspiration.id]?.attempts ?? []).filter { $0.day == day && $0.undone != true }.map(\.id))
        var takenBackHere: Set<UUID> = []
        var keys: [UUID] = []
        for change in changes where change.aspirationID == aspiration.id && change.isWaiting {
            switch change.kind {
            case .undoAttempt(_, _, _, let named, let namedKeys, _):
                ids.subtract(named)
                takenBackHere.formUnion(namedKeys)
            case .attempt(_, _, _, day, _, _, _, _):
                keys.append(change.id)
            default:
                break
            }
        }
        keys.removeAll(where: takenBackHere.contains)
        guard !ids.isEmpty || !keys.isEmpty else { return }
        await make(.undoAttempt(aspiration: aspiration.id, name: aspiration.title, day: day, attempts: ids.sorted(), keys: keys, at: Date()))
    }

    enum OutsideAttempt: Equatable {
        case logged, alreadyLogged, notAsked, notFound, notPaired
    }

    /// "Done" on a pre-habit's reminder: logged through the same queue as in the app.
    func logFromOutside(aspiration id: Int, day: Day) async -> OutsideAttempt {
        await start()
        guard phase == .paired, let store else { return .notPaired }
        await store.reloadChanges()
        await store.reloadAspirations()
        await reload()
        guard let aspiration = aspirations.first(where: { $0.id == id && $0.isPrehabit }) else { return .notFound }
        let yesterday = aspiration.yesterday?.day == day
        guard let shown = yesterday ? aspiration.yesterday : aspiration.today, shown.day == day else { return .notAsked }
        guard shown.asked else { return .notAsked }
        guard shown.outcome == nil else { return .alreadyLogged }
        await log(aspiration, .done, yesterday: yesterday, details: AttemptDetails(place: aspiration.lastPlace))
        return .logged
    }

    // MARK: Places

    /// Names the spot this iPhone is at. Only the name ever leaves the phone.
    func name(place: String, at point: PlacePoint) async {
        await store?.name(place: place, at: point)
        await reload()
    }

    func forget(place: String) async {
        await store?.forget(place: place)
        await reload()
    }

    // MARK: Changes that need the Mac

    // Each returns what went wrong, in words for the user, or nil.

    func promote(_ aspiration: Aspiration, plan: AspirationPlan?) async -> String? {
        await changing { try await $0.promote(aspiration.id, plan: plan, key: UUID()).aspiration }
    }

    func revise(_ aspiration: Aspiration, plan: AspirationPlan, why: String?) async -> String? {
        await changing { try await $0.revise(aspiration.id, plan: plan, why: why?.nonEmpty, key: UUID()).aspiration }
    }

    enum Graduation: Equatable {
        case made(habit: String)
        /// The bar isn't met: the Mac's words, to show before "graduate anyway".
        case barNotMet(String)
        case failed(String)
    }

    /// Makes the pre-habit a habit. Refused while the bar isn't met, unless `force`.
    func graduate(_ aspiration: Aspiration, habit: HabitDraft, force: Bool) async -> Graduation {
        guard let client, let store else { return .failed("This iPhone isn’t connected to a Mac.") }
        do {
            let made = try await client.graduate(aspiration.id, habit: habit, force: force, key: UUID())
            await store.keep(made.aspiration)
            if let habit = made.habit { await store.keep(habit) }
            _ = try? await engine?.refreshAspirations() // graduating may have started a wish waiting its turn
            _ = try? await engine?.refreshHabits()
            await reload()
            return .made(habit: made.habit?.name ?? habit.name)
        } catch HubError.invalid("bar_not_met", let message) {
            return .barNotMet(message)
        } catch {
            return .failed(failure(error) ?? "")
        }
    }

    func drop(_ aspiration: Aspiration, why: String? = nil) async -> String? {
        await changing { try await $0.drop(aspiration.id, why: why?.nonEmpty, key: UUID()).aspiration }
    }

    /// Brings a dropped aspiration back as a wish, its history kept: saying it again does that.
    func bringBack(_ aspiration: Aspiration) async {
        await sayWish(aspiration.title, id: aspiration.id)
    }

    func edit(_ aspiration: Aspiration, title: String, note: String) async -> String? {
        await changing { try await $0.editAspiration(aspiration.id, rev: aspiration.rev, title: title, note: note) }
    }

    /// Deletes an aspiration and its whole history. Every screen asks first.
    func delete(_ aspiration: Aspiration) async -> String? {
        let failed = await changing { client in
            try await client.deleteAspiration(aspiration.id, rev: aspiration.rev)
            return nil
        }
        if failed == nil {
            await store?.forget(aspiration: aspiration.id)
            await reload()
        }
        return failed
    }

    private func changing(_ change: (HubClient) async throws -> Aspiration?) async -> String? {
        guard let client, let store else { return "This iPhone isn’t connected to a Mac." }
        do {
            if let aspiration = try await change(client) { await store.keep(aspiration) }
            _ = try? await engine?.refreshAspirations() // a change of stage can start or end others
            for id in cachedAspirations.details.keys { _ = try? await engine?.fetchAspiration(id) }
            await reload()
            return nil
        } catch {
            return failure(error)
        }
    }

    /// What went wrong, for the user; nil for a cancelled request.
    private func failure(_ error: Error) -> String? {
        guard let error = error as? HubError else { return nil }
        switch error {
        case .notFound(let message) where message == "No such endpoint.":
            return AspirationText.macTooOldForWishes
        case .notFound:
            Task { await refreshAspirations() }
            return "That is no longer on your Mac."
        case .server(409, _, _):
            Task { await refreshAspirations() }
            return "It was changed on your Mac in the meantime. It is shown as it is now; make your change again."
        case .invalid(_, let message):
            return message
        default:
            report(error)
            return "Your Mac can’t be reached right now. This needs it; logging an attempt or saying a wish doesn’t."
        }
    }

    // MARK: Tuning and questions

    /// The Tuning screen's settings, proposals and history. Nil if the Mac can't be reached.
    func loadTuning() async throws -> AspirationTuning {
        guard let client else { throw HubError.transport(.notConnectedToInternet) }
        return try await client.tuning()
    }

    /// Runs a change to the settings and says what went wrong, if anything.
    func tune(_ change: (HubClient) async throws -> AspirationTuning) async -> (AspirationTuning?, String?) {
        guard let client else { return (nil, "This iPhone isn’t connected to a Mac.") }
        do {
            let tuning = try await change(client)
            await refreshAspirations() // the questions, and promotions a setting may have let through
            return (tuning, nil)
        } catch {
            return (nil, failure(error))
        }
    }

    /// Answers a question: one of its choices, "notnow" (a swipe away), or "stop" (stop asking this).
    /// It is gone from screen at once; if the Mac can't be told, it comes back.
    func answer(_ question: Question, choice: String) async -> String? {
        guard let client else { return "This iPhone isn’t connected to a Mac." }
        questions.removeAll { $0.id == question.id }
        do {
            try await client.answer(question.id, choice: choice)
            await refreshAspirations()
            return nil
        } catch {
            await reload()
            return failure(error)
        }
    }
}

private extension String {
    var nonEmpty: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
