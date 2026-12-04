// The pieces pre-habits are drawn with: a row for the Habits tab with today's Done
// and Missed, a question card, the round as a row of days, and the day as a
// 24-hour strip. Pre-habits look like habits, marked plainly as trials: a flask
// instead of a flame, a dashed ring, and the round instead of a streak.

import SwiftUI
import TodosKit

/// A flask in a dashed ring: a trial, not yet a habit.
struct TrialIcon: View {
    var size: CGFloat = 36

    var body: some View {
        ZStack {
            Circle().strokeBorder(Color.teal.opacity(0.6), style: StrokeStyle(lineWidth: 1.5, dash: [3, 3]))
            Image(systemName: "flask")
                .font(.system(size: size * 0.42))
                .foregroundStyle(Color.teal)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// One pre-habit in the Habits tab: its title, how the round stands, and today's
/// Done and Missed (yesterday's, in "Still time for yesterday"). A lit button
/// tapped again takes the attempt back. A round that has ended asks for a decision.
struct PrehabitRow: View {
    @Environment(AppModel.self) private var model
    var aspiration: Aspiration
    var day: HabitRow.Which = .today
    /// Opens the follow-up for the day just logged: place, conditions, a note.
    var addDetails: (Aspiration, Bool) -> Void = { _, _ in }

    var body: some View {
        HStack(spacing: 12) {
            TrialIcon()
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(aspiration.title).foregroundStyle(.primary)
                    Text("Trial")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.teal)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .overlay(Capsule().strokeBorder(Color.teal.opacity(0.5), lineWidth: 1))
                        .accessibilityHidden(true)
                }
                Text(day == .yesterday ? "Yesterday is still empty" : AspirationText.progress(aspiration))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            if model.hasWaitingChanges(aspiration: aspiration.id) {
                Image(systemName: "clock")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Waiting to be sent to your Mac")
            }
            if aspiration.round?.awaitsDecision == true, day == .today {
                Text("Decide")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.teal)
            } else {
                AttemptButtons(aspiration: aspiration, day: day, addDetails: addDetails)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(aspiration.title), a pre-habit on trial")
    }
}

/// Done and Missed for a day. Done logs at once with the time (and the last place, as
/// on the Mac), then offers to add details; Missed likewise asks what got in the way.
struct AttemptButtons: View {
    @Environment(AppModel.self) private var model
    var aspiration: Aspiration
    var day: HabitRow.Which = .today
    var labelled = false
    var addDetails: (Aspiration, Bool) -> Void = { _, _ in }

    private var shown: Aspiration.DayState? { day == .today ? aspiration.today : aspiration.yesterday }
    private var isYesterday: Bool { day == .yesterday }

    var body: some View {
        if let shown, shown.asked {
            HStack(spacing: labelled ? 18 : 6) {
                button(.done, lit: shown.outcome == .done)
                button(.missed, lit: shown.outcome == .missed)
                if labelled, shown.outcome != nil {
                    Button { addDetails(aspiration, isYesterday) } label: {
                        VStack(spacing: 3) {
                            Image(systemName: "text.badge.plus").font(.title)
                            Text("Details").font(.caption)
                        }
                        .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Add details: place, conditions, a note")
                }
            }
        } else if labelled {
            Text(shown == nil ? "Not in the round" : "Not asked today").foregroundStyle(.secondary)
        }
    }

    private func button(_ outcome: AttemptOutcome, lit: Bool) -> some View {
        let done = outcome == .done
        return Button {
            Task {
                if lit {
                    await model.undoAttempt(aspiration, yesterday: isYesterday)
                } else {
                    // Done fills in where it was last done; the follow-up can change it.
                    let details = done ? AttemptDetails(place: aspiration.lastPlace) : AttemptDetails()
                    await model.log(aspiration, outcome, yesterday: isYesterday, details: details)
                    if labelled { addDetails(aspiration, isYesterday) }
                }
            }
        } label: {
            VStack(spacing: 3) {
                Image(systemName: done ? (lit ? "checkmark.circle.fill" : "checkmark.circle") : (lit ? "xmark.circle.fill" : "xmark.circle"))
                    .font(labelled ? .largeTitle : .title2)
                    .foregroundStyle(lit ? (done ? Color.teal : Color.orange) : Color.secondary)
                    .contentTransition(.symbolEffect(.replace))
                if labelled {
                    Text(done ? "Done" : "Missed").font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(minWidth: 34, minHeight: 34)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .sensoryFeedback(.success, trigger: lit) { _, now in now && done }
        .accessibilityLabel("\(aspiration.title), \(done ? "done" : "missed")\(isYesterday ? ", yesterday" : "")")
        .accessibilityValue(lit ? "Logged" : "Not logged")
        .accessibilityHint(lit ? "Takes it back" : (done ? "Logs it as done" : "Logs it as missed"))
    }
}

/// One of the feedback loop's questions: a line, its answers, Not now and Stop asking
/// this. A small card in a list, never a sheet. A swipe sideways is Not now.
struct QuestionCard: View {
    @Environment(AppModel.self) private var model
    var question: Question
    @State private var failure: String?
    @State private var offset: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(question.text, systemImage: "questionmark.bubble")
                .font(.subheadline)
            // Answers wrap onto more lines at narrow widths and large text sizes.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { choices }
                VStack(alignment: .leading, spacing: 8) { choices }
            }
            HStack(spacing: 16) {
                Button("Not now") { answer("notnow") }
                Button("Stop asking this") { answer("stop") }
            }
            .font(.caption)
            .buttonStyle(.borderless)
            .foregroundStyle(.secondary)
            if let failure {
                Text(failure).font(.caption).foregroundStyle(.red)
            }
        }
        .padding(.vertical, 4)
        .offset(x: offset)
        .gesture(DragGesture(minimumDistance: 30).onChanged { offset = $0.translation.width / 3 }.onEnded { drag in
            if abs(drag.translation.width) > 120 { answer("notnow") }
            withAnimation(.snappy) { offset = 0 }
        })
        .accessibilityElement(children: .contain)
        .accessibilityAction(named: "Not now") { answer("notnow") }
    }

    @ViewBuilder
    private var choices: some View {
        ForEach(question.choices) { choice in
            Button(choice.label) { answer(choice.id) }
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
    }

    private func answer(_ choice: String) {
        Task { failure = await model.answer(question, choice: choice) }
    }
}

/// A round as a row of days: done filled, missed crossed, empty days outlined, today
/// ringed, days to come faint, days not asked for a dot.
struct RoundDays: View {
    var round: Round

    var body: some View {
        let marks = Array(round.calendar)
        let columns = Array(repeating: GridItem(.flexible(minimum: 10, maximum: 22), spacing: 4), count: min(14, max(7, marks.count)))
        LazyVGrid(columns: columns, alignment: .leading, spacing: 4) {
            ForEach(Array(marks.enumerated()), id: \.offset) { _, mark in
                cell(mark)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary(marks))
    }

    @ViewBuilder
    private func cell(_ mark: Character) -> some View {
        let shape = RoundedRectangle(cornerRadius: 4)
        ZStack {
            switch mark {
            case "d": shape.fill(Color.teal)
            case "x": shape.fill(Color.orange.opacity(0.35)).overlay(Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(.orange))
            case "u": shape.strokeBorder(Color.orange.opacity(0.6), style: StrokeStyle(lineWidth: 1, dash: [2, 2]))
            case "o": shape.strokeBorder(Color.teal, lineWidth: 2)
            case "_": shape.fill(Color.secondary.opacity(0.08))
            default: Circle().fill(Color.secondary.opacity(0.3)).frame(width: 4, height: 4)
            }
        }
        .aspectRatio(1, contentMode: .fit)
    }

    private func summary(_ marks: [Character]) -> String {
        func count(_ mark: Character) -> Int { marks.filter { $0 == mark }.count }
        return "Round \(round.n): \(count("d")) done, \(count("x")) missed, \(count("u")) left empty, \(count("_")) to come."
    }
}

/// The day as a strip from the day start (03:00) round to the next: each success a
/// dot at its time, the time windows the Mac found shaded. A window across midnight
/// is drawn where it falls, in two pieces if it crosses the strip's edge.
struct TimeStrip: View {
    var times: TimeShares
    /// The successes' times, when the attempts have been read.
    var successes: [ClockTime]

    private let start = ClockTime.defaultDayStart.minutes

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geometry in
                let width = geometry.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.secondary.opacity(0.1))
                    ForEach(Array(times.windows.enumerated()), id: \.offset) { _, window in
                        ForEach(pieces(window), id: \.0) { from, until in
                            RoundedRectangle(cornerRadius: 3)
                                .fill(Color.teal.opacity(0.25))
                                .frame(width: max(2, CGFloat(until - from) / 1440 * width))
                                .offset(x: CGFloat(from) / 1440 * width)
                        }
                    }
                    ForEach(Array(successes.enumerated()), id: \.offset) { _, time in
                        Circle().fill(Color.teal)
                            .frame(width: 7, height: 7)
                            .offset(x: CGFloat(position(time)) / 1440 * width - 3.5)
                    }
                }
            }
            .frame(height: 16)
            HStack {
                ForEach(["03:00", "09:00", "15:00", "21:00", "03:00"].indices, id: \.self) { index in
                    if index > 0 { Spacer() }
                    Text(ClockTime(["03:00", "09:00", "15:00", "21:00", "03:00"][index])!.formatted())
                }
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(times.windows.isEmpty ? "No times yet." : times.windows.map { "\($0.count) between \($0.from.formatted()) and \($0.until.formatted())" }.joined(separator: "; "))
    }

    /// Minutes from the strip's start.
    private func position(_ time: ClockTime) -> Int {
        (time.minutes - start + 1440) % 1440
    }

    /// A window as one or two stretches of the strip.
    private func pieces(_ window: TimeShares.Window) -> [(Int, Int)] {
        let from = position(window.from)
        let until = position(window.until)
        return from <= until ? [(from, until)] : [(from, 1440), (0, until)]
    }
}
