// Aspirations on the phone: reading what the Mac sends, bringing a pre-habit up to
// date offline, the queue (attempts, undos and wishes), what is kept on disk, the
// places kept on this iPhone, reminders, and the wish marker in quick capture.
// That the phone and the real server agree is tested in the integration tests.

import Foundation
import Testing
@testable import TodosKit

private let chicago = TimeZone(identifier: "America/Chicago")!

/// `time` on a clock in Chicago on `day`.
private func at(_ day: String, _ time: String) -> Date {
    let d = Day(day)!, t = ClockTime(time)!
    return Calendar.gregorian(in: chicago).date(from: DateComponents(year: d.year, month: d.month, day: d.day, hour: t.hour, minute: t.minute))!
}

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try HubJSON.decoder().decode(T.self, from: Data(json.utf8))
}

private func temporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("todoskit-aspirations-\(UUID().uuidString)", isDirectory: true)
    try! FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

@Suite("Aspirations as the Mac sends them")
struct AspirationModelTests {
    @Test("a pre-habit read in full decodes, every part of it, and survives a round trip through the cache")
    func detail() throws {
        let a = try decode(Aspiration.self, AspirationSample.detailJSON)
        #expect(a.id == 1 && a.title == "Type faster" && a.stage == .prehabit && a.isPrehabit && a.rev == 2)
        #expect(a.plan?.schedule == .daily && a.plan?.length == 14 && a.plan?.time == ClockTime("08:45") && a.plan?.place == "Stanford")
        #expect(a.plan?.conditions == ["slept well"] && a.plan?.bar.minRate == 0.8 && a.plan?.bar.minAttempts == 10 && a.plan?.bar.anchor == AspirationBar.Anchor.none)
        #expect(a.said?.days == 1 && a.said?.needed == 3 && a.said?.dates == [Day("2026-10-01")!])
        #expect(a.today == Aspiration.DayState(day: Day("2026-10-11")!, asked: true) && a.yesterday?.outcome == nil)
        #expect(a.remind == ClockTime("08:45") && a.lastPlace == "Home")

        let round = try #require(a.round)
        #expect(round.n == 1 && round.start == Day("2026-10-01") && round.end == Day("2026-10-14") && round.day == 11 && round.left == 4)
        #expect((round.asked, round.done, round.missed, round.unlogged, round.total) == (10, 7, 3, 1, 14))
        #expect(round.rate == 0.7 && !round.met && round.canMeet && round.calendar == "dddxdddxduo___" && round.line == "Round 1 · day 11 of 14 · 70%")
        #expect(round.check?.requirements.map(\.id) == ["complete", "rate", "attempts"] && round.check?.unmet.map(\.id) == ["complete", "rate"])
        #expect(round.tuning?["count.unlogged"] == .text("missed") && round.tuning?["round.length"] == .number(14) && round.countsUnloggedAsMissed)

        let full = try #require(a.rounds?.first)
        #expect(full.days?.first == RoundDay(day: Day("2026-10-01")!, state: .done, attempt: 3))
        #expect(full.conditions?.first?.text == "When “slept well”: 2 of 4. Otherwise: 5 of 5." && full.conditions?.first?.with.rate == 0.5)
        #expect(full.places?.top?.name == "Stanford" && full.places?.places.count == 2)
        #expect(full.times?.windows.first?.centre == ClockTime("09:50") && full.times?.windows.first?.from == ClockTime("09:20") && full.times?.spread == 45)
        #expect(full.cue?.name == nil && full.cue?.of == 7)
        #expect(full.suggestedHabit?.name == "Type faster" && full.suggestedHabit?.schedule?.slots.first?.remind == ClockTime("09:20"))
        #expect(a.attempts?.first?.conditions == ["slept well": false] && a.attempts?.first?.outcome == .done && a.attempts?.first?.place == "Stanford")

        let again = try HubJSON.decoder().decode(Aspiration.self, from: HubJSON.encoder().encode(a))
        #expect(again == a)
    }

    @Test("a stage, an anchor, an outcome or a day state added on the Mac later doesn't break the list, and is kept by its name")
    func unknownValues() throws {
        let a = try decode(Aspiration.self, #"{"id":5,"title":"Stretch","stage":"someday","rev":1,"bar":{"minRate":0.7,"anchor":"weather"}}"#)
        #expect(a.stage == .other("someday") && a.bar?.anchor == .other("weather") && a.phrasings.isEmpty)
        #expect(!a.isPrehabit && !a.isWish && a.stage.rawValue == "someday")
        #expect(try decode(RoundDay.self, #"{"day":"2026-10-01","state":"paused"}"#).state == .off)
        let day = try decode(Aspiration.DayState.self, #"{"day":"2026-10-01","asked":true,"outcome":"skipped"}"#)
        #expect(day.outcome == .other("skipped") && day.outcome?.isKnown == false)
        // Kept on this iPhone as they came.
        #expect(try HubJSON.decoder().decode(Aspiration.self, from: HubJSON.encoder().encode(a)) == a)
        #expect(try HubJSON.decoder().decode(Aspiration.DayState.self, from: HubJSON.encoder().encode(day)) == day)
        #expect(AspirationText.outcome(.other("skipped")) == "Skipped" && AspirationText.outcome(.done) == "Done")
        #expect(AspirationText.bar(AspirationBar(anchor: .other("weather"))).hasSuffix("an anchor this version of the app can’t show"))
    }

    @Test("a list from a newer Mac, with a schedule and a stage this app doesn't know, comes through whole")
    func newerMac() throws {
        let json = """
        {"aspirations":[
          {"id":1,"title":"Swim","stage":"prehabit","rev":3,"plan":{"schedule":{"kind":"monthly","dates":[1,15]},"length":60,"conditions":[],"bar":{"minRate":0.8}},
           "planLine":"on the 1st and 15th for 2 months",
           "round":{"n":1,"start":"2026-10-01","end":"2026-11-29","complete":false,"asked":1,"done":1,"missed":0,"unlogged":0,"total":4,"met":false,"canMeet":true,"calendar":"d",
                    "plan":{"schedule":{"kind":"monthly","dates":[1,15]},"length":60,"conditions":[],"bar":{"minRate":0.8}}},
           "today":{"day":"2026-10-15","asked":true,"outcome":null},"yesterday":{"day":"2026-10-14","asked":false,"outcome":null}},
          {"id":2,"title":"Learn the cello","stage":"someday","rev":1},
          {"id":3,"title":"Type faster","stage":"prehabit","rev":1,"plan":{"schedule":{"kind":"days","days":["mon","thu"]},"length":14,"conditions":[],"bar":{"minRate":0.8,"anchor":"place"}}}
        ],"wishes":0,"version":7}
        """
        let list = try decode(HubClient.AspirationList.self, json)
        #expect(list.aspirations.map(\.id) == [1, 2, 3])
        let swim = list.aspirations[0], cello = list.aspirations[1], typing = list.aspirations[2]

        #expect(swim.isPrehabit && swim.currentPlan?.schedule == .other("monthly") && swim.currentPlan?.length == 60)
        #expect(AspirationText.plan(try #require(swim.currentPlan)) == "A schedule this version of the app can’t show")
        #expect(!swim.planIsEditable && swim.currentPlan?.isKnown == false, "its plan isn't offered for editing")
        #expect(swim.currentPlan?.schedule.asks(Day("2026-10-15")!) == false, "no reminders are planned from a schedule the app can't read")
        #expect(cello.stage == .other("someday") && cello.planIsEditable)
        #expect(typing.planIsEditable && typing.currentPlan?.schedule == .days([.mon, .thu]) && typing.currentPlan?.bar.anchor == .place)

        // Kept on this iPhone and read back the same.
        let kept = try HubJSON.decoder().decode([Aspiration].self, from: HubJSON.encoder().encode(list.aspirations))
        #expect(kept == list.aspirations)
    }

    @Test("a plan with a part only a newer Mac knows is never sent back")
    func unknownPlanNotSent() async throws {
        let stub = StubTransport()
        let client = Sample.client(stub)
        let plan = AspirationPlan(schedule: .other("monthly"))
        await #expect(throws: HubError.self) { _ = try await client.revise(1, plan: plan) }
        await #expect(throws: HubError.self) { _ = try await client.promote(1, plan: AspirationPlan(bar: AspirationBar(anchor: .other("weather")))) }
        await #expect(throws: HubError.self) { _ = try await client.logAttempt(1, HubClient.AttemptDraft(outcome: .other("skipped"))) }
        #expect(stub.requests.isEmpty, "nothing reached the Mac")
    }

    @Test("a plan sends every field, empty ones as null, so a revision can take a time out")
    func planEncoding() throws {
        let plan = AspirationPlan(schedule: .weekly(target: 4), length: 21, minimum: "2 minutes", conditions: ["slept well"], bar: AspirationBar(minRate: 0.75, minAttempts: 8, anchor: .time))
        let sent = try #require(JSONSerialization.jsonObject(with: HubJSON.encoder().encode(plan)) as? [String: Any])
        #expect(sent["time"] is NSNull && sent["place"] is NSNull && sent["cue"] is NSNull && sent["minimum"] as? String == "2 minutes")
        #expect((sent["schedule"] as? [String: Any])?["kind"] as? String == "weekly" && (sent["schedule"] as? [String: Any])?["target"] as? Int == 4)
        #expect((sent["bar"] as? [String: Any])?["anchor"] as? String == "time")
        #expect(try decode(AspirationPlan.self, String(decoding: HubJSON.encoder().encode(plan), as: UTF8.self)) == plan)
        #expect(try decode(PlanSchedule.self, #""daily""#) == .daily)
        #expect(try decode(PlanSchedule.self, #"{"kind":"days","days":["mon","thu"]}"#) == .days([.mon, .thu]))
        #expect(PlanSchedule.days([.mon]).asks(Day("2026-10-05")!) && !PlanSchedule.days([.mon]).asks(Day("2026-10-06")!))
    }

    @Test("a setting's value is a number, a choice or a switch, and a whole number is sent whole")
    func values() throws {
        let tuning = try decode(AspirationTuning.self, AspirationSample.tuningJSON)
        #expect(tuning.setting("round.length")?.value == .number(14) && tuning.setting("round.length")?.step == 7)
        #expect(tuning.setting("bar.minRate")?.value == .number(0.8) && tuning.setting("bar.minRate")?.shown == "80%")
        #expect(tuning.setting("count.unlogged")?.value == .text("missed") && tuning.setting("count.unlogged")?.choices == ["missed", "skipped"])
        #expect(tuning.setting("questions.paused")?.value == .flag(false))
        #expect(tuning.questions.due.first?.choices.map(\.id) == ["done", "missed", "unsure"] && tuning.questions.kinds?.count == 8)
        #expect(String(decoding: try HubJSON.encoder().encode(TuningValue.number(21)), as: UTF8.self) == "21")
        #expect(String(decoding: try HubJSON.encoder().encode(TuningValue.number(0.85)), as: UTF8.self) == "0.85")
        #expect(try decode(TuningValue.self, "1") == .number(1), "a 1 is a number, not a switch")
        #expect(try decode(TuningValue.self, "true") == .flag(true))
    }

    @Test("what saying a wish answers")
    func expressed() throws {
        let said = try decode(HubClient.Expressed.self, AspirationSample.expressedJSON)
        #expect(said.matched && !said.created && !said.promoted && said.days == 1 && said.aspiration.title == "Learn the guitar" && said.aspiration.isWish)
        #expect(said.message == "“Learn the guitar” is a wish, said on 1 day; 2 more days and it becomes a pre-habit.")
    }
}

@Suite("A pre-habit brought up to date on the phone")
struct AspirationReckoningTests {
    let mac = try! decode(Aspiration.self, AspirationSample.detailJSON)

    func attempt(_ outcome: AttemptOutcome, _ day: String, at time: String? = nil, backfilled: Bool = false) -> PendingChange {
        let when = at(time.map { _ in day } ?? "2026-10-11", time ?? "12:00")
        return PendingChange(createdAt: when, kind: .attempt(aspiration: 1, name: "Type faster", outcome: outcome, day: Day(day)!, at: when, zone: chicago.identifier,
                                                              details: AttemptDetails(), backfilled: backfilled))
    }

    @Test("with nothing waiting, on the day the Mac spoke of, it is the Mac's word")
    func unchanged() {
        let shown = mac.reckoned(now: at("2026-10-11", "12:00"), zone: chicago)
        #expect(shown.round?.calendar == mac.round?.calendar && shown.round?.rate == 0.7 && shown.round?.asked == 10 && shown.round?.canMeet == true)
        #expect(shown.round?.check == mac.round?.check && shown.round?.line == "Round 1 · day 11 of 14 · 70%")
        #expect(shown.today == mac.today && shown.yesterday == mac.yesterday)
    }

    @Test("attempts made offline show at once, with the rate and the checklist they make")
    func offlineAttempts() {
        let changes = [attempt(.done, "2026-10-10", backfilled: true), attempt(.done, "2026-10-11")]
        let shown = mac.reckoned(with: changes, now: at("2026-10-11", "12:30"), zone: chicago)
        let round = shown.round!
        #expect(round.calendar == "dddxdddxddd___" && (round.done, round.missed, round.unlogged, round.asked) == (9, 2, 0, 11))
        #expect(round.rate == 0.8182 && round.met && round.line == "Round 1 · day 11 of 14 · 82%")
        #expect(round.check?.requirements.map(\.met) == [false, true, true] && round.check?.metNow == true && round.check?.met == false)
        #expect(round.check?.requirements[1].text == "A rate of 80%: 9 of 11, 82%.")
        #expect(shown.today?.outcome == .done && shown.yesterday?.outcome == .done)
        // The latest of a day counts.
        let changed = mac.reckoned(with: changes + [attempt(.missed, "2026-10-11")], now: at("2026-10-11", "13:00"), zone: chicago)
        #expect(changed.today?.outcome == .missed && changed.round?.calendar == "dddxdddxddx___")
        // Days the round doesn't have, or another pre-habit's attempts, change nothing.
        var other = attempt(.done, "2026-10-11")
        other.kind = .attempt(aspiration: 2, name: "Other", outcome: .done, day: Day("2026-10-11")!, at: Date(), zone: chicago.identifier, details: AttemptDetails(), backfilled: false)
        #expect(mac.reckoned(with: [attempt(.done, "2026-10-20"), other], now: at("2026-10-11", "12:00"), zone: chicago).round?.calendar == mac.round?.calendar)
    }

    @Test("days that pass without the Mac: left empty, they count as missed, and the bar can slip out of reach")
    func daysPass() {
        let shown = mac.reckoned(now: at("2026-10-13", "09:00"), zone: chicago)
        let round = shown.round!
        #expect(round.calendar == "dddxdddxduuuo_" && (round.done, round.missed, round.unlogged, round.asked) == (7, 5, 3, 12))
        #expect(round.rate == 0.5833 && !round.canMeet && round.day == 13 && round.left == 2)
        #expect(shown.today == Aspiration.DayState(day: Day("2026-10-13")!, asked: true) && shown.yesterday?.day == Day("2026-10-12"))
        // Before 03:00 it is still the night before.
        #expect(mac.reckoned(now: at("2026-10-12", "02:30"), zone: chicago).today?.day == Day("2026-10-11"))
        // Past the end the round is over and waits for a decision; there is nothing left to ask for.
        let over = mac.reckoned(now: at("2026-10-16", "09:00"), zone: chicago)
        #expect(over.round?.complete == true && over.round?.outcome == "ended" && over.round?.awaitsDecision == true && over.round?.left == 0 && over.today?.asked == false)
        #expect(over.round?.line == "Round 1 · ended 2026-10-14 · 50%")
    }

    @Test("a schedule only a newer Mac knows: nothing is walked forward, and this iPhone's own attempts still show")
    func unknownSchedule() {
        var newer = mac
        newer.round?.plan?.schedule = .other("monthly")
        newer.plan?.schedule = .other("monthly")
        let shown = newer.reckoned(with: [attempt(.done, "2026-10-11")], now: at("2026-10-13", "09:00"), zone: chicago)
        #expect(shown.round == newer.round, "the Mac's numbers stand")
        #expect(shown.today?.day == Day("2026-10-11") && shown.today?.outcome == .done)
        let mine = attempt(.missed, "2026-10-11")
        let undo = PendingChange(kind: .undoAttempt(aspiration: 1, name: "Type faster", day: Day("2026-10-11")!, attempts: [], keys: [mine.id], at: Date()))
        #expect(newer.reckoned(with: [mine, undo], now: at("2026-10-11", "12:00"), zone: chicago).today?.outcome == nil)
        #expect(PrehabitReminderPlan.plan(for: [newer], now: at("2026-10-11", "06:00"), zone: chicago).isEmpty)
    }

    @Test("a round that leaves empty days out of the rate")
    func skipped() {
        var mac = mac
        mac.round?.tuning?["count.unlogged"] = .text("skipped")
        let round = mac.reckoned(now: at("2026-10-13", "09:00"), zone: chicago).round!
        #expect((round.done, round.missed, round.unlogged, round.asked) == (7, 2, 3, 9) && round.rate == 0.7778)
    }

    @Test("an attempt taken back: one made here, by its key; one on the Mac, by its id")
    func undo() {
        let mine = attempt(.done, "2026-10-11")
        let undo = PendingChange(kind: .undoAttempt(aspiration: 1, name: "Type faster", day: Day("2026-10-11")!, attempts: [], keys: [mine.id], at: Date()))
        #expect(mac.reckoned(with: [mine, undo], now: at("2026-10-11", "12:00"), zone: chicago).today?.outcome == nil)

        var logged = mac
        logged.round?.calendar = "dddxdddxddd___"
        logged.today?.outcome = .done
        logged.today?.attempt = 13
        let back = PendingChange(kind: .undoAttempt(aspiration: 1, name: "Type faster", day: Day("2026-10-11")!, attempts: [13], keys: [], at: Date()))
        let shown = logged.reckoned(with: [back], now: at("2026-10-11", "12:00"), zone: chicago)
        #expect(shown.today?.outcome == nil && shown.today?.attempt == nil && shown.round?.calendar == "dddxdddxddo___")
        #expect(logged.reckoned(with: [back, attempt(.missed, "2026-10-11")], now: at("2026-10-11", "12:00"), zone: chicago).today?.outcome == .missed)
    }

    @Test("a plan counted in weeks: each week asks for its number, any day of it")
    func weekly() throws {
        var mac = mac
        mac.round?.plan?.schedule = .weekly(target: 3)
        mac.round?.calendar = "d.d.d..d.xo___"
        let round = mac.reckoned(now: at("2026-10-11", "12:00"), zone: chicago).round!
        // Week 1: 3 of 3. Week 2 (to the 14th, still running): 1 done and 1 missed so far.
        #expect(round.done == 4 && round.missed == 1 && round.total == 6, "\(round.done) \(round.missed) \(round.total)")
        #expect(round.calendar == "d.d.d..d.xo___")
        let more = mac.reckoned(with: [attempt(.done, "2026-10-11")], now: at("2026-10-11", "12:00"), zone: chicago).round!
        #expect(more.done == 5 && more.calendar == "d.d.d..d.xd___")
    }

    @Test("wishes and anything else that isn't a pre-habit are shown as they are")
    func others() throws {
        let wish = try decode(HubClient.Expressed.self, AspirationSample.expressedJSON).aspiration
        #expect(wish.reckoned(now: at("2026-12-01", "12:00"), zone: chicago) == wish)
    }
}

@Suite("Wishes and attempts in the queue")
struct AspirationQueueTests {
    @Test("the new kinds of change are kept on disk, say what they are, and belong to no task or habit")
    func kinds() async throws {
        let directory = temporaryDirectory()
        let store = LocalStore(directory: directory)
        let details = AttemptDetails(place: "Stanford", conditions: ["slept well": true], tags: ["coffee"], note: "fast today")
        let logged = await store.add(.attempt(aspiration: 1, name: "Type faster", outcome: .done, day: Day("2026-10-10")!, at: Date(timeIntervalSince1970: 1_800_000_000), zone: "America/Chicago", details: details, backfilled: true))
        await store.add(.undoAttempt(aspiration: 1, name: "Type faster", day: Day("2026-10-10")!, attempts: [3], keys: [logged.id], at: Date()))
        await store.add(.wish(text: "learn the cello", aspiration: nil, at: Date(), zone: "America/Chicago"))

        let reopened = await LocalStore(directory: directory).changes
        #expect(reopened.map(\.summary) == ["Log done for yesterday", "Take back an attempt", "Say a wish: “learn the cello”"])
        #expect(reopened.map(\.aspirationID) == [1, 1, nil] && reopened.allSatisfy { $0.taskID == nil && $0.habitID == nil && $0.isAboutAspirations })
        #expect(reopened.first?.kind == logged.kind)
        // Tasks are untouched by them.
        #expect([Sample.task(1)].applying(reopened) == [Sample.task(1)])
    }

    @Test("an attempt goes with its key, its details, and its day only when it is yesterday's")
    func sendingAttempts() async throws {
        let stub = StubTransport()
        let store = LocalStore(directory: temporaryDirectory())
        let engine = SyncEngine(client: Sample.client(stub), store: store)
        let when = at("2026-10-11", "08:52")
        let today = await store.add(.attempt(aspiration: 1, name: "Type faster", outcome: .done, day: Day("2026-10-11")!, at: when, zone: "America/Chicago",
                                             details: AttemptDetails(place: "Stanford", conditions: ["slept well": true], tags: ["coffee"]), backfilled: false))
        let late = await store.add(.attempt(aspiration: 1, name: "Type faster", outcome: .missed, day: Day("2026-10-10")!, at: when, zone: "America/Chicago",
                                            details: AttemptDetails(), backfilled: true))
        stub.reply(201, #"{"aspiration":\#(AspirationSample.detailJSON)}"#)
        stub.reply(201, #"{"aspiration":\#(AspirationSample.detailJSON)}"#)
        #expect(await engine.replay() == .finished)
        let (first, second) = (stub.requests[0], stub.requests[1])
        #expect(first.url?.path == "/api/v1/aspirations/1/attempts" && first.value(forHTTPHeaderField: "Idempotency-Key") == today.id.uuidString)
        let body = stub.body(first)
        #expect(body["outcome"] as? String == "done" && body["place"] as? String == "Stanford" && body["date"] == nil && body["zone"] as? String == "America/Chicago")
        #expect(body["conditions"] as? [String: Bool] == ["slept well": true] && body["tags"] as? [String] == ["coffee"] && body["note"] == nil)
        #expect(stub.body(second)["date"] as? String == "2026-10-10" && stub.body(second)["place"] == nil && second.value(forHTTPHeaderField: "Idempotency-Key") == late.id.uuidString)
        #expect(await store.changes.isEmpty)
        #expect(await store.aspirations.aspirations.first?.title == "Type faster")
        #expect(await store.aspirations.details[1]?.rounds?.count == 1, "an answer read in full is kept as the detail")
    }

    @Test("a refused attempt is kept with the Mac's words; a Mac too old says so; a deleted pre-habit is forgotten")
    func refusals() async throws {
        let stub = StubTransport()
        let store = LocalStore(directory: temporaryDirectory())
        let engine = SyncEngine(client: Sample.client(stub), store: store)
        await store.keep(try decode(Aspiration.self, AspirationSample.detailJSON))
        let outside = await store.add(.attempt(aspiration: 1, name: "Type faster", outcome: .done, day: Day("2026-10-20")!, at: Date(), zone: "UTC", details: AttemptDetails(), backfilled: false))
        stub.reply(400, #"{"error":{"code":"outside_round","message":"Round 1 of \"Type faster\" runs 2026-10-01 to 2026-10-14; 2026-10-20 is outside it."}}"#)
        #expect(await engine.replay() == .finished)
        #expect(await store.changes.first { $0.id != outside.id && $0.createdAt == outside.createdAt }?.state == .rejected(message: "Round 1 of \"Type faster\" runs 2026-10-01 to 2026-10-14; 2026-10-20 is outside it."))

        for change in await store.changes { await store.discard(change.id) }
        await store.add(.wish(text: "learn the cello", aspiration: nil, at: Date(), zone: "UTC"))
        stub.reply(404, #"{"error":{"code":"not_found","message":"No such endpoint."}}"#)
        #expect(await engine.replay() == .finished)
        #expect(await store.changes.first?.state == .rejected(message: "Wishes and pre-habits need a newer version of Todos on your Mac."))

        for change in await store.changes { await store.discard(change.id) }
        await store.add(.attempt(aspiration: 1, name: "Type faster", outcome: .done, day: Day("2026-10-11")!, at: Date(), zone: "UTC", details: AttemptDetails(), backfilled: false))
        stub.reply(404, #"{"error":{"code":"not_found","message":"No aspiration with id 1."}}"#)
        #expect(await engine.replay() == .finished)
        #expect(await store.changes.first?.state == .rejected(message: "“Type faster” was deleted on your Mac."))
        #expect(await store.aspirations.aspirations.isEmpty)
    }

    @Test("a wish said offline is sent once, with when and where it was said, and the Mac's answer is kept to show")
    func wishes() async throws {
        let stub = StubTransport()
        let directory = temporaryDirectory()
        let store = LocalStore(directory: directory)
        let engine = SyncEngine(client: Sample.client(stub), store: store)
        let said = at("2026-10-11", "07:00")
        let wish = await store.add(.wish(text: "learn guitar", aspiration: nil, at: said, zone: "America/Chicago"))
        stub.fail(.notConnectedToInternet)
        #expect(await engine.replay() == .interrupted(.transport(.notConnectedToInternet)))
        #expect(await store.changes.map(\.id) == [wish.id])
        #expect(await store.aspirations.said.isEmpty)

        let online = StubTransport()
        online.reply(200, AspirationSample.expressedJSON)
        #expect(await SyncEngine(client: Sample.client(online), store: store).replay() == .finished)
        let body = online.body()
        #expect(online.last.url?.path == "/api/v1/aspirations" && body["text"] as? String == "learn guitar" && body["id"] == nil)
        #expect(body["at"] as? String == HubJSON.string(from: said) && online.last.value(forHTTPHeaderField: "Idempotency-Key") == wish.id.uuidString)
        // Kept until shown, across a relaunch, and shown once.
        #expect(await LocalStore(directory: directory).takeSaid() == ["“Learn the guitar” is a wish, said on 1 day; 2 more days and it becomes a pre-habit."])
        #expect(await LocalStore(directory: directory).takeSaid().isEmpty)
        #expect(await store.aspirations.wishes == 1, "a new wish counts among the wishes")
    }

    @Test("the cache keeps every stage, the details, the questions, and forgets it all on unpairing")
    func cache() async throws {
        let directory = temporaryDirectory()
        let store = LocalStore(directory: directory)
        let detail = try decode(Aspiration.self, AspirationSample.detailJSON)
        var summary = detail
        summary.rounds = nil
        summary.attempts = nil
        let wish = Aspiration(id: 2, title: "Learn the guitar", stage: .wish)
        await store.replaceAspirations([summary, wish], wishes: 1, version: 12, zone: "America/Chicago")
        await store.keep(detail)
        await store.replaceQuestions(try decode(AspirationTuning.self, AspirationSample.tuningJSON).questions)
        await store.name(place: "Stanford", at: PlacePoint(latitude: 37.4275, longitude: -122.1697))

        let reopened = LocalStore(directory: directory)
        let cached = await reopened.aspirations
        #expect(cached.aspirations.map(\.id) == [1, 2] && cached.prehabits.map(\.id) == [1] && cached.wishes == 1 && cached.version == 12 && cached.supported == true)
        #expect(cached.aspirations[0].rounds == nil && cached.details[1]?.rounds?.count == 1 && cached.questions?.due.count == 1)
        #expect(await reopened.places.places.map(\.name) == ["Stanford"])
        // A newer summary keeps the detail's rounds under it; dropping the pre-habit from the list drops its detail.
        var newer = summary
        newer.rev = 3
        await reopened.keep(newer)
        let kept = await reopened.aspirations.details[1]
        #expect(kept?.rev == 3 && kept?.rounds?.count == 1)
        await reopened.replaceAspirations([wish], wishes: 1, version: 13, zone: nil)
        #expect(await reopened.aspirations.details.isEmpty)

        await reopened.aspirationsUnsupported()
        let unsupported = await reopened.aspirations
        #expect(unsupported.supported == false && unsupported.aspirations.isEmpty)
        await reopened.erase()
        let erased = LocalStore(directory: directory)
        #expect(await erased.aspirations == CachedAspirations())
        #expect(await erased.places.places.isEmpty)
    }
}

@Suite("Asking the Mac about aspirations")
struct AspirationClientTests {
    @Test("listing asks for every stage; the calls send what the API documents")
    func calls() async throws {
        let stub = StubTransport()
        let client = Sample.client(stub)
        stub.reply(200, #"{"aspirations":[],"wishes":3,"faded":1,"zone":"America/Chicago","version":4}"#)
        let list = try await client.aspirations(stage: "all")
        #expect(list.wishes == 3 && list.version == 4 && stub.last.url?.query == "stage=all")

        stub.reply(201, #"{"aspiration":\#(AspirationSample.detailJSON),"habit":null}"#)
        _ = try await client.graduate(1, habit: HabitDraft(name: "Typing", schedule: .weekly(target: 5, remind: nil)), force: true)
        #expect(stub.body()["force"] as? Bool == true && (stub.body()["habit"] as? [String: Any])?["name"] as? String == "Typing")

        stub.reply(200, #"{"aspiration":\#(AspirationSample.detailJSON),"undone":[3]}"#)
        let key = UUID()
        _ = try await client.undoAttempts(1, attempts: [3], keys: [key])
        #expect(stub.body()["attempts"] as? [Int] == [3] && stub.body()["keys"] as? [String] == [key.uuidString])

        stub.reply(200, #"{"aspiration":\#(AspirationSample.detailJSON)}"#)
        _ = try await client.promote(2)
        #expect(stub.last.url?.path == "/api/v1/aspirations/2/promote" && stub.body().isEmpty)

        stub.reply(200, #"{"aspiration":\#(AspirationSample.detailJSON)}"#)
        _ = try await client.revise(1, plan: AspirationPlan(length: 21), why: "longer")
        #expect(stub.body()["why"] as? String == "longer" && (stub.body()["plan"] as? [String: Any])?["length"] as? Int == 21)

        stub.reply(200, #"{"change":{"id":1,"key":"round.length","from":14,"to":21},"tuning":\#(AspirationSample.tuningJSON)}"#)
        _ = try await client.setParam("round.length", to: .number(21), reason: "Rounds felt short")
        #expect(stub.body()["value"] as? Int == 21 && stub.body()["reason"] as? String == "Rounds felt short")

        stub.reply(200, "{}")
        try await client.answer("empty:1:1:2026-10-10", choice: "notnow")
        #expect(stub.body()["choice"] as? String == "notnow" && stub.last.value(forHTTPHeaderField: "Idempotency-Key") != nil)
    }

    @Test("a refused graduation keeps the Mac's words; a conflict over an aspiration is a 409 the app can name")
    func errors() async throws {
        let stub = StubTransport()
        stub.reply(400, #"{"error":{"code":"bar_not_met","message":"\"Type faster\" hasn’t met its bar yet: A rate of 80%: 7 of 10, 70%.","check":{"met":false}}}"#)
        await #expect(throws: HubError.invalid(code: "bar_not_met", message: "\"Type faster\" hasn’t met its bar yet: A rate of 80%: 7 of 10, 70%.")) {
            _ = try await Sample.client(stub).graduate(1)
        }
        stub.reply(409, #"{"error":{"code":"conflict","message":"changed","current":\#(AspirationSample.detailJSON)}}"#)
        await #expect(throws: HubError.server(status: 409, code: "conflict", message: "changed")) {
            try await Sample.client(stub).deleteAspiration(1, rev: 1)
        }
    }

    @Test("the live stream announces aspirations with their own version")
    func live() {
        #expect(HubEvent(SSEParser.Message(event: "aspirations", data: #"{"version":40,"aspirations":7}"#)) == .aspirations(version: 7))
        #expect(HubEvent(SSEParser.Message(event: "aspirations", data: #"{"version":40}"#)) == nil)
    }
}

@Suite("Places kept on this iPhone")
struct PlaceTests {
    let stanford = PlacePoint(latitude: 37.4275, longitude: -122.1697)

    @Test("a place within 200 m takes its name; further off, none does")
    func nearby() {
        var book = PlaceBook()
        book.name("Stanford", at: stanford)
        book.name("Home", at: PlacePoint(latitude: 37.4419, longitude: -122.1430))
        // About 110 m north, and about 330 m north.
        #expect(book.place(near: PlacePoint(latitude: 37.4285, longitude: -122.1697))?.name == "Stanford")
        #expect(book.place(near: PlacePoint(latitude: 37.4305, longitude: -122.1697)) == nil)
        #expect(abs(stanford.distance(to: PlacePoint(latitude: 37.4285, longitude: -122.1697)) - 111) < 2)
    }

    @Test("naming a place again moves it; a new name where another is replaces it; suggestions put the last used first")
    func naming() {
        var book = PlaceBook()
        book.name("Stanford", at: stanford)
        book.name("stanford ", at: PlacePoint(latitude: 37.5, longitude: -122.2))
        #expect(book.places.count == 1 && book.places[0].name == "stanford")
        book.name("Library", at: PlacePoint(latitude: 37.5005, longitude: -122.2))
        #expect(book.places.map(\.name) == ["Library"])
        book.name("  ", at: stanford)
        #expect(book.places.count == 1)
        #expect(book.suggestions(lastUsed: ["Home", "Library", "home"], planned: "Gym") == ["Home", "Library", "Gym"])
        book.forget("library")
        #expect(book.places.isEmpty)
    }
}

@Suite("Pre-habit reminders")
struct PrehabitReminderTests {
    let mac = try! decode(Aspiration.self, AspirationSample.detailJSON)

    @Test("one at its time on each day the round still asks for, none once today is logged, none after it ends")
    func plan() {
        let planned = PrehabitReminderPlan.plan(for: [mac], now: at("2026-10-11", "07:00"), zone: chicago)
        #expect(planned.map(\.id) == ["prehabit-1-2026-10-11", "prehabit-1-2026-10-12", "prehabit-1-2026-10-13", "prehabit-1-2026-10-14"])
        #expect(planned[0].wallClock?.hour == 8 && planned[0].wallClock?.minute == 45 && planned[0].title == "Type faster")
        #expect(PrehabitReminderPlan.plan(for: [mac], now: at("2026-10-11", "09:00"), zone: chicago).first?.id == "prehabit-1-2026-10-12", "today's time has passed")
        var logged = mac
        logged.today?.outcome = .done
        #expect(PrehabitReminderPlan.plan(for: [logged], now: at("2026-10-11", "07:00"), zone: chicago).first?.id == "prehabit-1-2026-10-12")
        var none = mac
        none.remind = nil
        #expect(PrehabitReminderPlan.plan(for: [none], now: at("2026-10-11", "07:00"), zone: chicago).isEmpty)
        #expect(PlannedNotification.prehabitTarget(of: "prehabit-12-2026-10-11")! == (12, Day("2026-10-11")!))
        #expect(PlannedNotification.prehabitTarget(of: "habit-12-morning-2026-10-11") == nil)
        #expect(mac.isOpen(on: Day("2026-10-11")!) && mac.isOpen(on: Day("2026-10-10")!) && !logged.isOpen(on: Day("2026-10-11")!))
    }

    @Test("they share the habits' places, and only when turned on")
    func shared() {
        let off = NotificationPlan.make(tasks: [], habits: [], prehabits: [mac], now: at("2026-10-11", "07:00"), zone: chicago)
        #expect(off.notifications.isEmpty)
        let on = NotificationPlan.make(tasks: [], habits: [], prehabits: [mac], habitReminders: false, prehabitReminders: true, now: at("2026-10-11", "07:00"), zone: chicago)
        #expect(on.prehabits.count == 4 && on.habitsCoveredThrough == Day("2026-10-14"))
    }
}

@Suite("The wish marker in quick capture")
struct WishLineTests {
    @Test("a line starting with ~ or wish: is a wish; a backslash keeps it a task (the Mac's own cases)")
    func marker() {
        #expect(WishLine.parse("~ add a typing habit") == "add a typing habit")
        #expect(WishLine.parse("~add a typing habit") == "add a typing habit")
        #expect(WishLine.parse("  wish: learn the cello  ") == "learn the cello")
        #expect(WishLine.parse("Wish:stretch") == "stretch")
        #expect(WishLine.parse("~") == "")
        for line in ["add a typing habit", "Buy ~2kg of flour", "wishlist for the party", "wishes: none", "\\~ 5 minutes", "\\wish: list", ""] {
            #expect(WishLine.parse(line) == nil, "\(line)")
        }
    }
}
