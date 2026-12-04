package out

import (
	"fmt"
	"strings"

	"charm.land/lipgloss/v2"

	"todos/internal/api"
	"todos/internal/prehabit"
)

// AspirationRow is an aspiration as one plain line of five tab-separated
// fields: id, where it stands (see prehabit.State), how far along it is, a
// number, and its title. For a pre-habit the third is the round and its day
// (r1 6/14) and the fourth the rate so far (70%, or - before anything counts);
// for a wish, the days it has been said on of the days it takes (2/3) and the
// last of them; for a habit, the habit it became (#4).
func AspirationRow(a *api.Aspiration) string {
	progress, number := "-", "-"
	switch a.Stage {
	case "prehabit":
		progress = prehabit.RoundCell(a)
		if a.Round != nil {
			number = prehabit.Pct(a.Round.Rate)
		}
	case "wish":
		progress = fmt.Sprintf("%d/%d", a.Said.Days, a.Said.Needed)
		if a.Said.LastDay != "" {
			number = a.Said.LastDay
		}
	case "habit":
		if a.HabitID != 0 {
			progress = fmt.Sprintf("#%d", a.HabitID)
		}
	}
	return fmt.Sprintf("%d\t%s\t%s\t%s\t%s", a.ID, prehabit.State(a), progress, number, oneLine(a.Title))
}

// todayMark is a pre-habit's today, as a mark and a word.
func (p *Printer) todayMark(a *api.Aspiration) string {
	switch prehabit.State(a) {
	case "due":
		return p.style(faint, "○ today")
	case "done":
		return p.style(green, "● done today")
	case "missed":
		return p.style(yellow, "✕ missed today")
	case "ended":
		if a.Round != nil && a.Round.Met {
			return p.style(green, "round ended: bar met")
		}
		return p.style(yellow, "round ended below the bar")
	}
	return p.style(faint, "not today")
}

// Aspirations prints pre-habits and what became of them: one AspirationRow per
// aspiration for a pipe; on a terminal, pre-habits in the order of the day with
// their round, rate and today, then graduated and dropped ones if listed.
func (p *Printer) Aspirations(list []api.Aspiration) {
	var pre, habits, dropped, wishes []api.Aspiration
	for _, a := range list {
		switch a.Stage {
		case "prehabit":
			pre = append(pre, a)
		case "habit":
			habits = append(habits, a)
		case "dropped":
			dropped = append(dropped, a)
		default:
			wishes = append(wishes, a)
		}
	}
	pre = prehabit.Order(pre)
	if !p.Styled {
		for _, group := range [][]api.Aspiration{pre, wishes, habits, dropped} {
			for i := range group {
				fmt.Fprintln(p.W, AspirationRow(&group[i]))
			}
		}
		return
	}
	if len(list) == 0 {
		fmt.Fprintln(p.W, p.style(faint, "No pre-habits. A wish said on enough different days becomes one: todos wish \"…\"."))
		return
	}
	var wID, wName, wProgress int
	for i := range list {
		wID = max(wID, len(fmt.Sprintf("#%d", list[i].ID)))
		wName = max(wName, lipgloss.Width(oneLine(list[i].Title)))
		wProgress = max(wProgress, lipgloss.Width(prehabit.Progress(&list[i])))
	}
	printed := false
	heading := func(title string) {
		if printed {
			fmt.Fprintln(p.W)
		}
		printed = true
		fmt.Fprintln(p.W, p.style(bold, title))
	}
	if len(pre) > 0 {
		due := 0
		for i := range pre {
			if prehabit.Due(&pre[i]) {
				due++
			}
		}
		heading(fmt.Sprintf("Pre-habits (%d to log today)", due))
		for i := range pre {
			a := &pre[i]
			name := p.style(faint, oneLine(a.Title))
			if prehabit.Due(a) {
				name = p.style(bold, oneLine(a.Title))
			}
			line := pad(p.style(faint, fmt.Sprintf("#%d", a.ID)), wID) + "  " + pad(name, wName) + "  " + pad(prehabit.Progress(a), wProgress) + "  " + p.todayMark(a)
			fmt.Fprintln(p.W, strings.TrimRight(line, " "))
			indent := strings.Repeat(" ", wID+2)
			if a.Plan != nil {
				fmt.Fprintln(p.W, p.style(faint, indent+prehabit.PlanText(a, a.Plan)))
			}
			if prehabit.State(a) == "ended" {
				next := fmt.Sprintf("todos prehabit revise %d, or drop it", a.ID)
				if a.Round != nil && a.Round.Met {
					next = fmt.Sprintf("todos prehabit graduate %d", a.ID)
				}
				fmt.Fprintln(p.W, p.style(faint, indent+"Next: "+next))
			}
		}
	}
	for _, g := range []struct {
		title string
		list  []api.Aspiration
	}{{"Wishes", wishes}, {"Became habits", habits}, {"Dropped", dropped}} {
		if len(g.list) == 0 {
			continue
		}
		heading(g.title)
		for i := range g.list {
			a := &g.list[i]
			what := ""
			switch a.Stage {
			case "habit":
				what = fmt.Sprintf("habit #%d", a.HabitID)
			case "wish":
				what = prehabit.SaidText(a)
			}
			line := pad(p.style(faint, fmt.Sprintf("#%d", a.ID)), wID) + "  " + pad(oneLine(a.Title), wName) + "  " + p.style(faint, what)
			fmt.Fprintln(p.W, strings.TrimRight(line, " "))
		}
	}
}

// Wishes prints the wishes, in the app's order (waiting their turn, then the
// most days said, then the most recently said): an AspirationRow each for a
// pipe; on a terminal, with how often and on which days each was said.
func (p *Printer) Wishes(list []api.Aspiration, faded int) {
	if !p.Styled {
		for i := range list {
			fmt.Fprintln(p.W, AspirationRow(&list[i]))
		}
		return
	}
	if len(list) == 0 {
		fmt.Fprintln(p.W, p.style(faint, "No wishes. Say one: todos wish \"add a typing habit\"."))
	} else {
		var wID, wName int
		for i := range list {
			wID = max(wID, len(fmt.Sprintf("#%d", list[i].ID)))
			wName = max(wName, lipgloss.Width(oneLine(list[i].Title)))
		}
		fmt.Fprintln(p.W, p.style(bold, fmt.Sprintf("Wishes (%d)", len(list))))
		for i := range list {
			a := &list[i]
			times := "once"
			if a.Said.Times != 1 {
				times = fmt.Sprintf("%d times", a.Said.Times)
			}
			what := prehabit.SaidText(a) + " · said " + times
			if a.Faded {
				what += " · faded"
			}
			fmt.Fprintln(p.W, strings.TrimRight(pad(p.style(faint, fmt.Sprintf("#%d", a.ID)), wID)+"  "+pad(oneLine(a.Title), wName)+"  "+p.style(faint, what), " "))
			indent := strings.Repeat(" ", wID+2)
			if days := prehabit.Days(a.Said.Dates); days != "" {
				fmt.Fprintln(p.W, p.style(faint, indent+"on "+days))
			}
			for _, said := range a.Phrasings {
				if !strings.EqualFold(strings.TrimSpace(said), a.Title) {
					fmt.Fprintln(p.W, p.style(faint, indent+"“"+oneLine(said)+"”"))
				}
			}
		}
	}
	if faded > 0 {
		fmt.Fprintln(p.W, p.style(faint, fmt.Sprintf("%d faded, not said again in a while: todos wish --faded", faded)))
	}
}

// AspirationChanged prints the result of a change to one aspiration: its
// AspirationRow for a pipe, or a line saying what happened on a terminal.
func (p *Printer) AspirationChanged(verb string, a *api.Aspiration, what string, happened bool) {
	if !p.Styled {
		fmt.Fprintln(p.W, AspirationRow(a))
		return
	}
	mark := p.style(green, "✓")
	if !happened {
		mark = p.style(faint, "·")
	}
	line := fmt.Sprintf("%s %s %s", mark, verb, p.style(faint, fmt.Sprintf("#%d", a.ID))+" "+p.style(bold, oneLine(a.Title)))
	if what != "" {
		line += " " + p.style(faint, "("+what+")")
	}
	if progress := prehabit.Progress(a); progress != "" && a.Stage == "prehabit" {
		line += "  " + p.style(faint, progress)
	}
	fmt.Fprintln(p.W, line)
}

// Said prints the result of saying a wish: the app's sentence.
func (p *Printer) Said(res *api.Expressed) {
	mark := ""
	if p.Styled {
		mark = p.style(green, "✓") + " "
		if res.Promoted {
			mark = p.style(green, "★") + " "
		}
	}
	fmt.Fprintln(p.W, mark+res.Message)
}

// AspirationDetail prints one aspiration in full: the same numbers and
// checklist as the Mac's panel, in sections.
func (p *Printer) AspirationDetail(a *api.Aspiration) {
	title := fmt.Sprintf("#%d %s", a.ID, oneLine(a.Title))
	fmt.Fprintln(p.W, p.style(bold, title)+"  "+p.style(faint, prehabit.StageName(a.Stage)))
	for _, s := range prehabit.Detail(a) {
		fmt.Fprintln(p.W)
		if s.Title != "" {
			fmt.Fprintln(p.W, p.style(bold, s.Title))
		}
		for _, line := range s.Lines {
			switch {
			case strings.HasPrefix(line, "[x] "):
				line = p.style(green, "[x]") + line[3:]
			case strings.HasPrefix(line, "[ ] "):
				line = p.style(yellow, "[ ]") + line[3:]
			case line == prehabit.TimeStripScale:
				line = p.style(faint, line)
			}
			fmt.Fprintln(p.W, line)
		}
	}
}

// Tuning prints the settings: each with its value, its default when it
// differs, what it controls, and any proposal with its evidence; then the
// questions and the latest changes. For a pipe, a setting a line: key, value,
// default, how it is tuned, and the proposed value or -.
func (p *Printer) Tuning(t *api.Tuning, all bool) {
	if !p.Styled {
		for _, s := range t.Settings {
			proposed := "-"
			if s.Proposal != nil {
				proposed = fmt.Sprint(s.Proposal.To)
			}
			fmt.Fprintf(p.W, "%s\t%v\t%v\t%s\t%s\n", s.Key, s.Value, s.Default, s.Tune, proposed)
		}
		return
	}
	wKey := 0
	for _, s := range t.Settings {
		wKey = max(wKey, len(s.Key))
	}
	fmt.Fprintln(p.W, p.style(bold, "Settings"))
	for _, s := range t.Settings {
		value := s.Shown
		if !s.IsDefault {
			value = p.style(bold, value) + p.style(faint, " (default "+s.ShownDefault+")")
		}
		fmt.Fprintln(p.W, pad(s.Key, wKey)+"  "+value)
		indent := strings.Repeat(" ", wKey+2)
		if all {
			fmt.Fprintln(p.W, p.style(faint, indent+s.What))
		}
		if s.Proposal != nil {
			fmt.Fprintln(p.W, indent+p.style(yellow, "Proposed: "+s.Proposal.Evidence))
			fmt.Fprintln(p.W, p.style(faint, indent+"todos prehabit tuning accept "+s.Proposal.ID+"   (or decline)"))
		}
	}
	q := t.Questions
	fmt.Fprintln(p.W)
	fmt.Fprintln(p.W, p.style(bold, "Questions"))
	switch {
	case q.Paused:
		fmt.Fprintln(p.W, "Paused (questions.paused).")
	default:
		fmt.Fprintf(p.W, "At most %d a day; %d waiting.\n", q.PerDay, q.Waiting)
	}
	for _, k := range q.Kinds {
		state := p.style(green, "asking")
		if k.Stopped {
			state = p.style(faint, "stopped")
		}
		fmt.Fprintln(p.W, pad(k.Ask, wKey)+"  "+pad(state, 7)+"  "+p.style(faint, k.What))
	}
	history := t.History
	if !all && len(history) > 5 {
		history = history[len(history)-5:]
	}
	if len(history) > 0 {
		fmt.Fprintln(p.W)
		fmt.Fprintln(p.W, p.style(bold, "Changes"))
		for _, c := range history {
			line := fmt.Sprintf("%d  %s: %v → %v, by %s", c.ID, c.Key, c.From, c.To, c.Source)
			if c.Reason != "" {
				line += " — " + c.Reason
			}
			fmt.Fprintln(p.W, line)
		}
	}
	if !all {
		fmt.Fprintln(p.W)
		fmt.Fprintln(p.W, p.style(faint, "What each controls, and every change: todos prehabit tuning --all"))
	}
}

// Questions prints the questions due now, each with its answers numbered: one
// line a question for a pipe (id, then the text), and on a terminal, how to answer.
func (p *Printer) Questions(q *api.Questions) {
	if !p.Styled {
		for _, x := range q.Due {
			fmt.Fprintf(p.W, "%s\t%s\n", x.ID, oneLine(x.Text))
		}
		return
	}
	if q.Paused {
		fmt.Fprintln(p.W, p.style(faint, "Questions are paused (todos prehabit tuning set questions.paused false)."))
		return
	}
	if len(q.Due) == 0 {
		fmt.Fprintln(p.W, p.style(faint, "No questions now."))
		return
	}
	for i, x := range q.Due {
		if i > 0 {
			fmt.Fprintln(p.W)
		}
		fmt.Fprintln(p.W, p.style(bold, x.Text))
		var choices []string
		for _, c := range x.Choices {
			choices = append(choices, c.ID+" ("+c.Label+")")
		}
		fmt.Fprintln(p.W, p.style(faint, "todos prehabit feedback "+x.ID+" "+strings.Join(choices, " | ")+" | notnow | stop"))
	}
}

// Hint prints a quiet line after what was asked for, on a terminal only.
func (p *Printer) Hint(text string) {
	if p.Styled {
		fmt.Fprintln(p.W, "\n"+p.style(faint, text))
	}
}
