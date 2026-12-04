// How wishes and pre-habits read on screen, in the Mac's words where it has them
// (src/trials.js and src/aspiration-text.js). Kept here, away from the views, so
// the app, Shortcuts and notifications say the same thing.

import Foundation

public enum AspirationText {
    /// "80%", rounded as the Mac rounds it.
    public static func percent(_ rate: Double) -> String {
        "\(Int((rate * 100).rounded()))%"
    }

    /// "Round 2 · day 6 of 14 · 83%", or "Round 1 · ended 2026-10-14 · 64%".
    public static func roundLine(_ round: Round) -> String {
        var parts = ["Round \(round.n)"]
        let length = round.plan?.length ?? round.total
        parts.append(round.complete ? "ended \(round.end)" : "day \(round.day ?? 1) of \(length)")
        if let rate = round.rate { parts.append(percent(rate)) }
        return parts.joined(separator: " · ")
    }

    /// "every day for 14 days", "on Mon, Wed and Fri for 3 weeks"... as the Mac's planLine.
    public static func plan(_ plan: AspirationPlan) -> String {
        let how: String
        switch plan.schedule {
        case .daily: how = "every day"
        case .days(let days): how = "on " + days.map(\.label).formatted(.list(type: .and))
        case .weekly(let target): how = (target == 1 ? "once" : target == 2 ? "twice" : "\(target) times") + " a week"
        case .other: return unknownSchedule
        }
        let long = plan.schedule.isWeekly ? count(plan.length / 7, "week") : count(plan.length, "day")
        return "\(how) for \(long)"
    }

    /// The rest of a plan in a line: "At 08:45 · at Stanford · after coffee".
    public static func details(_ plan: AspirationPlan) -> String? {
        var parts: [String] = []
        if let time = plan.time { parts.append("At \(time.formatted())") }
        if let place = plan.place, !place.isEmpty { parts.append(parts.isEmpty ? "At \(place)" : "at \(place)") }
        if let cue = plan.cue, !cue.isEmpty { parts.append(parts.isEmpty ? cue.prefix(1).uppercased() + cue.dropFirst() : cue) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// The bar in a line: "80% over the round, at least 10 days counted, at one time".
    public static func bar(_ bar: AspirationBar) -> String {
        var parts = ["\(percent(bar.minRate)) over the round"]
        if let floor = bar.minAttempts, floor > 0 { parts.append("at least \(count(floor, "day")) counted") }
        switch bar.anchor {
        case .none: break
        case .place: parts.append("mostly at one place")
        case .time: parts.append(bar.maxWindows == 1 ? "at about one time" : "at no more than \(bar.maxWindows) times")
        case .cue: parts.append("mostly after the cue")
        case .either: parts.append("at one place, time or cue")
        case .both: parts.append("at one place and time")
        case .other: parts.append("an anchor this version of the app can’t show")
        }
        return parts.joined(separator: ", ")
    }

    /// How a pre-habit stands, for its row: the round's line, or why it is waiting.
    public static func progress(_ aspiration: Aspiration) -> String {
        guard let round = aspiration.round else { return aspiration.planLine ?? "" }
        if round.awaitsDecision { return "\(roundLine(round)) · revise, graduate or drop" }
        return round.line ?? roundLine(round)
    }

    /// How often a wish has been said: "Said on 2 days of 3 · Oct 1, Oct 4".
    public static func said(_ aspiration: Aspiration, today: Day = .today()) -> String {
        guard let said = aspiration.said else { return "" }
        var out = "Said on \(count(said.days, "day")) of \(said.needed)"
        if let times = said.times, times > said.days { out += " (\(count(times, "time")) in all)" }
        if let dates = said.dates, !dates.isEmpty {
            out += " · " + dates.suffix(4).map { $0.label(relativeTo: today, calendar: .utc) }.joined(separator: ", ")
        }
        return out
    }

    /// What a wish is waiting for, in a line.
    public static func waiting(_ aspiration: Aspiration) -> String? {
        if let queued = aspiration.queued { return "Waiting its turn since \(queued.label(relativeTo: .today(), calendar: .utc).lowercased()), behind the pre-habits running now." }
        guard let said = aspiration.said, said.days < said.needed else { return nil }
        let left = said.needed - said.days
        return "\(left == 1 ? "Once more" : "\(left) more days") and it becomes a pre-habit."
    }

    /// One attempt in a line: "Done 08:52 at Stanford · slept well · coffee".
    public static func attempt(_ attempt: Attempt, zone: TimeZone = .current) -> String {
        var parts = ["\(outcome(attempt.outcome)) \(ClockTime(attempt.at, zone: attempt.zone.flatMap(TimeZone.init(identifier:)) ?? zone).formatted())"]
        if let place = attempt.place { parts[0] += " at \(place)" }
        for (name, present) in (attempt.conditions ?? [:]).sorted(by: { $0.key < $1.key }) { parts.append(present ? name : "not \(name)") }
        parts += attempt.tags ?? []
        if let note = attempt.note { parts.append("“\(note)”") }
        return parts.joined(separator: " · ")
    }

    /// "Done", "Missed", or the name of one a newer Mac has.
    public static func outcome(_ outcome: AttemptOutcome) -> String {
        switch outcome {
        case .done: "Done"
        case .missed: "Missed"
        case .other(let name): name.prefix(1).uppercased() + name.dropFirst()
        }
    }

    /// A plan whose schedule came from a newer Mac, in place of the plan's line.
    public static let unknownSchedule = "A schedule this version of the app can’t show"

    /// A stage that came from a newer Mac.
    public static let unknownStage = "A stage this version of the app can’t show"

    /// Why a plan can't be changed here.
    public static let updateToEdit = "Update Todos on this iPhone to change this plan here. It can be changed on your Mac."

    /// When the Mac's Todos is older than wishes.
    public static let macTooOldForWishes = "Wishes and pre-habits need a newer version of Todos on your Mac."

    /// What Shortcuts and a notice say once a wish is kept but not yet sent.
    public static let savedWish = "Saved. It will be counted when your Mac can be reached."

    static func count(_ n: Int, _ word: String) -> String {
        "\(n) \(n == 1 ? word : word + "s")"
    }
}

/// Quick capture's rule for a line that is a wish rather than a task, the same as the
/// Mac's (parseWish in src/quickadd.js): it starts with ~ or "wish:", in any case. A
/// backslash keeps the marker literal: "\~ 5 minutes" is a task, as on the Mac.
public enum WishLine {
    /// The wish without its marker (possibly empty), or nil for a task.
    public static func parse(_ line: String) -> String? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        let rest: Substring
        if trimmed.hasPrefix("~") {
            rest = trimmed.dropFirst()
        } else if trimmed.lowercased().hasPrefix("wish:") {
            rest = trimmed.dropFirst(5)
        } else {
            return nil
        }
        return rest.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
