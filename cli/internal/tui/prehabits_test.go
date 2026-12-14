package tui

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/exp/golden"

	"todos/internal/api"
	"todos/internal/fakeserver"
)

func aspirationOf(t testing.TB, js string) api.Aspiration {
	t.Helper()
	var out api.Aspiration
	if err := json.Unmarshal([]byte(js), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// somePrehabits is one of each: to log today, done today, and a round that has
// ended meeting its bar.
func somePrehabits(t testing.TB) prehabitsMsg {
	const plan = `"plan":{"schedule":{"kind":"daily"},"length":14,"time":"09:00","place":"Stanford","cue":null,"minimum":"2 minutes","conditions":[],"bar":{"minRate":0.8,"minAttempts":10,"anchor":"none"}},"planLine":"every day for 14 days"`
	return prehabitsMsg{list: []api.Aspiration{
		aspirationOf(t, `{"id":7,"title":"Type faster","stage":"prehabit",`+plan+`,
			"round":{"n":2,"day":6,"total":14,"line":"Round 2 · day 6 of 14 · 83%","rate":0.8333},
			"today":{"day":"2026-10-13","asked":true,"outcome":null},"yesterday":{"day":"2026-10-12","asked":true,"outcome":"done"}}`),
		aspirationOf(t, `{"id":8,"title":"Meditate","stage":"prehabit","plan":{"schedule":{"kind":"daily"},"length":14,"conditions":[],"bar":{}},"planLine":"every day for 14 days",
			"round":{"n":1,"day":3,"total":14,"line":"Round 1 · day 3 of 14 · 100%","rate":1},
			"today":{"day":"2026-10-13","asked":true,"outcome":"done"},"yesterday":{"day":"2026-10-12","asked":true,"outcome":"done"}}`),
		aspirationOf(t, `{"id":9,"title":"Stretch in the evening","stage":"prehabit","plan":{"schedule":{"kind":"daily"},"length":14,"conditions":[],"bar":{}},"planLine":"every day for 14 days",
			"round":{"n":1,"day":15,"total":14,"complete":true,"met":true,"line":"Round 1 · ended 2026-10-11 · 86%","rate":0.86},
			"today":{"day":"2026-10-13","asked":false,"outcome":null},"yesterday":{"day":"2026-10-12","asked":false,"outcome":null}}`),
	}}
}

func prehabitBoard(t testing.TB, width, height int, habits bool) Model {
	opts := options()
	opts.Habits, opts.Aspirations = true, true
	m := New(context.Background(), opts)
	m = send(m, tea.WindowSizeMsg{Width: width, Height: height}, sample(t), stateMsg{Connected: true}, somePrehabits(t))
	if habits {
		m = send(m, someHabits(t))
	}
	return m
}

func TestPrehabitsPanel(t *testing.T) {
	for _, size := range [][2]int{{110, 30}, {56, 18}} {
		t.Run(fmt.Sprintf("%dx%d", size[0], size[1]), func(t *testing.T) {
			// Down past the five habits, onto the first pre-habit.
			m := press(prehabitBoard(t, size[0], size[1], true), "t", "G", "k", "k")
			wellFormed(t, m)
			golden.RequireEqual(t, []byte(plain(m)))
		})
	}
}

func TestPrehabitsOnTheBoard(t *testing.T) {
	m := prehabitBoard(t, 110, 30, false)
	// With no habits, the panel still opens for pre-habits; the status line counts what is left.
	s := plain(m)
	if !strings.Contains(s, "pre-habits: 1 to log") || strings.Contains(s, "habits: ") && !strings.Contains(s, "pre-habits: ") {
		t.Errorf("status line:\n%s", s)
	}
	p := press(m, "t")
	s = plain(p)
	for _, want := range []string{"Pre-habits", "Pre-habits · trials", "Type faster", "Round 2 · day 6 of 14 · 83%", "○ today", "● done", "round ended · bar met", "every day for 14 days, at 09:00, at Stanford, at least: 2 minutes", "x done · m missed · u take back · p yesterday"} {
		if !strings.Contains(s, want) {
			t.Errorf("the panel lacks %q:\n%s", want, s)
		}
	}
	// What can't be logged is said, and nothing is sent.
	for _, c := range []struct {
		keys []string
		want string
	}{
		{[]string{"j", "x"}, "Stretch in the evening's round has ended"}, // ended
		{[]string{"j", "j", "x"}, ""},                                    // done already: nothing to send
		{[]string{"p"}, "Type faster has nothing left from yesterday"},
		{[]string{"y"}, ""}, // y does nothing here: it is "yes" in the board's questions
	} {
		q := press(p, c.keys...)
		next, cmd := q.Update(tap([]rune(c.keys[len(c.keys)-1])[0]))
		if cmd != nil || c.want != "" && !strings.Contains(plain(next.(Model)), c.want) {
			t.Errorf("%v: %v\n%s", c.keys, cmd, plain(next.(Model)))
		}
	}
	// The help names the panel for both.
	if h := plain(press(m, "?")); !strings.Contains(h, "habits and pre-habits") {
		t.Errorf("help:\n%s", h)
	}
}

// prehabitsServer is a fake Todos with a habit and two pre-habits.
func prehabitsServer(f *fakeserver.Server) {
	f.Configure(func(s *fakeserver.Server) { s.Revision = 9 })
	f.Add("A task")
	f.AddHabit("Gym", nil)
	f.AddAspiration("Type faster", "prehabit", func(a *fakeserver.Aspiration) { a.Day, a.Done, a.Missed = 6, 4, 1 })
	f.AddAspiration("Meditate", "prehabit", func(a *fakeserver.Aspiration) { a.Day = 2 })
	f.AddAspiration("Learn the guitar", "wish")
}

func TestPrehabitsAreLoggedFromThePanel(t *testing.T) {
	r := start(t, 110, 26, prehabitsServer)
	r.waitFor(t, "pre-habits: 2 to log")
	r.Send(tap('t'))
	r.waitFor(t, "Pre-habits · trials")
	if strings.Contains(r.until(t, "the panel", func(f *frame) bool { return strings.Contains(f.screen, "Meditate") }).screen, "guitar") {
		t.Error("a wish is shown on the board")
	}
	// Down from the habit to the first pre-habit: x is done, and the app's numbers come back.
	r.Send(tap('j'))
	r.waitFor(t, "x done · m missed")
	r.Send(tap('x'))
	r.waitFor(t, "Done: Type faster · Round 1")
	r.waitFor(t, "pre-habits: 1 to log")
	// Done moves it down the list: the selection stays on it. u takes it back.
	r.Send(tap('u'))
	r.waitFor(t, "Took back today's Type faster")
	r.waitFor(t, "pre-habits: 2 to log")
	// m is missed.
	r.Send(tap('m'))
	r.waitFor(t, "Missed: Type faster")
	if got := r.fake.AspirationAttempts(1); len(got) != 2 || got[1]["outcome"] != "missed" || got[1]["via"] != "command line" {
		t.Errorf("what the app has: %v", got)
	}
	// p logs yesterday as done; y does nothing.
	r.Send(tap('y'))
	r.Send(tap('p'))
	r.waitFor(t, "Logged yesterday's Type faster")

	// Something logged elsewhere shows up without a key.
	r.fake.AddAspiration("Stretch", "prehabit")
	r.waitFor(t, "Stretch")
	r.waitFor(t, "pre-habits: 2 to log")
}

func TestAnAppWithoutAspirationsIsNotAskedForThem(t *testing.T) {
	r := start(t, 100, 24, habitsServer) // revision 5
	r.waitFor(t, "habits: 3 left")
	r.Send(tap('r'))
	r.waitFor(t, "updated just now")
	for _, req := range r.fake.Requests() {
		if strings.Contains(req.Path, "/aspirations") {
			t.Errorf("an app from before aspirations was asked for %s", req.Path)
		}
	}
}
