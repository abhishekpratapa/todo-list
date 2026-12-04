package fakeserver

import (
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Aspirations, as much of them as the command-line client uses: wishes said
// and listed, pre-habits logged, revised, graduated and dropped, the settings
// and the questions; from API revision 9 on. The fake works nothing out the
// way the app does: a wish matches only a wording it already has, a round's
// numbers are what the test gave it plus what was logged since, and the
// checklist is the rate against the bar. The rules themselves are the app's,
// and the client is run against the real one in internal/integration.

// Aspiration is a wish, a pre-habit, a habit it became, or a dropped one.
type Aspiration struct {
	ID        int
	Title     string
	Phrasings []string
	Stage     string // wish, prehabit, habit or dropped
	Note      string
	SaidOn    []string // the days it was said on
	Queued    string
	Faded     bool
	HabitID   int
	Rev       int

	// The round under way, for a pre-habit.
	Round    int
	Start    string
	Length   int    // days
	Day      int    // which day of the round today is
	Done     int    // days done before today
	Missed   int    // days missed before today
	Today    string // what today has: "", done or missed
	Asked    bool   // the plan asks for today
	Past     string // what yesterday has: "", done or missed
	MinRate  float64
	Time     string
	Place    string
	Rounds   []map[string]any // earlier rounds, closed
	Attempts []map[string]any
}

// AddAspiration puts an aspiration in the fake: a wish said once today, or
// with edit, anything else. A pre-habit starts on day 1 of a 14-day round.
func (s *Server) AddAspiration(title, stage string, edit ...func(*Aspiration)) Aspiration {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextAspiration++
	a := &Aspiration{ID: s.nextAspiration, Title: title, Phrasings: []string{strings.ToLower(title)}, Stage: stage, SaidOn: []string{s.today()}, Rev: 1}
	if stage == "prehabit" {
		a.Round, a.Start, a.Length, a.Day, a.Asked, a.MinRate = 1, s.today(), 14, 1, true, 0.8
	}
	for _, fn := range edit {
		fn(a)
	}
	s.aspirations = append(s.aspirations, a)
	s.aspirationsChanged()
	return *a
}

// Answers returns the answers given to questions, as question id → choice.
func (s *Server) Answers() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]string{}
	for k, v := range s.answers {
		out[k] = v
	}
	return out
}

// AspirationAttempts is what has been logged for an aspiration and not taken back.
func (s *Server) AspirationAttempts(id int) []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if a := s.findAspiration(id); a != nil {
		return append([]map[string]any(nil), a.Attempts...)
	}
	return nil
}

// Setting is one of the fake's settings.
type Setting struct {
	Key     string
	Kind    string // int, number, bool or choice
	Value   any
	Default any
	Min     float64
	Max     float64
	Step    float64
	Unit    string // as the app's: days, share…; "" for none
}

func defaultSettings() []*Setting {
	return []*Setting{
		{Key: "promote.days", Kind: "int", Value: 3, Default: 3, Min: 1, Max: 7, Step: 1, Unit: "days"},
		{Key: "round.length", Kind: "int", Value: 14, Default: 14, Min: 7, Max: 42, Step: 7, Unit: "days"},
		{Key: "bar.minRate", Kind: "number", Value: 0.8, Default: 0.8, Min: 0.5, Max: 0.95, Step: 0.05, Unit: "share"},
		{Key: "questions.paused", Kind: "bool", Value: false, Default: false},
	}
}

// Proposal is a proposed change in the fake, as a test sets it up.
type Proposal struct {
	ID, Key, Evidence string
	To                any
}

// Question is a question due, as a test sets it up. Choices are id → label, in order.
type Question struct {
	ID, Ask, Text string
	Choices       [][2]string
}

func (s *Server) findAspiration(id int) *Aspiration {
	for _, a := range s.aspirations {
		if a.ID == id {
			return a
		}
	}
	return nil
}

func (s *Server) aspirationsChanged() {
	s.aspirationsVersion++
	msg := fmt.Sprintf("event: aspirations\ndata: {\"version\":%d,\"aspirations\":%d}\n\n", s.version, s.aspirationsVersion)
	for ch := range s.streams {
		select {
		case ch <- msg:
		default:
		}
	}
}

func rateOf(done, of int) any {
	if of == 0 {
		return nil
	}
	return math.Round(float64(done)/float64(of)*1e4) / 1e4
}

func (s *Server) aspirationView(a *Aspiration, full bool) map[string]any {
	out := map[string]any{
		"id": a.ID, "title": a.Title, "phrasings": a.Phrasings, "stage": a.Stage, "note": nil, "plan": nil, "planLine": nil,
		"bar": map[string]any{"minRate": 0.8, "minAttempts": 10, "anchor": "none"}, "habitId": nil, "queued": nil, "faded": a.Faded, "rev": a.Rev,
		"said": map[string]any{"days": len(a.SaidOn), "needed": 3, "window": 60, "times": len(a.SaidOn), "dates": a.SaidOn, "lastDay": a.SaidOn[len(a.SaidOn)-1]},
	}
	if a.Note != "" {
		out["note"] = a.Note
	}
	if a.HabitID != 0 {
		out["habitId"] = a.HabitID
	}
	if a.Queued != "" {
		out["queued"] = a.Queued
	}
	if a.Round > 0 {
		bar := map[string]any{"minRate": a.MinRate, "minAttempts": 3, "anchor": "none", "anchorShare": 0.7, "windowMinutes": 30, "maxWindows": 3}
		plan := map[string]any{"schedule": map[string]any{"kind": "daily"}, "length": a.Length, "time": nil, "place": nil, "cue": nil, "minimum": nil, "conditions": []string{}, "bar": bar}
		if a.Time != "" {
			plan["time"] = a.Time
		}
		if a.Place != "" {
			plan["place"] = a.Place
		}
		out["plan"], out["bar"] = plan, bar
		out["planLine"] = fmt.Sprintf("every day for %d days", a.Length)
	}
	if a.Stage != "prehabit" {
		if full {
			out["rounds"], out["attempts"] = a.Rounds, a.Attempts
		}
		return out
	}
	done, missed := a.Done, a.Missed
	switch a.Today {
	case "done":
		done++
	case "missed":
		missed++
	}
	rate := rateOf(done, done+missed)
	pct := "-"
	if r, ok := rate.(float64); ok {
		pct = fmt.Sprintf("%d%%", int(math.Round(r*100)))
	}
	complete := a.Day > a.Length
	line := fmt.Sprintf("Round %d · day %d of %d", a.Round, min(a.Day, a.Length), a.Length)
	if pct != "-" {
		line += " · " + pct
	}
	met := done+missed >= 3 && rate != nil && rate.(float64) >= a.MinRate
	requirements := []map[string]any{
		{"id": "complete", "met": complete, "text": fmt.Sprintf("The round is complete: day %d of %d.", min(a.Day, a.Length), a.Length)},
		{"id": "rate", "met": met, "text": fmt.Sprintf("A rate of %d%%: %d of %d.", int(a.MinRate*100), done, done+missed)},
	}
	check := map[string]any{"met": met && complete, "metNow": met, "requirements": requirements}
	round := map[string]any{
		"n": a.Round, "start": a.Start, "end": a.Start, "day": a.Day, "left": max(0, a.Length-a.Day), "complete": complete, "outcome": nil,
		"asked": done + missed, "done": done, "missed": missed, "missedLogged": missed, "unlogged": 0, "total": a.Length, "rate": rate,
		"met": met && complete, "canMeet": true, "calendar": strings.Repeat("d", done) + strings.Repeat("x", missed) + strings.Repeat("_", max(0, a.Length-done-missed)),
		"line": line, "plan": out["plan"], "check": check,
		"suggestion": map[string]any{"kind": "smaller", "text": "Make it smaller.", "plan": map[string]any{"length": 7}},
	}
	out["round"] = round
	out["today"] = map[string]any{"day": s.today(), "asked": a.Asked && !complete, "outcome": nilIfEmpty(a.Today)}
	out["yesterday"] = map[string]any{"day": s.yesterday(), "asked": a.Day > 1, "outcome": nilIfEmpty(a.Past)}
	out["remind"], out["lastPlace"] = nil, nil
	if full {
		this := map[string]any{}
		for k, v := range round {
			this[k] = v
		}
		this["conditions"] = []any{}
		this["suggestedHabit"] = map[string]any{"name": a.Title, "schedule": map[string]any{"kind": "daily", "slots": []map[string]any{{"name": "Morning", "remind": "08:30"}}}, "note": ""}
		out["rounds"] = append(append([]map[string]any{}, a.Rounds...), this)
		out["attempts"] = a.Attempts
	}
	return out
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

var aspirationRE = regexp.MustCompile(`^/aspirations/(\d+)(/(promote|revise|graduate|drop|attempts|undo))?$`)

// routeAspirations serves /aspirations. Called with the lock held.
func (s *Server) routeAspirations(w http.ResponseWriter, r *http.Request, path, via, key string, body func(...string) (map[string]any, error), fail func(error)) {
	if s.Revision < 9 {
		writeError(w, 404, "not_found", "No such endpoint.", nil) // an app from before aspirations
		return
	}
	if s.settings == nil {
		s.settings = defaultSettings()
	}
	switch {
	case path == "/aspirations" && r.Method == "GET":
		stage := r.URL.Query().Get("stage")
		wanted := map[string]bool{"prehabit": true, "habit": true}
		if stage == "all" {
			wanted = map[string]bool{"wish": true, "prehabit": true, "habit": true, "dropped": true}
		} else if stage != "" {
			wanted = map[string]bool{}
			for _, x := range strings.Split(stage, ",") {
				wanted[x] = true
			}
		}
		faded := r.URL.Query().Get("faded") == "true" || stage == "all"
		list := []map[string]any{}
		wishes, fadedCount := 0, 0
		for _, a := range s.aspirations {
			if a.Stage == "wish" && a.Faded {
				fadedCount++
			} else if a.Stage == "wish" {
				wishes++
			}
			if wanted[a.Stage] && (faded || !a.Faded) {
				list = append(list, s.aspirationView(a, false))
			}
		}
		writeJSON(w, 200, map[string]any{"aspirations": list, "wishes": wishes, "faded": fadedCount, "zone": "America/Chicago", "version": s.aspirationsVersion})
		return
	case path == "/aspirations" && r.Method == "POST":
		in, err := body("text", "id", "at", "zone")
		if err != nil {
			fail(err)
			return
		}
		s.express(w, in, fail)
		return
	case path == "/aspirations/preview" && r.Method == "POST":
		in, err := body("text")
		if err != nil {
			fail(err)
			return
		}
		text, _ := in["text"].(string)
		if a := s.matchWish(text); a != nil {
			writeJSON(w, 200, map[string]any{"match": map[string]any{"id": a.ID, "title": a.Title}, "days": len(a.SaidOn), "promotes": false, "line": fmt.Sprintf("A wish: “%s”.", a.Title)})
		} else {
			writeJSON(w, 200, map[string]any{"match": nil, "days": 0, "promotes": false, "line": "A new wish."})
		}
		return
	case strings.HasPrefix(path, "/aspirations/tuning") || strings.HasPrefix(path, "/aspirations/feedback"):
		s.routeTuning(w, r, path, body, fail)
		return
	}
	m := aspirationRE.FindStringSubmatch(path)
	if m == nil {
		writeError(w, 404, "not_found", "No such endpoint.", nil)
		return
	}
	id, _ := strconv.Atoi(m[1])
	a := s.findAspiration(id)
	if a == nil {
		fail(refuse(404, "not_found", "No aspiration with id #%d", id))
		return
	}
	send := func(status int, extra map[string]any) {
		w.Header().Set("ETag", fmt.Sprintf(`"%d"`, a.Rev))
		out := map[string]any{"aspiration": s.aspirationView(a, false)}
		for k, v := range extra {
			out[k] = v
		}
		writeJSON(w, status, out)
	}
	changed := func() {
		a.Rev++
		s.aspirationsChanged()
	}
	action := m[3]
	switch {
	case action == "" && r.Method == "GET":
		w.Header().Set("ETag", fmt.Sprintf(`"%d"`, a.Rev))
		writeJSON(w, 200, map[string]any{"aspiration": s.aspirationView(a, true)})
	case action == "" && r.Method == "DELETE":
		if rev, _ := strconv.Atoi(strings.Trim(r.Header.Get("If-Match"), `"`)); rev != a.Rev {
			fail(refuse(409, "conflict", "The aspiration has changed since you last read it."))
			return
		}
		for i, x := range s.aspirations {
			if x == a {
				s.aspirations = append(s.aspirations[:i], s.aspirations[i+1:]...)
				break
			}
		}
		s.aspirationsChanged()
		w.WriteHeader(204)
	case r.Method != "POST":
		writeError(w, 405, "method_not_allowed", r.Method+" is not supported here.", nil)
	case action == "attempts":
		in, err := body("outcome", "at", "zone", "date", "place", "conditions", "tags", "note")
		if err != nil {
			fail(err)
			return
		}
		if a.Stage != "prehabit" {
			fail(refuse(400, "not_prehabit", "%q is not a pre-habit, so there is nothing to log.", a.Title))
			return
		}
		outcome, _ := in["outcome"].(string)
		if outcome != "done" && outcome != "missed" {
			fail(refuse(400, "invalid", "Invalid outcome %q. Expected one of: done, missed", outcome))
			return
		}
		// As the app reads it: "today" and "yesterday" are the day `at` fell on
		// and the day before, not today and yesterday.
		when := s.Now()
		if at, ok := in["at"].(string); ok {
			if t, err := time.Parse(time.RFC3339, at); err == nil {
				when = t.In(when.Location())
			}
		}
		day := when.Format("2006-01-02")
		switch date, _ := in["date"].(string); date {
		case "", "today", day:
		case "yesterday", when.AddDate(0, 0, -1).Format("2006-01-02"):
			day = when.AddDate(0, 0, -1).Format("2006-01-02")
		default:
			fail(refuse(400, "too_late", "You can log yesterday until the end of today, but no further back."))
			return
		}
		switch day {
		case s.today():
			a.Today = outcome
		case s.yesterday():
			a.Past = outcome
		default:
			fail(refuse(400, "outside_round", "Round %d of %q runs %s to %s; %s is outside it.", a.Round, a.Title, a.Start, s.today(), day))
			return
		}
		attempt := map[string]any{"id": len(a.Attempts) + 1, "round": a.Round, "outcome": outcome, "day": day, "at": s.stamp(), "by": "me", "via": via}
		for _, k := range []string{"at", "place", "conditions", "tags", "note"} {
			if v, ok := in[k]; ok {
				attempt[k] = v
			}
		}
		if key != "" {
			attempt["key"] = key
		}
		a.Attempts = append(a.Attempts, attempt)
		changed()
		send(201, map[string]any{"attempt": attempt})
	case action == "undo":
		in, err := body("date", "attempts", "keys")
		if err != nil {
			fail(err)
			return
		}
		// As the app does, every attempt logged for the day is taken back, by id.
		undone := []int{}
		takeBack := func(day string) {
			for _, at := range a.Attempts {
				if at["day"] == day && at["undone"] != true {
					at["undone"] = true
					undone = append(undone, at["id"].(int))
				}
			}
		}
		if date, _ := in["date"].(string); date == "yesterday" {
			if a.Past != "" {
				a.Past = ""
				takeBack(s.yesterday())
			}
		} else if a.Today != "" {
			a.Today = ""
			takeBack(s.today())
		}
		if len(undone) > 0 {
			changed()
		}
		send(200, map[string]any{"undone": undone})
	case action == "promote":
		in, err := body("plan", "rev")
		if err != nil {
			fail(err)
			return
		}
		if a.Stage == "prehabit" {
			fail(refuse(400, "already", "%q is already a pre-habit. Revise its plan instead.", a.Title))
			return
		}
		a.Stage, a.Round, a.Start, a.Length, a.Day, a.Asked, a.MinRate, a.Done, a.Missed = "prehabit", a.Round+1, s.today(), 14, 1, true, 0.8, 0, 0
		applyPlan(a, in["plan"])
		changed()
		send(200, nil)
	case action == "revise":
		in, err := body("plan", "why", "rev")
		if err != nil {
			fail(err)
			return
		}
		if a.Stage != "prehabit" {
			fail(refuse(400, "not_prehabit", "%q is not a pre-habit, so it has no round to revise.", a.Title))
			return
		}
		why, _ := in["why"].(string)
		a.Rounds = append(a.Rounds, map[string]any{"n": a.Round, "start": a.Start, "end": s.today(), "outcome": "revised", "why": why, "done": a.Done, "asked": a.Done + a.Missed, "rate": rateOf(a.Done, a.Done+a.Missed)})
		a.Round, a.Start, a.Day, a.Done, a.Missed, a.Today = a.Round+1, s.today(), 1, 0, 0, ""
		applyPlan(a, in["plan"])
		changed()
		send(200, nil)
	case action == "graduate":
		in, err := body("habit", "force", "rev")
		if err != nil {
			fail(err)
			return
		}
		if a.Stage != "prehabit" {
			fail(refuse(400, "not_prehabit", "%q is not a pre-habit, so there is nothing to graduate.", a.Title))
			return
		}
		view := s.aspirationView(a, false)["round"].(map[string]any)
		check := view["check"].(map[string]any)
		if force, _ := in["force"].(bool); !check["met"].(bool) && !force {
			var unmet []string
			for _, q := range check["requirements"].([]map[string]any) {
				if !q["met"].(bool) {
					unmet = append(unmet, q["text"].(string))
				}
			}
			fail(&refusal{400, "bar_not_met", fmt.Sprintf("%q hasn’t met its bar yet: %s", a.Title, strings.Join(unmet, " ")), map[string]any{"check": check}})
			return
		}
		name := a.Title
		if habit, ok := in["habit"].(map[string]any); ok {
			if n, ok := habit["name"].(string); ok {
				name = n
			}
		}
		s.nextHabit++
		h := &Habit{ID: s.nextHabit, Name: name, Color: "indigo", DayStart: "03:00", Skips: 2, Rev: 1, Slots: []HabitSlot{{ID: "morning", Name: "Morning"}}}
		s.habits = append(s.habits, h)
		s.habitsChanged()
		a.Rounds = append(a.Rounds, map[string]any{"n": a.Round, "outcome": "graduated"})
		a.Stage, a.HabitID = "habit", h.ID
		changed()
		send(201, map[string]any{"habit": s.habitView(h)})
	case action == "drop":
		if _, err := body("why", "rev"); err != nil {
			fail(err)
			return
		}
		if a.Stage != "dropped" {
			a.Stage, a.Queued = "dropped", ""
			changed()
		}
		send(200, nil)
	}
}

// applyPlan takes the parts of a plan the fake shows.
func applyPlan(a *Aspiration, raw any) {
	plan, _ := raw.(map[string]any)
	if n, ok := plan["length"].(float64); ok {
		a.Length = int(n)
	}
	if n, ok := plan["weeks"].(float64); ok {
		a.Length = int(n) * 7
	}
	if t, ok := plan["time"].(string); ok {
		a.Time = t
	}
	if p, ok := plan["place"].(string); ok {
		a.Place = p
	}
	if bar, ok := plan["bar"].(map[string]any); ok {
		if r, ok := bar["minRate"].(float64); ok {
			a.MinRate = r
		}
	}
}

// matchWish finds the aspiration a wording was said as before, if any.
func (s *Server) matchWish(text string) *Aspiration {
	text = strings.ToLower(strings.TrimSpace(text))
	for _, a := range s.aspirations {
		for _, p := range append([]string{strings.ToLower(a.Title)}, a.Phrasings...) {
			if p == text {
				return a
			}
		}
	}
	return nil
}

func (s *Server) express(w http.ResponseWriter, in map[string]any, fail func(error)) {
	text, _ := in["text"].(string)
	text = strings.TrimSpace(text)
	var a *Aspiration
	if id, ok := in["id"].(float64); ok {
		if a = s.findAspiration(int(id)); a == nil {
			fail(refuse(404, "not_found", "No aspiration with id #%d", int(id)))
			return
		}
	} else {
		if text == "" {
			fail(refuse(400, "invalid", `Send what you would like to do as "text".`))
			return
		}
		a = s.matchWish(text)
	}
	created, promoted := false, false
	if a == nil {
		s.nextAspiration++
		a = &Aspiration{ID: s.nextAspiration, Title: strings.ToUpper(text[:1]) + text[1:], Phrasings: []string{strings.ToLower(text)}, Stage: "wish", Rev: 1}
		s.aspirations = append(s.aspirations, a)
		created = true
	} else if text != "" && s.matchWish(text) != a {
		a.Phrasings = append(a.Phrasings, strings.ToLower(text))
	}
	if !contains(a.SaidOn, s.today()) {
		a.SaidOn = append(a.SaidOn, s.today())
	}
	if a.Stage == "wish" && len(a.SaidOn) >= 3 {
		a.Stage, a.Round, a.Start, a.Length, a.Day, a.Asked, a.MinRate = "prehabit", 1, s.today(), 14, 1, true, 0.8
		promoted = true
	}
	a.Rev++
	s.aspirationsChanged()
	days := len(a.SaidOn)
	message := fmt.Sprintf("“%s” is a wish, said on %d different days; %d more days and it becomes a pre-habit.", a.Title, days, 3-days)
	switch {
	case created:
		message = fmt.Sprintf("A new wish: “%s”. Said once; 2 more days and it becomes a pre-habit.", a.Title)
	case promoted:
		message = fmt.Sprintf("“%s” has now been said on %d different days, so it is a pre-habit: every day for 14 days, starting today.", a.Title, days)
	case a.Stage == "prehabit":
		message = fmt.Sprintf("“%s” is already a pre-habit. Noted.", a.Title)
	}
	status := 200
	if created {
		status = 201
	}
	writeJSON(w, status, map[string]any{"aspiration": s.aspirationView(a, false), "matched": !created, "created": created, "revived": false, "promoted": promoted, "queued": false, "days": days, "message": message})
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (s *Server) settingView(x *Setting) map[string]any {
	shown := func(v any) string { return fmt.Sprint(v) }
	var unit any
	if x.Unit != "" {
		unit = x.Unit
	}
	view := map[string]any{"key": x.Key, "label": x.Key, "kind": x.Kind, "value": x.Value, "default": x.Default, "isDefault": fmt.Sprint(x.Value) == fmt.Sprint(x.Default),
		"shown": shown(x.Value), "shownDefault": shown(x.Default), "min": x.Min, "max": x.Max, "step": x.Step, "unit": unit, "what": "What " + x.Key + " controls.", "tune": "hand", "applies": "round", "history": []any{}, "proposal": nil}
	for _, p := range s.Proposals {
		if p.Key == x.Key {
			view["proposal"] = map[string]any{"id": p.ID, "key": p.Key, "from": x.Value, "to": p.To, "evidence": p.Evidence}
		}
	}
	return view
}

func (s *Server) tuningView() map[string]any {
	settings := []map[string]any{}
	for _, x := range s.settings {
		settings = append(settings, s.settingView(x))
	}
	proposals := []map[string]any{}
	for _, p := range s.Proposals {
		proposals = append(proposals, map[string]any{"id": p.ID, "key": p.Key, "to": p.To, "evidence": p.Evidence})
	}
	// As the app has it, the kinds of question come with the settings only.
	questions := s.questionsView()
	questions["kinds"] = []map[string]any{{"ask": "half", "what": "A round is halfway through", "stopped": contains(s.stopped, "half")}}
	return map[string]any{"settings": settings, "proposals": proposals, "questions": questions, "feedback": []any{}, "notices": []any{}, "history": s.changes, "survival": []any{}, "today": s.today()}
}

func (s *Server) questionsView() map[string]any {
	due := []map[string]any{}
	for _, q := range s.Questions {
		if _, answered := s.answers[q.ID]; answered {
			continue
		}
		choices := []map[string]any{}
		for _, c := range q.Choices {
			choices = append(choices, map[string]any{"id": c[0], "label": c[1]})
		}
		due = append(due, map[string]any{"id": q.ID, "ask": q.Ask, "text": q.Text, "choices": choices})
	}
	paused := false
	for _, x := range s.settings {
		if x.Key == "questions.paused" {
			paused, _ = x.Value.(bool)
		}
	}
	// As the app counts them: one a day, none while paused; "waiting" is the rest.
	room := 1
	if paused {
		room = 0
	}
	open := len(due)
	due = due[:min(room, open)]
	return map[string]any{"due": due, "waiting": open - len(due), "shownToday": 0, "perDay": 1, "paused": paused, "stopped": append([]string{}, s.stopped...)}
}

func (s *Server) routeTuning(w http.ResponseWriter, r *http.Request, path string, body func(...string) (map[string]any, error), fail func(error)) {
	record := func(x *Setting, to any, reason, source string) map[string]any {
		c := map[string]any{"id": len(s.changes) + 1, "key": x.Key, "from": x.Value, "to": to, "reason": reason, "source": source, "by": "me", "at": s.stamp()}
		s.changes = append(s.changes, c)
		x.Value = to
		s.aspirationsChanged()
		return c
	}
	find := func(key string) *Setting {
		for _, x := range s.settings {
			if x.Key == key {
				return x
			}
		}
		return nil
	}
	switch {
	case path == "/aspirations/tuning" && r.Method == "GET":
		writeJSON(w, 200, s.tuningView())
	case path == "/aspirations/tuning/settings" && r.Method == "POST":
		in, err := body("key", "value", "reason")
		if err != nil {
			fail(err)
			return
		}
		key, _ := in["key"].(string)
		x := find(key)
		if x == nil {
			fail(refuse(400, "invalid", "Unknown setting %q.", key))
			return
		}
		value := in["value"]
		if n, ok := value.(float64); ok && x.Kind != "bool" {
			if n < x.Min || n > x.Max {
				fail(refuse(400, "invalid", "%q must be from %v to %v.", key, x.Min, x.Max))
				return
			}
			if x.Kind == "int" {
				value = int(n)
			}
		}
		reason, _ := in["reason"].(string)
		var change any
		if fmt.Sprint(value) != fmt.Sprint(x.Value) {
			change = record(x, value, reason, "owner")
		}
		writeJSON(w, 200, map[string]any{"change": change, "tuning": s.tuningView()})
	case path == "/aspirations/tuning/reset" && r.Method == "POST":
		in, err := body("key")
		if err != nil {
			fail(err)
			return
		}
		key, _ := in["key"].(string)
		changes := []any{}
		for _, x := range s.settings {
			if (key == "" || x.Key == key) && fmt.Sprint(x.Value) != fmt.Sprint(x.Default) {
				changes = append(changes, record(x, x.Default, "reset", "owner"))
			}
		}
		writeJSON(w, 200, map[string]any{"changes": changes, "tuning": s.tuningView()})
	case path == "/aspirations/tuning/undo" && r.Method == "POST":
		in, err := body("change")
		if err != nil {
			fail(err)
			return
		}
		n, _ := in["change"].(float64)
		if int(n) < 1 || int(n) > len(s.changes) {
			fail(refuse(400, "not_found", "No change #%d.", int(n)))
			return
		}
		was := s.changes[int(n)-1]
		c := record(find(was["key"].(string)), was["from"], "undo", "owner")
		c["undoes"] = int(n)
		writeJSON(w, 200, map[string]any{"change": c, "tuning": s.tuningView()})
	case path == "/aspirations/tuning/proposals" && r.Method == "POST":
		in, err := body("proposal", "decision")
		if err != nil {
			fail(err)
			return
		}
		id, _ := in["proposal"].(string)
		for i, p := range s.Proposals {
			if p.ID != id {
				continue
			}
			s.Proposals = append(s.Proposals[:i], s.Proposals[i+1:]...)
			out := map[string]any{"declined": map[string]any{"proposal": id}}
			if in["decision"] == "accept" {
				out = map[string]any{"change": record(find(p.Key), p.To, p.Evidence, "feedback")}
			}
			out["tuning"] = s.tuningView()
			writeJSON(w, 200, out)
			return
		}
		fail(refuse(400, "not_proposed", "Nothing is proposed as %q now.", id))
	case path == "/aspirations/feedback" && r.Method == "GET":
		writeJSON(w, 200, s.questionsView())
	case path == "/aspirations/feedback" && r.Method == "POST":
		in, err := body("question", "choice")
		if err != nil {
			fail(err)
			return
		}
		id, _ := in["question"].(string)
		choice, _ := in["choice"].(string)
		for _, q := range s.Questions {
			if q.ID != id {
				continue
			}
			switch choice {
			case "notnow":
				writeJSON(w, 200, map[string]any{"dismissed": map[string]any{"question": id}, "next": nil})
				return
			case "stop":
				s.stopped = append(s.stopped, q.Ask)
				writeJSON(w, 200, map[string]any{"stopped": s.stopped})
				return
			}
			for _, c := range q.Choices {
				if c[0] == choice {
					if s.answers == nil {
						s.answers = map[string]string{}
					}
					s.answers[id] = choice
					s.aspirationsChanged()
					writeJSON(w, 200, map[string]any{"answer": map[string]any{"question": id, "choice": choice}, "effect": nil, "applied": []any{}, "next": nil})
					return
				}
			}
			fail(refuse(400, "bad_choice", "Answer one of the choices."))
			return
		}
		fail(refuse(400, "not_open", "No open question %q.", id))
	case path == "/aspirations/feedback/asks" && r.Method == "POST":
		in, err := body("ask", "asking")
		if err != nil {
			fail(err)
			return
		}
		ask, _ := in["ask"].(string)
		if asking, _ := in["asking"].(bool); asking {
			kept := []string{}
			for _, x := range s.stopped {
				if x != ask {
					kept = append(kept, x)
				}
			}
			s.stopped = kept
		} else if !contains(s.stopped, ask) {
			s.stopped = append(s.stopped, ask)
		}
		writeJSON(w, 200, map[string]any{"stopped": s.stopped})
	default:
		writeError(w, 404, "not_found", "No such endpoint.", nil)
	}
}
