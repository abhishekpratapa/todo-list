package fold

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// The feedback loop: short questions asked at the moments they are about, the
// answers kept beside what actually happened, and proposals to change a setting
// worked out from both. The Go port of src/feedback.js. Which questions are open
// and what is proposed are never stored: they are worked out each time, so
// every client asks the same thing.

// How the loop itself behaves: fixed, not settings.
const (
	loopSnoozeAfter   = 2
	loopSnoozeDays    = 7
	loopCooldownDays  = 14
	loopLastAnswers   = 4
	loopAnswersNeeded = 3
	loopCasesNeeded   = 3
	loopBothNeeded    = 2
	loopNarrow        = 0.1
	loopCollapse      = 0.5
	loopLow, loopHigh = 0.4, 0.75
	loopPromoteDays   = 7
	loopMergeDays     = 14
	loopEndDays       = 14
	loopStillDays     = 14
	loopNoticeDays    = 7
)

func dayOf(iso any) string { return cut(jsString(iso), 10) }

type choice struct {
	id, label string
	vote      float64
}

type questionSpec struct {
	param, what string
	choices     []choice
}

var questions = map[string]questionSpec{
	"empty": {"count.unlogged", "A day asked for was left empty", []choice{
		{"done", "Did it, forgot to log", 1}, {"missed", "Didn’t do it", -1}, {"unsure", "Can’t remember", 0}}},
	"merge": {"match.similarity", "A new wording was counted as a wish already on the list", []choice{
		{"yes", "Yes", 0}, {"split", "No, split them", 1}}},
	"promote": {"promote.days", "A wish became a pre-habit, or was queued to", []choice{
		{"soon", "Too soon", 1}, {"right", "About right", 0}, {"late", "Should have been sooner", -1}}},
	"feel": {"round.length", "Graduating is offered", []choice{
		{"yes", "Yes", 0}, {"notyet", "Not yet", 1}}},
	"missed": {"bar.minRate", "A round ended below its bar", []choice{
		{"high", "The bar was too high", -1}, {"plan", "The plan was wrong", 0}, {"neither", "Neither", 0}}},
	"length": {"round.length", "A round ended", []choice{
		{"short", "Too short", 1}, {"right", "About right", 0}, {"long", "Too long", -1}}},
	"half": {"round.perWeek", "A round is halfway through", []choice{
		{"much", "Too much", -1}, {"right", "About right", 0}, {"easy", "Too easy", 1}}},
	"still": {"round.length", "30 days after graduating, when the habit’s numbers are unclear", []choice{
		{"yes", "Yes", 0}, {"sometimes", "Now and then", 0}, {"no", "No", 1}}},
}

// Asks are the kinds of question, in the order they are asked.
var Asks = []string{"empty", "merge", "promote", "feel", "missed", "length", "half", "still"}

func askIndex(ask string) int {
	for i, a := range Asks {
		if a == ask {
			return i
		}
	}
	return -1
}

// inRound is what a setting was for a round: what it started with. nil when
// the round doesn't say.
func inRound(param string, round *Obj) (any, bool) {
	plan := round.Obj("plan")
	switch param {
	case "round.length":
		return plan.Get("length"), plan.Has("length")
	case "round.perWeek":
		return float64(perWeek(plan.Obj("schedule"))), true
	case "bar.minRate":
		return plan.Obj("bar").Get("minRate"), plan.Obj("bar").Has("minRate")
	case "count.unlogged":
		return unloggedRule(round), true
	}
	t := round.Obj("tuning")
	return t.Get(param), t.Has(param)
}

type qOpts struct {
	round   *Obj
	day     string
	idParts []any // nil: the round's number
	extra   []any // more fields, in order
}

func question(ask string, asp *Obj, text string, o qOpts, settings *Obj) *Obj {
	q := questions[ask]
	parts := []string{ask, jsString(asp.Get("id"))}
	if o.idParts != nil {
		for _, x := range o.idParts {
			if x != nil {
				parts = append(parts, jsString(x))
			} else {
				parts = append(parts, "")
			}
		}
	} else if o.round != nil && o.round.Get("n") != nil {
		parts = append(parts, jsString(o.round.Get("n")))
	}
	values := NewObj("setting", settings.Get(q.param))
	var round any
	if o.round != nil {
		if v, ok := inRound(q.param, o.round); ok {
			values.Set("round", v)
		}
		round = o.round.Get("n")
	}
	choices := []any{}
	for _, c := range q.choices {
		choices = append(choices, NewObj("id", c.id, "label", c.label))
	}
	out := NewObj("id", strings.Join(parts, ":"), "ask", ask, "text", text, "param", q.param, "aspiration", asp.Get("id"),
		"title", asp.Get("title"), "round", round, "day", o.day, "choices", choices, "values", values)
	for i := 0; i+1 < len(o.extra); i += 2 {
		out.Set(o.extra[i].(string), o.extra[i+1])
	}
	return out
}

// survival is the habit a graduation made, and how it was kept up 30 and 60
// days on (its own 30-day rate, as of each).
func survival(asp, graduation, habitsDb *Obj, today string) *Obj {
	var habit *Obj
	for _, h := range objs(habitsDb.Arr("habits")) {
		if jsSame(h.Get("id"), asp.Get("habitId")) {
			habit = h
			break
		}
	}
	graduated := dayOf(graduation.Get("at"))
	if d, ok := graduation.Get("day").(string); ok {
		graduated = d
	}
	if habit == nil {
		return NewObj("aspiration", asp.Get("id"), "habit", asp.Get("habitId"), "graduated", graduated, "deleted", true, "d30", nil, "d60", nil)
	}
	var events []*Obj
	for _, e := range objs(habitsDb.Arr("events")) {
		if jsSame(e.Get("habit"), habit.Get("id")) {
			events = append(events, e)
		}
	}
	zone := "UTC"
	if z, ok := habitsDb.Obj("zone").Get("name").(string); ok {
		zone = z
	}
	rateOn := func(day string) any {
		if today >= day {
			return summarize(habit, events, day, zone).rates.Get("d30")
		}
		return nil
	}
	return NewObj("aspiration", asp.Get("id"), "habit", habit.Get("id"), "title", asp.Get("title"), "graduated", graduated,
		"d30", rateOn(AddDays(graduated, 30)), "d60", rateOn(AddDays(graduated, 60)))
}

type loopCtx struct {
	today    string
	survival []*Obj
}

func contextIn(db *Obj, s scope) loopCtx {
	ctx := loopCtx{today: aspToday(db, s)}
	habits := s.state.Obj("habits")
	if habits == nil {
		habits = NewObj("habits", []any{}, "events", []any{})
	}
	for _, asp := range objs(db.Arr("aspirations")) {
		if !truthy(asp.Get("habitId")) {
			continue
		}
		var grad *Obj
		for _, e := range objs(db.Arr("events")) {
			if jsSame(e.Get("aspiration"), asp.Get("id")) && e.Str("kind") == "graduate" {
				grad = e
			}
		}
		if grad != nil {
			ctx.survival = append(ctx.survival, survival(asp, grad, habits, ctx.today))
		}
	}
	return ctx
}

func (ctx loopCtx) survivalOf(id any) *Obj {
	for _, s := range ctx.survival {
		if jsSame(s.Get("aspiration"), id) {
			return s
		}
	}
	return nil
}

func halfOf(length float64) int { return int(math.Ceil(length / 2)) }

// openQuestions is every question the moments so far raise, answered or not.
func openQuestions(db *Obj, ctx loopCtx) []*Obj {
	settings := settingsOf(db)
	t := ctx.today
	var out []*Obj
	for _, asp := range objs(db.Arr("aspirations")) {
		events := aspEvents(db, asp)
		title := fmt.Sprintf("“%s”", jsString(asp.Get("title")))

		// A wish became a pre-habit by itself, or was queued to.
		for _, e := range events {
			k := e.Str("kind")
			if !((k == "promote" && truthy(e.Get("auto")) && !truthy(e.Get("fromQueue"))) || k == "queue") {
				continue
			}
			var day string
			if k == "queue" {
				day = e.Str("day")
			} else {
				var round *Obj
				for _, r := range objs(asp.Arr("rounds")) {
					if jsSame(r.Get("n"), e.Get("round")) {
						round = r
						break
					}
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
			text := fmt.Sprintf("Right time to start testing %s?", title)
			if k == "queue" && asp.Str("stage") == "wish" && truthy(asp.Get("queued")) {
				text = title + " is next in line to be tested. Right time to start testing it?"
			}
			out = append(out, question("promote", asp, text, qOpts{day: day, idParts: []any{e.Get("id")}}, settings))
		}

		// A new wording was taken as this wish.
		if st := asp.Str("stage"); st == "wish" || st == "prehabit" {
			for _, e := range events {
				if e.Str("kind") != "express" || !truthy(e.Get("merged")) || AddDays(e.Str("day"), loopMergeDays) < t {
					continue
				}
				in := false
				for _, p := range asp.Arr("phrasings") {
					if jsSame(p, e.Get("text")) {
						in = true
					}
				}
				if !in {
					continue
				}
				out = append(out, question("merge", asp, fmt.Sprintf("Counted “%s” as the same wish as %s. Right?", jsString(e.Get("text")), title),
					qOpts{day: e.Str("day"), idParts: []any{e.Get("id")}, extra: []any{"wording", e.Get("text")}}, settings))
			}
		}

		for _, round := range objs(asp.Arr("rounds")) {
			a := analyzeRound(round, roundEvents(events, round), t, asp.Str("title"))
			running := asp.Str("stage") == "prehabit" && !truthy(round.Get("outcome"))
			plan := round.Obj("plan")
			if running {
				yesterday := AddDays(t, -1)
				for _, d := range objs(a.days) {
					if d.Str("day") == yesterday {
						if d.Str("state") == "unlogged" {
							out = append(out, question("empty", asp, fmt.Sprintf("Yesterday, %s: did it, didn’t, or forgot to log?", title),
								qOpts{round: round, day: yesterday, idParts: []any{round.Get("n"), yesterday}}, settings))
						}
						break
					}
				}
			}
			if running && !a.complete && a.day >= halfOf(plan.Num("length")) {
				out = append(out, question("half", asp, fmt.Sprintf("How is the plan for %s: %s?", title, planLine(plan)),
					qOpts{round: round, day: AddDays(round.Str("start"), halfOf(plan.Num("length"))-1)}, settings))
			}
			if running && a.check.Bool("met") {
				out = append(out, question("feel", asp, fmt.Sprintf("Does %s feel like a habit yet?", title), qOpts{round: round, day: t}, settings))
			}
			// A round that ran to its end, until a fortnight after.
			ranOut := a.complete && !truthy(round.Get("stopped")) && round.Get("outcome") != "dropped" && AddDays(round.Str("end"), loopEndDays) >= t
			if ranOut {
				out = append(out, question("length", asp, fmt.Sprintf("Was %s days the right length for %s?", jsString(plan.Get("length")), title),
					qOpts{round: round, day: AddDays(round.Str("end"), 1)}, settings))
				if rate, ok := a.rate.(float64); ok && !a.check.Bool("met") {
					out = append(out, question("missed", asp, fmt.Sprintf("%s ended at %s, under its %s. Was the bar too high, or the plan wrong?", title, pct(rate), pct(plan.Obj("bar").Num("minRate"))),
						qOpts{round: round, day: AddDays(round.Str("end"), 1), extra: []any{"rate", rate}}, settings))
				}
			}
		}

		// Thirty days after graduating, when the habit's own numbers don't say.
		if asp.Str("stage") == "habit" {
			if s := ctx.survivalOf(asp.Get("id")); s != nil && !truthy(s.Get("deleted")) {
				if d30, ok := s.Get("d30").(float64); ok && d30 >= loopLow && d30 < loopHigh && AddDays(s.Str("graduated"), 30+loopStillDays) >= t {
					out = append(out, question("still", asp, fmt.Sprintf("Still doing %s?", title),
						qOpts{day: AddDays(s.Str("graduated"), 30), idParts: []any{s.Get("habit")}, extra: []any{"rate", d30}}, settings))
				}
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		x, y := out[i], out[j]
		if d := askIndex(x.Str("ask")) - askIndex(y.Str("ask")); d != 0 {
			return d < 0
		}
		if c := localeCompare(x.Str("day"), y.Str("day")); c != 0 {
			return c < 0
		}
		return x.Num("aspiration") < y.Num("aspiration")
	})
	return out
}

// stoppedAsks is the kinds of question the owner said to stop asking, latest
// word wins, in the order they were stopped.
func stoppedAsks(feedback []*Obj) []string {
	var stopped []string
	for _, f := range feedback {
		ask := jsString(f.Get("ask"))
		switch f.Str("kind") {
		case "stop":
			if !containsStr(stopped, ask) {
				stopped = append(stopped, ask)
			}
		case "resume":
			for i, x := range stopped {
				if x == ask {
					stopped = append(stopped[:i:i], stopped[i+1:]...)
					break
				}
			}
		}
	}
	return stopped
}

// snoozed: dismissed today, or dismissed twice and not yet a week since.
func snoozed(q *Obj, feedback []*Obj, today string) bool {
	var last string
	n := 0
	for _, f := range feedback {
		if f.Str("kind") == "dismiss" && jsSame(f.Get("question"), q.Get("id")) {
			n++
			last = f.Str("day")
		}
	}
	if n == 0 {
		return false
	}
	if last == today {
		return true
	}
	return n >= loopSnoozeAfter && today < AddDays(last, loopSnoozeDays)
}

func feedbackOf(db *Obj) []*Obj { return objs(db.Arr("feedback")) }

// schedule is the questions to show now: at most questions.perDay a day, none
// while paused, none of a kind stopped, none resting.
func schedule(db *Obj, ctx loopCtx) *Obj {
	settings := settingsOf(db)
	feedback := feedbackOf(db)
	answered := map[string]bool{}
	for _, f := range feedback {
		if f.Str("kind") == "answer" {
			answered[jsString(f.Get("question"))] = true
		}
	}
	stopped := stoppedAsks(feedback)
	var open []*Obj
	for _, q := range openQuestions(db, ctx) {
		if !answered[q.Str("id")] && !containsStr(stopped, q.Str("ask")) && !snoozed(q, feedback, ctx.today) {
			open = append(open, q)
		}
	}
	shown := 0
	for _, f := range feedback {
		if k := f.Str("kind"); (k == "answer" || k == "dismiss") && f.Get("day") == ctx.today {
			shown++
		}
	}
	paused := settings.Get("questions.paused")
	room := 0.0
	if !truthy(paused) {
		room = math.Max(0, settings.Num("questions.perDay")-float64(shown))
	}
	due := []any{}
	for i, q := range open {
		if float64(i) >= room {
			break
		}
		due = append(due, q)
	}
	return NewObj("due", due, "waiting", float64(len(open)-len(due)), "shownToday", float64(shown),
		"perDay", settings.Get("questions.perDay"), "paused", paused, "stopped", strList(stopped))
}

func firstDue(sched *Obj) any {
	if due := sched.Arr("due"); len(due) > 0 {
		return due[0]
	}
	return nil
}

// ---------- proposals ----------

func lastChange(db *Obj, key string) string {
	last := ""
	for _, h := range objs(db.Obj("tuning").Arr("history")) {
		if h.Str("key") == key {
			last, _ = h.Get("at").(string)
		}
	}
	return last
}

type evidenceCase struct {
	signal string
	vote   float64
	at     string
}

// behaviour is what actually happened, as cases for or against a step in a setting.
func behaviour(db *Obj, ctx loopCtx, key string) []evidenceCase {
	var cases []evidenceCase
	for _, asp := range objs(db.Arr("aspirations")) {
		events := aspEvents(db, asp)
		switch key {
		case "promote.days":
			for _, e := range events {
				if e.Str("kind") != "promote" {
					continue
				}
				var round *Obj
				for _, r := range objs(asp.Arr("rounds")) {
					if jsSame(r.Get("n"), e.Get("round")) {
						round = r
						break
					}
				}
				at := e.Str("at")
				if truthy(e.Get("auto")) && round != nil {
					closed, isStr := round.Get("closedOn").(string)
					// Promotion too eager: dropped within its first week.
					if round.Get("outcome") == "dropped" && isStr && closed <= AddDays(round.Str("start"), 6) {
						cases = append(cases, evidenceCase{"earlyDrop", 1, at})
					} else if truthy(round.Get("outcome")) || AddDays(round.Str("start"), 6) < ctx.today {
						cases = append(cases, evidenceCase{"earlyDrop", 0, at})
					}
				}
				// Too slow: made a pre-habit by hand, having been said more often than the threshold.
				if said := e.Obj("said"); !truthy(e.Get("auto")) && e.Get("from") == "wish" && said != nil &&
					said.Num("days") < said.Num("needed") && said.Num("times") > said.Num("needed") {
					cases = append(cases, evidenceCase{"slowHand", -1, at})
				}
			}
		case "match.similarity":
			for _, e := range events {
				if e.Str("kind") == "express" && truthy(e.Get("corrected")) {
					cases = append(cases, evidenceCase{"corrected", -1, e.Str("at")})
				}
			}
		case "bar.minRate":
			for _, round := range objs(asp.Arr("rounds")) {
				if truthy(round.Get("stopped")) || round.Get("outcome") == "dropped" {
					continue
				}
				a := analyzeRound(round, roundEvents(events, round), ctx.today, asp.Str("title"))
				rate, ok := a.rate.(float64)
				if !a.complete || !ok {
					continue
				}
				bar := round.Obj("plan").Obj("bar")
				least := 0.0
				if v, ok := bar.Get("minAttempts").(float64); ok {
					least = v
				}
				min := bar.Num("minRate")
				if !a.check.Bool("met") && rate >= min-loopNarrow && rate < min && float64(a.asked) >= least {
					cases = append(cases, evidenceCase{"narrow", -1, AddDays(round.Str("end"), 1) + "T12:00:00.000Z"})
				}
			}
		case "round.length":
			if s := ctx.survivalOf(asp.Get("id")); s != nil && !truthy(s.Get("deleted")) {
				if d30, ok := s.Get("d30").(float64); ok {
					d60, has60 := s.Get("d60").(float64)
					vote := 0.0
					if d30 < loopCollapse || (has60 && d60 < loopCollapse) {
						vote = 1
					}
					cases = append(cases, evidenceCase{"collapse", vote, s.Str("graduated") + "T12:00:00.000Z"})
				}
			}
		}
	}
	return cases
}

func labelOf(key string) string {
	p, err := paramOf(key)
	if err != nil {
		return key
	}
	return p.obj.Str("label")
}

// changeLine is a proposed change in a sentence.
func changeLine(key string, from, to any) string {
	f, _ := from.(float64)
	t, _ := to.(float64)
	switch key {
	case "promote.days":
		return fmt.Sprintf("Start testing a wish once it has been said on %s days instead of %s", jsString(to), jsString(from))
	case "round.length":
		return fmt.Sprintf("Make rounds %s days instead of %s", jsString(to), jsString(from))
	case "round.perWeek":
		return fmt.Sprintf("Ask for %s instead of %s", formatValue(key, to), formatValue(key, from))
	case "bar.minRate":
		return fmt.Sprintf("Set the graduation bar at %s instead of %s", pct(t), pct(f))
	case "match.similarity":
		how := "more loosely"
		if t > f {
			how = "more strictly"
		}
		return fmt.Sprintf("Match wishes %s: %s of words alike instead of %s", how, pct(t), pct(f))
	case "count.unlogged":
		if to == "skipped" {
			return "Leave days with nothing logged out of the rate, instead of counting them as missed"
		}
		return "Count days with nothing logged as missed, instead of leaving them out"
	}
	return fmt.Sprintf("%s: %s instead of %s", labelOf(key), formatValue(key, to), formatValue(key, from))
}

func signalLine(signal string, hits, all int) string {
	one := hits == 1
	pick := func(a, b string) string {
		if one {
			return a
		}
		return b
	}
	switch signal {
	case "earlyDrop":
		return fmt.Sprintf("%d of your last %d pre-habits %s dropped in their first week", hits, all, pick("was", "were"))
	case "slowHand":
		return fmt.Sprintf("you made %d %s a pre-habit by hand after saying %s more often than the threshold", hits, pick("wish", "wishes"), pick("it", "them"))
	case "corrected":
		return fmt.Sprintf("you put %d %s with a wish the matching kept apart", hits, pick("wording", "wordings"))
	case "narrow":
		return fmt.Sprintf("%d %s missed the bar by less than %s points", hits, pick("round", "rounds"), formatNumber(jsRound(loopNarrow*100)))
	case "collapse":
		return fmt.Sprintf("%d of your %d graduated habits fell below %s within %s", hits, all, pct(loopCollapse), pick("30 or 60 days", "60 days"))
	}
	return fmt.Sprintf("%d cases", hits)
}

func answersLine(forAnswers []*Obj, all int) string {
	labels := &wordSet{has: map[string]bool{}}
	for _, a := range forAnswers {
		labels.add(jsString(a.Get("label")))
	}
	if len(labels.list) == 1 {
		return fmt.Sprintf("you said “%s” %d of the last %d times", labels.list[0], len(forAnswers), all)
	}
	quoted := make([]string, len(labels.list))
	for i, l := range labels.list {
		quoted[i] = "“" + l + "”"
	}
	return fmt.Sprintf("%d of your last %d answers said so (%s)", len(forAnswers), all, strings.Join(quoted, ", "))
}

// proposals is the changes the evidence asks for: at most one per setting,
// one step, within its bounds, each with its evidence in a sentence.
func proposals(db *Obj, ctx loopCtx) []*Obj {
	settings := settingsOf(db)
	feedback := feedbackOf(db)
	out := []*Obj{}
	for _, p := range Params {
		if p.tune == "hand" {
			continue
		}
		since := lastChange(db, p.key)
		after := func(at any) bool {
			s, ok := at.(string)
			return since == "" || (ok && s > since)
		}
		var answers []*Obj
		for _, f := range feedback {
			if f.Str("kind") == "answer" && f.Get("param") == p.key && after(f.Get("at")) {
				answers = append(answers, f)
			}
		}
		if len(answers) > loopLastAnswers {
			answers = answers[len(answers)-loopLastAnswers:]
		}
		for i, f := range answers {
			x := CloneObj(f)
			label := f.Get("choice")
			if q, ok := questions[f.Str("ask")]; ok {
				for _, c := range q.choices {
					if f.Get("choice") == c.id {
						label = c.label
						break
					}
				}
			}
			x.Set("label", label)
			answers[i] = x
		}
		var cases []evidenceCase
		for _, c := range behaviour(db, ctx, p.key) {
			if after(c.at) {
				cases = append(cases, c)
			}
		}
		for _, dir := range []float64{1, -1} {
			to := stepFrom(p.key, settings.Get(p.key), int(dir))
			if to == nil {
				continue
			}
			var aFor []*Obj
			aAgainst, bForN, bAgainst := 0, 0, 0
			for _, a := range answers {
				v, ok := a.Get("vote").(float64)
				if ok && v == dir {
					aFor = append(aFor, a)
				}
				if ok && v == -dir {
					aAgainst++
				}
			}
			signals := &wordSet{has: map[string]bool{}}
			for _, c := range cases {
				if c.vote == dir {
					bForN++
					signals.add(c.signal)
				}
				if c.vote == -dir {
					bAgainst++
				}
			}
			strong := len(aFor) >= loopAnswersNeeded || bForN >= loopCasesNeeded || (len(aFor) >= loopBothNeeded && bForN >= loopBothNeeded)
			if !strong || aAgainst >= max(1, len(aFor)) || bAgainst >= max(1, bForN) {
				continue
			}
			id := p.key + ":up"
			if dir < 0 {
				id = p.key + ":down"
			}
			declined := false
			for _, f := range feedback {
				if f.Str("kind") == "decline" && f.Get("proposal") == id && f.Str("day") > AddDays(ctx.today, -loopCooldownDays) && after(f.Get("at")) {
					declined = true
				}
			}
			if declined {
				continue
			}
			var parts []string
			if len(aFor) > 0 {
				parts = append(parts, answersLine(aFor, len(answers)))
			}
			for _, signal := range signals.list {
				hits, all := 0, 0
				for _, c := range cases {
					if c.signal == signal {
						all++
						if c.vote == dir {
							hits++
						}
					}
				}
				parts = append(parts, signalLine(signal, hits, all))
			}
			from := settings.Get(p.key)
			ids := []any{}
			for _, a := range aFor {
				ids = append(ids, a.Get("id"))
			}
			line := changeLine(p.key, from, to)
			out = append(out, NewObj("id", id, "key", p.key, "label", labelOf(p.key), "from", from, "to", to, "direction", dir,
				"shownFrom", formatValue(p.key, from), "shownTo", formatValue(p.key, to),
				"change", line, "evidence", line+": "+strings.Join(parts, ", and ")+".",
				"apply", "Apply", "keep", "Keep "+formatValue(p.key, from),
				"answers", ids, "cases", float64(bForN)))
		}
	}
	return out
}

// ---------- answering ----------

func record(db *Obj, kind string, fields []any, by, via, key string, s scope) *Obj {
	if db.Get("feedback") == nil {
		db.Set("feedback", []any{})
	}
	e := NewObj("id", takeNext(db, "nextEventId"), "kind", kind)
	for i := 0; i+1 < len(fields); i += 2 {
		e.Set(fields[i].(string), fields[i+1])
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

func findOpen(db *Obj, ctx loopCtx, id any) (*Obj, error) {
	for _, q := range openQuestions(db, ctx) {
		if jsSame(q.Get("id"), id) {
			return q, nil
		}
	}
	return nil, coded("not_open", `No open question "%s". It may have been answered, or its moment has passed.`, jsText(id))
}

// automatic is the proposals "Apply small changes automatically" would apply
// now, as they are recorded with the change that applies them.
func automatic(db *Obj, ctx loopCtx) []any {
	out := []any{}
	if !truthy(settingsOf(db).Get("tuning.auto")) {
		return out
	}
	for _, p := range proposals(db, ctx) {
		out = append(out, NewObj("key", p.Get("key"), "to", p.Get("to"), "reason", p.Get("evidence"),
			"evidence", NewObj("proposal", p.Get("id"), "answers", p.Get("answers"), "cases", p.Get("cases"))))
	}
	return out
}

func applyEach(db *Obj, list any, by, via string, s scope) ([]any, error) {
	items, ok := list.([]any)
	if !ok {
		return nil, &TodoError{"Cannot read properties of undefined (reading 'map')"}
	}
	changes := []any{}
	for _, x := range items {
		a, _ := x.(*Obj)
		change, err := changeParam(db, a.Get("key"), a.Get("to"), changeOpts{reason: a.Get("reason"), source: "feedback", by: by, via: via, evidence: a.Get("evidence"), auto: true}, s)
		if err != nil {
			return nil, err
		}
		if change != nil {
			changes = append(changes, change)
		}
	}
	return changes, nil
}

// CheckAsk refuses a kind of question there isn't.
func CheckAsk(ask string) error {
	if _, ok := questions[ask]; !ok {
		return coded("bad_question", `No question "%s". Questions: %s.`, ask, strings.Join(Asks, ", "))
	}
	return nil
}

func init() {
	defineKind("feedback.answer", Kind{Domains: []string{"aspirations"}, Apply: applyAnswer})
	defineKind("feedback.notnow", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		s := scopeOf(c)
		db := aspDB(state)
		if c.Live {
			q, err := findOpen(db, contextIn(db, s), p.Get("question"))
			if err != nil {
				return nil, err
			}
			p.Set("q", q)
		}
		q := p.Obj("q")
		if q == nil {
			return nil, &TodoError{"Cannot read properties of undefined (reading 'id')"}
		}
		e := record(db, "dismiss", []any{"question", q.Get("id"), "ask", q.Get("ask"), "aspiration", q.Get("aspiration")}, c.By, c.Via, c.Key, s)
		return NewObj("dismissed", e, "next", firstDue(schedule(db, contextIn(db, s)))), nil
	}})
	defineKind("feedback.ask", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		s := scopeOf(c)
		db := aspDB(state)
		stopped := containsStr(stoppedAsks(feedbackOf(db)), jsString(p.Get("ask")))
		asking, ok := p.Get("asking").(bool)
		if !ok || stopped != asking {
			return unchanged{NewObj("stopped", strList(stoppedAsks(feedbackOf(db))))}, nil
		}
		kind := "stop"
		if asking {
			kind = "resume"
		}
		record(db, kind, []any{"ask", p.Get("ask")}, c.By, c.Via, "", s)
		return NewObj("stopped", strList(stoppedAsks(feedbackOf(db)))), nil
	}})
	defineKind("feedback.accept", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		s := scopeOf(c)
		db := aspDB(state)
		if c.Live {
			var found *Obj
			for _, x := range proposals(db, contextIn(db, s)) {
				if jsSame(x.Get("id"), p.Get("proposal")) {
					found = x
					break
				}
			}
			if found == nil {
				return nil, &NotFoundError{fmt.Sprintf(`No proposal "%s" now. The evidence may have changed.`, jsText(p.Get("proposal")))}
			}
			p.Set("p", NewObj("id", found.Get("id"), "key", found.Get("key"), "from", found.Get("from"), "to", found.Get("to"),
				"evidence", found.Get("evidence"), "answers", found.Get("answers"), "cases", found.Get("cases")))
		}
		found := p.Obj("p")
		if found == nil {
			return nil, &TodoError{"Cannot read properties of undefined (reading 'key')"}
		}
		change, err := changeParam(db, found.Get("key"), found.Get("to"), changeOpts{
			reason: found.Get("evidence"), source: undefinedOr(p, "source"), by: c.By, via: c.Via,
			evidence: NewObj("proposal", found.Get("id"), "answers", found.Get("answers"), "cases", found.Get("cases")),
		}, s)
		if err != nil {
			return nil, err
		}
		if change == nil {
			return nil, &TodoError{"Cannot read properties of null (reading 'id')"}
		}
		record(db, "accept", []any{"proposal", found.Get("id"), "key", found.Get("key"), "from", found.Get("from"), "to", found.Get("to"), "change", change.Get("id")}, c.By, c.Via, "", s)
		return NewObj("change", change, "settings", settingsOf(db)), nil
	}})
	defineKind("feedback.decline", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		s := scopeOf(c)
		db := aspDB(state)
		if c.Live {
			var found *Obj
			for _, x := range proposals(db, contextIn(db, s)) {
				if jsSame(x.Get("id"), p.Get("proposal")) {
					found = x
					break
				}
			}
			if found == nil {
				return nil, &NotFoundError{fmt.Sprintf(`No proposal "%s" now.`, jsText(p.Get("proposal")))}
			}
			p.Set("p", NewObj("id", found.Get("id"), "key", found.Get("key"), "from", found.Get("from"), "to", found.Get("to")))
		}
		pp := p.Obj("p")
		if pp == nil {
			return nil, &TodoError{"Cannot read properties of undefined (reading 'id')"}
		}
		e := record(db, "decline", []any{"proposal", pp.Get("id"), "key", pp.Get("key"), "from", pp.Get("from"), "to", pp.Get("to")}, c.By, c.Via, "", s)
		return NewObj("declined", e), nil
	}})
	defineKind("feedback.apply", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		s := scopeOf(c)
		db := aspDB(state)
		if c.Live {
			p.Set("auto", automatic(db, contextIn(db, s)))
		}
		changes, err := applyEach(db, p.Get("auto"), c.By, c.Via, s)
		if err != nil {
			return nil, err
		}
		if len(changes) == 0 {
			return unchanged{NewObj("changes", changes)}, nil
		}
		return NewObj("changes", changes), nil
	}})
}

func applyAnswer(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	if c.Key != "" {
		for _, f := range feedbackOf(db) {
			if f.Str("key") == c.Key {
				return unchanged{NewObj("answer", f, "effect", nil, "applied", []any{}, "next", nil)}, nil
			}
		}
	}
	if c.Live {
		q, err := findOpen(db, contextIn(db, s), p.Get("question"))
		if err != nil {
			return nil, err
		}
		p.Set("q", q)
	}
	q := p.Obj("q")
	if q == nil {
		return nil, &TodoError{"Cannot read properties of undefined (reading 'id')"}
	}
	for _, f := range feedbackOf(db) {
		if f.Str("kind") == "answer" && jsSame(f.Get("question"), q.Get("id")) {
			return nil, coded("answered", "That question has been answered already.")
		}
	}
	spec, ok := questions[q.Str("ask")]
	if !ok {
		return nil, &TodoError{"Cannot read properties of undefined (reading 'choices')"}
	}
	var picked *choice
	for i := range spec.choices {
		if p.Get("choice") == spec.choices[i].id {
			picked = &spec.choices[i]
			break
		}
	}
	if picked == nil {
		ids := make([]string, len(spec.choices))
		for i, x := range spec.choices {
			ids[i] = x.id
		}
		return nil, coded("bad_choice", "Answer one of: %s.", strings.Join(ids, ", "))
	}
	var asp *Obj
	for _, a := range objs(db.Arr("aspirations")) {
		if jsSame(a.Get("id"), q.Get("aspiration")) {
			asp = a
			break
		}
	}
	missing := func() error {
		return &NotFoundError{fmt.Sprintf("No aspiration with id #%s", jsText(q.Get("aspiration")))}
	}
	var effect any
	if q.Str("ask") == "merge" && picked.id == "split" {
		if asp == nil {
			return nil, missing()
		}
		wish, err := splitPhrasing(db, asp, q.Get("wording"), c.By, c.Via, s)
		if err != nil {
			return nil, err
		}
		effect = NewObj("split", aspView(db, wish, false, s))
	}
	if q.Str("ask") == "empty" && (picked.id == "done" || picked.id == "missed") {
		if asp == nil {
			return nil, missing()
		}
		// Logged as if asked now, folding too: the answer is what was decided.
		logged, err := logInto(db, asp, NewObj("input", NewObj("outcome", picked.id, "date", q.Get("day"))), c.By, c.Via, "", true, s)
		if err != nil {
			return nil, err
		}
		effect = NewObj("attempt", logged.(*Obj).Get("attempt"))
	}
	event := record(db, "answer", []any{"question", q.Get("id"), "ask", q.Get("ask"), "choice", picked.id, "param", q.Get("param"),
		"vote", picked.vote, "values", q.Get("values"), "aspiration", q.Get("aspiration"), "round", q.Get("round")}, c.By, c.Via, c.Key, s)
	if c.Live {
		p.Set("auto", automatic(db, contextIn(db, s)))
	}
	applied, err := applyEach(db, p.Get("auto"), c.By, c.Via, s)
	if err != nil {
		return nil, err
	}
	return NewObj("answer", event, "effect", effect, "applied", applied, "next", firstDue(schedule(db, contextIn(db, s)))), nil
}

// ---------- what clients show ----------

// TuningView is everything a Tuning screen shows: each setting with its value,
// default, history and any proposal waiting; the questions due and the
// switches; recent answers; and changes made automatically lately.
func (r Reader) TuningView() *Obj {
	s := r.scope()
	db := aspDB(r.State)
	ctx := contextIn(db, s)
	waiting := proposals(db, ctx)
	history := objs(db.Obj("tuning").Arr("history"))
	undone := map[string]bool{}
	for _, h := range history {
		if truthy(h.Get("undoes")) {
			undone[jsString(h.Get("undoes"))] = true
		}
	}
	feedback := feedbackOf(db)
	settings := []any{}
	for _, x := range settingsView(db) {
		v := x.(*Obj)
		var proposal any
		for _, p := range waiting {
			if p.Get("key") == v.Get("key") {
				proposal = p
				break
			}
		}
		v.Set("proposal", proposal)
		settings = append(settings, v)
	}
	sched := schedule(db, ctx)
	stopped := stoppedAsks(feedback)
	kinds := []any{}
	for _, ask := range Asks {
		q := questions[ask]
		kinds = append(kinds, NewObj("ask", ask, "what", q.what, "param", q.param, "stopped", containsStr(stopped, ask)))
	}
	sched.Set("kinds", kinds)
	recent := feedback
	if len(recent) > 50 {
		recent = recent[len(recent)-50:]
	}
	notices := []any{}
	for _, h := range history {
		if truthy(h.Get("auto")) && !undone[jsString(h.Get("id"))] && dayOf(h.Get("at")) >= AddDays(ctx.today, -loopNoticeDays) {
			notices = append(notices, h)
		}
	}
	survival := []any{}
	for _, x := range ctx.survival {
		survival = append(survival, x)
	}
	return CloneObj(NewObj("settings", settings, "proposals", objList(waiting), "questions", sched,
		"feedback", objList(recent), "notices", notices, "history", objList(history), "survival", survival, "today", ctx.today))
}

// QuestionsDue is the questions to show now.
func (r Reader) QuestionsDue() *Obj {
	s := r.scope()
	db := aspDB(r.State)
	return CloneObj(schedule(db, contextIn(db, s)))
}

func objList(list []*Obj) []any {
	out := make([]any, len(list))
	for i, o := range list {
		out[i] = o
	}
	return out
}
