package prehabit

import (
	"strings"
	"testing"

	"todos/internal/api"
)

func rate(r float64) *float64 { return &r }

func TestState(t *testing.T) {
	asked := &api.AspirationDay{Asked: true}
	for _, c := range []struct {
		a    api.Aspiration
		want string
	}{
		{api.Aspiration{Stage: "prehabit", Round: &api.Round{}, Today: asked}, "due"},
		{api.Aspiration{Stage: "prehabit", Round: &api.Round{}, Today: &api.AspirationDay{Asked: true, Outcome: "done"}}, "done"},
		{api.Aspiration{Stage: "prehabit", Round: &api.Round{}, Today: &api.AspirationDay{Asked: true, Outcome: "missed"}}, "missed"},
		{api.Aspiration{Stage: "prehabit", Round: &api.Round{}, Today: &api.AspirationDay{}}, "off"},
		{api.Aspiration{Stage: "prehabit", Round: &api.Round{Complete: true}, Today: &api.AspirationDay{}}, "ended"},
		{api.Aspiration{Stage: "wish"}, "wish"},
		{api.Aspiration{Stage: "wish", Queued: "2026-12-01"}, "waiting"},
		{api.Aspiration{Stage: "wish", Faded: true}, "faded"},
		{api.Aspiration{Stage: "habit"}, "habit"},
		{api.Aspiration{Stage: "dropped"}, "dropped"},
	} {
		if got := State(&c.a); got != c.want {
			t.Errorf("State(%+v) = %q, want %q", c.a, got, c.want)
		}
	}
}

func TestFind(t *testing.T) {
	list := []api.Aspiration{
		{ID: 1, Title: "Type faster", Stage: "prehabit", Phrasings: []string{"I'd like to add a typing habit"}},
		{ID: 2, Title: "Type up notes", Stage: "wish"},
		{ID: 3, Title: "Stretch", Stage: "dropped"},
		{ID: 4, Title: "Stretch", Stage: "prehabit"},
	}
	ids := func(found []api.Aspiration) []int {
		var out []int
		for _, a := range found {
			out = append(out, a.ID)
		}
		return out
	}
	for ref, want := range map[string][]int{
		"type":        {1}, // the preferred stage wins
		"typing":      {1}, // a way it was said
		"notes":       {2}, // none preferred fits: the others are taken
		"stretch":     {4}, // the exact title of the preferred stage
		"type faster": {1},
		"guitar":      nil,
	} {
		if got := ids(Find(list, ref, "prehabit")); len(got) != len(want) || (len(got) > 0 && got[0] != want[0]) {
			t.Errorf("Find(%q) = %v, want %v", ref, got, want)
		}
	}
	if got := ids(Find(list, "type")); len(got) != 2 {
		t.Errorf("Find with no stage preferred: %v", got)
	}
}

func TestOrder(t *testing.T) {
	day := func(outcome string, asked bool) *api.AspirationDay {
		return &api.AspirationDay{Asked: asked, Outcome: outcome}
	}
	list := []api.Aspiration{
		{ID: 1, Stage: "prehabit", Round: &api.Round{}, Today: day("", false)},
		{ID: 2, Stage: "prehabit", Round: &api.Round{}, Today: day("done", true)},
		{ID: 3, Stage: "prehabit", Round: &api.Round{}, Today: day("", true)},
		{ID: 4, Stage: "prehabit", Round: &api.Round{Complete: true}, Today: day("", false)},
	}
	var got []int
	for _, a := range Order(list) {
		got = append(got, a.ID)
	}
	if want := []int{3, 4, 2, 1}; len(got) != 4 || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] || got[3] != want[3] {
		t.Errorf("Order = %v, want %v", got, want)
	}
}

func TestWords(t *testing.T) {
	if got := Pct(rate(0.8235)); got != "82%" {
		t.Errorf("Pct = %q", got)
	}
	if got := Pct(nil); got != "-" {
		t.Errorf("Pct(nil) = %q", got)
	}
	if got := Calendar(&api.Round{Calendar: "dxuo_."}); got != "●✕?○· " {
		t.Errorf("Calendar = %q", got)
	}
	a := &api.Aspiration{Stage: "prehabit", Round: &api.Round{N: 2, Day: 6, Total: 14}}
	if got := RoundCell(a); got != "r2 6/14" {
		t.Errorf("RoundCell = %q", got)
	}
	if got := SaidText(&api.Aspiration{Said: api.Said{Days: 2, Needed: 3}}); got != "said on 2 of the 3 days it takes" {
		t.Errorf("SaidText = %q", got)
	}
	if got := Days([]string{"2026-11-01", "2026-11-05"}); got != "Nov 1, Nov 5" {
		t.Errorf("Days = %q", got)
	}
	if got := BarText(api.AspirationBar{MinRate: 0.8, MinAttempts: 10, Anchor: "time"}); got != "80% of at least 10 days, anchored by time" {
		t.Errorf("BarText = %q", got)
	}
	h := &api.SuggestedHabit{Name: "Typing"}
	h.Schedule.Kind = "daily"
	h.Schedule.Slots = []api.HabitSlot{{Name: "Morning", Remind: "08:35"}, {Name: "Night", Remind: "21:00"}}
	if got := HabitText(h); got != "Typing, every day: Morning (reminds 08:35), Night (reminds 21:00)" {
		t.Errorf("HabitText = %q", got)
	}
	h.Schedule.Kind, h.Schedule.Target, h.Schedule.Slots = "weekly", 4, nil
	if got := HabitText(h); got != "Typing, 4 days a week" {
		t.Errorf("HabitText, weekly = %q", got)
	}
}

func TestTimeStrip(t *testing.T) {
	r := &api.Round{N: 1, Times: &api.Times{Total: 3, Windows: []api.TimeWindow{
		{From: "08:30", Until: "09:30"},
		{From: "23:20", Until: "00:40"}, // across midnight
	}}}
	a := &api.Aspiration{Attempts: []api.Attempt{
		{Round: 1, Outcome: "done", At: "2026-12-01T15:05:00Z", Zone: "America/Chicago"},   // 09:05 there
		{Round: 1, Outcome: "done", At: "2026-12-02T06:10:00Z", Zone: "America/Chicago"},   // 00:10 there
		{Round: 1, Outcome: "missed", At: "2026-12-02T18:00:00Z", Zone: "America/Chicago"}, // not a success
		{Round: 1, Outcome: "done", At: "2026-12-02T18:00:00Z", Zone: "America/Chicago", Undone: true},
		{Round: 0, Outcome: "done", At: "2026-12-02T20:00:00Z", Zone: "America/Chicago"}, // another round
	}}
	got := TimeStrip(a, r)
	want := "●░" + strings.Repeat("─", 15) + "░●" + strings.Repeat("─", 27) + "░░"
	if len([]rune(got)) != 48 || got != want {
		t.Errorf("TimeStrip:\n%s\nwant\n%s", got, want)
	}
}

func TestDetail(t *testing.T) {
	a := &api.Aspiration{
		ID: 1, Title: "Type faster", Stage: "prehabit", Phrasings: []string{"type faster", "typing"}, PlanLine: "every day for 14 days",
		Round: &api.Round{N: 2, Line: "Round 2 · day 6 of 14 · 83%"}, Today: &api.AspirationDay{Asked: true},
		Rounds: []api.Round{
			{N: 1, Start: "2026-11-01", End: "2026-11-14", Done: 6, Asked: 12, Rate: rate(0.5), Outcome: "revised", Why: "mornings"},
			{N: 2, Done: 5, Asked: 6, MissedLogged: 1, Left: 8, Calendar: "dddxdd________",
				Plan:       api.AspirationPlan{Time: "09:00", Minimum: "2 minutes", Conditions: []string{"slept well"}, Bar: api.AspirationBar{MinRate: 0.8, MinAttempts: 10}},
				Check:      &api.Check{Requirements: []api.Requirement{{Met: true, Text: "A rate of 80%: 5 of 6, 83%."}, {Text: "At least 10 days counted: 6."}}},
				Conditions: []api.ConditionalRate{{Text: "When you'd slept well: 4 of 4. Otherwise: 1 of 2."}},
				Suggestion: &api.Suggestion{Text: "Keep the time."}},
		},
	}
	var text []string
	for _, s := range Detail(a) {
		text = append(text, s.Title)
		text = append(text, s.Lines...)
	}
	all := strings.Join(text, "\n")
	for _, want := range []string{
		"Said as: “type faster”, “typing”",
		"Plan: every day for 14 days, at 09:00, at least: 2 minutes.",
		"The bar: 80% of at least 10 days.",
		"Today: not logged yet.",
		"Noting: slept well.",
		"Round 2 · day 6 of 14 · 83%\n●●●✕●●········   5 done, 1 missed, 0 not logged; 8 days left",
		"To graduate\n[x] A rate of 80%: 5 of 6, 83%.\n[ ] At least 10 days counted: 6.",
		"What made a difference\nWhen you'd slept well: 4 of 4. Otherwise: 1 of 2.",
		"Suggestion\nKeep the time.",
		"Earlier rounds\nRound 1, 2026-11-01 to 2026-11-14: 6 of 12 (50%), revised: mornings",
	} {
		if !strings.Contains(all, want) {
			t.Errorf("Detail lacks %q:\n%s", want, all)
		}
	}
}
