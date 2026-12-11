// A stand-in for the Mac, for testing the app's own behaviour: it keeps a list of
// tasks and answers the requests the app makes, with the same rules that matter
// here (revisions, conflicts, a token that can be revoked, being unreachable).
// The real server is tested against in TodosKit's integration tests.

import Foundation
@testable import TodosKit

final class FakeMac: @unchecked Sendable {
    private let lock = NSLock()
    private var tasks: [TodoTask] = []
    private var listVersion = 1
    private var nextID = 1
    private var sent: [URLRequest] = []
    private var unreachable = false
    private var revoked = false
    private var revision = 5

    // Habits, kept just well enough for the app's own behaviour: which slots are checked in,
    // by which check-ins, and a streak that counts today once it is complete. The real
    // rules are the Mac's, and are tested against the real server in TodosKit.
    private var habits: [Habit] = []
    private var streaksBefore: [Int: Int] = [:]
    private var habitVersion = 1
    private var zone = TimeZone.current.identifier
    private var nextCheckin = 1
    /// Check-ins the Mac has recorded: the key each was sent with, if any, and where it went.
    private var checkins: [(id: Int, key: String?, habit: Int, slot: String?, day: Day)] = []
    private var refusal: String?

    // Aspirations, kept just well enough for the app: wishes counted by the days said, pre-habits
    // whose today and yesterday follow the latest attempt, and graduation into a habit. The
    // real rules are the Mac's, tested against the real server in TodosKit.
    private var aspirations: [Aspiration] = []
    private var aspirationVersion = 1
    private var attempts: [(id: Int, key: String?, aspiration: Int, day: Day, outcome: AttemptOutcome, place: String?, undone: Bool, at: Date)] = []
    private var saidDays: [Int: Set<Day>] = [:]
    private var wishKeys: [String: Data] = [:]
    private var graduationRefused = false

    // MARK: What a test does to the Mac

    @discardableResult
    func add(_ title: String, _ change: (inout TodoTask) -> Void = { _ in }) -> TodoTask {
        lock.withLock {
            var task = TodoTask(id: nextID, title: title, activity: [])
            nextID += 1
            change(&task)
            tasks.append(task)
            listVersion += 1
            return task
        }
    }

    /// A change made on the Mac itself, by the user or a Claude session.
    func edit(_ id: Int, by: String = "Claude Code · repo", _ change: (inout TodoTask) -> Void) {
        lock.withLock {
            guard let index = tasks.firstIndex(where: { $0.id == id }) else { return }
            change(&tasks[index])
            tasks[index].rev += 1
            tasks[index].activity?.append(ActivityEntry(at: Date(), by: by, kind: .event, text: "changed it"))
            listVersion += 1
        }
    }

    func delete(_ id: Int) {
        lock.withLock {
            tasks.removeAll { $0.id == id }
            listVersion += 1
        }
    }

    // MARK: Habits on the Mac

    /// A habit with these slots (none, for one counted in weeks), on a streak of `streak` before today.
    @discardableResult
    func addHabit(_ name: String, slots: [String] = ["morning", "evening"], weekly target: Int? = nil, streak: Int = 0) -> Habit {
        lock.withLock {
            let today = HabitClock.day(of: Date(), zone: .current, dayStart: .defaultDayStart)
            let schedule: HabitSchedule = target.map { .weekly(target: $0, remind: nil) } ?? .daily(slots: slots.map { HabitSlot(id: $0, name: $0.capitalized, remind: ClockTime("09:00")) })
            let day = { (day: Day) in target == nil ? HabitDay(day: day, state: .open, slots: slots.map { HabitDay.Slot(id: $0) }) : HabitDay(day: day, state: .open, isSession: true) }
            var yesterday = day(today.adding(days: -1))
            yesterday.state = streak > 0 ? .done : .open
            for index in yesterday.slots.indices where streak > 0 { yesterday.slots[index].done = true }
            let habit = Habit(id: nextID, name: name, schedule: schedule, today: day(today), yesterday: yesterday,
                              week: target.map { HabitWeek(start: today.weekStart, state: .open, count: 0, target: $0, days: []) },
                              streak: HabitStreak(current: streak, best: streak, unit: target == nil ? .days : .weeks), skipsLeft: 2)
            nextID += 1
            habits.append(habit)
            streaksBefore[habit.id] = streak
            // A streak means yesterday was done: by check-ins like any other day's.
            if streak > 0 {
                for slot in yesterday.slots {
                    checkins.append((nextCheckin, nil, habit.id, slot.id, yesterday.day))
                    nextCheckin += 1
                }
                settle(habits.count - 1)
            }
            habitVersion += 1
            return habits[habits.count - 1]
        }
    }

    /// A check-in made on the Mac itself, or by another device.
    func checkIn(_ id: Int, slot: String?) {
        lock.withLock {
            guard let index = habits.firstIndex(where: { $0.id == id }) else { return }
            record(nil, habit: index, slot: slot, day: habits[index].today.day)
        }
    }

    func habit(_ id: Int) -> Habit? { lock.withLock { habits.first { $0.id == id } } }
    var allHabits: [Habit] { lock.withLock { habits } }
    var habitsVersion: Int { lock.withLock { habitVersion } }
    /// How many check-ins the Mac has for today, across every habit.
    var recordedCheckins: Int { lock.withLock { checkins.filter { entry in habits.contains { $0.id == entry.habit && $0.today.day == entry.day } }.count } }

    /// The time zone the Mac is telling "today" by.
    var habitZone: String {
        get { lock.withLock { zone } }
        set { lock.withLock { zone = newValue } }
    }

    /// When set, check-ins are refused with this message, as the Mac refuses one that is too late.
    var refusesCheckIns: String? {
        get { lock.withLock { refusal } }
        set { lock.withLock { refusal = newValue } }
    }

    private func record(_ key: String?, habit index: Int, slot: String?, day: Day) {
        checkins.append((nextCheckin, key, habits[index].id, slot, day))
        nextCheckin += 1
        settle(index)
    }

    /// Works out again how a habit's two days stand from the check-ins recorded.
    private func settle(_ index: Int) {
        let id = habits[index].id
        func settled(_ day: HabitDay) -> HabitDay {
            var day = day
            let its = checkins.filter { $0.habit == id && $0.day == day.day }
            if day.isSession {
                day.checkins = its.map(\.id)
                day.state = its.isEmpty ? .open : .done
            } else {
                for slot in day.slots.indices {
                    let ids = its.filter { $0.slot == day.slots[slot].id }.map(\.id)
                    day.slots[slot] = HabitDay.Slot(id: day.slots[slot].id, done: !ids.isEmpty, at: ids.isEmpty ? nil : Date(timeIntervalSince1970: 1_800_000_000), by: ids.isEmpty ? nil : "me", checkins: ids)
                }
                if day.state != .skipped || day.slots.allSatisfy(\.done) { day.state = day.slots.allSatisfy(\.done) ? .done : .open }
            }
            return day
        }
        let wasDoneYesterday = habits[index].yesterday.state == .done
        habits[index].today = settled(habits[index].today)
        habits[index].yesterday = settled(habits[index].yesterday)
        if var week = habits[index].week {
            week.days = Set(checkins.filter { $0.habit == id }.map(\.day)).sorted()
            week.count = week.days.count
            week.state = week.count >= week.target ? .met : .open
            habits[index].week = week
            habits[index].streak.current = (streaksBefore[id] ?? 0) + (week.state == .met ? 1 : 0)
        } else {
            let yesterday = habits[index].yesterday.state == .done
            // The streak before today counted yesterday if it was done when the habit was made.
            let base = (streaksBefore[id] ?? 0) + (yesterday && !wasDoneYesterday ? 1 : 0) - (!yesterday && wasDoneYesterday ? 1 : 0)
            streaksBefore[id] = base
            habits[index].streak.current = base + (habits[index].today.state == .done ? 1 : 0)
        }
        habits[index].streak.best = max(habits[index].streak.best, habits[index].streak.current)
        habitVersion += 1
    }

    private struct HabitAnswer: Encodable {
        var habit: Habit
    }

    /// The habit routes. Nil when the request is not for a habit.
    private func respondAboutHabits(_ request: URLRequest, _ method: String, _ parts: [String], _ body: [String: Any]) -> (Int, Data)? {
        guard parts.first == "habits" else { return nil }
        guard revision >= 5 else { return error(404, "not_found", "No such endpoint.") } // a Todos from before habits
        if parts.count == 1, method == "GET" {
            struct List: Encodable {
                var habits: [Habit]
                var zone: String
                var version: Int
            }
            return answer(200, List(habits: habits.filter { !$0.archived }, zone: zone, version: habitVersion))
        }
        if parts.count == 1, method == "POST" {
            guard let draft = try? HubJSON.decoder().decode(HabitDraft.self, from: request.httpBody ?? Data()) else { return error(400, "invalid", "A habit needs a name") }
            let today = HabitClock.day(of: Date(), zone: .current, dayStart: draft.dayStart)
            var schedule = draft.schedule
            if case .daily(let slots) = schedule { schedule = .daily(slots: slots.map { var slot = $0; slot.id = slot.name.lowercased(); return slot }) }
            let day = { (day: Day) in schedule.isWeekly ? HabitDay(day: day, state: .open, isSession: true) : HabitDay(day: day, state: .open, slots: schedule.slots.map { HabitDay.Slot(id: $0.id) }) }
            let habit = Habit(id: nextID, name: draft.name, icon: draft.icon.isEmpty ? nil : draft.icon, color: draft.color, dayStart: draft.dayStart, schedule: schedule,
                              today: day(today), yesterday: HabitDay(day: today.adding(days: -1), state: .off), skipsLeft: 2)
            nextID += 1
            habits.append(habit)
            habitVersion += 1
            return answer(201, HabitAnswer(habit: habit))
        }
        if parts == ["habits", "zone"], method == "POST" {
            zone = body["zone"] as? String ?? zone
            habitVersion += 1
            return (200, Data(#"{"zone":"\#(zone)"}"#.utf8))
        }
        guard parts.count >= 2, let id = Int(parts[1]), let index = habits.firstIndex(where: { $0.id == id }) else { return error(404, "not_found", "No habit with id #\(parts.count > 1 ? parts[1] : "")") }
        let key = request.value(forHTTPHeaderField: "Idempotency-Key")
        let day = (body["day"] as? String).flatMap(Day.init) ?? habits[index].today.day

        switch (method, parts.count > 2 ? parts[2] : "") {
        case ("GET", ""):
            return answer(200, HabitAnswer(habit: habits[index]))
        case ("PATCH", ""):
            let basedOn = request.value(forHTTPHeaderField: "If-Match") ?? ""
            if basedOn != "*", basedOn != "\"\(habits[index].rev)\"" {
                return (409, Data(#"{"error":{"code":"conflict","message":"changed","current":\#(String(decoding: try! HubJSON.encoder().encode(habits[index]), as: UTF8.self))}}"#.utf8))
            }
            if let name = body["name"] as? String { habits[index].name = name }
            if let paused = body["paused"] as? Bool { habits[index].paused = paused }
            if let archived = body["archived"] as? Bool { habits[index].archived = archived }
            habits[index].rev += 1
            habitVersion += 1
            return answer(200, HabitAnswer(habit: habits[index]))
        case ("DELETE", ""):
            habits.remove(at: index)
            habitVersion += 1
            return (204, Data())
        case ("POST", "checkins"):
            if let refusal { return error(400, "too_late", refusal) }
            if let key, checkins.contains(where: { $0.key == key }) { return answer(200, HabitAnswer(habit: habits[index])) } // sent twice: recorded once
            record(key, habit: index, slot: body["slot"] as? String, day: day)
            return answer(201, HabitAnswer(habit: habits[index]))
        case ("POST", "undo"):
            if body["skip"] as? Bool == true {
                if habits[index].today.day == day { habits[index].today.state = .open }
            } else {
                let ids = body["checkins"] as? [Int] ?? []
                let keys = body["keys"] as? [String] ?? []
                checkins.removeAll { $0.habit == id && (ids.contains($0.id) || ($0.key.map(keys.contains) ?? false)) }
            }
            settle(index)
            return answer(200, HabitAnswer(habit: habits[index]))
        case ("POST", "skips"):
            if habits[index].today.day == day, habits[index].today.state == .open { habits[index].today.state = .skipped }
            habitVersion += 1
            return answer(201, HabitAnswer(habit: habits[index]))
        default:
            return error(404, "not_found", "No such endpoint.")
        }
    }

    // MARK: Aspirations on the Mac

    /// A pre-habit in its first round, which began `daysIn` days ago and asks every day for 14.
    @discardableResult
    func addPrehabit(_ title: String, daysIn: Int = 3, conditions: [String] = []) -> Aspiration {
        lock.withLock {
            let today = HabitClock.day(of: Date(), zone: .current, dayStart: .defaultDayStart)
            let plan = AspirationPlan(conditions: conditions)
            let round = Round(n: 1, start: today.adding(days: -daysIn), end: today.adding(days: 13 - daysIn), plan: plan, day: daysIn + 1, left: 13 - daysIn,
                              asked: daysIn + 1, total: daysIn, calendar: String(repeating: "u", count: daysIn) + "o" + String(repeating: "_", count: 13 - daysIn),
                              check: GraduationCheck(requirements: [Requirement(id: "rate", met: false, text: "80% of the days asked for")]))
            let aspiration = Aspiration(id: nextID, title: title, stage: .prehabit, plan: plan, planLine: "every day for 14 days", round: round,
                                        today: .init(day: today, asked: true), yesterday: .init(day: today.adding(days: -1), asked: daysIn > 0))
            nextID += 1
            aspirations.append(aspiration)
            aspirationVersion += 1
            return aspiration
        }
    }

    /// Any aspiration, as a newer Mac might send it: `make` is given its id.
    @discardableResult
    func addAspiration(_ make: (Int) -> Aspiration) -> Aspiration {
        lock.withLock {
            let aspiration = make(nextID)
            nextID += 1
            aspirations.append(aspiration)
            aspirationVersion += 1
            return aspiration
        }
    }

    func aspiration(_ id: Int) -> Aspiration? { lock.withLock { aspirations.first { $0.id == id } } }
    var allAspirations: [Aspiration] { lock.withLock { aspirations } }
    /// Attempts the Mac has recorded and not taken back.
    var recordedAttempts: Int { lock.withLock { attempts.filter { !$0.undone }.count } }

    /// When set, graduating is refused as the Mac refuses it while the bar isn't met, unless forced.
    var refusesGraduation: Bool {
        get { lock.withLock { graduationRefused } }
        set { lock.withLock { graduationRefused = newValue } }
    }

    private func settleAspiration(_ index: Int) {
        let id = aspirations[index].id
        func latest(_ day: Day) -> (Int, AttemptOutcome)? {
            attempts.last { $0.aspiration == id && $0.day == day && !$0.undone }.map { ($0.id, $0.outcome) }
        }
        for path in [\Aspiration.today, \Aspiration.yesterday] {
            guard var state = aspirations[index][keyPath: path] else { continue }
            let last = latest(state.day)
            state.outcome = last?.1
            state.attempt = last?.0
            aspirations[index][keyPath: path] = state
        }
        if var round = aspirations[index].round {
            let days = Set(attempts.filter { $0.aspiration == id && !$0.undone }.map(\.day))
            round.done = days.filter { latest($0)?.1 == .done }.count
            round.missed = days.filter { latest($0)?.1 == .missed }.count
            // The row of days, which the phone reckons from: done, missed, empty, today, to come.
            let today = HabitClock.day(of: Date(), zone: .current, dayStart: .defaultDayStart)
            round.calendar = String(round.calendar.indices.enumerated().map { offset, _ in
                let day = round.start.adding(days: offset)
                switch latest(day)?.1 {
                case .done: return "d"
                case .missed: return "x"
                case .other: return "u" // never recorded: the Mac refuses an outcome it doesn't know
                case nil: return day < today ? "u" : day == today ? "o" : "_"
                }
            })
            aspirations[index].round = round
        }
        aspirations[index].lastPlace = attempts.last { $0.aspiration == id && !$0.undone && $0.outcome == .done && $0.place != nil }?.place
        aspirationVersion += 1
    }

    private struct AspirationAnswer: Encodable {
        var aspiration: Aspiration
        var habit: Habit?
        var attempt: Attempt?
        var undone: [Int]?
    }

    private func attempt(at index: Int) -> Attempt {
        let a = attempts[index]
        return Attempt(id: a.id, round: 1, outcome: a.outcome, day: a.day, at: a.at, place: a.place, undone: a.undone ? true : nil)
    }

    /// The aspiration as read in full: with its rounds and attempts.
    private func full(_ aspiration: Aspiration) -> Aspiration {
        var full = aspiration
        full.attempts = attempts.indices.filter { attempts[$0].aspiration == aspiration.id }.map(attempt(at:))
        full.rounds = aspiration.round.map { [$0] }
        return full
    }

    /// The aspiration routes. Nil when the request is not for one.
    private func respondAboutAspirations(_ request: URLRequest, _ method: String, _ parts: [String], _ body: [String: Any]) -> (Int, Data)? {
        guard parts.first == "aspirations" else { return nil }
        guard revision >= 9 else { return error(404, "not_found", "No such endpoint.") } // a Todos from before aspirations
        let key = request.value(forHTTPHeaderField: "Idempotency-Key")
        let today = HabitClock.day(of: Date(), zone: .current, dayStart: .defaultDayStart)
        switch (method, parts.count) {
        case ("GET", 1):
            struct List: Encodable {
                var aspirations: [Aspiration]
                var wishes: Int
                var version: Int
            }
            return answer(200, List(aspirations: aspirations, wishes: aspirations.filter(\.isWish).count, version: aspirationVersion))
        case ("GET", 2) where parts[1] == "feedback":
            return answer(200, Questions())
        case ("POST", 1):
            if let key, let said = wishKeys[key] { return (201, said) } // sent twice: counted once
            let text = (body["text"] as? String ?? "").trimmingCharacters(in: .whitespaces)
            let on = (body["at"] as? String).flatMap { try? HubJSON.decoder().decode(Date.self, from: Data("\"\($0)\"".utf8)) }.map { HabitClock.day(of: $0, zone: .current, dayStart: .defaultDayStart) } ?? today
            var index = aspirations.firstIndex { $0.title.lowercased() == text.lowercased() || $0.id == body["id"] as? Int }
            if index == nil {
                aspirations.append(Aspiration(id: nextID, title: text.prefix(1).uppercased() + text.dropFirst(), stage: .wish, said: .init(days: 0, times: 0)))
                nextID += 1
                index = aspirations.count - 1
            }
            let i = index!
            let id = aspirations[i].id
            saidDays[id, default: []].insert(on)
            let days = saidDays[id]!.count
            aspirations[i].said = .init(days: days, needed: 3, times: (aspirations[i].said?.times ?? 0) + 1, dates: saidDays[id]!.sorted())
            if aspirations[i].stage == .dropped { aspirations[i].stage = .wish }
            let promoted = aspirations[i].stage == .wish && days >= 3
            if promoted {
                aspirations[i].stage = .prehabit
                aspirations[i].round = Round(n: 1, start: today, end: today.adding(days: 13), plan: AspirationPlan(), day: 1, left: 13, asked: 1, calendar: "o" + String(repeating: "_", count: 13))
                aspirations[i].today = .init(day: today, asked: true)
            }
            aspirationVersion += 1
            let message = promoted ? "“\(aspirations[i].title)”: said on \(days) days, so it is a pre-habit now." : "A wish: “\(aspirations[i].title)”, said on \(days) of 3 days."
            let data = Data(#"{"aspiration":\#(String(decoding: try! HubJSON.encoder().encode(aspirations[i]), as: UTF8.self)),"matched":\#(days > 1),"created":\#(days == 1),"promoted":\#(promoted),"days":\#(days),"message":"\#(message)"}"#.utf8)
            if let key { wishKeys[key] = data }
            return (201, data)
        case ("POST", 2) where parts[1] == "preview":
            return (200, Data(#"{"days":1,"promotes":false,"line":"A new wish."}"#.utf8))
        default:
            break
        }
        guard parts.count >= 2, let id = Int(parts[1]), let index = aspirations.firstIndex(where: { $0.id == id }) else { return error(404, "not_found", "No aspiration with id #\(parts.count > 1 ? parts[1] : "")") }
        switch (method, parts.count > 2 ? parts[2] : "") {
        case ("GET", ""):
            return answer(200, AspirationAnswer(aspiration: full(aspirations[index])))
        case ("POST", "attempts"):
            if let key, let repeated = attempts.firstIndex(where: { $0.key == key }) { return answer(200, AspirationAnswer(aspiration: aspirations[index], attempt: attempt(at: repeated))) }
            // As the Mac counts it (src/aspirations.js countedDay): the day named, else the
            // habit day the attempt was made on, which begins at 3 AM where it was made.
            let at = (body["at"] as? String).flatMap(HubJSON.parseDate) ?? Date()
            let zone = (body["zone"] as? String).flatMap(TimeZone.init(identifier:)) ?? .current
            let day = (body["date"] as? String).flatMap(Day.init) ?? HabitClock.day(of: at, zone: zone, dayStart: .defaultDayStart)
            guard let outcome = (body["outcome"] as? String).map(AttemptOutcome.init(rawValue:)), outcome.isKnown else { return error(400, "invalid", "An attempt is done or missed") }
            attempts.append((attempts.count + 1, key, id, day, outcome, body["place"] as? String, false, at))
            settleAspiration(index)
            return answer(201, AspirationAnswer(aspiration: aspirations[index], attempt: attempt(at: attempts.count - 1)))
        case ("POST", "undo"):
            let ids = body["attempts"] as? [Int] ?? []
            let keys = body["keys"] as? [String] ?? []
            var undone: [Int] = []
            for i in attempts.indices where attempts[i].aspiration == id && !attempts[i].undone && (ids.contains(attempts[i].id) || (attempts[i].key.map(keys.contains) ?? false)) {
                attempts[i].undone = true
                undone.append(attempts[i].id)
            }
            settleAspiration(index)
            return answer(200, AspirationAnswer(aspiration: aspirations[index], undone: undone))
        case ("POST", "promote"):
            aspirations[index].stage = .prehabit
            aspirations[index].round = Round(n: 1, start: today, end: today.adding(days: 13), plan: AspirationPlan(), day: 1, left: 13, asked: 1, calendar: "o" + String(repeating: "_", count: 13))
            aspirations[index].today = .init(day: today, asked: true)
            aspirations[index].rev += 1
            aspirationVersion += 1
            return answer(200, AspirationAnswer(aspiration: aspirations[index]))
        case ("POST", "graduate"):
            if graduationRefused, body["force"] as? Bool != true { return error(400, "bar_not_met", "“\(aspirations[index].title)” hasn’t met its bar yet: 80% of the days asked for.") }
            let draft = (body["habit"] as? [String: Any])
            let habit = Habit(id: nextID, name: draft?["name"] as? String ?? aspirations[index].title, schedule: .daily(slots: [HabitSlot(id: "once", name: "Once")]),
                              today: HabitDay(day: today, state: .open, slots: [HabitDay.Slot(id: "once")]), yesterday: HabitDay(day: today.adding(days: -1), state: .off), skipsLeft: 2)
            nextID += 1
            habits.append(habit)
            habitVersion += 1
            aspirations[index].stage = .habit
            aspirations[index].habitId = habit.id
            aspirations[index].rev += 1
            aspirationVersion += 1
            return answer(200, AspirationAnswer(aspiration: aspirations[index], habit: habit))
        case ("POST", "drop"):
            aspirations[index].stage = .dropped
            aspirations[index].rev += 1
            aspirationVersion += 1
            return answer(200, AspirationAnswer(aspiration: aspirations[index]))
        default:
            return error(404, "not_found", "No such endpoint.")
        }
    }

    func task(_ id: Int) -> TodoTask? { lock.withLock { tasks.first { $0.id == id } } }
    var all: [TodoTask] { lock.withLock { tasks } }
    var version: Int { lock.withLock { listVersion } }
    var requests: [URLRequest] { lock.withLock { sent } }
    /// Requests that change something.
    var writes: [URLRequest] { requests.filter { $0.httpMethod != "GET" && $0.url?.path.hasSuffix("/preview") == false } }

    var isUnreachable: Bool {
        get { lock.withLock { unreachable } }
        set { lock.withLock { unreachable = newValue } }
    }

    var tokenRevoked: Bool {
        get { lock.withLock { revoked } }
        set { lock.withLock { revoked = newValue } }
    }

    var apiRevision: Int {
        get { lock.withLock { revision } }
        set { lock.withLock { revision = newValue } }
    }

    func client(_ credentials: HubCredentials) -> HubClient {
        HubClient(credentials: credentials, session: .shared) { [self] request in
            let (status, body) = try lock.withLock { try respond(request) }
            return (body, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
        }
    }

    // MARK: Answering

    private func error(_ status: Int, _ code: String, _ message: String) -> (Int, Data) {
        (status, Data(#"{"error":{"code":"\#(code)","message":"\#(message)"}}"#.utf8))
    }

    private func answer(_ status: Int, _ value: some Encodable) -> (Int, Data) {
        (status, try! HubJSON.encoder().encode(value))
    }

    private struct TaskAnswer: Encodable {
        var task: TodoTask
        var next: TodoTask?
    }

    private func respond(_ request: URLRequest) throws -> (Int, Data) {
        sent.append(request)
        if unreachable { throw URLError(.timedOut) }
        if revoked { return error(401, "unauthorized", "That access token is not valid.") }
        let method = request.httpMethod ?? "GET"
        let parts = request.url!.path.replacingOccurrences(of: "/api/v1/", with: "").split(separator: "/").map(String.init)
        let body = (request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]

        switch (method, parts.first, parts.count) {
        case ("GET", "meta", 1):
            return (200, Data(#"{"api":{"version":1,"revision":\#(revision)},"app":{"name":"Todos","version":"1.6.0"}}"#.utf8))

        case ("GET", "tasks", 1):
            struct List: Encodable {
                var tasks: [TodoTask]
                var total: Int
                var summary: Counts
                var version: Int
            }
            let brief = tasks.inListOrder().map { task in
                var brief = task
                brief.comments = task.commentCount
                brief.activity = nil
                return brief
            }
            return answer(200, List(tasks: brief, total: brief.count, summary: tasks.counts(today: .today()), version: listVersion))

        case ("POST", "capture", 1):
            let line = body["text"] as? String ?? ""
            let key = request.value(forHTTPHeaderField: "Idempotency-Key")
            if let key, let existing = tasks.first(where: { $0.createdBy == key }) { // sent twice: answered once
                return (201, Data(#"{"task":\#(String(decoding: try! HubJSON.encoder().encode(existing), as: UTF8.self)),"parsed":{"title":"\#(line)","fields":{}}}"#.utf8))
            }
            var task = TodoTask(id: nextID, title: line, createdBy: key ?? "me", activity: [])
            task.activity = [ActivityEntry(at: Date(), by: "me", kind: .event, text: "created this task", via: "iPhone")]
            nextID += 1
            tasks.append(task)
            listVersion += 1
            return (201, Data(#"{"task":\#(String(decoding: try! HubJSON.encoder().encode(task), as: UTF8.self)),"parsed":{"title":"\#(line)","fields":{}}}"#.utf8))

        case ("POST", "capture", 2):
            return (200, Data(#"{"title":"\#(body["text"] as? String ?? "")","fields":{}}"#.utf8))

        case ("POST", "tasks", 1): // putting a deleted task back
            var task = TodoTask(id: nextID, title: body["title"] as? String ?? "", notes: body["notes"] as? String ?? "", activity: [])
            task.priority = (body["priority"] as? String).flatMap { TaskPriority(rawValue: $0) } ?? .medium
            task.subtasks = (body["subtasks"] as? [String] ?? []).enumerated().map { Subtask(id: $0.offset + 1, title: $0.element, done: false) }
            nextID += 1
            tasks.append(task)
            listVersion += 1
            return answer(201, TaskAnswer(task: task))

        default:
            break
        }

        if let aboutHabits = respondAboutHabits(request, method, parts, body) { return aboutHabits }
        if let aboutAspirations = respondAboutAspirations(request, method, parts, body) { return aboutAspirations }
        guard parts.first == "tasks", parts.count >= 2, let id = Int(parts[1]) else { return error(404, "not_found", "No such endpoint.") }
        guard let index = tasks.firstIndex(where: { $0.id == id }) else { return error(404, "not_found", "No todo with id #\(id)") }
        let basedOn = request.value(forHTTPHeaderField: "If-Match").flatMap { Int($0.trimmingCharacters(in: CharacterSet(charactersIn: "\""))) }
        func conflict() -> (Int, Data) {
            (409, Data(#"{"error":{"code":"conflict","message":"changed","current":\#(String(decoding: try! HubJSON.encoder().encode(tasks[index]), as: UTF8.self))}}"#.utf8))
        }
        func changed(_ text: String, comment: Bool = false) {
            tasks[index].rev += 1
            tasks[index].activity?.append(ActivityEntry(at: Date(), by: "me", kind: comment ? .comment : .event, text: text, via: "iPhone"))
            listVersion += 1
        }

        switch (method, parts.count, parts.count > 2 ? parts[2] : "") {
        case ("GET", 2, _):
            return answer(200, TaskAnswer(task: tasks[index]))
        case ("PATCH", 2, _):
            guard basedOn == tasks[index].rev else { return conflict() }
            let patch = try HubJSON.decoder().decode(TaskPatch.self, from: request.httpBody ?? Data())
            tasks[index] = patch.applied(to: tasks[index])
            changed("edited it")
            return answer(200, TaskAnswer(task: tasks[index]))
        case ("DELETE", 2, _):
            guard basedOn == tasks[index].rev else { return conflict() }
            tasks.remove(at: index)
            listVersion += 1
            return (204, Data())
        case ("POST", 3, "complete"):
            tasks[index].status = .done
            changed("moved To do → Done")
            return answer(200, TaskAnswer(task: tasks[index]))
        case ("POST", 3, "comments"):
            changed(body["text"] as? String ?? "", comment: true)
            return answer(201, TaskAnswer(task: tasks[index]))
        case ("POST", 3, "subtasks"):
            let next = (tasks[index].subtasks.map(\.id).max() ?? 0) + 1
            tasks[index].subtasks.append(Subtask(id: next, title: body["title"] as? String ?? "", done: false))
            changed("added a subtask")
            return answer(201, TaskAnswer(task: tasks[index]))
        case ("PATCH", 4, "subtasks"):
            guard let subtask = tasks[index].subtasks.firstIndex(where: { $0.id == Int(parts[3]) }) else { return error(404, "not_found", "Task #\(id) has no subtask \(parts[3])") }
            if let done = body["done"] as? Bool { tasks[index].subtasks[subtask].done = done }
            changed("changed a subtask")
            return answer(200, TaskAnswer(task: tasks[index]))
        default:
            return error(404, "not_found", "No such endpoint.")
        }
    }
}
