package tui

import (
	"fmt"
	"strings"

	"charm.land/bubbles/v2/key"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"todos/internal/api"
	"todos/internal/prehabit"
)

// Pre-habits on the board: in the habits panel (t), under the habits, each
// logged done or missed with a key. Wishes never show here; they are kept out
// of sight by design (`todos wish` lists them).
//
// The rates and the rounds come from the app as they are; the panel reads the
// list again after every change, its own or anyone else's.

type (
	prehabitsMsg struct {
		list []api.Aspiration
		err  error
	}
	prehabitChangedMsg struct {
		res  *api.AspirationResult
		said string
		err  error
	}
)

// loadPrehabits reads the pre-habits, if the app has them.
func (m Model) loadPrehabits() tea.Cmd {
	if !m.opts.Aspirations {
		return nil
	}
	c, ctx := m.opts.Client, m.ctx
	return func() tea.Msg {
		list, _, err := c.Aspirations(ctx, "prehabit", false)
		if err != nil {
			return prehabitsMsg{err: err}
		}
		return prehabitsMsg{list: list.Aspirations}
	}
}

// prehabitList is what the panel shows under the habits, in the order of the day.
func (m Model) prehabitList() []api.Aspiration { return prehabit.Order(m.prehabits) }

// panelRows is how many rows the panel has: habits, then pre-habits.
func (m Model) panelRows() int { return len(m.habitList()) + len(m.prehabits) }

func (m Model) selectedPrehabit() *api.Aspiration {
	list := m.prehabitList()
	i := m.habitRow - len(m.habitList())
	if i < 0 || i >= len(list) {
		return nil
	}
	return &list[i]
}

// rowID names the selected row, to find it again after the list is read:
// "h3" for habit #3, "p1" for pre-habit #1.
func (m Model) rowID() string {
	if h := m.selectedHabit(); h != nil {
		return fmt.Sprintf("h%d", h.ID)
	}
	if a := m.selectedPrehabit(); a != nil {
		return fmt.Sprintf("p%d", a.ID)
	}
	return ""
}

// keepRow puts the selection back on the row it was on, wherever that moved.
// While the panel is closed nothing is selected, and it opens where it was.
func (m Model) keepRow(id string) Model {
	if !m.showHabits {
		id = ""
	}
	for i, h := range m.habitList() {
		if fmt.Sprintf("h%d", h.ID) == id {
			m.habitRow = i
		}
	}
	for i, a := range m.prehabitList() {
		if fmt.Sprintf("p%d", a.ID) == id {
			m.habitRow = len(m.habitList()) + i
		}
	}
	m.habitRow = max(0, min(m.habitRow, m.panelRows()-1))
	if m.panelRows() == 0 {
		m.showHabits = false
	}
	return m
}

func (m Model) prehabitsLoaded(msg prehabitsMsg) Model {
	if msg.err != nil {
		if m.showHabits {
			m.notice = "couldn't read the pre-habits: " + msg.err.Error()
		}
		return m
	}
	id := m.rowID()
	m.prehabits = msg.list
	if strings.HasPrefix(m.notice, "couldn't read the pre-habits") {
		m.notice = ""
	}
	return m.keepRow(id)
}

func (m Model) changePrehabit(said string, fn func(c *api.Client) (*api.AspirationResult, error)) tea.Cmd {
	c := m.opts.Client
	return func() tea.Msg {
		res, err := fn(c)
		return prehabitChangedMsg{res: res, said: said, err: err}
	}
}

func (m Model) prehabitChanged(msg prehabitChangedMsg) (Model, tea.Cmd) {
	if msg.err != nil {
		m.notice = msg.err.Error()
		return m, m.loadPrehabits()
	}
	m.notice = ""
	a := &msg.res.Aspiration
	m.flash = msg.said
	if line := prehabit.Progress(a); line != "" {
		m.flash += " · " + line
	}
	// What the app answered is shown at once; the list is read again for its order.
	id := m.rowID()
	for i := range m.prehabits {
		if m.prehabits[i].ID == a.ID {
			m.prehabits[i] = *a
		}
	}
	return m.keepRow(id), m.loadPrehabits()
}

// prehabitKey handles a key on a pre-habit's row in the panel.
func (m Model) prehabitKey(msg tea.KeyPressMsg, a *api.Aspiration) (tea.Model, tea.Cmd) {
	id, name, ctx := a.ID, a.Title, m.ctx
	log := func(outcome, day, said string) tea.Cmd {
		return m.changePrehabit(said, func(c *api.Client) (*api.AspirationResult, error) {
			return c.LogAttempt(ctx, id, api.AttemptInput{Outcome: outcome, Day: day})
		})
	}
	state := prehabit.State(a)
	switch {
	case key.Matches(msg, m.keys.Done), key.Matches(msg, m.keys.Open), key.Matches(msg, m.keys.Toggle), key.Matches(msg, m.keys.PrehabitMissed):
		outcome, verb := "done", "Done: "
		if key.Matches(msg, m.keys.PrehabitMissed) {
			outcome, verb = "missed", "Missed: "
		}
		switch state {
		case "off":
			m.flash = name + " asks nothing today"
			return m, nil
		case "ended":
			m.flash = name + "'s round has ended: todos prehabit show " + fmt.Sprint(id)
			return m, nil
		case outcome:
			return m, nil // already so; another press would change nothing
		}
		return m, log(outcome, "", verb+name)
	case key.Matches(msg, m.keys.HabitUndo):
		return m, m.changePrehabit("Took back today's "+name, func(c *api.Client) (*api.AspirationResult, error) { return c.UndoAttempt(ctx, id, "") })
	case key.Matches(msg, m.keys.HabitYesterday):
		if a.Yesterday == nil || !a.Yesterday.Asked || a.Yesterday.Outcome != "" {
			m.flash = name + " has nothing left from yesterday"
			return m, nil
		}
		return m, log("done", "yesterday", "Logged yesterday's "+name)
	}
	return m, nil
}

// prehabitsStatus is what the status line says about pre-habits to log today.
func (m Model) prehabitsStatus() string {
	due := 0
	for i := range m.prehabits {
		if prehabit.Due(&m.prehabits[i]) {
			due++
		}
	}
	if due == 0 {
		return ""
	}
	return fmt.Sprintf("pre-habits: %d to log", due)
}

// prehabitToday is a pre-habit's today, as a mark.
func (m Model) prehabitToday(a *api.Aspiration) string {
	s := m.styles
	switch prehabit.State(a) {
	case "done":
		return s.OK.Render("● done")
	case "missed":
		return s.Warn.Render("✕ missed")
	case "due":
		return s.Muted.Render("○ today")
	case "ended":
		if a.Round != nil && a.Round.Met {
			return s.OK.Render("round ended · bar met")
		}
		return s.Warn.Render("round ended")
	}
	return s.Muted.Render("not today")
}

// prehabitLines are the panel's pre-habit section, starting at row `row`;
// selected says which line holds the selected row (or -1).
func (m Model) prehabitLines(row int, pad func(string, int) string, wName int) (lines []string, selected int) {
	s := m.styles
	list := m.prehabitList()
	selected = -1
	if len(list) == 0 {
		return nil, -1
	}
	wProgress := 0
	for i := range list {
		wProgress = max(wProgress, lipgloss.Width(prehabit.Progress(&list[i])))
	}
	lines = append(lines, " "+s.Muted.Render("Pre-habits · trials"))
	for i := range list {
		a := &list[i]
		bar := "  "
		if row == m.habitRow {
			bar = s.Accent.Render("▌") + " "
			selected = len(lines)
		}
		name := s.TitleDone.Render(pad(a.Title, wName))
		if prehabit.Due(a) {
			name = s.Title.Render(pad(a.Title, wName))
		}
		line := bar + name + "  " + s.Muted.Render(pad(prehabit.Progress(a), wProgress))
		if today := m.prehabitToday(a); lipgloss.Width(line)+2+lipgloss.Width(today) < m.width {
			lines = append(lines, strings.TrimRight(line+"  "+today, " "))
		} else {
			// No room beside it: today goes on a line of its own.
			lines = append(lines, ansi.Truncate(strings.TrimRight(line, " "), m.width-1, "…"), "    "+today)
		}
		if row == m.habitRow && a.Plan != nil {
			lines = append(lines, ansi.Truncate("    "+s.Muted.Render(prehabit.PlanText(a, a.Plan)), m.width-1, "…"))
		}
		row++
	}
	return append(lines, ""), selected
}

func (m Model) prehabitsHint() string {
	return "x done · m missed · u take back · y yesterday · esc back"
}
