// Aspirations, as the Todos app on the Mac sends them (docs/openapi.json, API revision 9).
//
// An aspiration is the road from a wish to a habit. A wish ("I'd like to type
// faster") is written down and kept out of sight. Said on enough different days,
// it becomes a pre-habit: an experiment, tried in rounds of a fixed plan, each
// attempt logged as done or missed. A round that meets its bar graduates into a
// real habit. The Mac works every number out; what arrives here is the
// aspiration, its round as it stands, and how today and yesterday stand.

import Foundation

/// A pre-habit's attempt on a day: it was done, or it wasn't.
public enum AttemptOutcome: Codable, Sendable, Hashable {
    case done, missed
    /// One a newer Mac has and this app doesn't, kept by its name. It is shown, never sent.
    case other(String)

    public init(rawValue: String) {
        switch rawValue {
        case "done": self = .done
        case "missed": self = .missed
        default: self = .other(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .done: "done"
        case .missed: "missed"
        case .other(let name): name
        }
    }

    public var isKnown: Bool {
        if case .other = self { return false }
        return true
    }

    public init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    /// By its name, so the cache on this iPhone keeps one this app doesn't know.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

public struct Aspiration: Codable, Sendable, Equatable, Identifiable {
    public enum Stage: Codable, Sendable, Hashable {
        case wish, prehabit, habit, dropped
        /// A stage added on the Mac later, kept by its name rather than failing the list.
        /// It is listed, and nothing is offered on it but to look, until the app is updated:
        /// read as any stage this app knows, a button could undo what the Mac meant.
        case other(String)

        public init(rawValue: String) {
            switch rawValue {
            case "wish": self = .wish
            case "prehabit": self = .prehabit
            case "habit": self = .habit
            case "dropped": self = .dropped
            default: self = .other(rawValue)
            }
        }

        public var rawValue: String {
            switch self {
            case .wish: "wish"
            case .prehabit: "prehabit"
            case .habit: "habit"
            case .dropped: "dropped"
            case .other(let name): name
            }
        }

        public init(from decoder: Decoder) throws {
            self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
        }

        /// By its name, for the cache on this iPhone. The app never sends a stage.
        public func encode(to encoder: Encoder) throws {
            var c = encoder.singleValueContainer()
            try c.encode(rawValue)
        }
    }

    /// How often a wish has been said: on how many different days within the window, of
    /// the days it takes to become a pre-habit.
    public struct Said: Codable, Sendable, Equatable {
        public var days: Int
        public var needed: Int
        public var window: Int?
        /// Every time it was said, same day or not.
        public var times: Int?
        /// The different days it was said on, oldest first.
        public var dates: [Day]?
        public var lastDay: Day?
        public var last: Date?

        public init(days: Int = 1, needed: Int = 3, window: Int? = 60, times: Int? = 1, dates: [Day]? = nil, lastDay: Day? = nil, last: Date? = nil) {
            self.days = days
            self.needed = needed
            self.window = window
            self.times = times
            self.dates = dates
            self.lastDay = lastDay
            self.last = last
        }
    }

    /// Today or yesterday of a pre-habit: whether the plan asks for it, and what was logged.
    public struct DayState: Codable, Sendable, Equatable {
        public var day: Day
        public var asked: Bool
        public var outcome: AttemptOutcome?
        /// The attempt that counts, as the Mac numbers it.
        public var attempt: Int?

        public init(day: Day, asked: Bool, outcome: AttemptOutcome? = nil, attempt: Int? = nil) {
            self.day = day
            self.asked = asked
            self.outcome = outcome
            self.attempt = attempt
        }
    }

    public var id: Int
    public var title: String
    /// Every distinct wording it was said in.
    public var phrasings: [String]
    public var stage: Stage
    public var note: String?
    /// The plan of the round under way, or the last one.
    public var plan: AspirationPlan?
    /// "every day for 14 days".
    public var planLine: String?
    public var bar: AspirationBar?
    /// The habit it graduated into.
    public var habitId: Int?
    /// The day a wish was promoted while too many pre-habits ran: it waits its turn.
    public var queued: Day?
    /// A wish not said again for a while, left out of the list unless asked for.
    public var faded: Bool?
    public var rev: Int
    public var createdAt: Date?
    public var updatedAt: Date?
    public var said: Said?

    // A pre-habit only.
    /// The round under way, as worked out now. In a list, a summary.
    public var round: Round?
    public var today: DayState?
    /// Still loggable until today ends.
    public var yesterday: DayState?
    /// When it reminds, on the clock: the plan's time less the Mac's reminder lead. Nil without one.
    public var remind: ClockTime?
    /// Where it was last done, for a Done that fills the place in by itself.
    public var lastPlace: String?

    // Only for one aspiration read in full.
    /// Every round, worked out, with the days, the conditional rates, place and time.
    public var rounds: [Round]?
    public var attempts: [Attempt]?

    public init(id: Int, title: String, phrasings: [String] = [], stage: Stage, note: String? = nil, plan: AspirationPlan? = nil, planLine: String? = nil,
                bar: AspirationBar? = nil, habitId: Int? = nil, queued: Day? = nil, faded: Bool? = nil, rev: Int = 1, createdAt: Date? = nil, updatedAt: Date? = nil,
                said: Said? = nil, round: Round? = nil, today: DayState? = nil, yesterday: DayState? = nil, remind: ClockTime? = nil, lastPlace: String? = nil,
                rounds: [Round]? = nil, attempts: [Attempt]? = nil) {
        self.id = id
        self.title = title
        self.phrasings = phrasings
        self.stage = stage
        self.note = note
        self.plan = plan
        self.planLine = planLine
        self.bar = bar
        self.habitId = habitId
        self.queued = queued
        self.faded = faded
        self.rev = rev
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.said = said
        self.round = round
        self.today = today
        self.yesterday = yesterday
        self.remind = remind
        self.lastPlace = lastPlace
        self.rounds = rounds
        self.attempts = attempts
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, phrasings, stage, note, plan, planLine, bar, habitId, queued, faded, rev, createdAt, updatedAt, said
        case round, today, yesterday, remind, lastPlace, rounds, attempts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        phrasings = try c.decodeIfPresent([String].self, forKey: .phrasings) ?? []
        stage = try c.decode(Stage.self, forKey: .stage)
        note = try c.decodeIfPresent(String.self, forKey: .note)
        plan = try c.decodeIfPresent(AspirationPlan.self, forKey: .plan)
        planLine = try c.decodeIfPresent(String.self, forKey: .planLine)
        bar = try c.decodeIfPresent(AspirationBar.self, forKey: .bar)
        habitId = try c.decodeIfPresent(Int.self, forKey: .habitId)
        queued = try c.decodeIfPresent(Day.self, forKey: .queued)
        faded = try c.decodeIfPresent(Bool.self, forKey: .faded)
        rev = try c.decodeIfPresent(Int.self, forKey: .rev) ?? 1
        createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt)
        said = try c.decodeIfPresent(Said.self, forKey: .said)
        round = try c.decodeIfPresent(Round.self, forKey: .round)
        today = try c.decodeIfPresent(DayState.self, forKey: .today)
        yesterday = try c.decodeIfPresent(DayState.self, forKey: .yesterday)
        remind = try c.decodeIfPresent(ClockTime.self, forKey: .remind)
        lastPlace = try c.decodeIfPresent(String.self, forKey: .lastPlace)
        rounds = try c.decodeIfPresent([Round].self, forKey: .rounds)
        attempts = try c.decodeIfPresent([Attempt].self, forKey: .attempts)
    }

    public var isPrehabit: Bool { stage == .prehabit }
    public var isWish: Bool { stage == .wish }
    public var isFaded: Bool { faded == true }
    /// The plan the round under way runs to, which is the one that counts.
    public var currentPlan: AspirationPlan? { round?.plan ?? plan }

    /// Whether this app can offer a new plan for it. Not while its plan has a part a newer
    /// Mac sent that this app can't read: the form would start from a guess, and sending
    /// it would overwrite what the Mac has.
    public var planIsEditable: Bool { currentPlan?.isKnown ?? true }
}

/// How often a plan asks: every day, on chosen days of the week, or a number of days a week.
public enum PlanSchedule: Sendable, Hashable, Codable {
    case daily
    case days([Weekday])
    case weekly(target: Int)
    /// A kind a newer Mac has and this app doesn't, kept by its name. Which days it asks
    /// for is the Mac's to say (each pre-habit's today and yesterday carry it), and the
    /// app never sends it back (HubClient refuses to).
    case other(String)

    private enum CodingKeys: String, CodingKey { case kind, days, target }

    /// The Mac sends an object; a request may also say just "daily".
    public init(from decoder: Decoder) throws {
        if let text = try? decoder.singleValueContainer().decode(String.self) {
            self = text == "daily" ? .daily : .other(text)
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "daily": self = .daily
        case "days": self = .days(try c.decode([Weekday].self, forKey: .days))
        case "weekly": self = .weekly(target: try c.decode(Int.self, forKey: .target))
        default: self = .other(kind)
        }
    }

    /// An unknown kind is written by its name alone, for the cache on this iPhone.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .daily:
            try c.encode("daily", forKey: .kind)
        case .days(let days):
            try c.encode("days", forKey: .kind)
            try c.encode(days, forKey: .days)
        case .weekly(let target):
            try c.encode("weekly", forKey: .kind)
            try c.encode(target, forKey: .target)
        case .other(let kind):
            try c.encode(kind, forKey: .kind)
        }
    }

    public var isWeekly: Bool {
        if case .weekly = self { return true }
        return false
    }

    public var isKnown: Bool {
        if case .other = self { return false }
        return true
    }

    /// Whether a day plan asks for that day of the week. A plan counted in weeks asks for
    /// none in particular, and any day may be logged. Of an unknown kind this app can't
    /// say, so it names none: no reminders are planned from it.
    public func asks(_ day: Day) -> Bool {
        switch self {
        case .daily: true
        case .days(let days): days.contains(Weekday(day))
        case .weekly: true
        case .other: false
        }
    }

    /// Days a week it asks for; nil for a kind this app doesn't know.
    public var perWeek: Int? {
        switch self {
        case .daily: 7
        case .days(let days): days.count
        case .weekly(let target): target
        case .other: nil
        }
    }
}

/// What graduating takes.
public struct AspirationBar: Codable, Sendable, Hashable {
    /// Where a successful attempt must keep happening: nowhere in particular, or the same place, time or cue.
    public enum Anchor: Codable, Sendable, Hashable {
        case none, place, time, cue, either, both
        /// One a newer Mac has and this app doesn't, kept by its name: read as none, a
        /// revision from here would take it off.
        case other(String)

        public init(rawValue: String) {
            switch rawValue {
            case "none": self = .none
            case "place": self = .place
            case "time": self = .time
            case "cue": self = .cue
            case "either": self = .either
            case "both": self = .both
            default: self = .other(rawValue)
            }
        }

        public var rawValue: String {
            switch self {
            case .none: "none"
            case .place: "place"
            case .time: "time"
            case .cue: "cue"
            case .either: "either"
            case .both: "both"
            case .other(let name): name
            }
        }

        public var isKnown: Bool {
            if case .other = self { return false }
            return true
        }

        public init(from decoder: Decoder) throws {
            self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
        }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.singleValueContainer()
            try c.encode(rawValue)
        }
    }

    /// From 0 to 1.
    public var minRate: Double
    /// Days counted before graduating can be offered (capped at the days the round asks for).
    public var minAttempts: Int?
    public var anchor: Anchor
    /// The share of successes an anchor must hold.
    public var anchorShare: Double
    /// A time window is this many minutes either side of its centre.
    public var windowMinutes: Int
    public var maxWindows: Int

    public init(minRate: Double = 0.8, minAttempts: Int? = nil, anchor: Anchor = .none, anchorShare: Double = 0.7, windowMinutes: Int = 30, maxWindows: Int = 3) {
        self.minRate = minRate
        self.minAttempts = minAttempts
        self.anchor = anchor
        self.anchorShare = anchorShare
        self.windowMinutes = windowMinutes
        self.maxWindows = maxWindows
    }

    private enum CodingKeys: String, CodingKey { case minRate, minAttempts, anchor, anchorShare, windowMinutes, maxWindows }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        minRate = try c.decodeIfPresent(Double.self, forKey: .minRate) ?? 0.8
        minAttempts = try c.decodeIfPresent(Int.self, forKey: .minAttempts)
        anchor = try c.decodeIfPresent(Anchor.self, forKey: .anchor) ?? .none
        anchorShare = try c.decodeIfPresent(Double.self, forKey: .anchorShare) ?? 0.7
        windowMinutes = try c.decodeIfPresent(Int.self, forKey: .windowMinutes) ?? 30
        maxWindows = try c.decodeIfPresent(Int.self, forKey: .maxWindows) ?? 3
    }
}

/// A round's plan: how often, for how long, the smallest version that counts, when and
/// where it is meant to happen, what to note on each attempt, and the bar.
public struct AspirationPlan: Codable, Sendable, Hashable {
    public var schedule: PlanSchedule
    /// Days a round runs; whole weeks for a plan counted in weeks.
    public var length: Int
    public var time: ClockTime?
    public var place: String?
    /// Something that already happens, to do it after: "after coffee".
    public var cue: String?
    /// The smallest version that still counts: "2 minutes of typing".
    public var minimum: String?
    /// Names of things to note on each attempt: "slept well".
    public var conditions: [String]
    public var bar: AspirationBar

    public init(schedule: PlanSchedule = .daily, length: Int = 14, time: ClockTime? = nil, place: String? = nil, cue: String? = nil, minimum: String? = nil,
                conditions: [String] = [], bar: AspirationBar = AspirationBar()) {
        self.schedule = schedule
        self.length = length
        self.time = time
        self.place = place
        self.cue = cue
        self.minimum = minimum
        self.conditions = conditions
        self.bar = bar
    }

    private enum CodingKeys: String, CodingKey { case schedule, length, time, place, cue, minimum, conditions, bar }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        schedule = try c.decodeIfPresent(PlanSchedule.self, forKey: .schedule) ?? .daily
        length = try c.decodeIfPresent(Int.self, forKey: .length) ?? 14
        time = try c.decodeIfPresent(ClockTime.self, forKey: .time)
        place = try c.decodeIfPresent(String.self, forKey: .place)
        cue = try c.decodeIfPresent(String.self, forKey: .cue)
        minimum = try c.decodeIfPresent(String.self, forKey: .minimum)
        conditions = try c.decodeIfPresent([String].self, forKey: .conditions) ?? []
        bar = try c.decodeIfPresent(AspirationBar.self, forKey: .bar) ?? AspirationBar()
    }

    /// Every field, with empty ones as null: sent as a revision, a plan replaces the
    /// old one whole, so a time taken out is taken out on the Mac too.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(schedule, forKey: .schedule)
        try c.encode(length, forKey: .length)
        try c.encode(time, forKey: .time)
        try c.encode(place, forKey: .place)
        try c.encode(cue, forKey: .cue)
        try c.encode(minimum, forKey: .minimum)
        try c.encode(conditions, forKey: .conditions)
        try c.encode(bar, forKey: .bar)
    }

    /// Weeks, for a plan counted in weeks.
    public var weeks: Int { length / 7 }

    /// Whether this app can read every part of it: a newer Mac may send a schedule or an
    /// anchor it doesn't know. One it can't read is shown, never edited or sent.
    public var isKnown: Bool { schedule.isKnown && bar.anchor.isKnown }
}

/// One line of the graduation checklist, worded by the Mac, so every client shows the same.
public struct Requirement: Codable, Sendable, Equatable, Identifiable {
    /// "complete", "rate", "attempts", "place", "time", "cue" or "anchor".
    public var id: String
    public var met: Bool
    public var text: String

    public init(id: String, met: Bool, text: String) {
        self.id = id
        self.met = met
        self.text = text
    }
}

/// The graduation checklist. `met` once the round is complete and every requirement is
/// met; `metNow` when the numbers meet it so far.
public struct GraduationCheck: Codable, Sendable, Equatable {
    public var met: Bool
    public var metNow: Bool
    public var requirements: [Requirement]

    public init(met: Bool = false, metNow: Bool = false, requirements: [Requirement] = []) {
        self.met = met
        self.metNow = metNow
        self.requirements = requirements
    }

    /// What isn't met, in the Mac's words.
    public var unmet: [Requirement] { requirements.filter { !$0.met } }
}

/// Done of the days counted, with the rate.
public struct Tally: Codable, Sendable, Equatable {
    public var done: Int
    public var of: Int
    public var rate: Double?
}

/// How it went with something and without it: a condition, a tag, a place or a weekday,
/// already put in a sentence by the Mac.
public struct ConditionalRate: Codable, Sendable, Equatable, Identifiable {
    /// "condition", "tag", "place" or "weekday".
    public var kind: String
    public var name: String
    public var with: Tally
    public var without: Tally
    public var diff: Double
    /// "When you'd slept well: 9 of 11. Otherwise: 2 of 6."
    public var text: String

    public var id: String { "\(kind):\(name)" }
}

/// Where the successes were.
public struct PlaceShares: Codable, Sendable, Equatable {
    public struct Share: Codable, Sendable, Equatable {
        public var name: String
        public var count: Int
        public var share: Double
    }

    public var total: Int
    /// Successes with a place noted.
    public var placed: Int
    public var places: [Share]
    public var top: Share?
}

/// When the successes were.
public struct TimeShares: Codable, Sendable, Equatable {
    /// A stretch of the day most successes fell in. It may run past midnight.
    public struct Window: Codable, Sendable, Equatable {
        public var centre: ClockTime
        public var from: ClockTime
        public var until: ClockTime
        public var first: ClockTime?
        public var last: ClockTime?
        public var count: Int
        public var share: Double
    }

    public var total: Int
    /// Successes logged too late to say when they were done.
    public var untimed: Int
    public var windows: [Window]
    /// The circular standard deviation, in minutes. Nil with too few to say.
    public var spread: Double?
}

/// How often the successes followed the plan's cue.
public struct CueShare: Codable, Sendable, Equatable {
    public var name: String?
    public var count: Int
    public var of: Int
    public var share: Double?
}

/// What to try next after a round that missed its bar. Never applied by itself.
public struct RevisionSuggestion: Codable, Sendable, Equatable {
    /// "place", "condition", "tag", "time" or "smaller".
    public var kind: String
    public var text: String
    public var plan: AspirationPlan?
}

/// The habit graduating would make, before anything is changed.
public struct SuggestedHabit: Codable, Sendable, Equatable {
    public var name: String
    /// Nil when a newer Mac suggests a kind of schedule this app doesn't know: the rest
    /// of the round still reads, and graduating here starts from an everyday habit.
    public var schedule: HabitSchedule?
    /// The place, the cue, the minimum and the round's numbers, in words.
    public var note: String?

    private enum CodingKeys: String, CodingKey { case name, schedule, note }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        schedule = try? c.decodeIfPresent(HabitSchedule.self, forKey: .schedule)
        note = try c.decodeIfPresent(String.self, forKey: .note)
    }
}

/// One day of a round.
public struct RoundDay: Codable, Sendable, Equatable {
    public enum State: String, Codable, Sendable {
        /// Logged.
        case done, missed
        /// Asked for, ended with nothing logged.
        case unlogged
        /// Today, nothing logged yet.
        case open
        /// Still to come.
        case future
        /// Not asked for.
        case off
        /// A day of a plan counted in weeks with nothing logged.
        case none

        public init(from decoder: Decoder) throws {
            self = State(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .off
        }
    }

    public var day: Day
    public var state: State
    public var attempt: Int?
}

/// A round of a pre-habit, as the Mac works it out now. A list carries a summary of the
/// round under way; one aspiration read in full has every round with the rest filled in.
public struct Round: Codable, Sendable, Equatable, Identifiable {
    public var n: Int
    public var start: Day
    public var end: Day
    public var plan: AspirationPlan?
    /// Which day of the round today is.
    public var day: Int?
    /// Days left, today included.
    public var left: Int?
    public var complete: Bool
    /// "graduated", "revised", "dropped", or "ended" (ran out, nothing decided yet). Nil while it runs.
    public var outcome: String?
    public var closedOn: Day?
    public var why: String?
    /// Days counted so far: done, and missed (with days left empty, if the round counts those as missed).
    public var asked: Int
    public var done: Int
    /// Missed, days left empty among them if they count.
    public var missed: Int
    public var missedLogged: Int?
    public var unlogged: Int
    /// Days the round asks for in all.
    public var total: Int
    public var rate: Double?
    /// The bar is met now, the round's completeness aside.
    public var met: Bool
    public var canMeet: Bool
    /// One letter a day: d done, x missed, u nothing logged, o today and open, _ to come, . not asked.
    public var calendar: String
    /// "Round 2 · day 6 of 14 · 83%".
    public var line: String?
    public var check: GraduationCheck?
    public var suggestion: RevisionSuggestion?
    /// What started it: "promote" or "revise".
    public var began: String?
    public var startedAt: Date?
    /// The settings it started with, which it keeps to its end.
    public var tuning: [String: TuningValue]?
    /// The last day of a round closed early.
    public var stopped: Day?

    // Only in a round read in full.
    public var days: [RoundDay]?
    public var conditions: [ConditionalRate]?
    public var places: PlaceShares?
    public var times: TimeShares?
    public var cue: CueShare?
    public var suggestedHabit: SuggestedHabit?

    public var id: Int { n }

    public init(n: Int, start: Day, end: Day, plan: AspirationPlan? = nil, day: Int? = nil, left: Int? = nil, complete: Bool = false, outcome: String? = nil,
                asked: Int = 0, done: Int = 0, missed: Int = 0, unlogged: Int = 0, total: Int = 0, rate: Double? = nil, met: Bool = false, canMeet: Bool = true,
                calendar: String = "", line: String? = nil, check: GraduationCheck? = nil, tuning: [String: TuningValue]? = nil) {
        self.n = n
        self.start = start
        self.end = end
        self.plan = plan
        self.day = day
        self.left = left
        self.complete = complete
        self.outcome = outcome
        self.asked = asked
        self.done = done
        self.missed = missed
        self.unlogged = unlogged
        self.total = total
        self.rate = rate
        self.met = met
        self.canMeet = canMeet
        self.calendar = calendar
        self.line = line
        self.check = check
        self.tuning = tuning
    }

    /// Whether days left with nothing logged count as missed, by the rule the round started with.
    public var countsUnloggedAsMissed: Bool {
        tuning?["count.unlogged"]?.text != "skipped"
    }

    /// The round ran out and nothing has been decided: revise, graduate or drop.
    public var awaitsDecision: Bool { outcome == "ended" || (complete && outcome == nil) }
}

/// One logged attempt.
public struct Attempt: Codable, Sendable, Equatable, Identifiable {
    public var id: Int
    public var round: Int
    public var outcome: AttemptOutcome
    public var day: Day
    public var at: Date
    public var zone: String?
    public var place: String?
    public var conditions: [String: Bool]?
    public var tags: [String]?
    public var note: String?
    public var by: String?
    public var via: String?
    public var backfilled: Bool?
    public var undone: Bool?
}

// MARK: - Tuning and questions

/// A setting's value, which is a number, a choice, or on or off.
public enum TuningValue: Codable, Sendable, Hashable, CustomStringConvertible {
    case number(Double)
    case text(String)
    case flag(Bool)
    case null

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let flag = try? c.decode(Bool.self) { self = .flag(flag) }
        else if let number = try? c.decode(Double.self) { self = .number(number) }
        else { self = .text(try c.decode(String.self)) }
    }

    /// Whole numbers go as whole numbers: the Mac checks that a count of days is one.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .number(let n) where n == n.rounded() && abs(n) < 1e15: try c.encode(Int(n))
        case .number(let n): try c.encode(n)
        case .text(let text): try c.encode(text)
        case .flag(let flag): try c.encode(flag)
        case .null: try c.encodeNil()
        }
    }

    public var number: Double? { if case .number(let n) = self { n } else { nil } }
    public var text: String? { if case .text(let t) = self { t } else { nil } }
    public var flag: Bool? { if case .flag(let f) = self { f } else { nil } }

    public var description: String {
        switch self {
        case .number(let n): n == n.rounded() ? String(Int(n)) : String(n)
        case .text(let text): text
        case .flag(let flag): flag ? "on" : "off"
        case .null: "none"
        }
    }
}

/// One change to a setting, with why.
public struct SettingChange: Codable, Sendable, Equatable, Identifiable {
    public var id: Int
    public var key: String
    public var from: TuningValue?
    public var to: TuningValue?
    public var reason: String?
    /// "owner", "feedback" or "claude".
    public var source: String?
    public var by: String?
    public var via: String?
    public var at: Date?
    /// Applied by itself, under "Apply small changes automatically".
    public var auto: Bool?
    /// The change this one took back.
    public var undoes: Int?
}

/// A change the feedback loop proposes, with its evidence in a sentence.
public struct Proposal: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var key: String
    public var from: TuningValue?
    public var to: TuningValue?
    public var change: String?
    /// "Make rounds 21 days instead of 14: you said “Too short” 3 of the last 4 times."
    public var evidence: String
    /// The two buttons: "Apply", "Keep 14 days".
    public var apply: String?
    public var keep: String?
}

/// One tunable parameter, as the Mac shows it.
public struct Setting: Codable, Sendable, Equatable, Identifiable {
    public var key: String
    public var label: String
    /// "int", "number", "choice" or "bool".
    public var kind: String
    public var value: TuningValue
    public var `default`: TuningValue?
    public var isDefault: Bool
    /// The value in words: "14 days", "80%".
    public var shown: String?
    public var shownDefault: String?
    public var min: Double?
    public var max: Double?
    public var step: Double?
    public var unit: String?
    public var choices: [String]?
    /// What it controls, in a line.
    public var what: String
    /// "feedback", "learned" or "hand".
    public var tune: String?
    /// When a change takes effect: "round", "promotion" or "now".
    public var applies: String?
    public var history: [SettingChange]?
    public var proposal: Proposal?

    public var id: String { key }
}

/// One answer to a question.
public struct QuestionChoice: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String
}

/// One of the feedback loop's one-line questions.
public struct Question: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    /// The kind of question: "promote", "merge", "half", "length", "missed", "feel", "still" or "empty".
    public var ask: String
    public var text: String
    /// The setting it speaks to.
    public var param: String?
    public var aspiration: Int?
    public var title: String?
    public var round: Int?
    public var day: Day?
    public var choices: [QuestionChoice]
}

/// A kind of question, which can be stopped and resumed.
public struct QuestionKind: Codable, Sendable, Equatable, Identifiable {
    public var ask: String
    public var what: String
    public var param: String?
    public var stopped: Bool

    public var id: String { ask }
}

/// The questions to show now, and how asking stands.
public struct Questions: Codable, Sendable, Equatable {
    public var due: [Question]
    public var waiting: Int?
    public var shownToday: Int?
    public var perDay: Int?
    public var paused: Bool?
    public var stopped: [String]?
    public var kinds: [QuestionKind]?

    public init(due: [Question] = [], waiting: Int? = nil, shownToday: Int? = nil, perDay: Int? = nil, paused: Bool? = nil, stopped: [String]? = nil, kinds: [QuestionKind]? = nil) {
        self.due = due
        self.waiting = waiting
        self.shownToday = shownToday
        self.perDay = perDay
        self.paused = paused
        self.stopped = stopped
        self.kinds = kinds
    }
}

/// The settings, what is proposed, the questions and the history of changes: the Tuning screen.
public struct AspirationTuning: Codable, Sendable, Equatable {
    public var settings: [Setting]
    public var proposals: [Proposal]
    public var questions: Questions
    /// Recent changes made by themselves, which can be undone.
    public var notices: [SettingChange]
    public var history: [SettingChange]
    public var today: Day?

    public func setting(_ key: String) -> Setting? {
        settings.first { $0.key == key }
    }
}
