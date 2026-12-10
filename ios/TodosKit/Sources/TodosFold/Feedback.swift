// The feedback loop: short questions asked at the moments they are about, the
// answers kept beside what actually happened, and proposals to change a setting
// worked out from both. Ported from cli/internal/fold/feedback.go (the Go port of
// src/feedback.js). Which questions are open and what is proposed are never
// stored: they are worked out each time, so every client asks the same thing.

import Foundation

// How the loop itself behaves: fixed, not settings.
let loopSnoozeAfter = 2
let loopSnoozeDays = 7
let loopCooldownDays = 14
let loopLastAnswers = 4
let loopAnswersNeeded = 3
let loopCasesNeeded = 3
let loopBothNeeded = 2
let loopNarrow = 0.1
let loopCollapse = 0.5
let loopLow = 0.4, loopHigh = 0.75
let loopPromoteDays = 7
let loopMergeDays = 14
let loopEndDays = 14
let loopStillDays = 14
let loopNoticeDays = 7

func dayOf(_ iso: Any?) -> String { cut(jsString(iso), 10) }

struct choice {
    var id = "", label = ""
    var vote = 0.0
}

struct questionSpec {
    var param = "", what = ""
    var choices: [choice] = []
}

let questions: [String: questionSpec] = [
    "empty": questionSpec(param: "count.unlogged", what: "A day asked for was left empty", choices: [
        choice(id: "done", label: "Did it, forgot to log", vote: 1), choice(id: "missed", label: "Didn’t do it", vote: -1), choice(id: "unsure", label: "Can’t remember", vote: 0)]),
    "merge": questionSpec(param: "match.similarity", what: "A new wording was counted as a wish already on the list", choices: [
        choice(id: "yes", label: "Yes", vote: 0), choice(id: "split", label: "No, split them", vote: 1)]),
    "promote": questionSpec(param: "promote.days", what: "A wish became a pre-habit, or was queued to", choices: [
        choice(id: "soon", label: "Too soon", vote: 1), choice(id: "right", label: "About right", vote: 0), choice(id: "late", label: "Should have been sooner", vote: -1)]),
    "feel": questionSpec(param: "round.length", what: "Graduating is offered", choices: [
        choice(id: "yes", label: "Yes", vote: 0), choice(id: "notyet", label: "Not yet", vote: 1)]),
    "missed": questionSpec(param: "bar.minRate", what: "A round ended below its bar", choices: [
        choice(id: "high", label: "The bar was too high", vote: -1), choice(id: "plan", label: "The plan was wrong", vote: 0), choice(id: "neither", label: "Neither", vote: 0)]),
    "length": questionSpec(param: "round.length", what: "A round ended", choices: [
        choice(id: "short", label: "Too short", vote: 1), choice(id: "right", label: "About right", vote: 0), choice(id: "long", label: "Too long", vote: -1)]),
    "half": questionSpec(param: "round.perWeek", what: "A round is halfway through", choices: [
        choice(id: "much", label: "Too much", vote: -1), choice(id: "right", label: "About right", vote: 0), choice(id: "easy", label: "Too easy", vote: 1)]),
    "still": questionSpec(param: "round.length", what: "30 days after graduating, when the habit’s numbers are unclear", choices: [
        choice(id: "yes", label: "Yes", vote: 0), choice(id: "sometimes", label: "Now and then", vote: 0), choice(id: "no", label: "No", vote: 1)]),
]

/// Asks are the kinds of question, in the order they are asked.
public let Asks = ["empty", "merge", "promote", "feel", "missed", "length", "half", "still"]

func askIndex(_ ask: String) -> Int {
    for (i, a) in Asks.enumerated() where a == ask {
        return i
    }
    return -1
}

/// inRound is what a setting was for a round: what it started with. nil when
/// the round doesn't say.
func inRound(_ param: String, _ round: Obj?) -> (Any?, Bool) {
    let plan = round.Obj("plan")
    switch param {
    case "round.length":
        return (plan.Get("length"), plan.Has("length"))
    case "round.perWeek":
        return (Double(perWeek(plan.Obj("schedule"))), true)
    case "bar.minRate":
        return (plan.Obj("bar").Get("minRate"), plan.Obj("bar").Has("minRate"))
    case "count.unlogged":
        return (unloggedRule(round), true)
    default:
        break
    }
    let t = round.Obj("tuning")
    return (t.Get(param), t.Has(param))
}

struct qOpts {
    var round: Obj? = nil
    var day = ""
    var idParts: [Any?]? = nil // nil: the round's number
    var extra: [Any?] = [] // more fields, in order
}

func question(_ ask: String, _ asp: Obj?, _ text: String, _ o: qOpts, _ settings: Obj?) -> Obj? {
    let q = questions[ask] ?? questionSpec()
    var parts = [ask, jsString(asp.Get("id"))]
    if let idParts = o.idParts {
        for x in idParts {
            if x != nil {
                parts.append(jsString(x))
            } else {
                parts.append("")
            }
        }
    } else if o.round != nil && o.round.Get("n") != nil {
        parts.append(jsString(o.round.Get("n")))
    }
    let values = Obj("setting", settings.Get(q.param))
    var round: Any? = nil
    if o.round != nil {
        let (v, ok) = inRound(q.param, o.round)
        if ok {
            values.Set("round", v)
        }
        round = o.round.Get("n")
    }
    var choices: [Any?] = []
    for c in q.choices {
        choices.append(Obj("id", c.id, "label", c.label))
    }
    let out = Obj("id", Join(parts, ":"), "ask", ask, "text", text, "param", q.param, "aspiration", asp.Get("id"),
                  "title", asp.Get("title"), "round", round, "day", o.day, "choices", choices, "values", values)
    var i = 0
    while i + 1 < o.extra.count {
        out.Set(o.extra[i] as! String, o.extra[i + 1])
        i += 2
    }
    return out
}

/// survival is the habit a graduation made, and how it was kept up 30 and 60
/// days on (its own 30-day rate, as of each).
func survival(_ asp: Obj?, _ graduation: Obj?, _ habitsDb: Obj?, _ today: String) -> Obj? {
    var habit: Obj? = nil
    for h in objs(habitsDb.Arr("habits")) where jsSame(h.Get("id"), asp.Get("habitId")) {
        habit = h
        break
    }
    var graduated = dayOf(graduation.Get("at"))
    if let d = graduation.Get("day") as? String {
        graduated = d
    }
    guard let habit else {
        return Obj("aspiration", asp.Get("id"), "habit", asp.Get("habitId"), "graduated", graduated, "deleted", true, "d30", nil, "d60", nil)
    }
    var events: [Obj] = []
    for e in objs(habitsDb.Arr("events")) where jsSame(e.Get("habit"), habit.Get("id")) {
        events.append(e)
    }
    var zone = "UTC"
    if let z = habitsDb.Obj("zone").Get("name") as? String {
        zone = z
    }
    let rateOn = { (day: String) -> Any? in
        if today >= day {
            return summarize(habit, events, day, zone).rates.Get("d30")
        }
        return nil
    }
    return Obj("aspiration", asp.Get("id"), "habit", habit.Get("id"), "title", asp.Get("title"), "graduated", graduated,
               "d30", rateOn(AddDays(graduated, 30)), "d60", rateOn(AddDays(graduated, 60)))
}

struct loopCtx {
    var today = ""
    var survival: [Obj] = []

    func survivalOf(_ id: Any?) -> Obj? {
        for s in survival where jsSame(s.Get("aspiration"), id) {
            return s
        }
        return nil
    }
}

func contextIn(_ db: Obj?, _ s: scope) -> loopCtx {
    var ctx = loopCtx(today: aspToday(db, s))
    var habits = s.state.Obj("habits")
    if habits == nil {
        habits = Obj("habits", [Any?](), "events", [Any?]())
    }
    for asp in objs(db.Arr("aspirations")) {
        if !truthy(asp.Get("habitId")) {
            continue
        }
        var grad: Obj? = nil
        for e in objs(db.Arr("events")) where jsSame(e.Get("aspiration"), asp.Get("id")) && e.Str("kind") == "graduate" {
            grad = e
        }
        if grad != nil {
            ctx.survival.append(survival(asp, grad, habits, ctx.today)!)
        }
    }
    return ctx
}

func halfOf(_ length: Double) -> Int { GoInt(ceil(length / 2)) }

/// openQuestions is every question the moments so far raise, answered or not.
func openQuestions(_ db: Obj?, _ ctx: loopCtx) -> [Obj] {
    let settings = settingsOf(db)
    let t = ctx.today
    var out: [Obj] = []
    for asp in objs(db.Arr("aspirations")) {
        let events = aspEvents(db, asp)
        let title = "“\(jsString(asp.Get("title")))”"

        // A wish became a pre-habit by itself, or was queued to.
        for e in events {
            let k = e.Str("kind")
            if !((k == "promote" && truthy(e.Get("auto")) && !truthy(e.Get("fromQueue"))) || k == "queue") {
                continue
            }
            var day: String
            if k == "queue" {
                day = e.Str("day")
            } else {
                var round: Obj? = nil
                for r in objs(asp.Arr("rounds")) where jsSame(r.Get("n"), e.Get("round")) {
                    round = r
                    break
                }
                if round != nil && round.Get("start") != nil {
                    day = round.Str("start")
                } else {
                    day = dayOf(e.Get("at"))
                }
            }
            if day > t || AddDays(day, loopPromoteDays) < t {
                continue
            }
            var text = "Right time to start testing \(title)?"
            if k == "queue" && asp.Str("stage") == "wish" && truthy(asp.Get("queued")) {
                text = title + " is next in line to be tested. Right time to start testing it?"
            }
            out.append(question("promote", asp, text, qOpts(day: day, idParts: [e.Get("id")]), settings)!)
        }

        // A new wording was taken as this wish.
        let st = asp.Str("stage")
        if st == "wish" || st == "prehabit" {
            for e in events {
                if e.Str("kind") != "express" || !truthy(e.Get("merged")) || AddDays(e.Str("day"), loopMergeDays) < t {
                    continue
                }
                var `in` = false
                for p in asp.Arr("phrasings") where jsSame(p, e.Get("text")) {
                    `in` = true
                }
                if !`in` {
                    continue
                }
                out.append(question("merge", asp, "Counted “\(jsString(e.Get("text")))” as the same wish as \(title). Right?",
                                    qOpts(day: e.Str("day"), idParts: [e.Get("id")], extra: ["wording", e.Get("text")]), settings)!)
            }
        }

        for round in objs(asp.Arr("rounds")) {
            let a = analyzeRound(round, roundEvents(events, round), t, asp.Str("title"))
            let running = asp.Str("stage") == "prehabit" && !truthy(round.Get("outcome"))
            let plan = round.Obj("plan")
            if running {
                let yesterday = AddDays(t, -1)
                for d in objs(a.days) where d.Str("day") == yesterday {
                    if d.Str("state") == "unlogged" {
                        out.append(question("empty", asp, "Yesterday, \(title): did it, didn’t, or forgot to log?",
                                            qOpts(round: round, day: yesterday, idParts: [round.Get("n"), yesterday]), settings)!)
                    }
                    break
                }
            }
            if running && !a.complete && a.day >= halfOf(plan.Num("length")) {
                out.append(question("half", asp, "How is the plan for \(title): \(planLine(plan))?",
                                    qOpts(round: round, day: AddDays(round.Str("start"), halfOf(plan.Num("length")) - 1)), settings)!)
            }
            if running && a.check.Bool("met") {
                out.append(question("feel", asp, "Does \(title) feel like a habit yet?", qOpts(round: round, day: t), settings)!)
            }
            // A round that ran to its end, until a fortnight after.
            let ranOut = a.complete && !truthy(round.Get("stopped")) && round.Get("outcome") as? String != "dropped" && AddDays(round.Str("end"), loopEndDays) >= t
            if ranOut {
                out.append(question("length", asp, "Was \(jsString(plan.Get("length"))) days the right length for \(title)?",
                                    qOpts(round: round, day: AddDays(round.Str("end"), 1)), settings)!)
                if let rate = a.rate as? Double, !a.check.Bool("met") {
                    out.append(question("missed", asp, "\(title) ended at \(pct(rate)), under its \(pct(plan.Obj("bar").Num("minRate"))). Was the bar too high, or the plan wrong?",
                                        qOpts(round: round, day: AddDays(round.Str("end"), 1), extra: ["rate", rate]), settings)!)
                }
            }
        }

        // Thirty days after graduating, when the habit's own numbers don't say.
        if asp.Str("stage") == "habit" {
            if let s = ctx.survivalOf(asp.Get("id")), !truthy(s.Get("deleted")) {
                if let d30 = s.Get("d30") as? Double, d30 >= loopLow && d30 < loopHigh && AddDays(s.Str("graduated"), 30 + loopStillDays) >= t {
                    out.append(question("still", asp, "Still doing \(title)?",
                                        qOpts(day: AddDays(s.Str("graduated"), 30), idParts: [s.Get("habit")], extra: ["rate", d30]), settings)!)
                }
            }
        }
    }
    SliceStable(&out) { x, y in
        let d = askIndex(x.Str("ask")) - askIndex(y.Str("ask"))
        if d != 0 {
            return d < 0
        }
        let c = localeCompare(x.Str("day"), y.Str("day"))
        if c != 0 {
            return c < 0
        }
        return x.Num("aspiration") < y.Num("aspiration")
    }
    return out
}

/// stoppedAsks is the kinds of question the owner said to stop asking, latest
/// word wins, in the order they were stopped.
func stoppedAsks(_ feedback: [Obj]) -> [String] {
    var stopped: [String] = []
    for f in feedback {
        let ask = jsString(f.Get("ask"))
        switch f.Str("kind") {
        case "stop":
            if !containsStr(stopped, ask) {
                stopped.append(ask)
            }
        case "resume":
            if let i = stopped.firstIndex(of: ask) {
                stopped.remove(at: i)
            }
        default:
            break
        }
    }
    return stopped
}

/// snoozed: dismissed today, or dismissed twice and not yet a week since.
func snoozed(_ q: Obj?, _ feedback: [Obj], _ today: String) -> Bool {
    var last = ""
    var n = 0
    for f in feedback where f.Str("kind") == "dismiss" && jsSame(f.Get("question"), q.Get("id")) {
        n += 1
        last = f.Str("day")
    }
    if n == 0 {
        return false
    }
    if last == today {
        return true
    }
    return n >= loopSnoozeAfter && today < AddDays(last, loopSnoozeDays)
}

func feedbackOf(_ db: Obj?) -> [Obj] { objs(db.Arr("feedback")) }

/// schedule is the questions to show now: at most questions.perDay a day, none
/// while paused, none of a kind stopped, none resting.
func schedule(_ db: Obj?, _ ctx: loopCtx) -> Obj? {
    let settings = settingsOf(db)
    let feedback = feedbackOf(db)
    var answered: [String: Bool] = [:]
    for f in feedback where f.Str("kind") == "answer" {
        answered[jsString(f.Get("question"))] = true
    }
    let stopped = stoppedAsks(feedback)
    var open: [Obj] = []
    for q in openQuestions(db, ctx) {
        if !(answered[q.Str("id")] ?? false) && !containsStr(stopped, q.Str("ask")) && !snoozed(q, feedback, ctx.today) {
            open.append(q)
        }
    }
    var shown = 0
    for f in feedback {
        let k = f.Str("kind")
        if (k == "answer" || k == "dismiss") && f.Get("day") as? String == ctx.today {
            shown += 1
        }
    }
    let paused = settings.Get("questions.paused")
    var room = 0.0
    if !truthy(paused) {
        room = max(0, settings.Num("questions.perDay") - Double(shown))
    }
    var due: [Any?] = []
    for (i, q) in open.enumerated() {
        if Double(i) >= room {
            break
        }
        due.append(q)
    }
    return Obj("due", due, "waiting", Double(open.count - due.count), "shownToday", Double(shown),
               "perDay", settings.Get("questions.perDay"), "paused", paused, "stopped", strList(stopped))
}

func firstDue(_ sched: Obj?) -> Any? {
    let due = sched.Arr("due")
    if !due.isEmpty {
        return due[0]
    }
    return nil
}

// MARK: proposals

func lastChange(_ db: Obj?, _ key: String) -> String {
    var last = ""
    for h in objs(db.Obj("tuning").Arr("history")) where h.Str("key") == key {
        last = h.Get("at") as? String ?? ""
    }
    return last
}

struct evidenceCase {
    var signal: String
    var vote: Double
    var at: String
}

/// behaviour is what actually happened, as cases for or against a step in a setting.
func behaviour(_ db: Obj?, _ ctx: loopCtx, _ key: String) -> [evidenceCase] {
    var cases: [evidenceCase] = []
    for asp in objs(db.Arr("aspirations")) {
        let events = aspEvents(db, asp)
        switch key {
        case "promote.days":
            for e in events {
                if e.Str("kind") != "promote" {
                    continue
                }
                var round: Obj? = nil
                for r in objs(asp.Arr("rounds")) where jsSame(r.Get("n"), e.Get("round")) {
                    round = r
                    break
                }
                let at = e.Str("at")
                if truthy(e.Get("auto")) && round != nil {
                    let closedOn = round.Get("closedOn") as? String
                    let closed = closedOn ?? "", isStr = closedOn != nil
                    // Promotion too eager: dropped within its first week.
                    if round.Get("outcome") as? String == "dropped" && isStr && closed <= AddDays(round.Str("start"), 6) {
                        cases.append(evidenceCase(signal: "earlyDrop", vote: 1, at: at))
                    } else if truthy(round.Get("outcome")) || AddDays(round.Str("start"), 6) < ctx.today {
                        cases.append(evidenceCase(signal: "earlyDrop", vote: 0, at: at))
                    }
                }
                // Too slow: made a pre-habit by hand, having been said more often than the threshold.
                let said = e.Obj("said")
                if !truthy(e.Get("auto")) && e.Get("from") as? String == "wish" && said != nil &&
                    said.Num("days") < said.Num("needed") && said.Num("times") > said.Num("needed") {
                    cases.append(evidenceCase(signal: "slowHand", vote: -1, at: at))
                }
            }
        case "match.similarity":
            for e in events where e.Str("kind") == "express" && truthy(e.Get("corrected")) {
                cases.append(evidenceCase(signal: "corrected", vote: -1, at: e.Str("at")))
            }
        case "bar.minRate":
            for round in objs(asp.Arr("rounds")) {
                if truthy(round.Get("stopped")) || round.Get("outcome") as? String == "dropped" {
                    continue
                }
                let a = analyzeRound(round, roundEvents(events, round), ctx.today, asp.Str("title"))
                guard a.complete, let rate = a.rate as? Double else {
                    continue
                }
                let bar = round.Obj("plan").Obj("bar")
                var least = 0.0
                if let v = bar.Get("minAttempts") as? Double {
                    least = v
                }
                let min = bar.Num("minRate")
                if !a.check.Bool("met") && rate >= min - loopNarrow && rate < min && Double(a.asked) >= least {
                    cases.append(evidenceCase(signal: "narrow", vote: -1, at: AddDays(round.Str("end"), 1) + "T12:00:00.000Z"))
                }
            }
        case "round.length":
            if let s = ctx.survivalOf(asp.Get("id")), !truthy(s.Get("deleted")) {
                if let d30 = s.Get("d30") as? Double {
                    let d60 = s.Get("d60") as? Double
                    var vote = 0.0
                    if d30 < loopCollapse || (d60 != nil && d60! < loopCollapse) {
                        vote = 1
                    }
                    cases.append(evidenceCase(signal: "collapse", vote: vote, at: s.Str("graduated") + "T12:00:00.000Z"))
                }
            }
        default:
            break
        }
    }
    return cases
}

func labelOf(_ key: String) -> String {
    guard let p = try? paramOf(key) else {
        return key
    }
    return p.obj.Str("label")
}

/// changeLine is a proposed change in a sentence.
func changeLine(_ key: String, _ from: Any?, _ to: Any?) -> String {
    let f = from as? Double ?? 0
    let t = to as? Double ?? 0
    switch key {
    case "promote.days":
        return "Start testing a wish once it has been said on \(jsString(to)) days instead of \(jsString(from))"
    case "round.length":
        return "Make rounds \(jsString(to)) days instead of \(jsString(from))"
    case "round.perWeek":
        return "Ask for \(formatValue(key, to)) instead of \(formatValue(key, from))"
    case "bar.minRate":
        return "Set the graduation bar at \(pct(t)) instead of \(pct(f))"
    case "match.similarity":
        var how = "more loosely"
        if t > f {
            how = "more strictly"
        }
        return "Match wishes \(how): \(pct(t)) of words alike instead of \(pct(f))"
    case "count.unlogged":
        if to as? String == "skipped" {
            return "Leave days with nothing logged out of the rate, instead of counting them as missed"
        }
        return "Count days with nothing logged as missed, instead of leaving them out"
    default:
        break
    }
    return "\(labelOf(key)): \(formatValue(key, to)) instead of \(formatValue(key, from))"
}

func signalLine(_ signal: String, _ hits: Int, _ all: Int) -> String {
    let one = hits == 1
    let pick = { (a: String, b: String) -> String in
        if one {
            return a
        }
        return b
    }
    switch signal {
    case "earlyDrop":
        return "\(hits) of your last \(all) pre-habits \(pick("was", "were")) dropped in their first week"
    case "slowHand":
        return "you made \(hits) \(pick("wish", "wishes")) a pre-habit by hand after saying \(pick("it", "them")) more often than the threshold"
    case "corrected":
        return "you put \(hits) \(pick("wording", "wordings")) with a wish the matching kept apart"
    case "narrow":
        return "\(hits) \(pick("round", "rounds")) missed the bar by less than \(formatNumber(jsRound(loopNarrow * 100))) points"
    case "collapse":
        return "\(hits) of your \(all) graduated habits fell below \(pct(loopCollapse)) within \(pick("30 or 60 days", "60 days"))"
    default:
        return "\(hits) cases"
    }
}

func answersLine(_ forAnswers: [Obj], _ all: Int) -> String {
    let labels = wordSet()
    for a in forAnswers {
        labels.add(jsString(a.Get("label")))
    }
    if labels.list.count == 1 {
        return "you said “\(labels.list[0])” \(forAnswers.count) of the last \(all) times"
    }
    let quoted = labels.list.map { "“" + $0 + "”" }
    return "\(forAnswers.count) of your last \(all) answers said so (\(Join(quoted, ", ")))"
}

/// proposals is the changes the evidence asks for: at most one per setting,
/// one step, within its bounds, each with its evidence in a sentence.
func proposals(_ db: Obj?, _ ctx: loopCtx) -> [Obj] {
    let settings = settingsOf(db)
    let feedback = feedbackOf(db)
    var out: [Obj] = []
    for p in Params {
        if p.tune == "hand" {
            continue
        }
        let since = lastChange(db, p.key)
        let after = { (at: Any?) -> Bool in
            let s = at as? String
            return since == "" || (s != nil && s! > since)
        }
        var answers: [Obj] = []
        for f in feedback where f.Str("kind") == "answer" && f.Get("param") as? String == p.key && after(f.Get("at")) {
            answers.append(f)
        }
        if answers.count > loopLastAnswers {
            answers = Array(answers[(answers.count - loopLastAnswers)...])
        }
        for (i, f) in answers.enumerated() {
            let x = CloneObj(f)
            var label = f.Get("choice")
            if let q = questions[f.Str("ask")] {
                for c in q.choices where f.Get("choice") as? String == c.id {
                    label = c.label
                    break
                }
            }
            x.Set("label", label)
            answers[i] = x
        }
        var cases: [evidenceCase] = []
        for c in behaviour(db, ctx, p.key) where after(c.at) {
            cases.append(c)
        }
        for dir in [1.0, -1.0] {
            let to = stepFrom(p.key, settings.Get(p.key), Int(dir))
            if to == nil {
                continue
            }
            var aFor: [Obj] = []
            var aAgainst = 0, bForN = 0, bAgainst = 0
            for a in answers {
                let v = a.Get("vote") as? Double
                if v != nil && v! == dir {
                    aFor.append(a)
                }
                if v != nil && v! == -dir {
                    aAgainst += 1
                }
            }
            let signals = wordSet()
            for c in cases {
                if c.vote == dir {
                    bForN += 1
                    signals.add(c.signal)
                }
                if c.vote == -dir {
                    bAgainst += 1
                }
            }
            let strong = aFor.count >= loopAnswersNeeded || bForN >= loopCasesNeeded || (aFor.count >= loopBothNeeded && bForN >= loopBothNeeded)
            if !strong || aAgainst >= max(1, aFor.count) || bAgainst >= max(1, bForN) {
                continue
            }
            var id = p.key + ":up"
            if dir < 0 {
                id = p.key + ":down"
            }
            var declined = false
            for f in feedback where f.Str("kind") == "decline" && f.Get("proposal") as? String == id && f.Str("day") > AddDays(ctx.today, -loopCooldownDays) && after(f.Get("at")) {
                declined = true
            }
            if declined {
                continue
            }
            var parts: [String] = []
            if !aFor.isEmpty {
                parts.append(answersLine(aFor, answers.count))
            }
            for signal in signals.list {
                var hits = 0, all = 0
                for c in cases where c.signal == signal {
                    all += 1
                    if c.vote == dir {
                        hits += 1
                    }
                }
                parts.append(signalLine(signal, hits, all))
            }
            let from = settings.Get(p.key)
            var ids: [Any?] = []
            for a in aFor {
                ids.append(a.Get("id"))
            }
            let line = changeLine(p.key, from, to)
            out.append(Obj("id", id, "key", p.key, "label", labelOf(p.key), "from", from, "to", to, "direction", dir,
                           "shownFrom", formatValue(p.key, from), "shownTo", formatValue(p.key, to),
                           "change", line, "evidence", line + ": " + Join(parts, ", and ") + ".",
                           "apply", "Apply", "keep", "Keep " + formatValue(p.key, from),
                           "answers", ids, "cases", Double(bForN)))
        }
    }
    return out
}

// MARK: answering

func record(_ db: Obj?, _ kind: String, _ fields: [Any?], _ by: String, _ via: String, _ key: String, _ s: scope) -> Obj? {
    if db.Get("feedback") == nil {
        db.Set("feedback", [Any?]())
    }
    let e = Obj("id", takeNext(db, "nextEventId"), "kind", kind)
    var i = 0
    while i + 1 < fields.count {
        e.Set(fields[i] as! String, fields[i + 1])
        i += 2
    }
    e.Set("day", aspToday(db, s))
    e.Set("at", ISO(s.now))
    e.Set("by", by)
    if via != "" {
        e.Set("via", via)
    }
    if key != "" {
        e.Set("key", key)
    }
    push(db, "feedback", e)
    return e
}

func findOpen(_ db: Obj?, _ ctx: loopCtx, _ id: Any?) throws -> Obj? {
    for q in openQuestions(db, ctx) where jsSame(q.Get("id"), id) {
        return q
    }
    throw coded("not_open", "No open question \"\(jsText(id))\". It may have been answered, or its moment has passed.")
}

/// automatic is the proposals "Apply small changes automatically" would apply
/// now, as they are recorded with the change that applies them.
func automatic(_ db: Obj?, _ ctx: loopCtx) -> [Any?] {
    var out: [Any?] = []
    if !truthy(settingsOf(db).Get("tuning.auto")) {
        return out
    }
    for p in proposals(db, ctx) {
        out.append(Obj("key", p.Get("key"), "to", p.Get("to"), "reason", p.Get("evidence"),
                       "evidence", Obj("proposal", p.Get("id"), "answers", p.Get("answers"), "cases", p.Get("cases"))))
    }
    return out
}

func applyEach(_ db: Obj?, _ list: Any?, _ by: String, _ via: String, _ s: scope) throws -> [Any?] {
    guard let items = list as? [Any?] else {
        throw TodoError(Msg: "Cannot read properties of undefined (reading 'map')")
    }
    var changes: [Any?] = []
    for x in items {
        let a = x as? Obj
        let change = try changeParam(db, a.Get("key"), a.Get("to"), changeOpts(reason: a.Get("reason"), source: "feedback", by: by, via: via, evidence: a.Get("evidence"), auto: true), s)
        if let change {
            changes.append(change)
        }
    }
    return changes
}

/// CheckAsk refuses a kind of question there isn't.
public func CheckAsk(_ ask: String) throws {
    if questions[ask] == nil {
        throw coded("bad_question", "No question \"\(ask)\". Questions: \(Join(Asks, ", ")).")
    }
}

func initFeedback() {
    defineKind("feedback.answer", Kind(Domains: ["aspirations"], Apply: applyAnswer))
    defineKind("feedback.notnow", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let s = scopeOf(c)
        let db = aspDB(state)
        if c.Live {
            let q = try findOpen(db, contextIn(db, s), p.Get("question"))
            p.Set("q", q)
        }
        guard let q = p.Obj("q") else {
            throw TodoError(Msg: "Cannot read properties of undefined (reading 'id')")
        }
        let e = record(db, "dismiss", ["question", q.Get("id"), "ask", q.Get("ask"), "aspiration", q.Get("aspiration")], c.By, c.Via, c.Key, s)
        return Obj("dismissed", e, "next", firstDue(schedule(db, contextIn(db, s))))
    }))
    defineKind("feedback.ask", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let s = scopeOf(c)
        let db = aspDB(state)
        let stopped = containsStr(stoppedAsks(feedbackOf(db)), jsString(p.Get("ask")))
        guard let asking = p.Get("asking") as? Bool, stopped == asking else {
            return Unchanged(value: Obj("stopped", strList(stoppedAsks(feedbackOf(db)))))
        }
        var kind = "stop"
        if asking {
            kind = "resume"
        }
        _ = record(db, kind, ["ask", p.Get("ask")], c.By, c.Via, "", s)
        return Obj("stopped", strList(stoppedAsks(feedbackOf(db))))
    }))
    defineKind("feedback.accept", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let s = scopeOf(c)
        let db = aspDB(state)
        if c.Live {
            var found: Obj? = nil
            for x in proposals(db, contextIn(db, s)) where jsSame(x.Get("id"), p.Get("proposal")) {
                found = x
                break
            }
            guard let found else {
                throw NotFoundError(Msg: "No proposal \"\(jsText(p.Get("proposal")))\" now. The evidence may have changed.")
            }
            p.Set("p", Obj("id", found.Get("id"), "key", found.Get("key"), "from", found.Get("from"), "to", found.Get("to"),
                           "evidence", found.Get("evidence"), "answers", found.Get("answers"), "cases", found.Get("cases")))
        }
        guard let found = p.Obj("p") else {
            throw TodoError(Msg: "Cannot read properties of undefined (reading 'key')")
        }
        let change = try changeParam(db, found.Get("key"), found.Get("to"), changeOpts(
            reason: found.Get("evidence"), source: undefinedOr(p, "source"), by: c.By, via: c.Via,
            evidence: Obj("proposal", found.Get("id"), "answers", found.Get("answers"), "cases", found.Get("cases"))
        ), s)
        guard let change else {
            throw TodoError(Msg: "Cannot read properties of null (reading 'id')")
        }
        _ = record(db, "accept", ["proposal", found.Get("id"), "key", found.Get("key"), "from", found.Get("from"), "to", found.Get("to"), "change", change.Get("id")], c.By, c.Via, "", s)
        return Obj("change", change, "settings", settingsOf(db))
    }))
    defineKind("feedback.decline", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let s = scopeOf(c)
        let db = aspDB(state)
        if c.Live {
            var found: Obj? = nil
            for x in proposals(db, contextIn(db, s)) where jsSame(x.Get("id"), p.Get("proposal")) {
                found = x
                break
            }
            guard let found else {
                throw NotFoundError(Msg: "No proposal \"\(jsText(p.Get("proposal")))\" now.")
            }
            p.Set("p", Obj("id", found.Get("id"), "key", found.Get("key"), "from", found.Get("from"), "to", found.Get("to")))
        }
        guard let pp = p.Obj("p") else {
            throw TodoError(Msg: "Cannot read properties of undefined (reading 'id')")
        }
        let e = record(db, "decline", ["proposal", pp.Get("id"), "key", pp.Get("key"), "from", pp.Get("from"), "to", pp.Get("to")], c.By, c.Via, "", s)
        return Obj("declined", e)
    }))
    defineKind("feedback.apply", Kind(Domains: ["aspirations"], Apply: { state, p, c in
        let s = scopeOf(c)
        let db = aspDB(state)
        if c.Live {
            p.Set("auto", automatic(db, contextIn(db, s)))
        }
        let changes = try applyEach(db, p.Get("auto"), c.By, c.Via, s)
        if changes.isEmpty {
            return Unchanged(value: Obj("changes", changes))
        }
        return Obj("changes", changes)
    }))
}

func applyAnswer(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let s = scopeOf(c)
    let db = aspDB(state)
    if c.Key != "" {
        for f in feedbackOf(db) where f.Str("key") == c.Key {
            return Unchanged(value: Obj("answer", f, "effect", nil, "applied", [Any?](), "next", nil))
        }
    }
    if c.Live {
        let q = try findOpen(db, contextIn(db, s), p.Get("question"))
        p.Set("q", q)
    }
    guard let q = p.Obj("q") else {
        throw TodoError(Msg: "Cannot read properties of undefined (reading 'id')")
    }
    for f in feedbackOf(db) where f.Str("kind") == "answer" && jsSame(f.Get("question"), q.Get("id")) {
        throw coded("answered", "That question has been answered already.")
    }
    guard let spec = questions[q.Str("ask")] else {
        throw TodoError(Msg: "Cannot read properties of undefined (reading 'choices')")
    }
    var picked: choice? = nil
    for x in spec.choices where p.Get("choice") as? String == x.id {
        picked = x
        break
    }
    guard let picked else {
        let ids = spec.choices.map { $0.id }
        throw coded("bad_choice", "Answer one of: \(Join(ids, ", ")).")
    }
    var asp: Obj? = nil
    for a in objs(db.Arr("aspirations")) where jsSame(a.Get("id"), q.Get("aspiration")) {
        asp = a
        break
    }
    let missing = { () -> Error in
        NotFoundError(Msg: "No aspiration with id #\(jsText(q.Get("aspiration")))")
    }
    var effect: Any? = nil
    if q.Str("ask") == "merge" && picked.id == "split" {
        if asp == nil {
            throw missing()
        }
        let wish = try splitPhrasing(db, asp, q.Get("wording"), c.By, c.Via, s)
        effect = Obj("split", aspView(db, wish, false, s))
    }
    if q.Str("ask") == "empty" && (picked.id == "done" || picked.id == "missed") {
        if asp == nil {
            throw missing()
        }
        // Logged as if asked now, folding too: the answer is what was decided.
        let logged = try logInto(db, asp, Obj("input", Obj("outcome", picked.id, "date", q.Get("day"))), c.By, c.Via, "", true, s)
        // Go asserts logged.(*Obj), which panics when it isn't one; here it reads as no attempt.
        effect = Obj("attempt", (logged as? Obj).Get("attempt"))
    }
    let event = record(db, "answer", ["question", q.Get("id"), "ask", q.Get("ask"), "choice", picked.id, "param", q.Get("param"),
                                      "vote", picked.vote, "values", q.Get("values"), "aspiration", q.Get("aspiration"), "round", q.Get("round")], c.By, c.Via, c.Key, s)
    if c.Live {
        p.Set("auto", automatic(db, contextIn(db, s)))
    }
    let applied = try applyEach(db, p.Get("auto"), c.By, c.Via, s)
    return Obj("answer", event, "effect", effect, "applied", applied, "next", firstDue(schedule(db, contextIn(db, s))))
}

// MARK: what clients show

public extension Reader {
    /// TuningView is everything a Tuning screen shows: each setting with its value,
    /// default, history and any proposal waiting; the questions due and the
    /// switches; recent answers; and changes made automatically lately.
    func TuningView() -> Obj? {
        let s = self.scope()
        let db = aspDB(State)
        let ctx = contextIn(db, s)
        let waiting = proposals(db, ctx)
        let history = objs(db.Obj("tuning").Arr("history"))
        var undone: [String: Bool] = [:]
        for h in history where truthy(h.Get("undoes")) {
            undone[jsString(h.Get("undoes"))] = true
        }
        let feedback = feedbackOf(db)
        var settings: [Any?] = []
        for x in settingsView(db) {
            let v = x as! Obj
            var proposal: Any? = nil
            // Go compares the two keys with ==; both are always strings.
            for p in waiting where jsSame(p.Get("key"), v.Get("key")) {
                proposal = p
                break
            }
            v.Set("proposal", proposal)
            settings.append(v)
        }
        let sched = schedule(db, ctx)
        let stopped = stoppedAsks(feedback)
        var kinds: [Any?] = []
        for ask in Asks {
            let q = questions[ask]!
            kinds.append(Obj("ask", ask, "what", q.what, "param", q.param, "stopped", containsStr(stopped, ask)))
        }
        sched.Set("kinds", kinds)
        var recent = feedback
        if recent.count > 50 {
            recent = Array(recent[(recent.count - 50)...])
        }
        var notices: [Any?] = []
        for h in history where truthy(h.Get("auto")) && !(undone[jsString(h.Get("id"))] ?? false) && dayOf(h.Get("at")) >= AddDays(ctx.today, -loopNoticeDays) {
            notices.append(h)
        }
        var survival: [Any?] = []
        for x in ctx.survival {
            survival.append(x)
        }
        let out = Obj("settings", settings, "proposals", objList(waiting), "questions", sched,
                      "feedback", objList(recent), "notices", notices, "history", objList(history), "survival", survival, "today", ctx.today)
        return CloneObj(out) as Obj
    }

    /// QuestionsDue is the questions to show now.
    func QuestionsDue() -> Obj? {
        let s = self.scope()
        let db = aspDB(State)
        return CloneObj(schedule(db, contextIn(db, s)))
    }
}

func objList(_ list: [Obj]) -> [Any?] {
    list.map { $0 as Any? }
}
