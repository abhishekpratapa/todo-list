// Package prehabit says how aspirations read in a terminal: wishes, pre-habits
// and the habits they became. It follows the app's own wording
// (src/aspiration-text.js in the repository this sits in).
//
// Nothing is worked out here: the rates, the checklist, the conditional rates
// and the suggestions are the app's, and shown as they are.
package prehabit

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"todos/internal/api"
)

// StageName is a stage as the app words it.
func StageName(stage string) string {
	if stage == "prehabit" {
		return "pre-habit"
	}
	return stage
}

// Pct is a share as a percentage: "82%", or "-" for none yet.
func Pct(rate *float64) string {
	if rate == nil {
		return "-"
	}
	return fmt.Sprintf("%d%%", int(math.Round(*rate*100)))
}

// State is where an aspiration stands, in one word. A pre-habit: due (asked for
// today, nothing logged), done, missed, off (not asked for today) or ended (its
// round has run out). Otherwise: wish, waiting (a wish queued for its turn),
// faded, habit or dropped.
func State(a *api.Aspiration) string {
	switch a.Stage {
	case "prehabit":
		if a.Round != nil && a.Round.Complete && (a.Today == nil || !a.Today.Asked) {
			return "ended"
		}
		if a.Today == nil || !a.Today.Asked {
			return "off"
		}
		if a.Today.Outcome != "" {
			return a.Today.Outcome
		}
		return "due"
	case "wish":
		switch {
		case a.Queued != "":
			return "waiting"
		case a.Faded:
			return "faded"
		}
	}
	return a.Stage
}

// Due says whether a pre-habit asks for today and nothing is logged yet.
func Due(a *api.Aspiration) bool { return State(a) == "due" }

// TodayText is how today stands, in words.
func TodayText(a *api.Aspiration) string {
	switch State(a) {
	case "due":
		return "not logged yet"
	case "off":
		return "not asked for today"
	case "ended":
		return "the round has ended"
	case "done":
		return "done"
	case "missed":
		return "missed"
	}
	return ""
}

// RoundCell is the round and its day, short: "r2 6/14".
func RoundCell(a *api.Aspiration) string {
	if a.Round == nil {
		return "-"
	}
	return fmt.Sprintf("r%d %d/%d", a.Round.N, min(a.Round.Day, a.Round.Total), a.Round.Total)
}

// Progress is a pre-habit's round in words: "Round 2 · day 6 of 14 · 83%".
func Progress(a *api.Aspiration) string {
	if a.Round == nil {
		return ""
	}
	return a.Round.Line
}

// SaidText is how often a wish has been said: "said on 2 of the 3 days it takes".
func SaidText(a *api.Aspiration) string {
	s := a.Said
	text := fmt.Sprintf("said on %d of the %d days it takes", s.Days, s.Needed)
	if s.Days == 1 {
		text = fmt.Sprintf("said on 1 day of the %d it takes", s.Needed)
	}
	if a.Queued != "" {
		text = "waiting its turn since " + a.Queued
	}
	return text
}

// Days is the days a wish was said on, short: "Nov 1, Nov 5".
func Days(dates []string) string {
	out := make([]string, 0, len(dates))
	for _, d := range dates {
		if t, err := time.Parse("2006-01-02", d); err == nil {
			out = append(out, t.Format("Jan 2"))
		}
	}
	return strings.Join(out, ", ")
}

// Find matches what the user typed against aspirations' titles and the ways
// they were said, as habits are matched: every word must appear, and an exact
// title wins. Those of the preferred stages come first; others only when none
// of those match.
func Find(list []api.Aspiration, ref string, prefer ...string) []api.Aspiration {
	words := strings.Fields(strings.ToLower(ref))
	whole := strings.ToLower(strings.TrimSpace(ref))
	var preferred, rest, exact []api.Aspiration
	for _, a := range list {
		texts := append([]string{a.Title}, a.Phrasings...)
		matches := false
		for _, text := range texts {
			text = strings.ToLower(text)
			all := len(words) > 0
			for _, w := range words {
				all = all && strings.Contains(text, w)
			}
			matches = matches || all
		}
		if !matches {
			continue
		}
		wanted := len(prefer) == 0
		for _, s := range prefer {
			wanted = wanted || a.Stage == s
		}
		if strings.ToLower(a.Title) == whole && wanted {
			exact = append(exact, a)
		}
		if wanted {
			preferred = append(preferred, a)
		} else {
			rest = append(rest, a)
		}
	}
	switch {
	case len(exact) == 1:
		return exact
	case len(preferred) > 0:
		return preferred
	}
	return rest
}

// Order puts pre-habits in the order of the day: due first, then done or
// missed today, then ended, then not asked today; by id within each.
func Order(list []api.Aspiration) []api.Aspiration {
	rank := map[string]int{"due": 0, "ended": 1, "done": 2, "missed": 2, "off": 3}
	out := append([]api.Aspiration(nil), list...)
	sort.SliceStable(out, func(i, j int) bool {
		ri, oki := rank[State(&out[i])]
		rj, okj := rank[State(&out[j])]
		if !oki {
			ri = 4
		}
		if !okj {
			rj = 4
		}
		return ri < rj
	})
	return out
}

// Calendar is a round's days as one character each: ● done, ✕ missed, ? asked
// for and not logged, ○ today (open), · still to come, and a space for a day
// the plan doesn't ask for.
func Calendar(r *api.Round) string {
	marks := map[rune]string{'d': "●", 'x': "✕", 'u': "?", 'o': "○", '_': "·", '.': " "}
	var b strings.Builder
	for _, c := range r.Calendar {
		if m, ok := marks[c]; ok {
			b.WriteString(m)
		} else {
			b.WriteRune(c)
		}
	}
	return b.String()
}

// CalendarKey explains Calendar's marks.
const CalendarKey = "● done  ✕ missed  ? not logged  ○ today  · to come"

func minutes(clock string) (int, bool) {
	t, err := time.Parse("15:04", clock)
	if err != nil {
		return 0, false
	}
	return t.Hour()*60 + t.Minute(), true
}

// TimeStrip is the day from midnight to midnight in 48 half hours: ● where a
// success was, ░ inside a time window the app found, ─ elsewhere. Successes are
// the current round's done attempts, at their time in the zone they were logged in.
func TimeStrip(a *api.Aspiration, r *api.Round) string {
	cells := make([]string, 48)
	for i := range cells {
		cells[i] = "─"
	}
	if r.Times != nil {
		for _, w := range r.Times.Windows {
			from, ok1 := minutes(w.From)
			until, ok2 := minutes(w.Until)
			if !ok1 || !ok2 {
				continue
			}
			// The half hours from the one it starts in to the one it ends in. A window
			// can run across midnight.
			first, last := from/30, ((until-1+1440)%1440)/30
			for c := first; ; c = (c + 1) % 48 {
				cells[c] = "░"
				if c == last {
					break
				}
			}
		}
	}
	for _, t := range a.Attempts {
		if t.Undone || t.Outcome != "done" || t.Round != r.N {
			continue
		}
		at, err := time.Parse(time.RFC3339, t.At)
		if err != nil {
			continue
		}
		if loc, err := time.LoadLocation(t.Zone); err == nil {
			at = at.In(loc)
		}
		cells[(at.Hour()*60+at.Minute())/30] = "●"
	}
	return strings.Join(cells, "")
}

// TimeStripScale goes under TimeStrip.
const TimeStripScale = "0     3     6     9     12    15    18    21    24"

// PlanText is a plan in one line: "every day for 14 days, at 09:00, at Stanford, at least 2 minutes".
func PlanText(a *api.Aspiration, p *api.AspirationPlan) string {
	parts := []string{a.PlanLine}
	if p.Time != "" {
		parts = append(parts, "at "+p.Time)
	}
	if p.Place != "" {
		parts = append(parts, "at "+p.Place)
	}
	if p.Cue != "" {
		parts = append(parts, "after “"+p.Cue+"”")
	}
	if p.Minimum != "" {
		parts = append(parts, "at least: "+p.Minimum)
	}
	return strings.Join(parts, ", ")
}

// BarText is the bar in words: "80% of at least 10 days, anchored by time".
func BarText(b api.AspirationBar) string {
	rate := b.MinRate
	text := fmt.Sprintf("%s of at least %d days", Pct(&rate), b.MinAttempts)
	if b.Anchor != "" && b.Anchor != "none" {
		text += ", anchored by " + b.Anchor
	}
	return text
}

// HabitText is the habit graduating would make, in a line: "Type faster:
// every day, Morning (reminds 08:35) and Night (21:00)".
func HabitText(h *api.SuggestedHabit) string {
	if h == nil {
		return ""
	}
	when := "every day"
	switch h.Schedule.Kind {
	case "weekly":
		when = fmt.Sprintf("%d days a week", h.Schedule.Target)
	case "days":
		when = "on some days"
	}
	var slots []string
	for _, s := range h.Schedule.Slots {
		name := s.Name
		if name == "" {
			name = "once"
		}
		if s.Remind != "" {
			name += " (reminds " + s.Remind + ")"
		}
		slots = append(slots, name)
	}
	if len(slots) > 0 {
		when += ": " + strings.Join(slots, ", ")
	}
	return h.Name + ", " + when
}

// Section is a heading and its lines, for Detail.
type Section struct {
	Title string
	Lines []string
}

// Detail is one aspiration in full, as the Mac's panel shows it, in sections:
// the plan and the round, the checklist, what made a difference, where and
// when, the suggestion, and earlier rounds. `a` must be the full aspiration
// (GET /aspirations/{id}).
func Detail(a *api.Aspiration) []Section {
	var out []Section
	head := Section{}
	if len(a.Phrasings) > 1 {
		quoted := make([]string, len(a.Phrasings))
		for i, p := range a.Phrasings {
			quoted[i] = "“" + p + "”"
		}
		head.Lines = append(head.Lines, "Said as: "+strings.Join(quoted, ", "))
	}
	if a.Stage == "wish" {
		head.Lines = append(head.Lines, fmt.Sprintf("Wish, %s.", SaidText(a)))
		if len(a.Said.Dates) > 0 {
			head.Lines = append(head.Lines, "Said on: "+Days(a.Said.Dates))
		}
	}
	if a.Stage == "habit" && a.HabitID != 0 {
		head.Lines = append(head.Lines, fmt.Sprintf("Became habit #%d.", a.HabitID))
	}
	if a.Note != "" {
		head.Lines = append(head.Lines, "Note: "+a.Note)
	}
	var current *api.Round
	if a.Stage == "prehabit" && len(a.Rounds) > 0 {
		current = &a.Rounds[len(a.Rounds)-1]
	}
	if current != nil {
		p := &current.Plan
		head.Lines = append(head.Lines,
			"Plan: "+PlanText(a, p)+".",
			"The bar: "+BarText(p.Bar)+".",
			"Today: "+TodayText(a)+".",
		)
		if len(p.Conditions) > 0 {
			head.Lines = append(head.Lines, "Noting: "+strings.Join(p.Conditions, ", ")+".")
		}
	}
	if len(head.Lines) > 0 {
		out = append(out, head)
	}
	if current == nil {
		return append(out, past(a, nil)...)
	}
	r := current
	if a.Round != nil {
		out = append(out, Section{Title: a.Round.Line, Lines: []string{
			Calendar(r) + "   " + fmt.Sprintf("%d done, %d missed, %d not logged; %d days left", r.Done, r.MissedLogged, r.Unlogged, r.Left),
		}})
	}
	if r.Check != nil {
		var lines []string
		for _, q := range r.Check.Requirements {
			mark := "[ ]"
			if q.Met {
				mark = "[x]"
			}
			lines = append(lines, mark+" "+q.Text)
		}
		out = append(out, Section{Title: "To graduate", Lines: lines})
	}
	if len(r.Conditions) > 0 {
		var lines []string
		for _, c := range r.Conditions[:min(5, len(r.Conditions))] {
			lines = append(lines, c.Text)
		}
		out = append(out, Section{Title: "What made a difference", Lines: lines})
	}
	var where []string
	if r.Places != nil && r.Places.Top != nil {
		var parts []string
		for _, x := range r.Places.Places {
			parts = append(parts, fmt.Sprintf("%s %d of %d", x.Name, x.Count, r.Places.Total))
		}
		where = append(where, "Where: "+strings.Join(parts, ", ")+".")
	}
	if r.Times != nil && len(r.Times.Windows) > 0 {
		var parts []string
		for _, w := range r.Times.Windows {
			parts = append(parts, fmt.Sprintf("%d of %d between %s and %s", w.Count, r.Times.Total, w.From, w.Until))
		}
		where = append(where, "When: "+strings.Join(parts, "; ")+".")
	}
	if r.Times != nil && r.Times.Total > 0 {
		where = append(where, TimeStrip(a, r), TimeStripScale)
	}
	if len(where) > 0 {
		out = append(out, Section{Title: "Where and when", Lines: where})
	}
	if r.Suggestion != nil && r.Suggestion.Text != "" {
		out = append(out, Section{Title: "Suggestion", Lines: []string{r.Suggestion.Text + " (todos prehabit revise --suggested)"}})
	}
	if r.SuggestedHabit != nil && r.Done > 0 {
		lines := []string{HabitText(r.SuggestedHabit)}
		if r.SuggestedHabit.Note != "" {
			lines = append(lines, r.SuggestedHabit.Note)
		}
		out = append(out, Section{Title: "Graduating would make", Lines: lines})
	}
	return append(out, past(a, current)...)
}

// past is the rounds before the one under way.
func past(a *api.Aspiration, current *api.Round) []Section {
	var lines []string
	for i := range a.Rounds {
		r := &a.Rounds[i]
		if r == current {
			continue
		}
		line := fmt.Sprintf("Round %d, %s to %s: %d of %d (%s)", r.N, r.Start, r.End, r.Done, r.Asked, Pct(r.Rate))
		if r.Outcome != "" {
			line += ", " + r.Outcome
		}
		if r.Why != "" {
			line += ": " + r.Why
		}
		lines = append(lines, line)
	}
	if len(lines) == 0 {
		return nil
	}
	return []Section{{Title: "Earlier rounds", Lines: lines}}
}
