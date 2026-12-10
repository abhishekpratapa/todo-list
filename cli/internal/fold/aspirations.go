package fold

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
)

// Aspirations: the road from "I'd like to type faster" to a habit that sticks.
// The Go port of src/aspirations.js. A wish is written down and kept; said on
// enough different days it becomes a pre-habit, tried in rounds, each attempt
// logged; a round that meets its bar graduates into a habit, made in the same
// change. Nothing about how a round is going is stored: trials.go works it out.

const (
	maxPhrasings  = 20
	maxConditions = 12
	maxAspTags    = 10
)

var (
	planFields    = []string{"schedule", "length", "weeks", "time", "place", "conditions", "cue", "minimum", "bar"}
	barFields     = []string{"minRate", "minAttempts", "anchor", "anchorShare", "windowMinutes", "maxWindows"}
	gradFields    = []string{"name", "icon", "color", "schedule", "dayStart"}
	attemptFields = []string{"outcome", "at", "zone", "date", "day", "place", "conditions", "tags", "note"}
)

// ---------- validation ----------

// squash is cleanText in src/aspirations.js: trimmed, runs of spaces made one.
func squash(v any) string {
	if v == nil {
		return ""
	}
	return strings.Join(strings.Fields(jsString(v)), " ")
}

func wholeNumber(field string, value any, lo, hi int) (float64, error) {
	v, ok := value.(float64)
	if !ok || v != math.Trunc(v) || v < float64(lo) || v > float64(hi) {
		return 0, &TodoError{fmt.Sprintf(`"%s" must be a whole number from %d to %d.`, field, lo, hi)}
	}
	return v, nil
}

func fraction(field string, value any) (float64, error) {
	v, ok := value.(float64)
	if !ok || !(v > 0) || v > 1 {
		return 0, &TodoError{fmt.Sprintf(`"%s" must be a number above 0 and at most 1, for example 0.8.`, field)}
	}
	return round4(v), nil
}

// cleanPlanSchedule is how often a plan asks: "daily", { kind: "days", days },
// or { kind: "weekly", target }.
func cleanPlanSchedule(input any) (*Obj, error) {
	raw, _ := input.(*Obj)
	if s, ok := input.(string); ok {
		raw = NewObj("kind", s)
	}
	if raw == nil {
		return nil, &TodoError{`"schedule" must be "daily", { "kind": "days", "days": ["mon", "wed"] } or { "kind": "weekly", "target": 4 }.`}
	}
	kind := strings.ToLower(squash(raw.Get("kind")))
	switch kind {
	case "daily":
		if err := onlyKeys("schedule", raw, []string{"kind"}); err != nil {
			return nil, err
		}
		return NewObj("kind", kind), nil
	case "days":
		if err := onlyKeys("schedule", raw, []string{"kind", "days"}); err != nil {
			return nil, err
		}
		days, err := cleanDays(raw.Get("days"))
		if err != nil {
			return nil, err
		}
		return NewObj("kind", kind, "days", days), nil
	case "weekly":
		if err := onlyKeys("schedule", raw, []string{"kind", "target"}); err != nil {
			return nil, err
		}
		t, err := wholeNumber("target", raw.Get("target"), 1, 7)
		if err != nil {
			return nil, err
		}
		return NewObj("kind", kind, "target", t), nil
	}
	return nil, &TodoError{fmt.Sprintf(`Invalid schedule kind "%s". Expected one of: daily, days, weekly`, jsUndef(raw.Get("kind"), raw.Has("kind")))}
}

func cleanBar(input any, base *Obj) (*Obj, error) {
	in, ok := input.(*Obj)
	if !ok {
		return nil, &TodoError{`"bar" must be an object, for example { "minRate": 0.8, "anchor": "time" }.`}
	}
	if err := onlyKeys("bar", in, barFields); err != nil {
		return nil, err
	}
	bar := CloneObj(orObj(base))
	var err error
	set := func(k string, v float64, e error) {
		if err == nil {
			err = e
			if e == nil {
				bar.Set(k, v)
			}
		}
	}
	if in.Has("minRate") {
		v, e := fraction("minRate", in.Get("minRate"))
		set("minRate", v, e)
	}
	if in.Has("minAttempts") {
		v, e := wholeNumber("minAttempts", in.Get("minAttempts"), 0, 120)
		set("minAttempts", v, e)
	}
	if err == nil && in.Has("anchor") {
		a := strings.ToLower(squash(in.Get("anchor")))
		if !containsStr(Anchors, a) {
			return nil, &TodoError{fmt.Sprintf(`Invalid anchor "%s". Expected one of: %s`, jsString(in.Get("anchor")), strings.Join(Anchors, ", "))}
		}
		bar.Set("anchor", a)
	}
	if in.Has("anchorShare") {
		v, e := fraction("anchorShare", in.Get("anchorShare"))
		set("anchorShare", v, e)
	}
	if in.Has("windowMinutes") {
		v, e := wholeNumber("windowMinutes", in.Get("windowMinutes"), 5, 180)
		set("windowMinutes", v, e)
	}
	if in.Has("maxWindows") {
		v, e := wholeNumber("maxWindows", in.Get("maxWindows"), 1, 6)
		set("maxWindows", v, e)
	}
	if err != nil {
		return nil, err
	}
	return bar, nil
}

func orObj(o *Obj) *Obj {
	if o == nil {
		return NewObj()
	}
	return o
}

func cleanName(field string, value any, most int) (string, error) {
	name := strings.TrimPrefix(strings.ToLower(squash(value)), "#")
	if name == "" {
		return "", &TodoError{fmt.Sprintf("A %s needs a name.", field)}
	}
	if len16(name) > most {
		return "", &TodoError{fmt.Sprintf(`A %s can be at most %d characters: "%s".`, field, most, name)}
	}
	return name, nil
}

func cleanConditionNames(value any) ([]any, error) {
	list, ok := value.([]any)
	if !ok {
		return nil, &TodoError{`"conditions" must be a list of names, for example ["slept well", "after coffee"].`}
	}
	names := &wordSet{has: map[string]bool{}}
	for _, v := range list {
		n, err := cleanName("condition", v, 40)
		if err != nil {
			return nil, err
		}
		names.add(n)
	}
	if len(names.list) > maxConditions {
		return nil, &TodoError{fmt.Sprintf("A plan can track at most %d conditions.", maxConditions)}
	}
	return strList(names.list), nil
}

// CleanPlan is a plan, as input changes base (a whole plan): what it leaves out
// stays as it was. Exported for the server, which checks a plan before sending it.
func CleanPlan(input any, base *Obj) (*Obj, error) {
	if input == nil {
		return base, nil
	}
	in, ok := input.(*Obj)
	if !ok {
		return nil, &TodoError{`A plan must be an object, for example { "schedule": "daily", "length": 14 }.`}
	}
	if err := onlyKeys("plan", in, planFields); err != nil {
		return nil, err
	}
	// { cue: null, minimum: null, ...base, bar: { ...base.bar } }
	plan := NewObj("cue", nil, "minimum", nil)
	for _, k := range base.Keys() {
		plan.Set(k, base.Get(k))
	}
	plan.Set("bar", CloneObj(orObj(base.Obj("bar"))))
	if in.Has("schedule") {
		s, err := cleanPlanSchedule(in.Get("schedule"))
		if err != nil {
			return nil, err
		}
		plan.Set("schedule", s)
	}
	if in.Has("weeks") && in.Has("length") {
		return nil, &TodoError{`Give "length" (days) or "weeks", not both.`}
	}
	if in.Has("weeks") {
		w, err := wholeNumber("weeks", in.Get("weeks"), 1, 17)
		if err != nil {
			return nil, err
		}
		plan.Set("length", w*7)
	}
	if in.Has("length") {
		l, err := wholeNumber("length", in.Get("length"), 3, 120)
		if err != nil {
			return nil, err
		}
		plan.Set("length", l)
	}
	if in.Has("time") {
		t, err := cleanTime("time", in.Get("time"), false)
		if err != nil {
			return nil, err
		}
		plan.Set("time", t)
	}
	if in.Has("place") {
		plan.Set("place", orNull(cut(squash(in.Get("place")), 60)))
	}
	if in.Has("conditions") {
		c := in.Get("conditions")
		if c == nil {
			c = []any{}
		}
		names, err := cleanConditionNames(c)
		if err != nil {
			return nil, err
		}
		plan.Set("conditions", names)
	}
	if in.Has("cue") {
		if c := in.Get("cue"); c == nil || squash(c) == "" {
			plan.Set("cue", nil)
		} else {
			name, err := cleanName("cue", c, 40)
			if err != nil {
				return nil, err
			}
			plan.Set("cue", name)
		}
	}
	if in.Has("minimum") {
		plan.Set("minimum", orNull(cut(squash(in.Get("minimum")), 120)))
	}
	if in.Has("bar") {
		b, err := cleanBar(in.Get("bar"), plan.Obj("bar"))
		if err != nil {
			return nil, err
		}
		plan.Set("bar", b)
	}
	// A cue is noted on each attempt as a condition, so it is tracked like one.
	if cue := plan.Str("cue"); cue != "" {
		conds := plan.Arr("conditions")
		if !containsStr(strs(conds), cue) {
			if len(conds) >= maxConditions {
				return nil, &TodoError{fmt.Sprintf("A plan can track at most %d conditions, its cue included.", maxConditions)}
			}
			plan.Set("conditions", append(append([]any{}, conds...), cue))
		}
	}
	if plan.Obj("bar").Str("anchor") == "cue" && plan.Str("cue") == "" {
		return nil, &TodoError{`A cue anchor needs a cue in the plan, for example "after coffee".`}
	}
	if plan.Obj("schedule").Str("kind") == "weekly" && math.Mod(plan.Num("length"), 7) != 0 {
		return nil, &TodoError{fmt.Sprintf("A plan counted in weeks runs whole weeks: 7, 14, 21 days and so on, not %s.", jsString(plan.Get("length")))}
	}
	return plan, nil
}

func orNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// DefaultPlan is the plan a new pre-habit starts with, from the settings in force.
func DefaultPlan(state *Obj) *Obj { return planFrom(settingsOf(state.Obj("aspirations"))) }

func aspDB(state *Obj) *Obj { return state.Obj("aspirations") }

// findAsp is an aspiration by its id ("12", "#12", 12), or not found.
func findAsp(db *Obj, id any, s scope) (*Obj, error) {
	raw := jsText(id)
	n := jsNumber(strings.TrimPrefix(raw, "#"))
	if _, isNum := id.(float64); isNum {
		n = id.(float64)
	}
	if n == math.Trunc(n) && n < 0 {
		n = float64(s.ref("asp", int(n)))
	}
	for _, a := range objs(db.Arr("aspirations")) {
		if a.Num("id") == n && a.Get("id") != nil {
			return a, nil
		}
	}
	return nil, &NotFoundError{fmt.Sprintf("No aspiration with id #%s", raw)}
}

func aspEvents(db, asp *Obj) []*Obj {
	var out []*Obj
	for _, e := range objs(db.Arr("events")) {
		if jsSame(e.Get("aspiration"), asp.Get("id")) {
			out = append(out, e)
		}
	}
	return out
}

func checkAspRev(db, asp *Obj, ifRev *int, s scope) error {
	if ifRev != nil && float64(*ifRev) != asp.Num("rev") {
		v := aspView(db, asp, false, s)
		return &ConflictError{Task: v, Msg: fmt.Sprintf(`"%s" has changed since you loaded it (it is now at revision %s)`, jsString(asp.Get("title")), jsString(asp.Get("rev")))}
	}
	return nil
}

// ---------- where and when ----------

// aspZone is the zone the user is in, as far as any device has said: the
// latest report here or in the habits, else this device's. Habits and
// aspirations then agree on what day it is.
func aspZone(db *Obj, s scope) string {
	var list []*Obj
	if z := db.Obj("zone"); z != nil {
		list = append(list, z)
	}
	if z := s.state.Obj("habits").Obj("zone"); z != nil {
		list = append(list, z)
	}
	latest := (*Obj)(nil)
	if len(list) > 0 {
		latest = list[0]
	}
	if len(list) == 2 {
		a, okA := parseTime(list[0].Get("at"))
		b, okB := parseTime(list[1].Get("at"))
		if okA && okB && b > a {
			latest = list[1]
		}
	}
	if latest != nil {
		if name, ok := latest.Get("name").(string); ok {
			return name
		}
		if latest.Get("name") != nil {
			return jsString(latest.Get("name"))
		}
	}
	return s.here
}

func aspToday(db *Obj, s scope) string { return HabitDay(s.now, aspZone(db, s), ruleDayStart) }

// aspCountedDay is which day an attempt is for: the day it happened, or
// yesterday if asked, until today ends.
func aspCountedDay(when int64, zone string, asked any) (string, bool, error) {
	day := HabitDay(when, zone, ruleDayStart)
	if asked == nil || asked == "today" || asked == day {
		return day, false, nil
	}
	yesterday := AddDays(day, -1)
	if asked == "yesterday" || asked == yesterday {
		return yesterday, true, nil
	}
	a, ok := asked.(string)
	if !ok || !dayRE.MatchString(a) {
		return "", false, &TodoError{`"date" must be a date (YYYY-MM-DD), "today" or "yesterday".`}
	}
	if a > day {
		return "", false, coded("too_early", "That day hasn’t come yet.")
	}
	return "", false, coded("too_late", "You can log yesterday until the end of today, but no further back.")
}

// ---------- what clients are shown ----------

func currentRound(asp *Obj) *Obj {
	if asp.Str("stage") != "prehabit" {
		return nil
	}
	rounds := objs(asp.Arr("rounds"))
	if len(rounds) == 0 {
		return nil
	}
	return rounds[len(rounds)-1]
}

func roundEvents(events []*Obj, round *Obj) []*Obj {
	var out []*Obj
	for _, e := range events {
		k := e.Str("kind")
		if (k == "attempt" && jsSame(e.Get("round"), round.Get("n"))) || k == "undo" {
			out = append(out, e)
		}
	}
	return out
}

func expressions(events []*Obj) []*Obj {
	var out []*Obj
	for _, e := range events {
		if e.Str("kind") == "express" {
			out = append(out, e)
		}
	}
	return out
}

func saidOf(asp *Obj, events []*Obj, day string, settings *Obj) *Obj {
	ex := expressions(events)
	all := &wordSet{has: map[string]bool{}}
	for _, e := range ex {
		all.add(e.Str("day"))
	}
	dates := append([]string(nil), all.list...)
	sort.Strings(dates)
	var lastDay, last any
	if len(dates) > 0 {
		lastDay = dates[len(dates)-1]
	}
	if len(ex) > 0 {
		last = ex[len(ex)-1].Get("at")
	}
	return NewObj("days", float64(len(saidDays(ex, day, asp.Get("since"), settings.Int("promote.window")))),
		"needed", settings.Get("promote.days"), "window", settings.Get("promote.window"),
		"times", float64(len(ex)), "dates", strList(dates), "lastDay", lastDay, "last", last)
}

// fadedOn: a wish not said again for wish.fade days fades from the list. One
// waiting its turn to be tested doesn't.
func fadedOn(asp *Obj, lastDay any, day string, settings *Obj) bool {
	fade := settings.Num("wish.fade")
	ld, _ := lastDay.(string)
	return asp.Str("stage") == "wish" && !truthy(asp.Get("queued")) && fade > 0 && ld != "" && ld < AddDays(day, -int(fade))
}

// dayViewOfRound is today or yesterday as a pre-habit's buttons see it.
func dayViewOfRound(round *Obj, byDay map[string]*Obj, day string) *Obj {
	stopped := round.Str("stopped")
	inside := day >= round.Str("start") && day <= round.Str("end") && !(stopped != "" && day > stopped)
	plan := round.Obj("plan")
	asked := inside && (plan.Obj("schedule").Str("kind") == "weekly" || asks(plan, day))
	a := byDay[day]
	var outcome any
	if a != nil {
		outcome = a.Get("outcome")
	}
	out := NewObj("day", day, "asked", asked, "outcome", outcome)
	if a != nil {
		out.Set("attempt", a.Get("id"))
	}
	return out
}

// remindAt is when a pre-habit reminds, on the clock: its intended time less
// the lead, or nil without a time or with reminders off.
func remindAt(plan, settings *Obj) any {
	t := plan.Str("time")
	if t == "" || !truthy(settings.Get("reminder.on")) || len(t) < 5 {
		return nil
	}
	m := minutesOfTime(t) - settings.Int("reminder.lead")
	m = ((m % 1440) + 1440) % 1440
	return clockOf(m)
}

// copyIf copies a field that is there; JSON leaves out one that isn't.
func copyIf(to, from *Obj, k string) {
	if from.Has(k) {
		to.Set(k, from.Get(k))
	}
}

func findLast(events []*Obj, f func(*Obj) bool) *Obj {
	for i := len(events) - 1; i >= 0; i-- {
		if f(events[i]) {
			return events[i]
		}
	}
	return nil
}

// aspView is an aspiration as the API shows it. With detail, every round worked
// out in full, and the attempts behind them. While folding, only who it is.
func aspView(db, asp *Obj, detail bool, s scope) *Obj {
	if !s.live {
		return NewObj("id", asp.Get("id"), "title", asp.Get("title"), "stage", asp.Get("stage"))
	}
	events := aspEvents(db, asp)
	day := aspToday(db, s)
	settings := settingsOf(db)
	said := saidOf(asp, events, day, settings)
	out := NewObj()
	for _, k := range []string{"id", "title", "phrasings", "stage", "note", "plan"} {
		copyIf(out, asp, k)
	}
	plan := asp.Obj("plan")
	if plan != nil {
		out.Set("planLine", planLine(plan))
	} else {
		out.Set("planLine", nil)
	}
	if b := plan.Get("bar"); b != nil {
		out.Set("bar", b)
	} else {
		out.Set("bar", barFrom(settings))
	}
	copyIf(out, asp, "habitId")
	out.Set("queued", asp.Get("queued"))
	out.Set("faded", fadedOn(asp, said.Get("lastDay"), day, settings))
	for _, k := range []string{"rev", "createdAt", "updatedAt"} {
		copyIf(out, asp, k)
	}
	out.Set("said", said)
	title := asp.Str("title")
	if round := currentRound(asp); round != nil {
		re := roundEvents(events, round)
		a := analyzeRound(round, re, day, title)
		byDay := indexAttempts(re)
		began := findLast(events, func(e *Obj) bool {
			k := e.Str("kind")
			return (k == "promote" || k == "revise") && jsSame(e.Get("round"), round.Get("n"))
		})
		r := a.summaryObj()
		r.Set("plan", round.Get("plan"))
		r.Set("tuning", round.Get("tuning"))
		r.Set("check", a.check)
		r.Set("suggestion", a.suggestion)
		if began != nil {
			r.Set("began", began.Get("kind"))
			r.Set("startedAt", began.Get("at"))
		} else {
			r.Set("began", nil)
			r.Set("startedAt", nil)
		}
		out.Set("round", r)
		out.Set("today", dayViewOfRound(round, byDay, day))
		out.Set("yesterday", dayViewOfRound(round, byDay, AddDays(day, -1)))
		out.Set("remind", remindAt(round.Obj("plan"), settings))
		var lastPlace any
		if e := findLast(events, func(e *Obj) bool { return e.Str("kind") == "attempt" && truthy(e.Get("place")) }); e != nil {
			lastPlace = e.Get("place")
		}
		out.Set("lastPlace", lastPlace)
	}
	if !detail {
		return out
	}
	undone := undoneSet(events)
	rounds := []any{}
	for _, r := range objs(asp.Arr("rounds")) {
		o := analyzeRound(r, roundEvents(events, r), day, title).obj()
		o.Set("stopped", r.Get("stopped"))
		o.Set("tuning", r.Get("tuning"))
		rounds = append(rounds, o)
	}
	out.Set("rounds", rounds)
	attempts := []any{}
	history := []any{}
	for _, e := range events {
		switch e.Str("kind") {
		case "attempt":
			x := CloneObj(e)
			x.Set("undone", undone[e.Num("id")])
			attempts = append(attempts, x)
		case "express", "undo":
		default:
			history = append(history, e)
		}
	}
	out.Set("attempts", attempts)
	out.Set("history", history)
	return out
}

var stageRankList = map[string]int{"prehabit": 0, "wish": 1, "habit": 2, "dropped": 3}

// aspLess orders the list: wishes most said first, then most recently said;
// the rest oldest first.
func aspLess(a, b *Obj) bool { return aspOrder(a, b) < 0 }

func aspOrder(a, b *Obj) float64 {
	sa, sb := a.Str("stage"), b.Str("stage")
	if sa != sb {
		return float64(stageRankList[sa] - stageRankList[sb])
	}
	qa, qb := truthy(a.Get("queued")), truthy(b.Get("queued"))
	if sa == "wish" && qa != qb {
		if qa {
			return -1
		}
		return 1
	}
	if sa == "wish" && qa {
		if c := localeCompare(a.Str("queued"), b.Str("queued")); c != 0 {
			return float64(c)
		}
		return a.Num("id") - b.Num("id")
	}
	if sa == "wish" {
		if d := b.Obj("said").Num("days") - a.Obj("said").Num("days"); d != 0 {
			return d
		}
		if c := localeCompare(jsString(b.Obj("said").Get("last")), jsString(a.Obj("said").Get("last"))); c != 0 {
			return float64(c)
		}
	}
	return a.Num("id") - b.Num("id")
}

// ---------- reading ----------

// ListAspirations is GET /aspirations. stage is one stage, a list, "all", or
// nil for pre-habits and habits. Faded wishes only when faded is true or the
// stage is "all"; wishes is how many there are, faded ones aside.
func (r Reader) ListAspirations(stage any, faded any) (*Obj, error) {
	s := r.scope()
	db := aspDB(r.State)
	var wanted []string
	switch {
	case stage == nil || stage == "":
		wanted = []string{"prehabit", "habit"}
	case stage == "all":
		wanted = Stages
	default:
		for _, x := range listOf(stage) {
			for _, part := range strings.Split(jsString(x), ",") {
				if w := strings.ToLower(squash(part)); w != "" {
					wanted = append(wanted, w)
				}
			}
		}
	}
	for _, w := range wanted {
		if !containsStr(Stages, w) {
			return nil, &TodoError{fmt.Sprintf(`Invalid stage "%s". Expected one of: %s, all`, w, strings.Join(Stages, ", "))}
		}
	}
	var all []*Obj
	for _, a := range objs(db.Arr("aspirations")) {
		if containsStr(wanted, a.Str("stage")) || a.Str("stage") == "wish" {
			all = append(all, aspView(db, a, false, s))
		}
	}
	withFaded := faded == true || faded == "true" || stage == "all"
	wishes, fadedN := 0, 0
	var shown []*Obj
	for _, a := range all {
		if a.Str("stage") == "wish" {
			if a.Bool("faded") {
				fadedN++
			} else {
				wishes++
			}
		}
		if containsStr(wanted, a.Str("stage")) && (withFaded || !a.Bool("faded")) {
			shown = append(shown, a)
		}
	}
	sort.SliceStable(shown, func(i, j int) bool { return aspLess(shown[i], shown[j]) })
	list := []any{}
	for _, a := range shown {
		list = append(list, a)
	}
	return CloneObj(NewObj("aspirations", list, "wishes", float64(wishes), "faded", float64(fadedN), "zone", aspZone(db, s), "version", db.Get("version"))), nil
}

// Aspiration is GET /aspirations/{id}: in full.
func (r Reader) Aspiration(id any) (*Obj, error) {
	s := r.scope()
	db := aspDB(r.State)
	a, err := findAsp(db, id, s)
	if err != nil {
		return nil, err
	}
	return CloneObj(aspView(db, a, true, s)), nil
}

func candidates(db *Obj) []candidate {
	var out []candidate
	for _, a := range objs(db.Arr("aspirations")) {
		texts := append([]string{a.Str("title")}, strs(a.Get("phrasings"))...)
		out = append(out, candidate{a.Num("id"), a.Str("stage"), texts})
	}
	return out
}

// PreviewExpress is what saying text now would do, without writing anything.
func (r Reader) PreviewExpress(text any) (*Obj, error) {
	s := r.scope()
	db := aspDB(r.State)
	t := ""
	if text != nil {
		t = jsString(text)
	}
	if len(wordsOf(t).list) == 0 {
		return NewObj("match", nil, "days", 0.0, "saidToday", false, "promotes", false, "line", nil), nil
	}
	set := settingsOf(db)
	found := bestMatch(t, candidates(db), set.Num("match.similarity"))
	day := aspToday(db, s)
	need := set.Int("promote.days")
	if found == nil {
		return NewObj("match", nil, "days", 0.0, "saidToday", false, "promotes", need <= 1, "line", previewLine(nil, 0, false, need)), nil
	}
	asp, err := findAsp(db, found.id, s)
	if err != nil {
		return nil, err
	}
	ex := expressions(aspEvents(db, asp))
	dropped := asp.Str("stage") == "dropped"
	since := asp.Get("since")
	if dropped {
		since = day
	}
	days := 0
	if !dropped {
		days = len(saidDays(ex, day, since, set.Int("promote.window")))
	}
	saidToday := false
	if !dropped {
		for _, e := range ex {
			if e.Str("day") == day {
				saidToday = true
			}
		}
	}
	promotes := asp.Str("stage") == "wish" && !truthy(asp.Get("queued")) && !saidToday && days+1 >= need
	line := previewLine(asp, days, saidToday, need)
	if truthy(asp.Get("queued")) {
		line = fmt.Sprintf("A wish: “%s”, waiting its turn to be tested. It will be noted.", asp.Str("title"))
	}
	return NewObj("match", NewObj("id", asp.Get("id"), "title", asp.Get("title"), "stage", asp.Get("stage")),
		"days", float64(days), "saidToday", saidToday, "promotes", promotes, "line", line), nil
}

func timesText(n int) string {
	switch n {
	case 1:
		return "once"
	case 2:
		return "twice"
	}
	return fmt.Sprintf("on %d days", n)
}

func previewLine(asp *Obj, days int, saidToday bool, need int) string {
	if asp == nil {
		return fmt.Sprintf("A new wish. Said on %d different days, it becomes a pre-habit.", need)
	}
	title := asp.Str("title")
	switch asp.Str("stage") {
	case "prehabit":
		return fmt.Sprintf("Already a pre-habit: “%s”. It will be noted.", title)
	case "habit":
		return fmt.Sprintf("Already a habit: “%s”. It will be noted.", title)
	case "dropped":
		return fmt.Sprintf("“%s” was dropped. This brings it back as a wish.", title)
	}
	left := need - days
	if !saidToday {
		left--
	}
	today := ""
	if saidToday {
		today = ", today included"
	}
	before := fmt.Sprintf("A wish: “%s”. Said %s before%s", title, timesText(days), today)
	if left <= 0 {
		return before + "; this makes it a pre-habit."
	}
	more := fmt.Sprintf("%d more days", left)
	if left == 1 {
		more = "once more"
	}
	other := ""
	if saidToday {
		other = " on another day"
	}
	return fmt.Sprintf("%s; %s%s and it becomes a pre-habit.", before, more, other)
}

// ---------- expressing ----------

var endPunct = regexp.MustCompile(`[.!?]+$`)

func sameWords(a, b any) bool {
	return endPunct.ReplaceAllString(strings.ToLower(squash(a)), "") == endPunct.ReplaceAllString(strings.ToLower(squash(b)), "")
}

func addPhrasing(asp *Obj, text any) bool {
	if !truthy(text) {
		return false
	}
	for _, p := range asp.Arr("phrasings") {
		if sameWords(p, text) {
			return false
		}
	}
	list := append(append([]any{}, asp.Arr("phrasings")...), text)
	if len(list) > maxPhrasings {
		list = list[len(list)-maxPhrasings:]
	}
	asp.Set("phrasings", list)
	return true
}

// startRound starts the next round with plan, recording the settings it
// starts with: it keeps them to its end, whatever changes meanwhile.
func startRound(asp, plan *Obj, day string, settings *Obj) float64 {
	rounds := objs(asp.Arr("rounds"))
	n := 1.0
	if len(rounds) > 0 {
		n = rounds[len(rounds)-1].Num("n") + 1
	}
	asp.Set("plan", plan)
	asp.Set("queued", nil)
	push(asp, "rounds", NewObj("n", n, "plan", CloneObj(plan), "start", day, "end", roundEnd(day, plan),
		"outcome", nil, "closedOn", nil, "stopped", nil, "why", nil, "tuning", roundSnapshot(settings)))
	return n
}

func running(db *Obj) int {
	n := 0
	for _, a := range objs(db.Arr("aspirations")) {
		if a.Str("stage") == "prehabit" {
			n++
		}
	}
	return n
}

// startQueued starts the wishes waiting their turn, first queued first, while
// there is room for another pre-habit.
func startQueued(db *Obj, by, via string, s scope) []any {
	settings := settingsOf(db)
	var waiting []*Obj
	for _, a := range objs(db.Arr("aspirations")) {
		if a.Str("stage") == "wish" && truthy(a.Get("queued")) {
			waiting = append(waiting, a)
		}
	}
	sort.SliceStable(waiting, func(i, j int) bool {
		if c := localeCompare(waiting[i].Str("queued"), waiting[j].Str("queued")); c != 0 {
			return c < 0
		}
		return waiting[i].Num("id") < waiting[j].Num("id")
	})
	started := []any{}
	for _, asp := range waiting {
		if float64(running(db)) >= settings.Num("queue.max") {
			break
		}
		n := startRound(asp, nextPlan(asp, settings), aspToday(db, s), settings)
		asp.Set("stage", "prehabit")
		lifecycle(db, asp, "promote", []any{"from", "wish", "to", "prehabit", "round", n, "auto", true, "fromQueue", true}, s.now, by, via, "")
		touch(asp, s)
		started = append(started, asp.Get("id"))
	}
	return started
}

// closeRound closes the round under way. last is the last day it ran.
func closeRound(asp *Obj, outcome, day, last string, why any) {
	rounds := objs(asp.Arr("rounds"))
	if len(rounds) == 0 {
		return
	}
	round := rounds[len(rounds)-1]
	if truthy(round.Get("outcome")) {
		return
	}
	round.Set("outcome", outcome)
	round.Set("closedOn", day)
	if last < round.Str("end") {
		round.Set("stopped", last)
	} else {
		round.Set("stopped", nil)
	}
	if truthy(why) {
		round.Set("why", why)
	} else {
		round.Set("why", nil)
	}
}

func lifecycle(db, asp *Obj, kind string, fields []any, when int64, by, via, key string) *Obj {
	e := NewObj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", kind)
	for i := 0; i+1 < len(fields); i += 2 {
		e.Set(fields[i].(string), fields[i+1])
	}
	e.Set("at", ISO(when))
	e.Set("by", by)
	if via != "" {
		e.Set("via", via)
	}
	if key != "" {
		e.Set("key", key)
	}
	push(db, "events", e)
	return e
}

func touch(asp *Obj, s scope) {
	asp.Set("rev", asp.Num("rev")+1)
	asp.Set("updatedAt", ISO(s.now))
}

func newWish(db *Obj, said any, by, via string, s scope) *Obj {
	ts := ISO(s.now)
	text := ""
	if said != nil {
		text = jsString(said)
	}
	asp := NewObj("id", takeNext(db, "nextId"), "title", cut(titleOf(text), 120), "phrasings", []any{said},
		"stage", "wish", "note", nil, "plan", nil, "habitId", nil, "rounds", []any{},
		"since", nil, "queued", nil, "rev", 1.0, "createdBy", by)
	if via != "" {
		asp.Set("createdVia", via)
	}
	asp.Set("createdAt", ts)
	asp.Set("updatedAt", ts)
	asp.Set("keys", []any{})
	push(db, "aspirations", asp)
	return asp
}

// splitPhrasing takes a wording, and every time it was said, out of an
// aspiration it was wrongly counted towards, into a wish of its own.
func splitPhrasing(db, asp *Obj, text any, by, via string, s scope) (*Obj, error) {
	var moved []*Obj
	for _, e := range objs(db.Arr("events")) {
		if jsSame(e.Get("aspiration"), asp.Get("id")) && e.Str("kind") == "express" && sameWords(e.Get("text"), text) {
			moved = append(moved, e)
		}
	}
	if len(moved) == 0 {
		return nil, coded("not_found", "“%s” was never counted towards “%s”.", jsString(text), asp.Str("title"))
	}
	wish := newWish(db, moved[0].Get("text"), by, via, s)
	for _, e := range moved {
		e.Set("aspiration", wish.Get("id"))
	}
	kept := []any{}
	for _, p := range asp.Arr("phrasings") {
		if !sameWords(p, text) {
			kept = append(kept, p)
		}
	}
	asp.Set("phrasings", kept)
	lifecycle(db, asp, "split", []any{"into", wish.Get("id"), "text", moved[0].Get("text")}, s.now, by, via, "")
	lifecycle(db, wish, "split", []any{"from", asp.Get("id"), "text", moved[0].Get("text")}, s.now, by, via, "")
	touch(asp, s)
	return wish, nil
}

func expressed(db, asp, event *Obj, matched bool, s scope) any {
	if !s.live {
		return nil
	}
	view := aspView(db, asp, false, s)
	created, revived := truthy(event.Get("created")), truthy(event.Get("revived"))
	promoted, queued := truthy(event.Get("promoted")), truthy(event.Get("queued"))
	days := view.Obj("said").Int("days")
	return NewObj("aspiration", view, "matched", matched, "created", created, "revived", revived, "promoted", promoted,
		"queued", queued, "days", float64(days), "message", expressLine(view, created, revived, promoted, queued, days))
}

// expressLine is the result in one sentence, for Claude to repeat and the
// clients to show.
func expressLine(asp *Obj, created, revived, promoted, queued bool, days int) string {
	need := 3
	if v, ok := asp.Obj("said").Get("needed").(float64); ok {
		need = int(v)
	}
	title := fmt.Sprintf("“%s”", asp.Str("title"))
	switch {
	case promoted:
		return fmt.Sprintf("%s has now been said on %d different days, so it is a pre-habit: %s, starting today.", title, days, planLine(asp.Obj("plan")))
	case queued:
		return fmt.Sprintf("%s has now been said on %d different days. It is next in line to be tested, once a pre-habit running now finishes.", title, days)
	case asp.Str("stage") == "wish" && truthy(asp.Get("queued")):
		return title + " is waiting its turn to be tested. Noted."
	case asp.Str("stage") == "prehabit":
		return fmt.Sprintf("%s is already a pre-habit (%s). Noted.", title, asp.Obj("round").Str("line"))
	case asp.Str("stage") == "habit":
		return title + " is already a habit. Noted."
	}
	left := need - days
	rest := fmt.Sprintf("%d more days and it becomes a pre-habit.", left)
	if left == 1 {
		rest = "one more day and it becomes a pre-habit."
	}
	switch {
	case created:
		return fmt.Sprintf("A new wish: %s. Said once; %s", title, rest)
	case revived:
		return fmt.Sprintf("%s is a wish again, with its history kept. Said once since; %s", title, rest)
	}
	many := fmt.Sprintf("%d different days", days)
	if days == 1 {
		many = "1 day"
	}
	return fmt.Sprintf("%s is a wish, said on %s; %s", title, many, rest)
}

// nextPlan is the plan a new round starts from: the one it last had, or, never
// tested, the settings' default.
func nextPlan(asp, settings *Obj) *Obj {
	if asp.Obj("plan") != nil {
		return revisedBase(asp, settings)
	}
	return planFrom(settings)
}

// revisedBase is what a revision starts from: the plan it had, except that a
// part of the bar left at the default the last round started with takes the
// default now.
func revisedBase(asp, settings *Obj) *Obj {
	rounds := objs(asp.Arr("rounds"))
	var then *Obj
	if len(rounds) > 0 {
		then = rounds[len(rounds)-1].Obj("tuning")
	}
	plan := asp.Obj("plan")
	if then == nil {
		return plan
	}
	bar := CloneObj(orObj(plan.Obj("bar")))
	now := barFrom(settings)
	for _, field := range now.Keys() {
		key := "bar." + field
		if then.Has(key) && jsSame(bar.Get(field), then.Get(key)) {
			bar.Set(field, now.Get(field))
		}
	}
	return withField(plan, "bar", bar)
}

// ---------- the kinds ----------

func init() {
	defineKind("asp.express", Kind{Domains: []string{"aspirations"}, Apply: applyExpress})
	defineKind("asp.promote", Kind{Domains: []string{"aspirations"}, Apply: applyPromote})
	defineKind("asp.revise", Kind{Domains: []string{"aspirations"}, Apply: applyRevise})
	defineKind("asp.graduate", Kind{Domains: []string{"aspirations"}, Apply: applyGraduate})
	defineKind("asp.drop", Kind{Domains: []string{"aspirations"}, Apply: applyDrop})
	defineKind("asp.delete", Kind{Domains: []string{"aspirations"}, Apply: applyAspDelete})
	defineKind("asp.set", Kind{Domains: []string{"aspirations"}, Apply: applyAspSet})
	defineKind("asp.attempt", Kind{Domains: []string{"aspirations"}, Apply: applyAttempt})
	defineKind("asp.undo", Kind{Domains: []string{"aspirations"}, Apply: applyAspUndo})
}

func keyed(db *Obj, key, kind string) *Obj {
	if key == "" {
		return nil
	}
	for _, e := range objs(db.Arr("events")) {
		if e.Str("key") == key && (kind == "" || e.Str("kind") == kind) {
			return e
		}
	}
	return nil
}

// invalidTime is what JavaScript says of a day worked out from a time that isn't one.
var invalidTime = &TodoError{"Invalid time value"}

func applyExpress(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	said := p.Get("text")
	saidText := ""
	if said != nil {
		saidText = jsString(said)
	}
	if rep := keyed(db, c.Key, "express"); rep != nil {
		asp, err := findAsp(db, rep.Get("aspiration"), s)
		if err != nil {
			return nil, err
		}
		return unchanged{expressed(db, asp, rep, !truthy(rep.Get("created")), s)}, nil
	}
	if c.Live {
		when, zone, named, err := moment(NewObj("at", p.Get("at"), "zone", p.Get("zone")), s, func() string { return aspZone(db, s) })
		if err != nil {
			return nil, err
		}
		p.Set("at", ISO(when))
		p.Set("zone", zone)
		if named {
			p.Set("named", true)
		}
	}
	when, ok := parseTime(p.Get("at"))
	if !ok {
		return nil, invalidTime
	}
	zone := p.Str("zone")
	named := truthy(p.Get("named"))
	day := HabitDay(when, zone, ruleDayStart)
	settings := settingsOf(db)
	var asp *Obj
	matched := false
	var found *match
	if p.Has("id") {
		a, err := findAsp(db, p.Get("id"), s)
		if err != nil {
			return nil, err
		}
		asp, matched = a, true
	} else {
		found = bestMatch(saidText, candidates(db), settings.Num("match.similarity"))
		if found != nil {
			a, err := findAsp(db, found.id, s)
			if err != nil {
				return nil, err
			}
			asp, matched = a, true
		}
	}
	var merged, corrected *Obj
	created, revived := false, false
	if asp == nil {
		asp = newWish(db, said, c.By, c.Via, s)
		created = true
	} else {
		changed := addPhrasing(asp, said)
		if changed && found != nil {
			merged = NewObj("score", found.score, "with", found.text)
		}
		if changed && found == nil && truthy(said) {
			threshold := settings.Num("match.similarity")
			mine := wordsOf(saidText)
			best := 0.0
			texts := []any{asp.Get("title")}
			for _, x := range asp.Arr("phrasings") {
				if !jsSame(x, said) {
					texts = append(texts, x)
				}
			}
			for _, t := range texts {
				tt := ""
				if t != nil {
					tt = jsString(t)
				}
				best = math.Max(best, similarity(mine, wordsOf(tt), threshold).score)
			}
			if best > 0 && best < threshold {
				corrected = NewObj("score", best)
			}
		}
		if asp.Str("stage") == "dropped" {
			lifecycle(db, asp, "revive", []any{"from", "dropped", "to", "wish", "day", day}, when, c.By, c.Via, "")
			asp.Set("stage", "wish")
			asp.Set("since", day)
			revived = true
			changed = true
		}
		if changed {
			touch(asp, s)
		}
	}
	event := NewObj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", "express", "text", said, "day", day,
		"at", ISO(when), "zone", p.Get("zone"), "by", c.By)
	if c.Via != "" {
		event.Set("via", c.Via)
	}
	if created {
		event.Set("created", true)
	}
	if revived {
		event.Set("revived", true)
	}
	if merged != nil {
		event.Set("merged", merged)
	}
	if corrected != nil {
		event.Set("corrected", corrected)
	}
	if c.Key != "" {
		event.Set("key", c.Key)
	}
	push(db, "events", event)
	if named {
		noteZone(db, zone, when)
	}
	if asp.Str("stage") == "wish" && !truthy(asp.Get("queued")) {
		now := aspToday(db, s)
		days := len(saidDays(expressions(aspEvents(db, asp)), now, asp.Get("since"), settings.Int("promote.window")))
		if float64(days) >= settings.Num("promote.days") {
			if float64(running(db)) >= settings.Num("queue.max") {
				// Too many trials at once is the usual way they all fail: this one waits its turn.
				asp.Set("queued", now)
				lifecycle(db, asp, "queue", []any{"day", now, "ahead", float64(running(db))}, s.now, c.By, c.Via, "")
				event.Set("queued", true)
			} else {
				n := startRound(asp, nextPlan(asp, settings), now, settings)
				lifecycle(db, asp, "promote", []any{"from", "wish", "to", "prehabit", "round", n, "auto", true}, s.now, c.By, c.Via, "")
				asp.Set("stage", "prehabit")
				event.Set("promoted", true)
			}
			if !created {
				touch(asp, s)
			}
		}
	}
	return expressed(db, asp, event, matched, s), nil
}

func applyPromote(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if keyed(db, c.Key, "") != nil {
		return unchanged{aspView(db, asp, false, s)}, nil
	}
	if err := checkAspRev(db, asp, c.IfRev, s); err != nil {
		return nil, err
	}
	switch asp.Str("stage") {
	case "prehabit":
		return nil, coded("already", `"%s" is already a pre-habit. Revise its plan instead.`, asp.Str("title"))
	case "habit":
		return nil, coded("already", `"%s" is already a habit.`, asp.Str("title"))
	}
	settings := settingsOf(db)
	next, err := CleanPlan(p.Get("plan"), nextPlan(asp, settings))
	if err != nil {
		return nil, err
	}
	from := asp.Get("stage")
	day := aspToday(db, s)
	ex := expressions(aspEvents(db, asp))
	since, _ := asp.Get("since").(string)
	times := 0
	for _, e := range ex {
		if !truthy(asp.Get("since")) || e.Str("day") >= since {
			times++
		}
	}
	saidNow := NewObj("days", float64(len(saidDays(ex, day, asp.Get("since"), settings.Int("promote.window")))), "times", float64(times), "needed", settings.Get("promote.days"))
	n := startRound(asp, next, day, settings)
	asp.Set("stage", "prehabit")
	lifecycle(db, asp, "promote", []any{"from", from, "to", "prehabit", "round", n, "said", saidNow}, s.now, c.By, c.Via, c.Key)
	touch(asp, s)
	return aspView(db, asp, false, s), nil
}

func applyRevise(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if keyed(db, c.Key, "") != nil {
		return unchanged{aspView(db, asp, false, s)}, nil
	}
	if err := checkAspRev(db, asp, c.IfRev, s); err != nil {
		return nil, err
	}
	if asp.Str("stage") != "prehabit" {
		return nil, coded("not_prehabit", `"%s" is not a pre-habit, so it has no round to revise.`, asp.Str("title"))
	}
	settings := settingsOf(db)
	next, err := CleanPlan(p.Get("plan"), revisedBase(asp, settings))
	if err != nil {
		return nil, err
	}
	day := aspToday(db, s)
	reason := cut(squash(p.Get("why")), 300)
	closeRound(asp, "revised", day, AddDays(day, -1), reason)
	n := startRound(asp, next, day, settings)
	fields := []any{"round", n}
	if reason != "" {
		fields = append(fields, "why", reason)
	}
	lifecycle(db, asp, "revise", fields, s.now, c.By, c.Via, c.Key)
	touch(asp, s)
	return aspView(db, asp, false, s), nil
}

// madeBefore is the habit a graduation made, as it is now; just its id if it
// has since been deleted.
func madeBefore(state *Obj, id any, s scope) *Obj {
	db := habitsDB(state)
	if h, err := findHabit(db, id, s); err == nil {
		return CloneObj(habitView(db, h, s))
	}
	return NewObj("id", id)
}

// GraduationInput checks the habit a graduation is asked to make, before it is sent.
func GraduationInput(habit any) (*Obj, error) {
	if habit == nil {
		return NewObj(), nil
	}
	in, ok := habit.(*Obj)
	if !ok {
		return nil, &TodoError{`The habit must be an object, for example { "name": "Typing" }.`}
	}
	if err := onlyKeys("habit", in, gradFields); err != nil {
		return nil, err
	}
	return in, nil
}

func applyGraduate(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if rep := keyed(db, c.Key, "graduate"); rep != nil {
		return unchanged{NewObj("aspiration", aspView(db, asp, false, s), "habit", madeBefore(state, rep.Get("habit"), s))}, nil
	}
	if err := checkAspRev(db, asp, c.IfRev, s); err != nil {
		return nil, err
	}
	round := currentRound(asp)
	day := aspToday(db, s)
	// Whether the bar is met, and the habit it makes, are decided where it graduates.
	if c.Live {
		if round == nil {
			return nil, coded("not_prehabit", `"%s" is not a pre-habit, so there is nothing to graduate.`, asp.Str("title"))
		}
		a := analyzeRound(round, roundEvents(aspEvents(db, asp), round), day, asp.Str("title"))
		var unmet []*Obj
		for _, r := range objs(a.check.Arr("requirements")) {
			if !r.Bool("met") {
				unmet = append(unmet, r)
			}
		}
		if len(unmet) > 0 && !truthy(p.Get("force")) {
			var texts []string
			for _, r := range unmet {
				texts = append(texts, r.Str("text"))
			}
			e := coded("bar_not_met", `"%s" hasn’t met its bar yet: %s`, asp.Str("title"), strings.Join(texts, " "))
			e.Check = a.check
			return nil, e
		}
		in := NewObj("name", a.suggested.Get("name"), "schedule", a.suggested.Get("schedule"))
		if h := p.Obj("habit"); h != nil {
			for _, k := range h.Keys() {
				in.Set(k, h.Get(k))
			}
		}
		fields, err := HabitFields(in)
		if err != nil {
			return nil, err
		}
		p.Set("fields", fields)
		p.Set("round", round.Get("n"))
		p.Set("note", a.suggested.Get("note"))
		if len(unmet) > 0 {
			ids := []any{}
			for _, r := range unmet {
				ids = append(ids, r.Get("id"))
			}
			p.Set("unmet", ids)
		}
		p.Delete("habit")
	}
	made, err := makeHabit(state, p.Obj("fields"), c.By, c.Via, fmt.Sprintf("aspiration-%s-round-%s", jsString(asp.Get("id")), jsUndef(p.Get("round"), p.Has("round"))), s)
	if err != nil {
		return nil, err
	}
	if u, ok := made.(unchanged); ok {
		made = u.value
	} else {
		c.Touch("habits")
	}
	habit, _ := made.(*Obj)
	// Dropped or graduated on another device first: the habit made here stays,
	// since a habit the owner made isn't taken away by a sync, and the
	// aspiration is left as the other device left it.
	if round == nil || !jsSame(round.Get("n"), p.Get("round")) {
		return NewObj("aspiration", aspView(db, asp, false, s), "habit", habit), nil
	}
	closeRound(asp, "graduated", day, day, p.Get("note"))
	asp.Set("stage", "habit")
	asp.Set("habitId", habit.Get("id"))
	fields := []any{"round", round.Get("n"), "habit", habit.Get("id"), "day", day}
	if p.Has("unmet") {
		fields = append(fields, "forced", p.Get("unmet"))
	}
	lifecycle(db, asp, "graduate", fields, s.now, c.By, c.Via, c.Key)
	touch(asp, s)
	started := startQueued(db, c.By, c.Via, s)
	out := NewObj("aspiration", aspView(db, asp, false, s), "habit", habit)
	if len(started) > 0 {
		out.Set("started", started)
	}
	return out, nil
}

func applyDrop(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if keyed(db, c.Key, "") != nil {
		return unchanged{aspView(db, asp, false, s)}, nil
	}
	if err := checkAspRev(db, asp, c.IfRev, s); err != nil {
		return nil, err
	}
	if asp.Str("stage") == "dropped" {
		return unchanged{aspView(db, asp, false, s)}, nil
	}
	day := aspToday(db, s)
	reason := cut(squash(p.Get("why")), 300)
	if asp.Str("stage") == "prehabit" {
		closeRound(asp, "dropped", day, day, reason)
	}
	fields := []any{"from", asp.Get("stage"), "to", "dropped"}
	if reason != "" {
		fields = append(fields, "why", reason)
	}
	lifecycle(db, asp, "drop", fields, s.now, c.By, c.Via, c.Key)
	asp.Set("stage", "dropped")
	asp.Set("queued", nil)
	touch(asp, s)
	startQueued(db, c.By, c.Via, s)
	return aspView(db, asp, false, s), nil
}

func applyAspDelete(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if err := checkAspRev(db, asp, c.IfRev, s); err != nil {
		return nil, err
	}
	kept := []any{}
	for _, a := range db.Arr("aspirations") {
		if a != any(asp) {
			kept = append(kept, a)
		}
	}
	db.Set("aspirations", kept)
	events := []any{}
	for _, e := range objs(db.Arr("events")) {
		if !jsSame(e.Get("aspiration"), asp.Get("id")) {
			events = append(events, e)
		}
	}
	db.Set("events", events)
	if asp.Str("stage") == "prehabit" {
		startQueued(db, c.By, c.Via, s)
	}
	return NewObj("id", asp.Get("id"), "title", asp.Get("title")), nil
}

// AspirationEdit is the payload of an edit: the title, the note, or the bar of
// the round under way.
func AspirationEdit(id float64, patch *Obj) (*Obj, error) {
	if patch == nil {
		return nil, &TodoError{`An edit must be an object, for example { "title": "Type faster" }.`}
	}
	fields := NewObj()
	if patch.Has("title") {
		t := cut(squash(patch.Get("title")), 120)
		if t == "" {
			return nil, &TodoError{"An aspiration needs a title."}
		}
		fields.Set("title", t)
	}
	if patch.Has("note") {
		fields.Set("note", orNull(cut(squash(patch.Get("note")), 1000)))
	}
	p := NewObj("aspiration", id, "fields", fields)
	if patch.Has("bar") {
		p.Set("bar", patch.Get("bar"))
	}
	return p, nil
}

func applyAspSet(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if c.Key != "" && hasKey(asp, c.Key) {
		return unchanged{aspView(db, asp, false, s)}, nil
	}
	if err := checkAspRev(db, asp, c.IfRev, s); err != nil {
		return nil, err
	}
	var bar *Obj
	if p.Has("bar") {
		round := currentRound(asp)
		if round == nil {
			return nil, coded("not_prehabit", `"%s" is not a pre-habit, so it has no bar to change.`, asp.Str("title"))
		}
		if bar, err = cleanBar(p.Get("bar"), round.Obj("plan").Obj("bar")); err != nil {
			return nil, err
		}
	}
	changed := false
	fields := p.Obj("fields")
	for _, f := range []string{"title", "note"} {
		if !fields.Has(f) || jsSame(fields.Get(f), asp.Get(f)) {
			continue
		}
		asp.Set(f, fields.Get(f))
		changed = true
	}
	if bar != nil {
		round := currentRound(asp)
		if !sameJSON(bar, round.Obj("plan").Get("bar")) {
			plan := withField(round.Obj("plan"), "bar", bar)
			round.Set("plan", plan)
			asp.Set("plan", plan)
			changed = true
		}
	}
	if !changed {
		return unchanged{aspView(db, asp, false, s)}, nil
	}
	touch(asp, s)
	remember(asp, c.Key)
	return aspView(db, asp, false, s), nil
}

// ---------- attempts ----------

func cleanConditions(value any) (*Obj, error) {
	if value == nil {
		return nil, nil
	}
	in, ok := value.(*Obj)
	if !ok {
		return nil, &TodoError{`"conditions" must be an object of names and true or false, for example { "slept well": true }.`}
	}
	out := NewObj()
	for _, raw := range in.Keys() {
		on, ok := in.Get(raw).(bool)
		if !ok {
			return nil, &TodoError{fmt.Sprintf(`Condition "%s" must be true or false.`, raw)}
		}
		name, err := cleanName("condition", raw, 40)
		if err != nil {
			return nil, err
		}
		out.Set(name, on)
	}
	if out.Len() > maxConditions {
		return nil, &TodoError{fmt.Sprintf("An attempt can note at most %d conditions.", maxConditions)}
	}
	if out.Len() == 0 {
		return nil, nil
	}
	return out, nil
}

func cleanAttemptTags(value any) ([]any, error) {
	tags := &wordSet{has: map[string]bool{}}
	for _, t := range listOf(value) {
		n, err := cleanName("tag", t, 30)
		if err != nil {
			return nil, err
		}
		tags.add(n)
	}
	if len(tags.list) > maxAspTags {
		return nil, &TodoError{fmt.Sprintf("An attempt can have at most %d tags.", maxAspTags)}
	}
	return strList(tags.list), nil
}

// AttemptInput checks an attempt before it is sent: { outcome, at, zone, date,
// place, conditions, tags, note }.
func AttemptInput(input any) (*Obj, error) {
	in, ok := input.(*Obj)
	if !ok {
		return nil, &TodoError{`An attempt must be an object, for example { "outcome": "done" }.`}
	}
	if err := onlyKeys("attempt", in, attemptFields); err != nil {
		return nil, err
	}
	if !containsStr(Outcomes, strings.ToLower(squash(in.Get("outcome")))) {
		return nil, badOutcome(in)
	}
	return in, nil
}

func badOutcome(in *Obj) error {
	shown := ""
	if v := in.Get("outcome"); v != nil {
		shown = jsString(v)
	}
	return &TodoError{fmt.Sprintf(`Invalid outcome "%s". Expected one of: %s`, shown, strings.Join(Outcomes, ", "))}
}

func applyAttempt(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	if rep := keyed(db, c.Key, "attempt"); rep != nil {
		return unchanged{NewObj("aspiration", aspView(db, asp, false, s), "attempt", rep)}, nil
	}
	return logInto(db, asp, p, c.By, c.Via, c.Key, c.Live, s)
}

// logInto logs an attempt inside a change. p is the event's payload: input as
// asked, checked and recorded as the attempt's fields, live; folding, the
// recorded fields. The round is the one the day falls in.
func logInto(db, asp, p *Obj, by, via, key string, live bool, s scope) (any, error) {
	if live {
		in, ok := p.Get("input").(*Obj)
		if !ok {
			return nil, &TodoError{"Cannot convert undefined or null to object"}
		}
		if err := onlyKeys("attempt", in, attemptFields); err != nil {
			return nil, err
		}
		outcome := strings.ToLower(squash(in.Get("outcome")))
		if !containsStr(Outcomes, outcome) {
			return nil, badOutcome(in)
		}
		place := cut(squash(in.Get("place")), 60)
		conditions, err := cleanConditions(in.Get("conditions"))
		if err != nil {
			return nil, err
		}
		tags, err := cleanAttemptTags(in.Get("tags"))
		if err != nil {
			return nil, err
		}
		note := cut(squash(in.Get("note")), 500)
		round := currentRound(asp)
		if round == nil {
			return nil, coded("not_prehabit", `"%s" is not a pre-habit, so there is nothing to log.`, asp.Str("title"))
		}
		when, zone, named, err := moment(in, s, func() string { return aspZone(db, s) })
		if err != nil {
			return nil, err
		}
		asked := in.Get("date")
		if asked == nil {
			asked = in.Get("day")
		}
		day, backfilled, err := aspCountedDay(when, zone, asked)
		if err != nil {
			return nil, err
		}
		if day < round.Str("start") || day > round.Str("end") {
			return nil, coded("outside_round", `Round %s of "%s" runs %s to %s; %s is outside it.`, jsString(round.Get("n")), asp.Str("title"), round.Str("start"), round.Str("end"), day)
		}
		plan := round.Obj("plan")
		if !asks(plan, day) && plan.Obj("schedule").Str("kind") != "weekly" {
			return nil, coded("not_asked", `The plan for "%s" doesn’t ask for %s.`, asp.Str("title"), day)
		}
		p.Delete("input")
		p.Set("outcome", outcome)
		p.Set("day", day)
		p.Set("at", ISO(when))
		p.Set("zone", zone)
		if named {
			p.Set("named", true)
		}
		if backfilled {
			p.Set("backfilled", true)
		}
		if place != "" {
			p.Set("place", place)
		}
		if conditions != nil {
			p.Set("conditions", conditions)
		}
		if len(tags) > 0 {
			p.Set("tags", tags)
		}
		if note != "" {
			p.Set("note", note)
		}
	}
	var round *Obj
	if asp.Str("stage") == "prehabit" {
		day := p.Get("day")
		round = findLast(objs(asp.Arr("rounds")), func(r *Obj) bool {
			d, ok := day.(string)
			return ok && d >= r.Str("start") && d <= r.Str("end")
		})
	}
	if round == nil {
		return nil, coded("outside_round", `No round of "%s" takes in %s.`, asp.Str("title"), jsUndef(p.Get("day"), p.Has("day")))
	}
	attempt := NewObj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", "attempt", "round", round.Get("n"),
		"outcome", p.Get("outcome"), "day", p.Get("day"), "at", p.Get("at"), "zone", p.Get("zone"))
	for _, k := range []string{"place", "conditions", "tags", "note"} {
		if truthy(p.Get(k)) {
			attempt.Set(k, p.Get(k))
		}
	}
	attempt.Set("by", by)
	if via != "" {
		attempt.Set("via", via)
	}
	if truthy(p.Get("backfilled")) {
		attempt.Set("backfilled", true)
	}
	if key != "" {
		attempt.Set("key", key)
	}
	push(db, "events", attempt)
	if truthy(p.Get("named")) {
		when, ok := parseTime(p.Get("at"))
		if !ok {
			when = math.MinInt64
		}
		noteZone(db, p.Str("zone"), when)
	}
	return NewObj("aspiration", aspView(db, asp, false, s), "attempt", attempt), nil
}

func applyAspUndo(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := aspDB(state)
	asp, err := findAsp(db, p.Get("aspiration"), s)
	if err != nil {
		return nil, err
	}
	nothing := func() (any, error) {
		return unchanged{NewObj("aspiration", aspView(db, asp, false, s), "undone", []any{})}, nil
	}
	if keyed(db, c.Key, "") != nil {
		return nothing()
	}
	events := aspEvents(db, asp)
	undone := undoneSet(events)
	var standing []*Obj
	for _, e := range events {
		if e.Str("kind") == "attempt" && !undone[e.Num("id")] {
			standing = append(standing, e)
		}
	}
	if c.Live {
		in, ok := p.Get("input").(*Obj)
		if !ok {
			return nil, &TodoError{`Say what to take back, for example { "attempts": [12] } or { "date": "today" }.`}
		}
		when, zone, _, err := moment(in, s, func() string { return aspZone(db, s) })
		if err != nil {
			return nil, err
		}
		var targets []*Obj
		if in.Has("attempts") || in.Has("keys") {
			var ids []float64
			for _, x := range listOf(in.Get("attempts")) {
				ids = append(ids, jsNumber(x))
			}
			var keys []string
			for _, x := range listOf(in.Get("keys")) {
				keys = append(keys, jsString(x))
			}
			for _, e := range standing {
				hit := false
				for _, id := range ids {
					if e.Num("id") == id {
						hit = true
					}
				}
				if hit || (e.Str("key") != "" && containsStr(keys, e.Str("key"))) {
					targets = append(targets, e)
				}
			}
		} else {
			round := currentRound(asp)
			asked := in.Get("date")
			if asked == nil {
				asked = in.Get("day")
			}
			day, _, err := aspCountedDay(when, zone, asked)
			if err != nil {
				return nil, err
			}
			for _, e := range standing {
				if e.Str("day") == day && (round == nil || jsSame(e.Get("round"), round.Get("n"))) {
					targets = append(targets, e)
				}
			}
		}
		if len(targets) == 0 {
			return nothing()
		}
		p.Delete("input")
		p.Set("at", ISO(when))
		ids := []any{}
		for _, e := range targets {
			ids = append(ids, e.Get("id"))
		}
		p.Set("targets", ids)
	}
	targets := []any{}
	for _, raw := range p.Arr("targets") {
		var n any = jsNumber(raw)
		if f := n.(float64); f < 0 && f == math.Trunc(f) {
			n = float64(s.ref("aev", int(f)))
		}
		for _, e := range standing {
			if jsSame(e.Get("id"), n) {
				targets = append(targets, n)
				break
			}
		}
	}
	if len(targets) == 0 {
		return nothing()
	}
	e := NewObj("id", takeNext(db, "nextEventId"), "aspiration", asp.Get("id"), "kind", "undo", "targets", targets, "at", p.Get("at"), "by", c.By)
	if c.Via != "" {
		e.Set("via", c.Via)
	}
	if c.Key != "" {
		e.Set("key", c.Key)
	}
	push(db, "events", e)
	return NewObj("aspiration", aspView(db, asp, false, s), "undone", targets), nil
}
