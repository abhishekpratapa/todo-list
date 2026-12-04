// What this iPhone shows for a pre-habit between one answer from the Mac and the next.
//
// The Mac works a round out (src/trials.js). But this iPhone may hold attempts the
// Mac hasn't heard of yet, and days may have gone by since it was last reached. So,
// as for habits (HabitReckoning.swift), what is shown is the Mac's last word
// brought up to date: this iPhone's waiting attempts applied, and the days since
// walked forward by the same rules as the Mac's dayRows and tally. The counts, the
// rate, the row of days and the plain parts of the checklist are worked out here;
// the anchors (place, time, cue) need every attempt's details and wait for the Mac.
// Whatever the Mac says next replaces all of it.
//
// An integration test holds the two to the same answers against the real server.

import Foundation

extension Aspiration {
    /// The pre-habit as it should be shown at `now`: the Mac's last word, with this
    /// iPhone's waiting attempts on top and the days since walked forward. Anything
    /// that is not a pre-habit is returned as it is.
    public func reckoned(with changes: [PendingChange] = [], now: Date = Date(), zone: TimeZone = .current) -> Aspiration {
        guard isPrehabit, var round, let plan = round.plan, let today, let yesterday else { return self }
        // A schedule this app can't read: which days it asks for is the Mac's to say, so
        // nothing is walked forward. This iPhone's own attempts still show on top.
        guard plan.schedule.isKnown else { return withOwnAttempts(changes) }
        // Never earlier than the day the Mac spoke of: a clock set back can't unwind it.
        let now = max(today.day, HabitClock.day(of: now, zone: zone, dayStart: .defaultDayStart))

        // What each day had, as the Mac last said: the row of days, one letter a day from the start.
        var known: [Day: AttemptOutcome] = [:]
        for (offset, mark) in round.calendar.enumerated() {
            let day = round.start.adding(days: offset)
            if mark == "d" { known[day] = .done }
            if mark == "x" { known[day] = .missed }
        }
        // This iPhone's own, in the order they were made: the latest still standing counts.
        var mine: [Day: [(key: UUID, outcome: AttemptOutcome)]] = [:]
        var takenBack: Set<Day> = []
        for change in changes where change.isWaiting && change.aspirationID == id {
            switch change.kind {
            case .attempt(_, _, let outcome, let day, _, _, _, _):
                guard day >= round.start, day <= round.end, plan.schedule.asks(day) else { continue } // the Mac would refuse it
                mine[day, default: []].append((change.id, outcome))
            case .undoAttempt(_, _, let day, let attempts, let keys, _):
                if !attempts.isEmpty { takenBack.insert(day) }
                mine[day]?.removeAll { keys.contains($0.key) }
            default:
                break
            }
        }
        func outcome(_ day: Day) -> AttemptOutcome? {
            mine[day]?.last?.outcome ?? (takenBack.contains(day) ? nil : known[day])
        }

        let a = Self.analyze(round: round, plan: plan, today: now, outcome: outcome)
        round.calendar = a.calendar
        round.asked = a.asked
        round.done = a.done
        round.missed = a.missed
        round.missedLogged = a.missedLogged
        round.unlogged = a.unlogged
        round.total = a.total
        round.rate = a.rate
        round.canMeet = a.canMeet
        round.complete = a.complete
        round.day = a.day
        round.left = a.left
        if a.complete, round.outcome == nil { round.outcome = "ended" }
        round.check = Self.checked(round.check, plan: plan, a)
        round.met = round.check?.metNow ?? round.met
        round.line = AspirationText.roundLine(round)

        var shown = self
        shown.round = round
        func state(_ day: Day, _ last: DayState) -> DayState {
            let inside = day >= round.start && day <= round.end
            let attempt = day == last.day && outcome(day) == last.outcome ? last.attempt : nil
            return DayState(day: day, asked: inside && plan.schedule.asks(day), outcome: outcome(day), attempt: attempt)
        }
        shown.today = state(now, today)
        shown.yesterday = state(now.adding(days: -1), now.adding(days: -1) == yesterday.day ? yesterday : today)
        return shown
    }

    /// Today and yesterday as the Mac last said, with this iPhone's waiting attempts on top:
    /// the latest made counts, and one taken back empties its day.
    func withOwnAttempts(_ changes: [PendingChange]) -> Aspiration {
        var shown = self
        func set(_ day: Day, _ outcome: AttemptOutcome?) {
            if shown.today?.day == day { shown.today?.outcome = outcome; shown.today?.attempt = nil }
            if shown.yesterday?.day == day { shown.yesterday?.outcome = outcome; shown.yesterday?.attempt = nil }
        }
        for change in changes where change.isWaiting && change.aspirationID == id {
            switch change.kind {
            case .attempt(_, _, let outcome, let day, _, _, _, _): set(day, outcome)
            case .undoAttempt(_, _, let day, _, _, _): set(day, nil)
            default: break
            }
        }
        return shown
    }

    /// A round's counts as of `today`, from what each day had: src/trials.js's dayRows and tally.
    struct Analysis {
        var calendar = ""
        var asked = 0, done = 0, missed = 0, missedLogged = 0, unlogged = 0, total = 0
        var rate: Double?
        var canMeet = false
        var complete = false
        var day = 0, left = 0
    }

    static func analyze(round: Round, plan: AspirationPlan, today: Day, outcome: (Day) -> AttemptOutcome?) -> Analysis {
        enum State { case done, missed, unlogged, open, future, off, none }
        let weekly = plan.schedule.isWeekly
        let last = round.stopped.map { min($0, round.end) } ?? round.end
        var rows: [(day: Day, state: State, logged: Bool)] = []
        var day = round.start
        while day <= last {
            let state: State
            if let logged = outcome(day) { state = logged == .done ? .done : .missed }
            else if !weekly, !plan.schedule.asks(day) { state = .off }
            else if day > today { state = .future }
            else if weekly { state = day == today ? .open : .none }
            else { state = day == today ? .open : .unlogged }
            rows.append((day, state, outcome(day) != nil))
            day = day.adding(days: 1)
        }

        var a = Analysis()
        let codes: [State: Character] = [.done: "d", .missed: "x", .unlogged: "u", .open: "o", .future: "_", .off: ".", .none: "."]
        a.calendar = String(rows.map { codes[$0.state]! })
        let skip = !round.countsUnloggedAsMissed
        let yesterday = today.adding(days: -1)
        var done = 0, missed = 0, unlogged = 0, total = 0, possible = 0
        if case .weekly(let n) = plan.schedule {
            for start in stride(from: 0, to: rows.count, by: 7) {
                let week = rows[start..<min(start + 7, rows.count)]
                let d = min(n, week.filter { $0.state == .done }.count)
                let x = week.filter { $0.state == .missed }.count
                total += n
                done += d
                missed += min(x, n - d)
                if week.last!.day < today {
                    // A week that is over asked for n days, however many were logged.
                    unlogged += max(0, n - d - x)
                    possible += d + (week.last!.day == yesterday ? min(n - d, week.filter { $0.day == yesterday && $0.state == .none }.count) : 0)
                } else {
                    let free = week.filter { ($0.day >= today && !$0.logged) || ($0.day == yesterday && !$0.logged) }.count
                    possible += d + min(n - d, free)
                }
            }
        } else {
            for row in rows where row.state != .off {
                total += 1
                switch row.state {
                case .done: done += 1
                case .missed: missed += 1
                case .unlogged: unlogged += 1
                default: break
                }
                // What could still be done: today, the days to come, and yesterday, which can be logged late.
                if row.state == .done || row.state == .open || row.state == .future || (row.state == .unlogged && row.day == yesterday) { possible += 1 }
            }
        }
        let asked = done + missed + (skip ? 0 : unlogged)
        let open = possible - done
        let best = skip ? (ratio(done + open, done + missed + open) ?? 0) : (total > 0 ? Double(possible) / Double(total) : 0)
        let most = skip ? done + missed + open : total
        let floor = min(plan.bar.minAttempts ?? 0, total)
        a.asked = asked
        a.done = done
        a.missed = missed + (skip ? 0 : unlogged)
        a.missedLogged = missed
        a.unlogged = unlogged
        a.total = total
        a.rate = ratio(done, asked)
        a.canMeet = total > 0 && best >= plan.bar.minRate - 1e-9 && most >= floor
        a.complete = today > round.end
        a.day = a.complete ? plan.length : min(plan.length, max(0, today.days(since: round.start, calendar: .utc) + 1))
        a.left = a.complete ? 0 : max(0, round.end.days(since: today, calendar: .utc) + 1)
        return a
    }

    /// The Mac rounds a rate to four places.
    static func ratio(_ part: Int, _ whole: Int) -> Double? {
        whole > 0 ? (Double(part) / Double(whole) * 10_000).rounded() / 10_000 : nil
    }

    /// The checklist with its plain parts (complete, rate, days counted) brought up to
    /// date, in the Mac's words. The anchors are left as the Mac last said.
    static func checked(_ check: GraduationCheck?, plan: AspirationPlan, _ a: Analysis) -> GraduationCheck? {
        guard var check else { return nil }
        let bar = plan.bar
        let floor = min(bar.minAttempts ?? 0, a.total)
        for index in check.requirements.indices {
            switch check.requirements[index].id {
            case "complete":
                check.requirements[index].met = a.complete
                check.requirements[index].text = a.complete ? "The round is complete (\(plan.length) days)." : "The round is complete: day \(a.day) of \(plan.length)."
            case "rate":
                check.requirements[index].met = a.rate.map { $0 >= bar.minRate } ?? false
                check.requirements[index].text = a.rate.map { "A rate of \(AspirationText.percent(bar.minRate)): \(a.done) of \(a.asked), \(AspirationText.percent($0))." }
                    ?? "A rate of \(AspirationText.percent(bar.minRate)): nothing counted yet."
            case "attempts":
                check.requirements[index].met = a.asked >= floor
                check.requirements[index].text = "At least \(floor) days counted: \(a.asked)\(a.asked >= floor ? "" : " so far")."
            default:
                break
            }
        }
        check.met = check.requirements.allSatisfy(\.met)
        check.metNow = check.requirements.filter { $0.id != "complete" }.allSatisfy(\.met)
        return check
    }
}

extension [Aspiration] {
    /// The aspirations as they should be shown at `now`. See `Aspiration.reckoned`.
    public func reckoned(with changes: [PendingChange] = [], now: Date = Date(), zone: TimeZone = .current) -> [Aspiration] {
        map { $0.reckoned(with: changes, now: now, zone: zone) }
    }
}
