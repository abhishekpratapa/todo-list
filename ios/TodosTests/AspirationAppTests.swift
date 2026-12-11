// Wishes and pre-habits in the app: loading them, logging attempts with and without
// a connection, saying a wish offline and being told what the Mac made of it,
// graduating, and a Mac too old to know them. The network is a stand-in Mac
// (FakeMac); the files on disk are real. That the phone's reckoning agrees with
// the real server is tested in TodosKit.

import Foundation
import Testing
@testable import Todos
@testable import TodosKit

@MainActor
@Suite("Aspirations in the app, online and off")
struct AspirationAppTests {
    let mac = FakeMac()
    let keychain = KeychainCredentialStore(service: "com.abhishekpratapa.todos.tests.\(UUID().uuidString)")
    let credentials = try! HubCredentials(address: HubAddress("my-mac.tail1234.ts.net"), token: "test-token-\(UUID().uuidString)")
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("todos-aspiration-tests-\(UUID().uuidString)", isDirectory: true)
    private let channel = AsyncStream.makeStream(of: LiveState.self)

    init() {
        mac.apiRevision = 9
    }

    func launch() -> AppModel {
        AppModel(credentials: keychain, makeClient: { [mac] in mac.client($0) }, liveStates: { [channel] _ in channel.stream }, dataDirectory: directory, makeDevice: nil)
    }

    func paired() async -> AppModel {
        let model = launch()
        #expect(await model.pair(credentials) == nil)
        return model
    }

    func cleanUp() {
        try? keychain.clear()
        try? FileManager.default.removeItem(at: directory)
    }

    func eventually(_ condition: () -> Bool) async -> Bool {
        for _ in 0..<300 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
        return condition()
    }

    @Test("pre-habits load apart from the habits; Done shows at once, reaches the Mac, and a second tap takes it back")
    func logging() async throws {
        defer { cleanUp() }
        let typing = mac.addPrehabit("Type faster")
        mac.addHabit("Brush teeth")
        let model = await paired()
        #expect(model.aspirationsSupported == true && model.prehabits.map(\.title) == ["Type faster"])
        #expect(model.habits.map(\.name) == ["Brush teeth"], "a pre-habit isn't a habit")
        #expect(model.prehabitsOpenYesterday.map(\.id) == [typing.id], "yesterday was asked for and is empty")

        await model.log(try #require(model.aspiration(typing.id)), .done, details: AttemptDetails(place: "Desk"))
        #expect(model.aspiration(typing.id)?.today?.outcome == .done)
        #expect(mac.aspiration(typing.id)?.today?.outcome == .done && mac.aspiration(typing.id)?.lastPlace == "Desk")
        #expect(model.changes.isEmpty && model.waitingAdditions.isEmpty && model.tasks.isEmpty)

        await model.log(try #require(model.aspiration(typing.id)), .missed, yesterday: true)
        #expect(mac.aspiration(typing.id)?.yesterday?.outcome == .missed && model.prehabitsOpenYesterday.isEmpty)

        await model.undoAttempt(try #require(model.aspiration(typing.id)))
        #expect(model.aspiration(typing.id)?.today?.outcome == nil && mac.aspiration(typing.id)?.today?.outcome == nil)
        #expect(mac.aspiration(typing.id)?.yesterday?.outcome == .missed, "only today's was taken back")
    }

    @Test("Done, then Missed, then Missed tapped again: the day is empty, on the phone and on the Mac")
    func changedMind() async throws {
        defer { cleanUp() }
        let typing = mac.addPrehabit("Type faster")
        let model = await paired()
        await model.log(try #require(model.aspiration(typing.id)), .done)
        await model.log(try #require(model.aspiration(typing.id)), .missed)
        #expect(mac.aspiration(typing.id)?.today?.outcome == .missed && model.aspiration(typing.id)?.today?.outcome == .missed)

        await model.undoAttempt(try #require(model.aspiration(typing.id)))
        #expect(model.changes.isEmpty)
        #expect(mac.aspiration(typing.id)?.today?.outcome == nil, "the Done logged before the Missed was taken back too")
        #expect(model.aspiration(typing.id)?.today?.outcome == nil)
    }

    @Test("on a pre-habit's screen, Done reaches the Mac at once, and the follow-up starts from it: its place, its time")
    func followUpOnline() async throws {
        defer { cleanUp() }
        let typing = mac.addPrehabit("Type faster")
        let model = await paired()
        await model.open(aspiration: typing.id) // its screen reads it in full
        #expect(model.aspirationDetails[typing.id]?.attempts?.isEmpty == true)

        let before = Date()
        await model.log(try #require(model.aspiration(typing.id)), .done, details: AttemptDetails(place: "Desk"))
        #expect(model.changes.isEmpty && mac.recordedAttempts == 1)
        let logged = try #require(model.aspiration(typing.id))
        #expect(model.loggedDetails(logged).place == "Desk", "the follow-up keeps the place Done filled in")
        let at = try #require(model.loggedAt(logged), "the follow-up keeps the time Done was tapped")
        #expect(at >= before.addingTimeInterval(-1) && at <= Date())

        await model.undoAttempt(logged)
        #expect(model.aspirationDetails[typing.id]?.attempts?.allSatisfy { $0.undone == true } == true)
        #expect(model.loggedAt(try #require(model.aspiration(typing.id))) == nil, "one taken back is not followed up")
    }

    @Test("with no connection an attempt waits, shows, survives a relaunch, and is sent once; a follow-up keeps the time")
    func offline() async throws {
        defer { cleanUp() }
        let typing = mac.addPrehabit("Type faster", conditions: ["slept well"])
        var model = await paired()
        mac.isUnreachable = true
        await model.log(try #require(model.aspiration(typing.id)), .done)
        let logged = try #require(model.aspiration(typing.id))
        let first = try #require(model.loggedAt(logged))
        #expect(model.aspiration(typing.id)?.today?.outcome == .done && model.hasWaitingChanges(aspiration: typing.id))
        #expect(model.waiting.map(\.summary) == ["Log done"] && model.title(for: model.waiting[0]) == "Type faster")

        // The follow-up adds a place and a condition to the same day, at the same time.
        await model.log(try #require(model.aspiration(typing.id)), .done, details: AttemptDetails(place: "Desk", conditions: ["slept well": true]),
                        at: first)
        #expect(model.loggedDetails(try #require(model.aspiration(typing.id))).conditions == ["slept well": true])

        model = launch()
        await model.start()
        #expect(model.aspiration(typing.id)?.today?.outcome == .done && model.waiting.count == 2, "nothing was lost")
        let relaunched = try #require(model.aspiration(typing.id))
        let kept = try #require(model.loggedAt(relaunched))
        #expect(abs(kept.timeIntervalSince(first)) < 0.001, "the time it was logged, to the millisecond kept on disk")

        mac.isUnreachable = false
        await model.activate()
        #expect(await eventually { model.changes.isEmpty })
        #expect(mac.aspiration(typing.id)?.today?.outcome == .done && mac.recordedAttempts == 2 && mac.aspiration(typing.id)?.lastPlace == "Desk")
        let writes = mac.writes.count
        await model.send()
        #expect(mac.writes.count == writes, "nothing is sent twice")
    }

    @Test("a wish said offline is kept; once it reaches the Mac, what it made of it is shown")
    func wishOffline() async throws {
        defer { cleanUp() }
        let model = await paired()
        await model.activate()
        mac.isUnreachable = true
        await model.sayWish("learn the cello")
        #expect(model.notice?.text == AspirationText.savedWish)
        #expect(model.waiting.map(\.summary) == ["Say a wish: “learn the cello”"] && model.waitingAdditions.isEmpty, "a wish isn't a task")

        mac.isUnreachable = false
        await model.send()
        #expect(await eventually { model.notice?.text == "A wish: “Learn the cello”, said on 1 of 3 days." })
        #expect(model.wishes.map(\.title) == ["Learn the cello"] && model.prehabits.isEmpty, "a wish stays off the Habits tab")
    }

    @Test("several wishes said offline: each answer is shown, in a short list, and then they are gone")
    func wishesOffline() async throws {
        defer { cleanUp() }
        let model = await paired()
        await model.activate()
        mac.isUnreachable = true
        for text in ["learn the cello", "type faster", "learn the cello"] { await model.sayWish(text) }
        #expect(model.waiting.count == 3)

        mac.isUnreachable = false
        await model.send()
        #expect(await eventually { model.notice?.lines.count == 3 })
        #expect(model.notice?.text == "3 wishes reached your Mac")
        #expect(model.notice?.lines == ["A wish: “Learn the cello”, said on 1 of 3 days.", "A wish: “Type faster”, said on 1 of 3 days.",
                                        "A wish: “Learn the cello”, said on 1 of 3 days."], "\(model.notice?.lines ?? [])")
        #expect(await model.store?.takeSaid() == [], "seen, they are cleared")
    }

    /// Paired earlier, opened again: the app hasn't heard this time which revision the Mac
    /// speaks, and has never loaded its aspirations.
    func pairedNotYetAsked() async throws -> AppModel {
        try keychain.save(credentials)
        let model = launch()
        await model.start()
        #expect(model.phase == .paired && model.macRevision == nil && model.aspirationsSupported == nil)
        return model
    }

    @Test("before the Mac has said its revision, a wish is checked first: a Mac with wishes counts it")
    func wishBeforeRevisionNew() async throws {
        defer { cleanUp() }
        let model = try await pairedNotYetAsked()
        #expect(model.mayWish, "a ~ line reads as a wish until the Mac says otherwise")
        #expect(await model.sayWishChecked("learn the cello"))
        #expect(model.macRevision == 9)
        #expect(await eventually { mac.allAspirations.map(\.title) == ["Learn the cello"] } && model.waitingAdditions.isEmpty && mac.all.isEmpty)
    }

    @Test("before the Mac has said its revision, a wish is checked first: a Mac too old for them keeps nothing, and it isn't a task")
    func wishBeforeRevisionOld() async throws {
        defer { cleanUp() }
        mac.apiRevision = 8
        let model = try await pairedNotYetAsked()
        #expect(await !model.sayWishChecked("learn the cello"))
        #expect(model.macRevision == 8 && !model.mayWish)
        #expect(model.changes.isEmpty && mac.all.isEmpty, "nothing was saved: the words stay in the field")
        #expect(!mac.requests.contains { $0.url?.path.contains("/aspirations") == true })
        #expect(await model.wishFromOutside("learn the cello") == .refused(AspirationText.macTooOldForWishes))
        #expect(model.changes.isEmpty)
    }

    @Test("before the Mac has said its revision, and it can't be reached, a wish is kept as a wish")
    func wishBeforeRevisionOffline() async throws {
        defer { cleanUp() }
        mac.isUnreachable = true
        let model = try await pairedNotYetAsked()
        #expect(await model.sayWishChecked("learn the cello"))
        #expect(model.waiting.map(\.summary) == ["Say a wish: “learn the cello”"] && model.waitingAdditions.isEmpty)
    }

    /// Times of day to run it at, the Mac's day boundary (3 AM) among them, so the test
    /// means the same whatever the clock says when it runs.
    nonisolated static let times = ["12:00", "00:00", "00:33", "02:59", "03:00", "23:59"]

    @Test("a newer Mac's schedule and stage: the list comes through whole, and the plan isn't offered for editing", arguments: times)
    func newerMac(at time: String) async throws {
        defer { cleanUp() }
        // The day as the Mac tells it at `now`: before 3 AM, it is still the day before.
        let clock = try #require(ClockTime(time))
        let now = try #require(Calendar.current.date(bySettingHour: clock.hour, minute: clock.minute, second: 0, of: Date()))
        let today = HabitClock.day(of: now, zone: .current, dayStart: .defaultDayStart)
        let swim = mac.addAspiration { id in
            var a = Aspiration(id: id, title: "Swim", stage: .prehabit, plan: AspirationPlan(schedule: .other("monthly")), planLine: "on the 1st and 15th")
            a.round = Round(n: 1, start: today, end: today.adding(days: 59), plan: a.plan, day: 1, left: 60, calendar: "o")
            a.today = .init(day: today, asked: true)
            a.yesterday = .init(day: today.adding(days: -1), asked: false)
            return a
        }
        let cello = mac.addAspiration { Aspiration(id: $0, title: "Learn the cello", stage: .other("someday")) }
        let typing = mac.addPrehabit("Type faster")
        let model = await paired()
        #expect(model.aspirations.map(\.id).sorted() == [swim.id, cello.id, typing.id], "\(model.aspirations.map(\.title))")
        #expect(model.prehabits.map(\.id) == [swim.id, typing.id] && model.otherStages.map(\.id) == [cello.id] && model.dropped.isEmpty)

        let shown = try #require(model.aspiration(swim.id))
        #expect(!shown.planIsEditable && model.aspiration(typing.id)?.planIsEditable == true)
        #expect(AspirationText.plan(try #require(shown.currentPlan)) == AspirationText.unknownSchedule)
        // Logging still works: the Mac says the day is asked for.
        await model.log(shown, .done, at: now)
        #expect(mac.aspiration(swim.id)?.today?.outcome == .done)
        // A revision with it is refused here, before the Mac is asked.
        let failure = await model.revise(shown, plan: try #require(shown.currentPlan), why: nil)
        #expect(failure == AspirationText.updateToEdit)
        #expect(!mac.requests.contains { $0.url?.path.hasSuffix("/revise") == true })
    }

    @Test("Add a Wish from Shortcuts answers with the Mac's words, or says it is kept")
    func fromShortcuts() async throws {
        defer { cleanUp() }
        let model = await paired()
        let said = await model.wishFromOutside("learn the cello")
        #expect(said == .said("A wish: “Learn the cello”, said on 1 of 3 days."), "\(said) \(model.changes.map(\.state))")
        mac.isUnreachable = true
        #expect(await model.wishFromOutside("learn the cello", waitingAtMost: 0.3) == .waiting)
        #expect(model.waiting.count == 1)
    }

    @Test("graduating is refused while the bar isn't met, then made anyway, and the habit appears")
    func graduating() async throws {
        defer { cleanUp() }
        let typing = mac.addPrehabit("Type faster")
        let model = await paired()
        mac.refusesGraduation = true
        var draft = HabitDraft.everyDay()
        draft.name = "Type"
        let refused = await model.graduate(try #require(model.aspiration(typing.id)), habit: draft, force: false)
        guard case .barNotMet(let message) = refused else { Issue.record("expected a refusal, got \(refused)"); return }
        #expect(message.contains("hasn’t met its bar"))
        #expect(await model.graduate(try #require(model.aspiration(typing.id)), habit: draft, force: true) == .made(habit: "Type"))
        #expect(model.prehabits.isEmpty && model.graduated.map(\.title) == ["Type faster"] && model.habits.map(\.name) == ["Type"])

        // Without the Mac, nothing is queued and the reason is given.
        let floss = mac.addPrehabit("Floss")
        await model.refreshAspirations()
        mac.isUnreachable = true
        #expect(await model.drop(try #require(model.aspiration(floss.id))) != nil && model.changes.isEmpty)
    }

    @Test("a Mac whose Todos is older isn't asked about aspirations, and everything else works as before")
    func olderMac() async throws {
        defer { cleanUp() }
        mac.apiRevision = 8
        mac.addHabit("Brush teeth")
        let model = await paired()
        #expect(model.aspirationsSupported == false && model.aspirations.isEmpty && model.issue == nil)
        #expect(model.habits.map(\.name) == ["Brush teeth"])
        #expect(!mac.requests.contains { $0.url?.path.contains("/aspirations") == true })

        // Todos is updated on the Mac: next time, they are there.
        mac.apiRevision = 9
        mac.addPrehabit("Type faster")
        model.deactivate()
        await model.activate() // the app is opened again, and asks the Mac what it speaks
        #expect(model.aspirationsSupported == true && model.prehabits.map(\.title) == ["Type faster"], "\(String(describing: model.aspirationsSupported)) \(model.macRevision ?? 0) \(mac.requests.compactMap(\.url?.path).suffix(8))")
    }

    @Test("a pre-habit reminder's Done logs it through the queue; a day not asked for isn't logged")
    func fromReminder() async throws {
        defer { cleanUp() }
        let typing = mac.addPrehabit("Type faster")
        let model = await paired()
        let today = try #require(model.aspiration(typing.id)?.today?.day)
        #expect(await model.logFromOutside(aspiration: typing.id, day: today) == .logged)
        #expect(mac.aspiration(typing.id)?.today?.outcome == .done)
        #expect(await model.logFromOutside(aspiration: typing.id, day: today) == .alreadyLogged)
        #expect(await model.logFromOutside(aspiration: typing.id, day: today.adding(days: -5)) == .notAsked)
        #expect(await model.logFromOutside(aspiration: 999, day: today) == .notFound)
    }

    @Test("unpairing forgets the aspirations and the named places kept here")
    func unpairing() async throws {
        defer { cleanUp() }
        mac.addPrehabit("Type faster")
        let model = await paired()
        await model.name(place: "Desk", at: PlacePoint(latitude: 37.43, longitude: -122.17))
        #expect(model.places.places.map(\.name) == ["Desk"] && !model.prehabits.isEmpty)
        await model.unpair(erasingData: true)
        #expect(model.aspirations.isEmpty && model.places.places.isEmpty && model.aspirationsSupported == nil)
    }
}
