package integration

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"todos/internal/api"
)

// The rules of wishes and pre-habits are the app's, so this runs against the
// real server only: over its socket and over HTTPS. The fake's stand-in rules
// are for the command's own tests (internal/cli).
func onTheRealServer(t *testing.T, fn func(t *testing.T, b *backend)) {
	for _, b := range backends {
		if strings.HasPrefix(b.name, "real/") {
			t.Run(b.name, func(t *testing.T) { fn(t, b.make(t)) })
		}
	}
}

func TestAspirations(t *testing.T) {
	onTheRealServer(t, func(t *testing.T, b *backend) {
		ctx := context.Background()
		today := ""
		if list, _, err := b.client.Aspirations(ctx, "", false); err != nil {
			t.Fatalf("listing: %v", err)
		} else if list.Zone == "" {
			t.Fatalf("no zone: %+v", list)
		}

		// A wish, in the app's words; then what saying it again would do.
		if got := ok(t, b.env, "wish", "I'd like to type faster"); got != "A new wish: “Type faster”. Said once; 2 more days and it becomes a pre-habit.\n" {
			t.Errorf("wish: %q", got)
		}
		if got := ok(t, b.env, "wish", "-n", "typing faster"); !strings.Contains(got, "Type faster") {
			t.Errorf("wish -n: %q", got)
		}
		said := decode[api.Expressed](t, ok(t, b.env, "wish", "typing faster", "--json"))
		if !said.Matched || said.Days != 1 || said.Aspiration.ID != 1 || len(said.Aspiration.Phrasings) != 2 {
			t.Errorf("said again: %+v", said)
		}
		today = said.Aspiration.Said.LastDay
		if got, want := ok(t, b.env, "wish"), "1\twish\t1/3\t"+today+"\tType faster\n"; got != want {
			t.Errorf("wish list: %q, want %q", got, want)
		}
		// Wishes are kept out of the pre-habits' list.
		if got := ok(t, b.env, "prehabit"); got != "" {
			t.Errorf("prehabit, with only a wish: %q", got)
		}

		// Started by hand, by the app's own matching ("typing" is "type").
		if got := ok(t, b.env, "prehabit", "start", "typing", "--track", "slept well", "--place", "Stanford", "--minimum", "2 minutes"); got != "1\tdue\tr1 1/14\t-\tType faster\n" {
			t.Errorf("prehabit start: %q", got)
		}
		if got := ok(t, b.env, "prehabit", "done", "typing", "--place", "stanford", "--if", "slept well", "--tag", "coffee", "-m", "felt good"); got != "1\tdone\tr1 1/14\t100%\tType faster\n" {
			t.Errorf("prehabit done: %q", got)
		}
		full, err := b.client.Aspiration(ctx, 1)
		if err != nil || len(full.Attempts) != 1 {
			t.Fatalf("the aspiration: %v %+v", err, full)
		}
		a := full.Attempts[0]
		via := "command line"
		if !b.local {
			via = "todos on "
		}
		if a.Outcome != "done" || a.Place != "stanford" || !a.Conditions["slept well"] || len(a.Tags) != 1 || a.Tags[0] != "coffee" || a.Note != "felt good" || a.By != "me" || !strings.HasPrefix(a.Via, via) {
			t.Errorf("the attempt as the app has it: %+v", a)
		}
		// Logged again the same day, the latest counts; taken back, the day is open again.
		ok(t, b.env, "prehabit", "missed", "1", "--tag", "tired")
		if got := ok(t, b.env, "prehabit", "ls"); got != "1\tmissed\tr1 1/14\t0%\tType faster\n" {
			t.Errorf("after missed: %q", got)
		}
		if got := ok(t, b.env, "prehabit", "undo", "typing"); got != "1\tdue\tr1 1/14\t-\tType faster\n" {
			t.Errorf("prehabit undo: %q", got)
		}
		// Before the round started there is nothing to log.
		fails(t, b.env, 2, "is outside it", "prehabit", "done", "typing", "--yesterday")
		if at := time.Now().Add(-time.Minute); at.Format("2006-01-02") == today && at.Hour() >= 3 {
			ok(t, b.env, "prehabit", "done", "typing", "--at", at.Format("15:04"))
		} else {
			ok(t, b.env, "prehabit", "done", "typing")
		}

		// The panel's numbers, in text.
		show := ok(t, b.env, "prehabit", "show", "typing")
		for _, want := range []string{"#1 Type faster  pre-habit", "Said as: “I'd like to type faster”, “typing faster”", "at Stanford, at least: 2 minutes", "Noting: slept well.", "Round 1 · day 1 of 14 · 100%", "To graduate", "[ ] The round is complete: day 1 of 14."} {
			if !strings.Contains(show, want) {
				t.Errorf("show lacks %q:\n%s", want, show)
			}
		}

		// Graduating early is refused with what isn't met, and then forced.
		fails(t, b.env, 2, "hasn’t met its bar yet", "prehabit", "graduate", "typing")
		fails(t, b.env, 2, `"code":"bar_not_met"`, "prehabit", "graduate", "typing", "--json")
		graduated := decode[api.AspirationResult](t, ok(t, b.env, "prehabit", "graduate", "typing", "--force", "--name", "Typing", "--json"))
		if graduated.Habit == nil || graduated.Habit.Name != "Typing" || graduated.Aspiration.Stage != "habit" || graduated.Aspiration.HabitID != graduated.Habit.ID {
			t.Errorf("graduated: %+v", graduated)
		}
		if got := ok(t, b.env, "habit"); !strings.Contains(got, "\tTyping\n") {
			t.Errorf("the habit it made: %q", got)
		}
		fails(t, b.env, 2, "is a habit, not a pre-habit", "prehabit", "done", "typing")

		// A wish dropped, said again: a wish once more. Deleting needs a yes.
		ok(t, b.env, "wish", "learn the guitar")
		if got := ok(t, b.env, "prehabit", "drop", "guitar", "-m", "not now"); got != "2\tdropped\t-\t-\tLearn the guitar\n" {
			t.Errorf("drop: %q", got)
		}
		if got := ok(t, b.env, "wish", "learn the guitar"); !strings.Contains(got, "is a wish again") {
			t.Errorf("said again after dropping: %q", got)
		}
		fails(t, b.env, 2, "deleting needs a yes", "prehabit", "rm", "guitar")
		if got := ok(t, b.env, "prehabit", "rm", "guitar", "--yes"); got != "2\n" {
			t.Errorf("rm: %q", got)
		}

		// The settings: changed with why, taken back, reset.
		if got := ok(t, b.env, "prehabit", "tuning", "set", "round.length", "21", "-m", "two weeks is too short"); got != "round.length: 14 days → 21 days.\n" {
			t.Errorf("tuning set: %q", got)
		}
		fails(t, b.env, 2, `"round.length" must be from 7 to 42`, "prehabit", "tuning", "set", "round.length", "70")
		var tuning api.Tuning
		if err := json.Unmarshal([]byte(ok(t, b.env, "prehabit", "tuning", "--json")), &tuning); err != nil || len(tuning.History) != 1 || tuning.History[0].Reason != "two weeks is too short" || tuning.History[0].Source != "owner" {
			t.Errorf("tuning --json: %v %+v", err, tuning.History)
		}
		if got := ok(t, b.env, "prehabit", "tuning"); !strings.Contains(got, "round.length\t21\t14\tfeedback\t-\n") {
			t.Errorf("tuning for a pipe: %q", got)
		}
		if got := ok(t, b.env, "prehabit", "tuning", "undo", "1"); !strings.HasPrefix(got, "Took back change 1: round.length is 14 again.") {
			t.Errorf("tuning undo: %q", got)
		}
		ok(t, b.env, "prehabit", "tuning", "set", "bar.minRate", "75%")
		ok(t, b.env, "prehabit", "tuning", "reset", "--yes")
		if got := ok(t, b.env, "prehabit", "tuning", "ask", "half", "off"); !strings.HasPrefix(got, `Stopped asking "half" questions.`) {
			t.Errorf("tuning ask: %q", got)
		}
		if err := json.Unmarshal([]byte(ok(t, b.env, "prehabit", "tuning", "--json")), &tuning); err != nil || tuning.Setting("bar.minRate").Value != 0.8 || !contains(tuning.Questions.Stopped, "half") {
			t.Errorf("after reset and stopping: %v %+v", err, tuning.Questions)
		}
		// No question is due on the first day: nothing to say.
		if got := ok(t, b.env, "prehabit", "feedback"); got != "" {
			t.Errorf("feedback: %q", got)
		}
		fails(t, b.env, 2, "No open question", "prehabit", "feedback", "half:1:1", "right")
	})
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
