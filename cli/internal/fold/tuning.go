package fold

import (
	"fmt"
	"math"
	"regexp"
	"strings"
)

// The settings of aspirations: each number the feature decides with, as a named
// parameter the owner can change and see the history of. The Go port of
// src/tuning.js. The values in use live in aspirations.tuning: { values,
// history, nextChange }, where values holds only what differs from the default.
// A round keeps the values it started with to its end.

var TuningSources = []string{"owner", "feedback", "claude"}

// param is one setting. obj is how it reads in the settings view, its fields in
// the order src/tuning.js writes them.
type param struct {
	key, kind, unit, tune, applies string
	def                            any
	min, max, step                 float64
	choices                        []string
	obj                            *Obj
}

func intParam(key, label string, def, lo, hi, step float64, unit, tune, applies, what string) param {
	return numParam("int", key, label, def, lo, hi, step, unit, tune, applies, what)
}

func numParam(kind, key, label string, def, lo, hi, step float64, unit, tune, applies, what string) param {
	return param{key: key, kind: kind, unit: unit, tune: tune, applies: applies, def: def, min: lo, max: hi, step: step,
		obj: NewObj("key", key, "label", label, "kind", kind, "default", def, "min", lo, "max", hi, "step", step, "unit", unit, "tune", tune, "applies", applies, "what", what)}
}

func choiceParam(key, label, def string, choices []string, tune, applies, what string) param {
	return param{key: key, kind: "choice", tune: tune, applies: applies, def: def, choices: choices,
		obj: NewObj("key", key, "label", label, "kind", "choice", "default", def, "choices", strList(choices), "unit", nil, "tune", tune, "applies", applies, "what", what)}
}

func boolParam(key, label string, def bool, tune, applies, what string) param {
	return param{key: key, kind: "bool", tune: tune, applies: applies, def: def,
		obj: NewObj("key", key, "label", label, "kind", "bool", "default", def, "unit", nil, "tune", tune, "applies", applies, "what", what)}
}

// Params are the settings, in the order they are shown.
var Params = []param{
	intParam("promote.days", "Days said before testing", 3, 1, 7, 1, "days", "feedback", "promotion",
		"How many different days a wish must be said on, within the window, before it becomes a pre-habit."),
	intParam("promote.window", "Window for those days", 60, 15, 180, 15, "days", "hand", "promotion",
		"The days a wish was said on count only within this many days of today."),
	intParam("queue.max", "Pre-habits at once", 2, 1, 5, 1, "pre-habits", "hand", "promotion",
		"At most this many pre-habits run at once. A wish promoted beyond that waits its turn, and starts when one finishes."),
	intParam("wish.fade", "Wishes fade after", 60, 0, 365, 15, "days", "hand", "now",
		"A wish not said again for this many days fades from the list of wishes. It is kept, not deleted, and saying it again brings it back. 0: never."),
	numParam("number", "match.similarity", "Wish matching", 0.5, 0.3, 0.8, 0.05, "share of words", "learned", "now",
		"How many of their words two wordings must share to count as the same wish. Learned from corrections, never asked about."),
	intParam("round.length", "Round length", 14, 7, 42, 7, "days", "feedback", "round",
		"How long a new pre-habit’s first round runs."),
	intParam("round.perWeek", "Attempts a week", 7, 1, 7, 1, "days a week", "feedback", "round",
		"How often a new pre-habit asks for an attempt: 7 is every day, fewer is that many days a week, whichever they are."),
	numParam("number", "bar.minRate", "Graduation rate", 0.8, 0.5, 0.95, 0.05, "share", "feedback", "round",
		"The share of the days asked for that must be done for a round to graduate."),
	intParam("bar.minAttempts", "Fewest days counted", 10, 3, 30, 1, "days", "hand", "round",
		"A round can graduate only once at least this many days have counted: a rate over a few tries is noise."),
	choiceParam("count.unlogged", "Days with nothing logged", "missed", Unlogged, "feedback", "round",
		"Whether a day asked for that ends with nothing logged counts as missed, or is left out of the rate (skipped)."),
	choiceParam("bar.anchor", "Anchor required", "none", Anchors, "hand", "round",
		"Whether graduating also needs the successes to share a place, a time, a cue, either one, or both a place and a time."),
	numParam("number", "bar.anchorShare", "Anchor share", 0.7, 0.5, 0.95, 0.05, "share", "hand", "round",
		"When an anchor is required, the share of successes it must hold."),
	intParam("bar.windowMinutes", "Time window", 30, 10, 90, 5, "minutes either side", "hand", "round",
		"How near one time successes must be to count as the same time of day."),
	intParam("bar.maxWindows", "Times of day", 3, 1, 6, 1, "windows", "hand", "round",
		"A time anchor may be spread over at most this many times of day."),
	boolParam("reminder.on", "Pre-habit reminders", true, "hand", "now",
		"Whether a pre-habit with an intended time reminds you of it."),
	intParam("reminder.lead", "Remind before", 0, 0, 60, 5, "minutes", "hand", "now",
		"How long before a pre-habit’s intended time the reminder comes."),
	intParam("questions.perDay", "Questions a day", 1, 0, 3, 1, "questions", "hand", "now",
		"At most this many feedback questions are shown a day. 0 asks none."),
	boolParam("questions.paused", "Pause all questions", false, "hand", "now",
		"Asks no feedback questions at all until turned off."),
	boolParam("tuning.auto", "Apply small changes automatically", false, "hand", "now",
		"Applies a proposed one-step change on its own, with a notice and an undo, instead of waiting for you to accept it."),
}

func paramOf(key any) (*param, error) {
	k := jsText(key)
	for i := range Params {
		if Params[i].key == k {
			return &Params[i], nil
		}
	}
	keys := make([]string, len(Params))
	for i, p := range Params {
		keys[i] = p.key
	}
	return nil, &TodoError{fmt.Sprintf(`Unknown setting "%s". Settings: %s.`, k, strings.Join(keys, ", "))}
}

func round4(v float64) float64 { return jsRound(v*1e4) / 1e4 }

// jsSame is === for the values a setting holds.
func jsSame(a, b any) bool {
	switch x := a.(type) {
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case nil:
		return b == nil
	}
	return false
}

// checkValue is a value for a setting, checked against its kind, bounds and step.
func checkValue(key any, value any) (any, error) {
	p, err := paramOf(key)
	if err != nil {
		return nil, err
	}
	k := p.key
	switch p.kind {
	case "bool":
		if _, ok := value.(bool); !ok {
			return nil, &TodoError{fmt.Sprintf(`"%s" must be true or false.`, k)}
		}
		return value, nil
	case "choice":
		v := ""
		if value != nil {
			v = strings.ToLower(strings.TrimSpace(jsString(value)))
		}
		if !containsStr(p.choices, v) {
			return nil, &TodoError{fmt.Sprintf(`"%s" must be one of: %s.`, k, strings.Join(p.choices, ", "))}
		}
		return v, nil
	}
	lo, hi := formatNumber(p.min), formatNumber(p.max)
	v, ok := value.(float64)
	if !ok || math.IsInf(v, 0) || math.IsNaN(v) {
		return nil, &TodoError{fmt.Sprintf(`"%s" must be a number from %s to %s.`, k, lo, hi)}
	}
	if p.kind == "int" && v != math.Trunc(v) {
		return nil, &TodoError{fmt.Sprintf(`"%s" must be a whole number from %s to %s.`, k, lo, hi)}
	}
	if v < p.min-1e-9 || v > p.max+1e-9 {
		unit := ""
		if p.unit != "" {
			unit = " (" + p.unit + ")"
		}
		return nil, &TodoError{fmt.Sprintf(`"%s" must be from %s to %s%s.`, k, lo, hi, unit)}
	}
	steps := (v - p.min) / p.step
	if math.Abs(steps-jsRound(steps)) > 1e-6 && v != p.max {
		return nil, &TodoError{fmt.Sprintf(`"%s" moves in steps of %s from %s.`, k, formatNumber(p.step), lo)}
	}
	if p.kind == "int" {
		return v, nil
	}
	return round4(v), nil
}

// stepFrom is the value one step from value in direction (+1 or -1), or nil
// past the bounds.
func stepFrom(key string, value any, direction int) any {
	p, err := paramOf(key)
	if err != nil || p.kind == "bool" {
		return nil
	}
	if p.kind == "choice" {
		i := -1
		for j, c := range p.choices {
			if jsSame(c, value) {
				i = j
			}
		}
		i += direction
		if i >= 0 && i < len(p.choices) {
			return p.choices[i]
		}
		return nil
	}
	v, _ := value.(float64)
	next := round4(v + float64(direction)*p.step)
	if next < p.min-1e-9 || next > p.max+1e-9 {
		return nil
	}
	return next
}

// settingsOf is every setting's value in force: what was set, else the default.
func settingsOf(db *Obj) *Obj {
	out := NewObj()
	for _, p := range Params {
		out.Set(p.key, p.def)
	}
	set := db.Obj("tuning").Obj("values")
	for _, k := range set.Keys() {
		if out.Has(k) {
			out.Set(k, set.Get(k))
		}
	}
	return out
}

// planFrom is the plan a new pre-habit starts with, from the settings.
func planFrom(s *Obj) *Obj {
	n := s.Num("round.perWeek")
	var schedule *Obj
	length := s.Get("round.length")
	if n >= 7 {
		schedule = NewObj("kind", "daily")
	} else {
		schedule = NewObj("kind", "weekly", "target", s.Get("round.perWeek"))
		length = math.Max(7, math.Ceil(s.Num("round.length")/7)*7)
	}
	return NewObj("schedule", schedule, "length", length, "time", nil, "place", nil, "conditions", []any{}, "cue", nil, "minimum", nil, "bar", barFrom(s))
}

func barFrom(s *Obj) *Obj {
	return NewObj("minRate", s.Get("bar.minRate"), "minAttempts", s.Get("bar.minAttempts"), "anchor", s.Get("bar.anchor"),
		"anchorShare", s.Get("bar.anchorShare"), "windowMinutes", s.Get("bar.windowMinutes"), "maxWindows", s.Get("bar.maxWindows"))
}

// roundSnapshot is what a round records of the settings it started with.
func roundSnapshot(s *Obj) *Obj {
	out := NewObj()
	for _, p := range Params {
		if p.applies == "round" {
			out.Set(p.key, s.Get(p.key))
		}
	}
	return out
}

var pluralS = regexp.MustCompile(`s\b`)

// formatValue is how a value reads: "80%", "14 days", "every day", "left out".
func formatValue(key string, value any) string {
	p, err := paramOf(key)
	if err != nil {
		return jsString(value)
	}
	n, isNum := value.(float64)
	switch {
	case p.kind == "bool":
		if truthy(value) {
			return "on"
		}
		return "off"
	case key == "count.unlogged":
		if value == "skipped" {
			return "left out"
		}
		return "counted as missed"
	case key == "round.perWeek":
		if isNum && n >= 7 {
			return "every day"
		}
		return jsString(value) + " days a week"
	case key == "wish.fade" && isNum && n == 0:
		return "never"
	case key == "reminder.lead" && isNum && n == 0:
		return "at the time"
	case p.kind == "choice":
		return jsString(value)
	case p.unit == "share" || p.unit == "share of words":
		return pct(n)
	case p.unit != "":
		unit := p.unit
		if isNum && n == 1 {
			if loc := pluralS.FindStringIndex(unit); loc != nil {
				unit = unit[:loc[0]] + unit[loc[1]:]
			}
		}
		return jsString(value) + " " + unit
	}
	return jsString(value)
}

// ---------- changing them ----------

// tuningOf is the tuning of a file, made if it isn't there yet.
func tuningOf(db *Obj) *Obj {
	t := db.Obj("tuning")
	if t == nil {
		t = NewObj("values", NewObj(), "history", []any{}, "nextChange", 1.0)
		db.Set("tuning", t)
	}
	if t.Get("values") == nil {
		t.Set("values", NewObj())
	}
	if t.Get("history") == nil {
		t.Set("history", []any{})
	}
	if t.Get("nextChange") == nil {
		t.Set("nextChange", 1.0)
	}
	return t
}

type changeOpts struct {
	reason   any
	source   any // nil when not given: "owner"
	by, via  string
	evidence any
	auto     bool
	undoes   any
}

// changeParam sets a value inside a change. Returns the history entry, or nil
// when the value is already that.
func changeParam(db *Obj, key, value any, o changeOpts, s scope) (*Obj, error) {
	p, err := paramOf(key)
	if err != nil {
		return nil, err
	}
	source := o.source
	if source == nil {
		source = "owner"
	}
	src, _ := source.(string)
	if _, isStr := source.(string); !isStr || !containsStr(TuningSources, src) {
		return nil, &TodoError{fmt.Sprintf(`Invalid source "%s". Expected one of: %s`, jsText(source), strings.Join(TuningSources, ", "))}
	}
	to, err := checkValue(p.key, value)
	if err != nil {
		return nil, err
	}
	from := settingsOf(db).Get(p.key)
	if jsSame(from, to) {
		return nil, nil
	}
	t := tuningOf(db)
	if jsSame(to, p.def) {
		t.Obj("values").Delete(p.key)
	} else {
		t.Obj("values").Set(p.key, to)
	}
	by := o.by
	if by == "" {
		by = "me"
	}
	reason := any(nil)
	if o.reason != nil {
		if r := cut(strings.TrimSpace(jsString(o.reason)), 500); r != "" {
			reason = r
		}
	}
	id := takeNext(t, "nextChange")
	entry := NewObj("id", id, "key", p.key, "from", from, "to", to, "reason", reason, "source", src, "by", by)
	if o.via != "" {
		entry.Set("via", o.via)
	}
	if truthy(o.evidence) {
		entry.Set("evidence", o.evidence)
	}
	if o.auto {
		entry.Set("auto", true)
	}
	if truthy(o.undoes) {
		entry.Set("undoes", o.undoes)
	}
	entry.Set("at", ISO(s.now))
	t.Set("history", append(t.Arr("history"), entry))
	// More room for pre-habits lets the wishes waiting start.
	if p.key == "queue.max" {
		startQueued(db, by, o.via, s)
	}
	return entry, nil
}

// settingsView is the settings as clients show them, without the proposals.
func settingsView(db *Obj) []any {
	values := settingsOf(db)
	history := objs(db.Obj("tuning").Arr("history"))
	out := []any{}
	for _, p := range Params {
		v := CloneObj(p.obj)
		value := values.Get(p.key)
		v.Set("value", value)
		v.Set("isDefault", jsSame(value, p.def))
		v.Set("shown", formatValue(p.key, value))
		v.Set("shownDefault", formatValue(p.key, p.def))
		mine := []any{}
		for _, h := range history {
			if h.Get("key") == p.key {
				mine = append(mine, h)
			}
		}
		v.Set("history", mine)
		out = append(out, v)
	}
	return out
}

func init() {
	defineKind("setting.set", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		db := state.Obj("aspirations")
		t := tuningOf(db)
		if c.Key != "" {
			for _, h := range objs(t.Arr("history")) {
				if h.Get("idem") == c.Key {
					return unchanged{NewObj("change", h, "settings", settingsOf(db))}, nil
				}
			}
		}
		change, err := changeParam(db, undefinedOr(p, "key"), p.Get("value"), changeOpts{reason: p.Get("reason"), source: undefinedOr(p, "source"), by: c.By, via: c.Via}, scopeOf(c))
		if err != nil {
			return nil, err
		}
		if change == nil {
			return unchanged{NewObj("change", nil, "settings", settingsOf(db))}, nil
		}
		if c.Key != "" {
			change.Set("idem", c.Key)
		}
		return NewObj("change", change, "settings", settingsOf(db)), nil
	}})
	defineKind("setting.reset", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		db := state.Obj("aspirations")
		changes := []any{}
		for _, x := range Params {
			change, err := changeParam(db, x.key, x.def, changeOpts{reason: "Reset all to default", source: undefinedOr(p, "source"), by: c.By, via: c.Via}, scopeOf(c))
			if err != nil {
				return nil, err
			}
			if change != nil {
				changes = append(changes, change)
			}
		}
		if len(changes) == 0 {
			return unchanged{NewObj("changes", changes, "settings", settingsOf(db))}, nil
		}
		return NewObj("changes", changes, "settings", settingsOf(db)), nil
	}})
	defineKind("setting.undo", Kind{Domains: []string{"aspirations"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		db := state.Obj("aspirations")
		t := tuningOf(db)
		var entry *Obj
		for _, h := range objs(t.Arr("history")) {
			if jsSame(h.Get("id"), p.Get("change")) {
				entry = h
				break
			}
		}
		if entry == nil {
			return nil, &TodoError{fmt.Sprintf("No settings change #%s.", jsUndef(p.Get("change"), p.Has("change")))}
		}
		for _, h := range objs(t.Arr("history")) {
			if jsSame(h.Get("undoes"), entry.Get("id")) {
				return unchanged{NewObj("change", nil, "settings", settingsOf(db))}, nil
			}
		}
		key := entry.Str("key")
		if !jsSame(settingsOf(db).Get(key), entry.Get("to")) {
			return nil, &TodoError{fmt.Sprintf(`"%s" has changed again since change #%s; change it directly instead.`, key, jsString(entry.Get("id")))}
		}
		change, err := changeParam(db, key, entry.Get("from"), changeOpts{reason: "Undid change #" + jsString(entry.Get("id")), source: "owner", by: c.By, via: c.Via, undoes: entry.Get("id")}, scopeOf(c))
		if err != nil {
			return nil, err
		}
		var v any
		if change != nil {
			v = change
		}
		return NewObj("change", v, "settings", settingsOf(db)), nil
	}})
}

// undefinedOr is a payload field, or nil when it isn't there: a default
// applies only then, not to a null (as a JavaScript default argument).
func undefinedOr(p *Obj, k string) any {
	if !p.Has(k) {
		return nil
	}
	if v := p.Get(k); v != nil {
		return v
	}
	return jsNull{}
}

// jsNull is a null that was given, where nil means "not given".
type jsNull struct{}

// jsText is String(v) where nil is undefined and jsNull is null.
func jsText(v any) string {
	switch v.(type) {
	case nil:
		return "undefined"
	case jsNull:
		return "null"
	}
	return jsString(v)
}
