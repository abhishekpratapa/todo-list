// The aspiration endpoints of /api/v1 (revision 9). A Mac whose Todos is older has
// none of them and answers 404, which the app takes as "no aspirations here".

import Foundation

extension HubClient {
    /// The API revision that added aspirations.
    public static let aspirationsRevision = 9

    public struct AspirationList: Decodable, Sendable, Equatable {
        public var aspirations: [Aspiration]
        /// How many wishes there are, faded ones aside, whether or not they were asked for.
        public var wishes: Int
        public var faded: Int?
        public var zone: String?
        /// The number the `aspirations` live update announces.
        public var version: Int?
    }

    /// What saying a wish answers: what it was counted towards, on how many different
    /// days it has now been said, and the result in one sentence.
    public struct Expressed: Decodable, Sendable, Equatable {
        public var aspiration: Aspiration
        public var matched: Bool
        public var created: Bool
        public var revived: Bool?
        public var promoted: Bool
        public var queued: Bool?
        public var days: Int
        /// "“Type faster” has now been said on 3 different days, so it is a pre-habit: …"
        public var message: String
    }

    /// What saying a wish would do, without saying it.
    public struct WishPreview: Decodable, Sendable, Equatable {
        public struct Match: Decodable, Sendable, Equatable {
            public var id: Int
            public var title: String
        }

        public var match: Match?
        public var days: Int
        public var promotes: Bool
        /// "A wish: “Type faster”. Said twice before; this makes it a pre-habit." Nil for nothing to go on.
        public var line: String?
    }

    /// What a change to an aspiration answers: the aspiration afterwards, and what else it made.
    public struct AspirationResult: Decodable, Sendable, Equatable {
        public var aspiration: Aspiration
        public var attempt: Attempt?
        public var undone: [Int]?
        /// Graduating: the habit it made.
        public var habit: Habit?
        /// Graduating or dropping made room: wishes waiting their turn that started.
        public var started: [Int]?
    }

    /// An attempt to log. `day` is only needed to log yesterday.
    public struct AttemptDraft: Encodable, Sendable, Equatable {
        public var outcome: AttemptOutcome
        public var at: Date?
        public var zone: String?
        public var date: Day?
        public var place: String?
        public var conditions: [String: Bool]?
        public var tags: [String]?
        public var note: String?

        public init(outcome: AttemptOutcome, at: Date? = nil, zone: String? = nil, date: Day? = nil, place: String? = nil,
                    conditions: [String: Bool]? = nil, tags: [String]? = nil, note: String? = nil) {
            self.outcome = outcome
            self.at = at
            self.zone = zone
            self.date = date
            self.place = place
            self.conditions = conditions
            self.tags = tags
            self.note = note
        }
    }

    // MARK: Reading

    /// Aspirations. By default the pre-habits and the habits they became; `stage` may
    /// name others ("wish", "dropped", "all"). "all" includes faded wishes.
    public func aspirations(stage: String? = nil, faded: Bool = false) async throws -> AspirationList {
        var query: [String: String] = [:]
        if let stage { query["stage"] = stage }
        if faded { query["faded"] = "true" }
        return try await get("/aspirations", query: query)
    }

    /// One aspiration in full: every round worked out, and the attempts behind them.
    public func aspiration(_ id: Int) async throws -> Aspiration {
        try await (get("/aspirations/\(id)") as OneAspiration).aspiration
    }

    // MARK: Wishes

    /// Says a wish: counted towards the aspiration `id` names, else the one the Mac
    /// matches it to, else a new wish. `at` and `zone` say when and where it was said,
    /// for a wish kept on this iPhone while the Mac couldn't be reached.
    public func express(_ text: String, id: Int? = nil, at: Date? = nil, zone: String? = nil, key: UUID? = nil) async throws -> Expressed {
        struct Body: Encodable, Sendable {
            var text: String?
            var id: Int?
            var at: Date?
            var zone: String?
        }
        let body = Body(text: text.isEmpty ? nil : text, id: id, at: at, zone: zone)
        return try decode(await send("POST", "/aspirations", body: body, headers: Self.keyed(key)).data)
    }

    /// What saying `text` would do. Nothing is written.
    public func previewWish(_ text: String) async throws -> WishPreview {
        try decode(await send("POST", "/aspirations/preview", body: ["text": text]).data)
    }

    // MARK: Attempts (only ever added, so they need no revision)

    public func logAttempt(_ id: Int, _ draft: AttemptDraft, key: UUID? = nil) async throws -> AspirationResult {
        // Only Done and Missed are ever logged from here; one only a newer Mac knows is shown, not sent.
        guard draft.outcome.isKnown else { throw HubError.invalid(code: "unknown_outcome", message: "This version of the app can only log Done or Missed.") }
        return try decode(await send("POST", "/aspirations/\(id)/attempts", body: draft, headers: Self.keyed(key)).data)
    }

    /// Takes attempts back: the ones the Mac has (`attempts`) and ones this iPhone sent or
    /// is about to send (`keys`). Naming them means an undo that arrives late can't
    /// remove an attempt logged elsewhere in the meantime.
    public func undoAttempts(_ id: Int, attempts: [Int], keys: [UUID], at: Date? = nil, key: UUID? = nil) async throws -> AspirationResult {
        struct Body: Encodable, Sendable {
            var attempts: [Int]
            var keys: [String]
            var at: Date?
        }
        return try decode(await send("POST", "/aspirations/\(id)/undo", body: Body(attempts: attempts, keys: keys.map(\.uuidString), at: at), headers: Self.keyed(key)).data)
    }

    // MARK: Changes of stage (they need the Mac)

    /// Makes a wish a pre-habit now, whatever its count. Round 1 starts today.
    public func promote(_ id: Int, plan: AspirationPlan? = nil, key: UUID? = nil) async throws -> AspirationResult {
        if let plan { try Self.sendable(plan) }
        struct Body: Encodable, Sendable { var plan: AspirationPlan? }
        return try decode(await send("POST", "/aspirations/\(id)/promote", body: Body(plan: plan), headers: Self.keyed(key)).data)
    }

    /// Closes the round under way and starts the next, today, with `plan`.
    public func revise(_ id: Int, plan: AspirationPlan, why: String? = nil, key: UUID? = nil) async throws -> AspirationResult {
        try Self.sendable(plan)
        struct Body: Encodable, Sendable {
            var plan: AspirationPlan
            var why: String?
        }
        return try decode(await send("POST", "/aspirations/\(id)/revise", body: Body(plan: plan, why: why), headers: Self.keyed(key)).data)
    }

    /// A plan with a part only a newer Mac knows is never sent back: written out, it would
    /// lose what this app couldn't read, and overwrite it on the Mac.
    static func sendable(_ plan: AspirationPlan) throws {
        guard plan.isKnown else { throw HubError.invalid(code: "unknown_plan", message: AspirationText.updateToEdit) }
    }

    /// Makes the pre-habit a habit: the suggested one, with `habit` over it. While the bar
    /// isn't met the Mac refuses with `bar_not_met`, unless `force` is true.
    public func graduate(_ id: Int, habit: HabitDraft? = nil, force: Bool = false, key: UUID? = nil) async throws -> AspirationResult {
        struct Body: Encodable, Sendable {
            var habit: HabitDraft?
            var force: Bool?
        }
        return try decode(await send("POST", "/aspirations/\(id)/graduate", body: Body(habit: habit, force: force ? true : nil), headers: Self.keyed(key)).data)
    }

    /// Puts an aspiration away at any stage, keeping its history.
    public func drop(_ id: Int, why: String? = nil, key: UUID? = nil) async throws -> AspirationResult {
        struct Body: Encodable, Sendable { var why: String? }
        return try decode(await send("POST", "/aspirations/\(id)/drop", body: Body(why: why), headers: Self.keyed(key)).data)
    }

    /// Edits the title or the note, if the aspiration is still at `rev`.
    public func editAspiration(_ id: Int, rev: Int, title: String? = nil, note: String? = nil) async throws -> Aspiration {
        struct Body: Encodable, Sendable {
            var title: String?
            var note: String?
        }
        return try (decode(await send("PATCH", "/aspirations/\(id)", body: Body(title: title, note: note), headers: ["If-Match": "\"\(rev)\""]).data) as OneAspiration).aspiration
    }

    /// Deletes an aspiration and its whole history, if it is still at `rev`.
    public func deleteAspiration(_ id: Int, rev: Int) async throws {
        _ = try await send("DELETE", "/aspirations/\(id)", headers: ["If-Match": "\"\(rev)\""])
    }

    // MARK: Tuning and questions

    private struct TuningAnswer: Decodable { var tuning: AspirationTuning }

    public func tuning() async throws -> AspirationTuning {
        try await get("/aspirations/tuning")
    }

    /// Changes a setting, with why.
    public func setParam(_ key: String, to value: TuningValue, reason: String? = nil) async throws -> AspirationTuning {
        struct Body: Encodable, Sendable {
            var key: String
            var value: TuningValue
            var reason: String?
        }
        return try (decode(await send("POST", "/aspirations/tuning/settings", body: Body(key: key, value: value, reason: reason), headers: Self.keyed(UUID())).data) as TuningAnswer).tuning
    }

    /// Puts a setting back to its default; every setting, with no key.
    public func resetParam(_ key: String?) async throws -> AspirationTuning {
        struct Body: Encodable, Sendable { var key: String? }
        return try (decode(await send("POST", "/aspirations/tuning/reset", body: Body(key: key)).data) as TuningAnswer).tuning
    }

    /// Takes back a change to a setting, by its number in the history.
    public func undoChange(_ change: Int) async throws -> AspirationTuning {
        try (decode(await send("POST", "/aspirations/tuning/undo", body: ["change": change]).data) as TuningAnswer).tuning
    }

    /// "Apply" (true) or "Keep" (false) on a proposal. A declined one rests two weeks.
    public func decide(proposal: String, accept: Bool) async throws -> AspirationTuning {
        try (decode(await send("POST", "/aspirations/tuning/proposals", body: ["proposal": proposal, "decision": accept ? "accept" : "decline"]).data) as TuningAnswer).tuning
    }

    /// The questions to show now.
    public func questions() async throws -> Questions {
        try await get("/aspirations/feedback")
    }

    /// Answers a question: one of its choices' ids, or "notnow", or "stop" (stop asking this kind).
    public func answer(_ question: String, choice: String, key: UUID? = nil) async throws {
        _ = try await send("POST", "/aspirations/feedback", body: ["question": question, "choice": choice], headers: Self.keyed(key ?? UUID()))
    }

    /// Stops or resumes a kind of question.
    public func asking(_ ask: String, _ on: Bool) async throws {
        struct Body: Encodable, Sendable {
            var ask: String
            var asking: Bool
        }
        _ = try await send("POST", "/aspirations/feedback/asks", body: Body(ask: ask, asking: on))
    }

    private struct OneAspiration: Decodable {
        var aspiration: Aspiration
    }
}
