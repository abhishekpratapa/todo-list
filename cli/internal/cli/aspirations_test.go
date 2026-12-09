package cli

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"todos/internal/api"
	"todos/internal/fakeserver"
)

// withAspirations is a harness whose fake Todos speaks revision 9, with two
// pre-habits (Type faster, 6 of 8 so far; Stretch, nothing logged yet) and two
// wishes (Learn the guitar, said on two days; Meditate, said once).
func withAspirations(t *testing.T, tty bool) *harness {
	t.Helper()
	h := newHarness(t, tty, true)
	h.fake.Configure(func(s *fakeserver.Server) { s.Revision = 9 })
	h.fake.AddAspiration("Type faster", "prehabit", func(a *fakeserver.Aspiration) {
		a.Phrasings = []string{"i'd like to type faster"}
		a.Day, a.Done, a.Missed, a.Time, a.Place = 9, 6, 2, "09:00", "Stanford"
	})
	h.fake.AddAspiration("Stretch in the evening", "prehabit")
	h.fake.AddAspiration("Learn the guitar", "wish", func(a *fakeserver.Aspiration) { a.SaidOn = []string{"2026-11-05", "2026-11-20"} })
	h.fake.AddAspiration("Meditate", "wish", func(a *fakeserver.Aspiration) { a.SaidOn = []string{"2026-11-29"} })
	return h
}

func (h *harness) ok(t *testing.T, args ...string) string {
	t.Helper()
	if code := h.run(args...); code != 0 {
		t.Fatalf("%v: exit %d, %q", args, code, h.err.String())
	}
	return h.out.String()
}

func (h *harness) fails(t *testing.T, code int, want string, args ...string) {
	t.Helper()
	if got := h.run(args...); got != code || !strings.Contains(h.err.String(), want) {
		t.Errorf("%v: exit %d (want %d), %q (want it to say %q)", args, got, code, h.err.String(), want)
	}
}

func TestAspirationsNeedRevision9(t *testing.T) {
	h := newHarness(t, false, true)
	h.fake.Configure(func(s *fakeserver.Server) { s.Revision = 8 })
	h.fake.AddHabit("Gym", nil)
	for _, args := range [][]string{{"wish", "type faster"}, {"wish"}, {"prehabit"}, {"prehabit", "done", "typing"}, {"prehabit", "tuning"}, {"prehabit", "feedback"}} {
		h.fails(t, ExitVersion, "wishes and pre-habits need a newer Todos app: this one speaks API revision 8, and wishes and pre-habits came with revision 9", args...)
	}
	// Everything else is as it was.
	if out := h.ok(t, "habit"); !strings.Contains(out, "Gym") {
		t.Errorf("habit with an app at revision 8: %q", out)
	}
	if h.run("wish", "--json", "x"); !strings.Contains(h.err.String(), `"code":"version"`) {
		t.Errorf("--json: %q", h.err.String())
	}
}

func TestWish(t *testing.T) {
	h := withAspirations(t, false)
	if out := h.ok(t, "wish", "learn", "to", "juggle"); out != "A new wish: “Learn to juggle”. Said once; 2 more days and it becomes a pre-habit.\n" {
		t.Errorf("wish: %q", out)
	}
	// Said again in other words, and pointed at the wish it is: counted there,
	// and the wording kept. The third day makes it a pre-habit.
	var res api.Expressed
	if err := json.Unmarshal([]byte(h.ok(t, "wish", "play guitar", "--as", "guitar", "--json")), &res); err != nil || !res.Matched || res.Aspiration.ID != 3 || res.Message == "" {
		t.Errorf("wish --json: %v %+v", err, res)
	}
	if !res.Promoted || res.Aspiration.Stage != "prehabit" || res.Aspiration.Phrasings[1] != "play guitar" {
		t.Errorf("said on the third day: %+v", res)
	}
	// Said again, the wording is known.
	if out := h.ok(t, "wish", "play guitar"); out != "“Learn the guitar” is already a pre-habit. Noted.\n" {
		t.Errorf("said again: %q", out)
	}

	// The list, for a pipe: id, state, days of days needed, last said, title.
	if got, want := h.ok(t, "wish"), "4\twish\t1/3\t2026-11-29\tMeditate\n5\twish\t1/3\t"+time.Now().Format("2006-01-02")+"\tLearn to juggle\n"; got != want {
		t.Errorf("wish:\n%q\nwant\n%q", got, want)
	}
	// What saying it would do; nothing changes.
	if out := h.ok(t, "wish", "-n", "meditate"); out != "A wish: “Meditate”.\n" {
		t.Errorf("wish -n: %q", out)
	}
	if out := h.ok(t, "wish", "-n", "meditate"); out != "A wish: “Meditate”.\n" {
		t.Errorf("wish -n again: %q", out)
	}
	h.fails(t, ExitUsage, "say the wish", "wish", "--as", "guitar")
	h.fails(t, ExitNotFound, `no wish matches "piano"`, "wish", "play", "--as", "piano")
}

func TestWishesOnATerminal(t *testing.T) {
	h := withAspirations(t, true)
	out := plain(h.ok(t, "wish"))
	for _, want := range []string{"Wishes (2)", "#3  Learn the guitar  said on 2 of the 3 days it takes · said 2 times", "on Nov 5, Nov 20", "#4  Meditate", "said on 1 day of the 3 it takes · said once"} {
		if !strings.Contains(out, want) {
			t.Errorf("wish on a terminal lacks %q:\n%s", want, out)
		}
	}
	if out := plain(h.ok(t, "wish", "meditate")); out != "✓ “Meditate” is a wish, said on 2 different days; 1 more days and it becomes a pre-habit.\n" {
		t.Errorf("saying a wish on a terminal: %q", out)
	}
}

func TestPrehabitList(t *testing.T) {
	h := withAspirations(t, false)
	h.ok(t, "prehabit", "done", "type faster")
	// To log today first; then what is done today. Wishes stay out of it.
	want := "2\tdue\tr1 1/14\t-\tStretch in the evening\n1\tdone\tr1 9/14\t78%\tType faster\n"
	for _, args := range [][]string{{"prehabit"}, {"prehabit", "ls"}, {"prehabits"}} {
		if got := h.ok(t, args...); got != want {
			t.Errorf("%v:\n%q\nwant\n%q", args, got, want)
		}
	}
	if got := h.ok(t, "prehabit", "ls", "--all"); !strings.Contains(got, "3\twish\t2/3\t2026-11-20\tLearn the guitar\n") {
		t.Errorf("prehabit ls --all: %q", got)
	}
	var list api.AspirationList
	if err := json.Unmarshal([]byte(h.ok(t, "prehabit", "--json")), &list); err != nil || len(list.Aspirations) != 2 || list.Wishes != 2 {
		t.Errorf("prehabit --json: %v %+v", err, list)
	}

	tty := withAspirations(t, true)
	tty.fake.Questions = []fakeserver.Question{{ID: "half:1:1", Ask: "half", Text: "How is the plan?", Choices: [][2]string{{"much", "Too much"}, {"right", "About right"}}}}
	out := plain(tty.ok(t, "prehabit"))
	for _, want := range []string{"Pre-habits (2 to log today)", "#1  Type faster", "Round 1 · day 9 of 14 · 75%", "○ today", "every day for 14 days, at 09:00, at Stanford", "A question about these is waiting: todos prehabit feedback"} {
		if !strings.Contains(out, want) {
			t.Errorf("prehabit on a terminal lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "Meditate") || strings.Contains(out, "guitar") {
		t.Errorf("wishes shown with pre-habits:\n%s", out)
	}
}

func TestLoggingAPrehabit(t *testing.T) {
	h := withAspirations(t, false)
	if got := h.ok(t, "prehabit", "done", "type", "--place", "Stanford", "--if", "slept well", "--if-not", "after coffee", "--tag", "coffee", "--tag", "desk", "-m", "felt good"); got != "1\tdone\tr1 9/14\t78%\tType faster\n" {
		t.Errorf("prehabit done: %q", got)
	}
	got := h.fake.AspirationAttempts(1)
	if len(got) != 1 {
		t.Fatalf("attempts: %v", got)
	}
	b, _ := json.Marshal(got[0])
	for _, want := range []string{`"outcome":"done"`, `"place":"Stanford"`, `"conditions":{"after coffee":false,"slept well":true}`, `"tags":["coffee","desk"]`, `"note":"felt good"`, `"via":"command line"`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("the attempt lacks %s: %s", want, b)
		}
	}
	// Missed, yesterday; then taking today's back.
	h.ok(t, "prehabit", "missed", "stretch", "--yesterday", "--tag", "tired")
	if a := h.fake.AspirationAttempts(2); len(a) != 1 || a[0]["day"] != time.Now().AddDate(0, 0, -1).Format("2006-01-02") || a[0]["outcome"] != "missed" {
		t.Errorf("missed yesterday: %v", a)
	}
	if got := h.ok(t, "prehabit", "undo", "1"); got != "1\tdue\tr1 9/14\t75%\tType faster\n" {
		t.Errorf("prehabit undo: %q", got)
	}
	// Several at once, one JSON line each.
	out := h.ok(t, "prehabit", "done", "1", "2", "--json")
	if lines := strings.Split(strings.TrimSpace(out), "\n"); len(lines) != 2 || !strings.Contains(lines[0], `"attempt"`) {
		t.Errorf("done 1 2 --json: %q", out)
	}

	// A wish is not a pre-habit; a name that fits two asks for a number.
	h.fails(t, ExitUsage, "“Meditate” is a wish, not a pre-habit", "prehabit", "done", "meditate")
	h.fails(t, ExitNotFound, `no pre-habit matches "piano"`, "prehabit", "done", "piano")
	h.fails(t, ExitNotFound, "there is no pre-habit #99", "prehabit", "missed", "99")
	h.fails(t, ExitUsage, "--at takes a time of day", "prehabit", "done", "1", "--at", "noon")
	h.fails(t, ExitUsage, "matches 2; use a number:\n  #1  Type faster  (pre-habit)\n  #2  Stretch in the evening  (pre-habit)", "prehabit", "done", "e")
	h.fails(t, ExitUsage, "which pre-habit?", "prehabit", "done")
}

// Undoing several with --json prints one document, pretty or not: a single
// json.Unmarshal reads it, which fails on anything after the first value.
func TestPrehabitUndoJSONIsOneDocument(t *testing.T) {
	for _, tty := range []bool{false, true} {
		h := withAspirations(t, tty)
		h.ok(t, "prehabit", "done", "1")
		h.ok(t, "prehabit", "missed", "1")
		h.ok(t, "prehabit", "done", "2")
		out := h.ok(t, "prehabit", "undo", "1", "2", "--json")
		var res struct {
			Aspiration api.Aspiration `json:"aspiration"`
			Undone     []int          `json:"undone"`
		}
		if err := json.Unmarshal([]byte(out), &res); err != nil {
			t.Fatalf("tty %v: undo 1 2 --json is not one document: %v\n%s", tty, err, out)
		}
		// The last one undone, and every attempt taken back from both.
		if res.Aspiration.ID != 2 || res.Aspiration.Today == nil || res.Aspiration.Today.Outcome != "" || len(res.Undone) != 3 {
			t.Errorf("tty %v: undo 1 2 --json: %+v", tty, res)
		}
		// Nothing to take back is still one document, with an empty list.
		out = h.ok(t, "prehabit", "undo", "1", "--json")
		var none struct {
			Aspiration api.Aspiration `json:"aspiration"`
			Undone     []int          `json:"undone"`
		}
		if err := json.Unmarshal([]byte(out), &none); err != nil || none.Aspiration.ID != 1 || none.Undone == nil || len(none.Undone) != 0 {
			t.Errorf("tty %v: undo with nothing to take back: %v %s", tty, err, out)
		}
	}
}

// The app reads "yesterday" from the moment the attempt happened, so with --at
// yesterday's date is sent, not "yesterday" (which would be the day before).
func TestLoggingYesterdayAtATime(t *testing.T) {
	h := withAspirations(t, false)
	chicago, err := time.LoadLocation("America/Chicago")
	if err != nil {
		t.Skip(err)
	}
	h.fake.Configure(func(s *fakeserver.Server) { s.Now = func() time.Time { return time.Now().In(chicago) } })
	h.ok(t, "prehabit", "done", "stretch", "--yesterday", "--at", "12:00")
	want := time.Now().In(chicago).AddDate(0, 0, -1).Format("2006-01-02")
	if a := h.fake.AspirationAttempts(2); len(a) != 1 || a[0]["day"] != want || !strings.HasPrefix(a[0]["at"].(string), want+"T12:00:00") {
		t.Errorf("done yesterday at 12:00: %v", a)
	}
}

func TestLoggingOnATerminal(t *testing.T) {
	h := withAspirations(t, true)
	if out := plain(h.ok(t, "prehabit", "done", "type", "--yesterday")); out != "✓ Done #1 Type faster (yesterday)  Round 1 · day 9 of 14 · 75%\n" {
		t.Errorf("done on a terminal: %q", out)
	}
	// Two that fit: asked which.
	h.ask.choice = 1
	h.ok(t, "prehabit", "missed", "e")
	if len(h.ask.asked) != 1 || !strings.Contains(h.ask.asked[0], `Which did you mean by "e"?`) || len(h.fake.AspirationAttempts(2)) != 1 {
		t.Errorf("asked %v; attempts %v", h.ask.asked, h.fake.AspirationAttempts(2))
	}
}

func TestAttemptAt(t *testing.T) {
	now := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC) // 14:00 in Chicago
	for _, c := range []struct{ clock, day, want string }{
		{"08:45", "2026-12-03", "2026-12-03T08:45:00-06:00"},
		{"23:30", "2026-12-02", "2026-12-02T23:30:00-06:00"},
		{"1:15", "2026-12-02", "2026-12-03T01:15:00-06:00"}, // after midnight: still the evening before
	} {
		if got, err := attemptAt(c.clock, c.day, "America/Chicago", now); err != nil || got != c.want {
			t.Errorf("attemptAt(%s, %s) = %q, %v; want %q", c.clock, c.day, got, err, c.want)
		}
	}
	if _, err := attemptAt("15:00", "2026-12-03", "America/Chicago", now); err == nil || !strings.Contains(err.Error(), "hasn't come yet") {
		t.Errorf("a time to come: %v", err)
	}
	if _, err := attemptAt("25:00", "2026-12-03", "America/Chicago", now); err == nil {
		t.Errorf("25:00 accepted")
	}
}

func TestShowingAPrehabit(t *testing.T) {
	h := withAspirations(t, true)
	out := plain(h.ok(t, "prehabit", "show", "type"))
	for _, want := range []string{"#1 Type faster  pre-habit", "Plan: every day for 14 days, at 09:00, at Stanford.", "The bar: 80% of at least 3 days.", "Round 1 · day 9 of 14 · 75%", "●●●●●●✕✕", "To graduate", "[ ] The round is complete: day 9 of 14.", "[ ] A rate of 80%: 6 of 8.", "Suggestion\nMake it smaller. (todos prehabit revise --suggested)"} {
		if !strings.Contains(out, want) {
			t.Errorf("show lacks %q:\n%s", want, out)
		}
	}
	var got struct {
		Aspiration api.Aspiration `json:"aspiration"`
	}
	if err := json.Unmarshal([]byte(h.ok(t, "prehabit", "show", "1", "--json")), &got); err != nil || len(got.Aspiration.Rounds) != 1 {
		t.Errorf("show --json: %v %+v", err, got)
	}
	// A wish can be shown too.
	if out := plain(h.ok(t, "prehabit", "show", "guitar")); !strings.Contains(out, "Wish, said on 2 of the 3 days it takes.") || !strings.Contains(out, "Said on: Nov 5, Nov 20") {
		t.Errorf("show a wish:\n%s", out)
	}
}

func TestStartReviseDropAndDelete(t *testing.T) {
	h := withAspirations(t, false)
	if got := h.ok(t, "prehabit", "start", "guitar", "--weeks", "3", "--rate", "70%"); got != "3\tdue\tr1 1/21\t-\tLearn the guitar\n" {
		t.Errorf("start: %q", got)
	}
	h.fails(t, ExitUsage, "already a pre-habit", "prehabit", "start", "3")

	h.fails(t, ExitUsage, "say what changes", "prehabit", "revise", "type")
	if got := h.ok(t, "prehabit", "revise", "type", "--suggested"); got != "1\tdue\tr2 1/7\t-\tType faster\n" {
		t.Errorf("revise --suggested: %q", got)
	}
	h.ok(t, "prehabit", "revise", "type", "--length", "10", "--time", "", "-m", "mornings are full")
	var full struct {
		Aspiration api.Aspiration `json:"aspiration"`
	}
	_ = json.Unmarshal([]byte(h.ok(t, "prehabit", "show", "1", "--json")), &full)
	if r := full.Aspiration.Rounds; len(r) != 3 || r[1].Why != "mornings are full" || r[0].Why != "Make it smaller." || r[2].Total != 10 {
		t.Errorf("rounds after two revisions: %+v", r)
	}
	h.fails(t, ExitUsage, "give one of --daily, --days and --per-week", "prehabit", "revise", "type", "--daily", "--per-week", "3")
	h.fails(t, ExitUsage, "give --length or --weeks, not both", "prehabit", "revise", "type", "--length", "7", "--weeks", "2")
	h.fails(t, ExitUsage, `"many" is not a share`, "prehabit", "revise", "type", "--rate", "many")

	if got := h.ok(t, "prehabit", "drop", "meditate", "-m", "not now"); got != "4\tdropped\t-\t-\tMeditate\n" {
		t.Errorf("drop: %q", got)
	}
	h.fails(t, ExitUsage, "deleting needs a yes", "prehabit", "rm", "meditate")
	if got := h.ok(t, "prehabit", "rm", "meditate", "--yes"); got != "4\n" {
		t.Errorf("rm: %q", got)
	}
	h.fails(t, ExitNotFound, "no wish or pre-habit matches", "prehabit", "rm", "meditate", "--yes")

	// On a terminal, dropping a pre-habit and deleting ask first.
	tty := withAspirations(t, true)
	tty.fails(t, ExitInterrupted, "Not dropped.", "prehabit", "drop", "stretch")
	tty.fails(t, ExitInterrupted, "Not deleted.", "prehabit", "rm", "stretch")
	tty.ask.yes = true
	tty.ok(t, "prehabit", "drop", "stretch")
	if len(tty.ask.asked) != 3 || !strings.Contains(tty.ask.asked[0], "Drop the pre-habit #2 “Stretch in the evening”?") || !strings.Contains(tty.ask.asked[1], "Delete the pre-habit #2") {
		t.Errorf("asked: %v", tty.ask.asked)
	}
}

func TestGraduating(t *testing.T) {
	h := withAspirations(t, false)
	// The bar isn't met: refused, saying why and what to do.
	h.fails(t, ExitUsage, "hasn’t met its bar yet: The round is complete: day 9 of 14. A rate of 80%: 6 of 8. Pass --force to graduate it anyway", "prehabit", "graduate", "type")
	h.run("prehabit", "graduate", "type", "--json")
	if !strings.Contains(h.err.String(), `"code":"bar_not_met"`) {
		t.Errorf("--json refusal: %q", h.err.String())
	}
	got := h.ok(t, "prehabit", "graduate", "type", "--force", "--name", "Typing")
	if got != "1\thabit\t#1\t-\tType faster\n" {
		t.Errorf("graduate --force: %q", got)
	}
	if out := h.ok(t, "habit"); !strings.Contains(out, "Typing") {
		t.Errorf("the habit it made: %q", out)
	}
	h.fails(t, ExitUsage, "“Type faster” is a habit, not a pre-habit", "prehabit", "graduate", "1")

	// On a terminal: what isn't met, then the habit it would make, each asked.
	tty := withAspirations(t, true)
	tty.ask.yes = true
	out := plain(tty.ok(t, "prehabit", "graduate", "type"))
	if !strings.HasPrefix(out, "✓ Graduated #1 Type faster (now habit #1 “Type faster”)") {
		t.Errorf("graduate on a terminal: %q", out)
	}
	if len(tty.ask.asked) != 2 || tty.ask.asked[0] != "Graduate it anyway?" || tty.ask.asked[1] != "Make the habit Type faster, every day: Morning (reminds 08:30)?" {
		t.Errorf("asked: %q", tty.ask.asked)
	}
	if !strings.Contains(tty.err.String(), "[ ] The round is complete: day 9 of 14.") {
		t.Errorf("what isn't met: %q", tty.err.String())
	}
	tty.ask.yes = false
	tty.fails(t, ExitInterrupted, "Not graduated.", "prehabit", "graduate", "stretch")
}

func TestTuning(t *testing.T) {
	h := withAspirations(t, false)
	h.fake.Proposals = []fakeserver.Proposal{{ID: "round.length:up", Key: "round.length", To: 21, Evidence: "Make rounds 21 days instead of 14: you said “Too short” 3 of the last 4 times."}}
	if got := h.ok(t, "prehabit", "tuning"); !strings.Contains(got, "round.length\t14\t14\thand\t21\n") || !strings.Contains(got, "bar.minRate\t0.8\t0.8\thand\t-\n") {
		t.Errorf("tuning for a pipe: %q", got)
	}
	if got := h.ok(t, "prehabit", "tuning", "set", "bar.minRate", "75%", "-m", "too hard"); got != "bar.minRate: 0.8 → 0.75.\n" {
		t.Errorf("set: %q", got)
	}
	if got := h.ok(t, "prehabit", "tuning", "set", "questions.paused", "on"); got != "questions.paused: false → true.\n" {
		t.Errorf("set a switch: %q", got)
	}
	if got := h.ok(t, "prehabit", "tuning", "set", "questions.paused", "on"); got != "questions.paused is already true.\n" {
		t.Errorf("set it again: %q", got)
	}
	h.fails(t, ExitNotFound, `there is no setting "round.size". The settings: promote.days, round.length`, "prehabit", "tuning", "set", "round.size", "3")
	h.fails(t, ExitUsage, "round.length is a whole number", "prehabit", "tuning", "set", "round.length", "two")
	h.fails(t, ExitUsage, "must be from 7 to 42", "prehabit", "tuning", "set", "round.length", "70")
	if got := h.ok(t, "prehabit", "tuning", "undo", "1"); got != "Took back change 1: bar.minRate is 0.8 again.\n" {
		t.Errorf("undo: %q", got)
	}
	if got := h.ok(t, "prehabit", "tuning", "accept", "round.length:up"); got != "Applied: round.length is now 21.\n" {
		t.Errorf("accept: %q", got)
	}
	h.fails(t, ExitUsage, "resetting every setting needs a yes", "prehabit", "tuning", "reset")
	if got := h.ok(t, "prehabit", "tuning", "reset", "round.length"); got != "round.length: back to its default, 14 (was 21).\n" {
		t.Errorf("reset one: %q", got)
	}
	if got := h.ok(t, "prehabit", "tuning", "reset", "--yes"); got != "1 settings back to their defaults.\n" {
		t.Errorf("reset all: %q", got)
	}
	if got := h.ok(t, "prehabit", "tuning", "ask", "half", "off"); !strings.HasPrefix(got, `Stopped asking "half" questions.`) {
		t.Errorf("ask off: %q", got)
	}
	var tuning api.Tuning
	if err := json.Unmarshal([]byte(h.ok(t, "prehabit", "tuning", "--json")), &tuning); err != nil || len(tuning.History) != 6 || !tuning.Questions.Kinds[0].Stopped {
		t.Errorf("tuning --json: %v %+v", err, tuning)
	}

	tty := withAspirations(t, true)
	tty.fake.Proposals = h.fake.Proposals[:0]
	tty.fake.Proposals = append(tty.fake.Proposals, fakeserver.Proposal{ID: "round.length:up", Key: "round.length", To: 21, Evidence: "Make rounds 21 days instead of 14."})
	out := plain(tty.ok(t, "prehabit", "tuning", "--all"))
	for _, want := range []string{"Settings", "round.length      14", "What round.length controls.", "Proposed: Make rounds 21 days instead of 14.", "todos prehabit tuning accept round.length:up", "Questions", "At most 1 a day"} {
		if !strings.Contains(out, want) {
			t.Errorf("tuning on a terminal lacks %q:\n%s", want, out)
		}
	}
	if got := plain(tty.ok(t, "prehabit", "tuning", "decline", "round.length:up")); got != "Kept as it is. It won't be proposed again for two weeks.\n" {
		t.Errorf("decline: %q", got)
	}
}

func TestFeedback(t *testing.T) {
	h := withAspirations(t, false)
	h.fake.Questions = []fakeserver.Question{
		{ID: "length:1:1", Ask: "length", Text: "Was 14 days the right length?", Choices: [][2]string{{"short", "Too short"}, {"right", "About right"}, {"long", "Too long"}}},
		{ID: "half:2:1", Ask: "half", Text: "How is the plan?", Choices: [][2]string{{"much", "Too much"}, {"right", "About right"}}},
	}
	if got := h.ok(t, "prehabit", "feedback"); got != "length:1:1\tWas 14 days the right length?\n" {
		t.Errorf("feedback for a pipe: %q", got)
	}
	h.fails(t, ExitUsage, "answer one of: short, right, long, notnow or stop", "prehabit", "feedback", "length:1:1", "maybe")
	// By the start of its words, by number, by id.
	if got := h.ok(t, "prehabit", "feedback", "length:1:1", "too s"); got != "Noted: “Too short”.\n" {
		t.Errorf("answer: %q", got)
	}
	h.ok(t, "prehabit", "feedback", "half:2:1", "1")
	if got := h.fake.Answers(); got["length:1:1"] != "short" || got["half:2:1"] != "much" {
		t.Errorf("answers: %v", got)
	}
	h.fails(t, ExitUsage, "give a question's id and the answer", "prehabit", "feedback", "length:1:1")

	tty := withAspirations(t, true)
	tty.fake.Questions = h.fake.Questions
	tty.ask.choice = 3 // Not now
	if got := tty.ok(t, "prehabit", "feedback"); got != "Not now: it will come back another day.\n" {
		t.Errorf("not now: %q", got)
	}
	if tty.ask.asked[0] != "Was 14 days the right length? Too short | About right | Too long | Not now | Stop asking this" {
		t.Errorf("asked: %q", tty.ask.asked)
	}
	tty.ask.choice = 4
	if got := tty.ok(t, "prehabit", "feedback"); !strings.HasPrefix(got, "Stopped asking this. `todos prehabit tuning ask length on`") {
		t.Errorf("stop: %q", got)
	}
}

func TestPickChoice(t *testing.T) {
	q := &api.Question{Choices: []api.Choice{{ID: "short", Label: "Too short"}, {ID: "right", Label: "About right"}, {ID: "long", Label: "Too long"}}}
	for typed, want := range map[string]string{"right": "right", "2": "right", "about": "right", "Too l": "long", "not now": "notnow", "Stop asking this": "stop"} {
		if got, err := pickChoice(q, typed); err != nil || got != want {
			t.Errorf("pickChoice(%q) = %q, %v; want %q", typed, got, err, want)
		}
	}
	if _, err := pickChoice(q, "too"); err == nil {
		t.Errorf("an answer that fits two was taken")
	}
	if got, _ := pickChoice(nil, "Yes"); got != "yes" {
		t.Errorf("a question not listed: %q", got)
	}
}

func TestPlanFlags(t *testing.T) {
	plan := func(base map[string]any, args ...string) (map[string]any, error) {
		var pf planFlags
		cmd := &cobra.Command{Use: "x"}
		pf.add(cmd)
		if err := cmd.ParseFlags(args); err != nil {
			t.Fatal(err)
		}
		return pf.plan(cmd, base)
	}
	if got, _ := plan(nil); got != nil {
		t.Errorf("no flags: %v", got)
	}
	got, err := plan(map[string]any{"length": 14, "bar": map[string]any{"minAttempts": 10}}, "--days", "mon, wed", "--weeks", "3", "--place", "", "--track", "slept well", "--track", "after coffee", "--rate", "0.75", "--anchor", "Time", "--minimum", "2 minutes")
	b, _ := json.Marshal(got)
	if err != nil || string(b) != `{"bar":{"anchor":"time","minAttempts":10,"minRate":0.75},"conditions":["slept well","after coffee"],"minimum":"2 minutes","place":null,"schedule":{"days":["mon","wed"],"kind":"days"},"weeks":3}` {
		t.Errorf("plan: %s, %v", b, err)
	}
	if got, _ := plan(nil, "--track", ""); len(got["conditions"].([]string)) != 0 {
		t.Errorf("--track \"\": %v", got)
	}
}

// A number from 0 to 1 is a fraction; above 1, or with %, a percent.
func TestParseShare(t *testing.T) {
	for in, want := range map[string]float64{
		"0": 0, "0.5": 0.5, "0.8": 0.8, "1": 1, " 1 ": 1,
		"80": 0.8, "80%": 0.8, "100%": 1, "100": 1, "1%": 0.01, "1.5%": 0.015, "0%": 0, "80.5%": 0.805, "80.5": 0.805, "2.5": 0.025,
	} {
		if got, err := parseShare(in); err != nil || math.Abs(got-want) > 1e-12 {
			t.Errorf("parseShare(%q) = %v, %v; want %v", in, got, err, want)
		}
	}
	for in, want := range map[string]string{
		"1.5":  `"1.5" could be meant either way: a fraction is from 0 to 1 (0.8 is 80%), and for 1.5% write 1.5%`,
		"1.99": `for 1.99% write 1.99%`,
		"101":  `"101" is over 100%`,
		"150%": `"150%" is over 100%`,
		"-0.2": `"-0.2" is below 0%`,
		"most": `"most" is not a share: give a percent (80 or 80%) or a fraction from 0 to 1 (0.8; 1 is 100%)`,
		"%":    `is not a share`,
		"NaN":  `is not a share`,
	} {
		if _, err := parseShare(in); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("parseShare(%q): %v, want it to say %q", in, err, want)
		}
	}
}

// Every place a share is read follows the one rule: --rate, and the settings.
func TestSharesEverywhere(t *testing.T) {
	h := withAspirations(t, false)
	for rate, want := range map[string]float64{"1": 1, "0.75": 0.75, "75": 0.75, "75%": 0.75} {
		var res struct {
			Aspiration struct {
				Bar struct {
					MinRate float64 `json:"minRate"`
				} `json:"bar"`
			} `json:"aspiration"`
		}
		if err := json.Unmarshal([]byte(h.ok(t, "prehabit", "revise", "1", "--rate", rate, "--json")), &res); err != nil || res.Aspiration.Bar.MinRate != want {
			t.Errorf("--rate %s: %v, %v, want %v", rate, res.Aspiration.Bar.MinRate, err, want)
		}
	}
	h.fails(t, ExitUsage, `--rate: "1.5" could be meant either way`, "prehabit", "revise", "1", "--rate", "1.5")
	h.fails(t, ExitUsage, `--rate: "120%" is over 100%`, "prehabit", "revise", "1", "--rate", "120%")
	for _, c := range [][2]string{{"0.75", "0.8 → 0.75"}, {"75", "already 0.75"}, {"0.9", "0.75 → 0.9"}, {"75%", "0.9 → 0.75"}} {
		if got := h.ok(t, "prehabit", "tuning", "set", "bar.minRate", c[0]); !strings.Contains(got, c[1]) {
			t.Errorf("tuning set bar.minRate %s: %q, want %q", c[0], got, c[1])
		}
	}
	h.fails(t, ExitUsage, `bar.minRate: "1.5" could be meant either way`, "prehabit", "tuning", "set", "bar.minRate", "1.5")
}

func TestAspirationHelp(t *testing.T) {
	h := withAspirations(t, false)
	out := h.ok(t, "--help")
	for _, want := range []string{"wish", "prehabit", "Trials on the way from a wish to a habit: pre-habits"} {
		if !strings.Contains(out, want) {
			t.Errorf("help lacks %q", want)
		}
	}
	out = h.ok(t, "prehabit", "--help")
	for _, want := range []string{"done", "missed", "show", "revise", "graduate", "drop", "tuning", "feedback", "start", "undo"} {
		if !strings.Contains(out, want) {
			t.Errorf("prehabit help lacks %q", want)
		}
	}
}
