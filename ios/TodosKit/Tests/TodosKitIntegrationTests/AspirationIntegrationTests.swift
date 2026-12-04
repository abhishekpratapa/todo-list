// Aspirations against a real Todos server (temporary data directory).
//
// The Mac works a round out; between syncs the phone reckons it itself
// (AspirationReckoning.swift). As for habits, the phone is given what the Mac said
// on some day, logs attempts "offline" over the days that follow, and its
// reckoning at each point is held to what the Mac says at that same point once
// the attempts have reached it. The server's clock is pinned for each question.

#if os(macOS)
import Foundation
import Testing
@testable import TodosKit

@Suite("Aspirations, against a real Todos server", .enabled(if: TestHub.node != nil, "Node.js is needed to run the Todos server"))
struct AspirationIntegrationTests {
    let hub: TestHub
    let phone: HubClient
    let store: LocalStore
    let engine: SyncEngine

    static let zone = TimeZone(identifier: "America/Chicago")!
    /// A Monday five weeks back, so every day these tests speak of is in the past.
    static let origin = Day(Date(), calendar: .gregorian(in: zone)).weekStart.adding(days: -35)

    init() throws {
        hub = try TestHub()
        phone = hub.phone()
        store = LocalStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("todoskit-aspirations-\(UUID().uuidString)", isDirectory: true))
        engine = SyncEngine(client: phone, store: store)
        try hub.habitZone(Self.zone.identifier, at: at(-1, "12:00"))
    }

    func day(_ offset: Int) -> Day {
        Self.origin.adding(days: offset)
    }

    /// `time` on a clock in Chicago, `offset` days after the origin.
    func at(_ offset: Int, _ time: String) -> Date {
        let day = day(offset)
        let clock = ClockTime(time)!
        return Calendar.gregorian(in: Self.zone).date(from: DateComponents(year: day.year, month: day.month, day: day.day, hour: clock.hour, minute: clock.minute))!
    }

    /// An attempt logged on the phone at `offset`/`time`, for that day or the one before.
    func attempt(_ heard: Aspiration, _ outcome: AttemptOutcome, _ offset: Int, _ time: String, forYesterday: Bool = false, details: AttemptDetails = AttemptDetails()) -> PendingChange {
        let when = at(offset, time)
        let today = HabitClock.day(of: when, zone: Self.zone, dayStart: .defaultDayStart)
        return PendingChange(createdAt: when, kind: .attempt(aspiration: heard.id, name: heard.title, outcome: outcome, day: forYesterday ? today.adding(days: -1) : today,
                                                              at: when, zone: Self.zone.identifier, details: details, backfilled: forYesterday))
    }

    /// A pre-habit promoted on the Mac on day 0, as the Mac showed it then.
    func prehabit(_ title: String = "type faster", plan: [String: Any]? = nil) throws -> Aspiration {
        let said = try hub.express(title, at: at(0, "08:00"))
        try hub.promote(said.aspiration.id, plan: plan, at: at(0, "08:01"))
        return try #require(try hub.aspirations(at: at(0, "08:02")).first { $0.id == said.aspiration.id })
    }

    final class Offline: @unchecked Sendable {
        let heard: Aspiration
        var changes: [PendingChange] = []
        init(_ heard: Aspiration) { self.heard = heard }
    }

    /// The phone does these things without a connection; then they reach the Mac. The
    /// phone's reckoning at `offset`/`time` must be what the Mac says at that moment.
    func then(_ offline: Offline, _ new: [PendingChange], at offset: Int, _ time: String, _ note: String, sourceLocation: SourceLocation = #_sourceLocation) async throws {
        offline.changes += new
        for change in new { await store.put(change) }
        #expect(await engine.replay() == .finished, "\(note): delivered", sourceLocation: sourceLocation)
        let left = await store.changes
        #expect(left.isEmpty, "\(note): nothing refused \(left.map(\.state))", sourceLocation: sourceLocation)

        let moment = at(offset, time)
        let mine = offline.heard.reckoned(with: offline.changes, now: moment, zone: Self.zone)
        let theirs = try #require(try hub.aspirations(at: moment).first { $0.id == offline.heard.id }, sourceLocation: sourceLocation)
        func same<T: Equatable>(_ what: String, _ a: T, _ b: T) {
            #expect(a == b, "\(note): \(what)", sourceLocation: sourceLocation)
        }
        let (m, t) = (try #require(mine.round), try #require(theirs.round))
        same("the row of days", m.calendar, t.calendar)
        same("the counts", [m.asked, m.done, m.missed, m.unlogged, m.total], [t.asked, t.done, t.missed, t.unlogged, t.total])
        same("the rate", m.rate, t.rate)
        same("whether the bar can be met", m.canMeet, t.canMeet)
        same("whether it is met", m.met, t.met)
        same("the day and the days left", [m.day, m.left], [t.day, t.left])
        same("complete", m.complete, t.complete)
        same("the outcome", m.outcome, t.outcome)
        same("the line", m.line, t.line)
        same("the checklist", m.check?.requirements, t.check?.requirements)
        func plain(_ day: Aspiration.DayState?) -> [String] {
            [day?.day.description ?? "-", "\(day?.asked ?? false)", day?.outcome?.rawValue ?? "-"]
        }
        same("today", plain(mine.today), plain(theirs.today))
        same("yesterday", plain(mine.yesterday), plain(theirs.yesterday))
    }

    @Test("a round's numbers on the phone agree with the Mac's over two weeks of attempts made offline")
    func reckoning() async throws {
        let heard = try prehabit()
        #expect(heard.round?.calendar == "o_____________" && heard.today?.asked == true)
        let offline = Offline(heard)

        try await then(offline, [attempt(heard, .done, 0, "09:00")], at: 0, "21:00", "the first day, done")
        try await then(offline, [attempt(heard, .missed, 2, "08:00", forYesterday: true), attempt(heard, .done, 2, "08:05")], at: 2, "20:00",
                       "yesterday logged late as missed, then today done")
        try await then(offline, [], at: 4, "12:00", "two days left empty")
        let today = attempt(heard, .done, 5, "10:00", details: AttemptDetails(place: "Stanford", conditions: ["slept well": true]))
        try await then(offline, [today], at: 5, "10:30", "done the day after an empty one")
        let undo = PendingChange(createdAt: at(5, "11:00"), kind: .undoAttempt(aspiration: heard.id, name: heard.title, day: day(5), attempts: [], keys: [today.id], at: at(5, "11:00")))
        try await then(offline, [undo, attempt(heard, .missed, 5, "11:01", details: AttemptDetails(tags: ["tired"]))], at: 5, "12:00", "taken back, and logged as missed instead")
        try await then(offline, [attempt(heard, .done, 6, "01:30")], at: 6, "02:00", "after midnight it is still the evening before")
        try await then(offline, (7...12).map { attempt(heard, .done, $0, "09:00") }, at: 12, "21:00", "a good week")
        try await then(offline, [], at: 13, "12:00", "the last day, not logged yet")
        try await then(offline, [], at: 15, "12:00", "the round is over and waits for a decision")
    }

    @Test("a plan counted in weeks agrees too")
    func weekly() async throws {
        let heard = try prehabit("stretch", plan: ["schedule": ["kind": "weekly", "target": 3], "length": 14])
        let offline = Offline(heard)
        try await then(offline, [attempt(heard, .done, 0, "09:00"), attempt(heard, .done, 2, "09:00")], at: 2, "21:00", "two days of three")
        try await then(offline, [attempt(heard, .missed, 5, "09:00")], at: 8, "12:00", "the first week over, one short")
        try await then(offline, [attempt(heard, .done, 9, "09:00", forYesterday: true)], at: 9, "12:00", "yesterday logged late")
    }

    @Test("an attempt sent twice is recorded once, and the Mac's own attempts are taken back by id")
    func idempotent() async throws {
        let heard = try prehabit()
        let change = attempt(heard, .done, 1, "09:00")
        await store.put(change)
        #expect(await engine.replay() == .finished)
        await store.put(change) // as if the answer had been lost and it was sent again
        #expect(await engine.replay() == .finished)
        let attempts = try hub.aspiration(heard.id).attempts ?? []
        #expect(attempts.count == 1 && attempts[0].outcome == .done)

        let onMac = try hub.logAttempt(heard.id, ["outcome": "missed", "date": "yesterday"], at: at(3, "09:00"))
        let id = try #require(try hub.aspiration(heard.id).attempts?.last?.id)
        _ = try await phone.undoAttempts(heard.id, attempts: [id], keys: [], at: at(3, "09:30"))
        #expect(try hub.aspiration(heard.id).attempts?.last?.undone == true && onMac.yesterday?.outcome == .missed)
    }

    @Test("taking back a day the Mac knows only by its latest attempt takes back the earlier ones too, and none logged since")
    func undoWholeDay() async throws {
        let heard = try prehabit()
        await store.put(attempt(heard, .done, 1, "09:00"))
        await store.put(attempt(heard, .missed, 1, "09:30"))
        #expect(await engine.replay() == .finished)
        // All the list tells the phone of the day is the attempt that counts: the Missed.
        let seen = try #require(try hub.aspirations(at: at(1, "10:00")).first { $0.id == heard.id }?.today)
        #expect(seen.outcome == .missed)
        let latest = try #require(seen.attempt)
        // Logged on the Mac after the phone last heard from it, before the undo arrives: it stays.
        try hub.logAttempt(heard.id, ["outcome": "done", "date": "yesterday"], at: at(2, "08:00"))
        let undo = PendingChange(createdAt: at(1, "10:05"), kind: .undoAttempt(aspiration: heard.id, name: heard.title, day: day(1), attempts: [latest], keys: [], at: at(1, "10:05")))
        await store.put(undo)
        #expect(await engine.replay() == .finished)
        #expect(await store.changes.isEmpty)
        let attempts = try hub.aspiration(heard.id).attempts ?? []
        #expect(attempts.map(\.undone) == [true, true, false], "\(attempts.map { "\($0.id) \($0.outcome) \($0.undone ?? false)" })")
    }

    @Test("wishes said offline count on the days they were said;the third day makes a pre-habit, and the answers are kept to show")
    func wishes() async throws {
        for (offset, text) in [(0, "type faster"), (1, "Type faster!"), (2, "type faster")] {
            await store.put(PendingChange(createdAt: at(offset, "07:00"), kind: .wish(text: text, aspiration: nil, at: at(offset, "07:00"), zone: Self.zone.identifier)))
        }
        let again = PendingChange(createdAt: at(2, "07:01"), kind: .wish(text: "type faster", aspiration: nil, at: at(2, "07:01"), zone: Self.zone.identifier))
        await store.put(again)
        #expect(await engine.replay() == .finished)
        await store.put(again)
        #expect(await engine.replay() == .finished)

        let said = await store.takeSaid()
        #expect(said.count == 5 && said[0].hasPrefix("A new wish: “Type faster”."))
        #expect(said[2].contains("so it is a pre-habit"), "\(said[2])")
        let typed = try #require(try hub.aspirations(stage: "all").first { $0.title == "Type faster" })
        #expect(typed.stage == .prehabit && typed.said?.times == 4, "the wish sent twice was counted once")
        #expect(await store.aspirations.aspirations.first { $0.id == typed.id }?.isPrehabit == true)
    }

    @Test("refresh brings every stage and the questions; one aspiration in full brings its rounds")
    func refresh() async throws {
        let heard = try prehabit()
        try hub.express("learn the cello", at: at(1, "08:00"))
        let cached = try await engine.refreshAspirations()
        #expect(cached.supported == true && cached.wishes == 1 && Set(cached.aspirations.map(\.stage)) == [.prehabit, .wish])
        #expect(cached.questions != nil)
        let full = try #require(try await engine.fetchAspiration(heard.id))
        let kept = await store.aspirations.details[heard.id]
        #expect(full.rounds?.count == 1 && full.attempts != nil && kept != nil)
    }

    @Test("graduating from the phone makes a real habit, with the suggested schedule under the name given")
    func graduating() async throws {
        let said = try hub.express("floss", at: at(0, "08:00"))
        try hub.promote(said.aspiration.id, plan: ["length": 3, "bar": ["minRate": 0.6, "minAttempts": 3]], at: at(0, "08:01"))
        for offset in 0...2 { try hub.logAttempt(said.aspiration.id, ["outcome": "done"], at: at(offset, "21:00")) }
        let full = try await phone.aspiration(said.aspiration.id)
        let suggested = try #require(full.rounds?.last?.suggestedHabit)
        #expect(full.round?.check?.met == true)

        let made = try await phone.graduate(full.id, habit: HabitDraft(name: "Floss", icon: "🦷", schedule: try #require(suggested.schedule)))
        #expect(made.aspiration.stage == .habit && made.habit?.name == "Floss" && made.aspiration.habitId == made.habit?.id)
        #expect(try await phone.habits().habits.contains { $0.name == "Floss" && $0.icon == "🦷" })
    }

    @Test("a refused graduation says what isn't met, in the Mac's words")
    func refused() async throws {
        let heard = try prehabit()
        await #expect {
            _ = try await phone.graduate(heard.id)
        } throws: { error in
            guard case HubError.invalid("bar_not_met", let message) = error else { return false }
            return message.contains("hasn’t met its bar yet")
        }
    }

    @Test("aspirations are announced on the live connection, apart from the list")
    func live() async throws {
        let heard = try prehabit()
        let log = LiveLog()
        await log.start(LiveUpdates(client: phone, pauses: [0.2]))
        #expect(await log.saw { if case .live = $0 { true } else { false } })
        try hub.logAttempt(heard.id, ["outcome": "done"], at: at(0, "20:00"))
        #expect(await log.saw { if case .aspirationsChanged = $0 { true } else { false } })
        await log.stop()
    }
}
#endif
