import Foundation
import Testing
@testable import TodosFold

// The expected answers were taken by running the same functions in the Go
// (cli/internal/fold/streaks.go) on the same habits and events.
@Suite struct StreakTests {
    /// A daily habit with two slots and a pause, or one counted in weeks, three days
    /// a week; and their check-ins, skips and an undo.
    func probeHabit(_ weekly: Bool) -> (Obj, [Obj]) {
        let habit: Obj
        if weekly {
            habit = Obj("id", 1.0, "name", "Gym", "dayStart", "03:00", "schedule", Obj("kind", "weekly", "target", 3.0),
                        "history", [Obj("from", "2026-11-02", "target", 3.0)], "pauses", [Any?]())
        } else {
            habit = Obj("id", 1.0, "name", "Teeth", "dayStart", "03:00", "schedule", Obj("kind", "daily"),
                        "history", [Obj("from", "2026-11-20", "days", nil, "slots", ["am", "pm"])],
                        "pauses", [Obj("from", "2026-11-25", "to", "2026-11-27")])
        }
        var evs: [Obj] = []
        var id = 1.0
        func add(_ kind: String, _ day: String, _ slot: String) {
            evs.append(Obj("id", id, "habit", 1.0, "kind", kind, "slot", slot, "day", day, "at", day + "T12:00:00.000Z", "by", "me", "source", "manual"))
            id += 1
        }
        if weekly {
            for d in ["2026-11-02", "2026-11-04", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-17", "2026-11-23", "2026-11-24", "2026-11-25", "2026-12-01", "2026-12-03", "2026-12-05", "2026-12-08"] {
                add("done", d, "")
            }
            add("skip", "2026-11-16", "")
        } else {
            for d in ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"] {
                add("done", d, "am")
                if d != "2026-11-23" { add("done", d, "pm") }
            }
            add("skip", "2026-12-02", "")
            add("done", "2026-12-09", "am")
            evs.append(Obj("id", id, "habit", 1.0, "kind", "undo", "targets", [2.0]))
            id += 1
        }
        return (habit, evs)
    }

    func summaryJSON(_ s: summary) -> String {
        Canonical(Obj("today", s.today, "yesterday", s.yesterday, "week", s.week, "lastWeek", s.lastWeek, "streak", s.streak, "rates", s.rates, "skipsLeft", Double(s.skipsLeft)))
    }

    @Test func days() {
        #expect(AddDays("2026-02-27", 2) == "2026-03-01")
        #expect(AddDays("2024-12-31", -366) == "2023-12-31")
        #expect(AddDays("bad", 1) == "1970-01-02")
        #expect(WeekStart("2026-12-09") == "2026-12-07")
        #expect(WeekStart("2026-12-06") == "2026-11-30")
        #expect(WeekStart("2026-12-07") == "2026-12-07")
        #expect(weekdayOf("2026-12-09") == "wed")
    }

    @Test func habitDaysAndTheirEnds() {
        #expect(HabitDay(1796792400000, "America/New_York", "03:00") == "2026-12-08")
        #expect(HabitDay(1796792400000, "Asia/Kolkata", "03:00") == "2026-12-09")
        #expect(HabitDay(1796792400000, "UTC", "05:00") == "2026-12-09")
        // 02:30 on 2026-03-08 doesn't happen in New York; 01:30 on 2026-11-01 happens twice.
        #expect(dayEnd("2026-03-07", "America/New_York", "02:30") == 1772955000000)
        #expect(dayEnd("2026-11-01", "America/New_York", "01:30") == 1793601000000)
        #expect(dayEnd("2026-12-09", "Europe/London", "03:00") == 1796871600000)
        #expect(jsRound(2.5) == 3)
        #expect(jsRound(-2.5) == -2)
        #expect(ratio(2, 3) as? Double == 0.6667)
        #expect(ratio(2, 0) == nil)
    }

    @Test func dailyStreak() {
        let (h, evs) = probeHabit(false)
        let s = summarize(h, evs, "2026-12-09", "America/New_York")
        #expect(summaryJSON(s) == #"{"lastWeek":null,"rates":{"d30":0.8182,"d365":0.8182,"d7":1},"skipsLeft":2,"streak":{"atRisk":null,"best":10,"current":10,"previous":{"lastDay":"2026-11-22","length":2},"unit":"days"},"today":{"day":"2026-12-09","done":1,"slots":[{"at":"2026-12-09T12:00:00.000Z","by":"me","checkins":[29],"done":true,"id":"am","source":"manual"},{"done":false,"id":"pm"}],"state":"open","total":2},"week":null,"yesterday":{"day":"2026-12-08","done":2,"slots":[{"at":"2026-12-08T12:00:00.000Z","by":"me","checkins":[26],"done":true,"id":"am","source":"manual"},{"at":"2026-12-08T12:00:00.000Z","by":"me","checkins":[27],"done":true,"id":"pm","source":"manual"}],"state":"done","total":2}}"#)
        #expect(Canonical(calendar(h, evs, "2026-11-15", "2026-12-12", "2026-12-09")) == #"{"days":".....pddpx..xddddsddddddo___"}"#)
        #expect(skipRoom(h, indexEvents(evs), "2026-12-09", "2026-12-09") == 2)
    }

    @Test func weeklyStreak() {
        let (h, evs) = probeHabit(true)
        let s = summarize(h, evs, "2026-12-09", "America/New_York")
        #expect(summaryJSON(s) == #"{"lastWeek":{"count":3,"days":["2026-12-01","2026-12-03","2026-12-05"],"start":"2026-11-30","state":"met","target":3,"whole":true},"rates":{"d30":1,"d365":1,"d7":1},"skipsLeft":0,"streak":{"atRisk":null,"best":4,"current":4,"previous":null,"unit":"weeks"},"today":{"checkins":[],"day":"2026-12-09","done":false},"week":{"count":1,"days":["2026-12-08"],"start":"2026-12-07","state":"open","target":3,"whole":true},"yesterday":{"checkins":[{"at":"2026-12-08T12:00:00.000Z","by":"me","day":"2026-12-08","habit":1,"id":14,"kind":"done","slot":"","source":"manual"}],"day":"2026-12-08","done":true}}"#)
        #expect(Canonical(calendar(h, evs, "2026-11-15", "2026-12-12", "2026-12-09")) == #"{"days":".sdsssssddd.....d.d.d..d.___","weeks":[{"count":3,"start":"2026-11-09","state":"met","target":3},{"count":1,"start":"2026-11-16","state":"skipped","target":3},{"count":3,"start":"2026-11-23","state":"met","target":3},{"count":3,"start":"2026-11-30","state":"met","target":3},{"count":1,"start":"2026-12-07","state":"open","target":3}]}"#)
        #expect(skipRoom(h, indexEvents(evs), "2026-12-09", "2026-12-09") == 0)
    }
}
