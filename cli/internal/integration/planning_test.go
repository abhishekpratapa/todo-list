package integration

// Dependencies, start dates, estimates, waiting and links from the command line
// (API revision 8): against the real server, through the socket and over
// HTTPS. The fake server answers as an older app would, which the commands must
// refuse, saying so.

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"todos/internal/api"
	"todos/internal/fakeserver"
)

// onReal runs a test against the real server, both ways.
func onReal(t *testing.T, fn func(t *testing.T, b *backend)) {
	for _, b := range backends {
		if strings.HasPrefix(b.name, "real/") {
			t.Run(b.name, func(t *testing.T) { fn(t, b.make(t)) })
		}
	}
}

func TestPlanningFields(t *testing.T) {
	onReal(t, func(t *testing.T, b *backend) {
		ctx := context.Background()
		sum, err := b.client.Summary(ctx)
		if err != nil {
			t.Fatal(err)
		}
		day := func(n int) string {
			d, _ := time.Parse("2006-01-02", sum.Date)
			return d.AddDate(0, 0, n).Format("2006-01-02")
		}
		paint := b.add(t, "Buy paint")
		fence := b.add(t, "Paint fence")
		lights := b.add(t, "Hang lights")
		id := func(task api.Task) string { return fmt.Sprint(task.ID) }

		// edit sets each field; "" clears it.
		ok(t, b.env, "edit", id(fence), "--start", "today", "--estimate", "1h30m", "--waiting-on", "Dry weather",
			"--link", "https://example.com/fence", "--link", "~/Notes/fence.md", "--depends-on", "#"+id(paint), "--due", "+3d")
		got := b.get(t, fence.ID)
		if got.StartDate != day(0) || got.EstimateMinutes != 90 || got.WaitingOn != "Dry weather" || !slices.Equal(got.Links, []string{"https://example.com/fence", "~/Notes/fence.md"}) || !slices.Equal(got.DependsOn, []int{paint.ID}) {
			t.Fatalf("edit set %+v", got)
		}
		fails(t, b.env, 2, `--estimate: Invalid estimate "90"`, "edit", id(fence), "--estimate", "90")
		fails(t, b.env, 2, `--depends-on takes task numbers`, "edit", id(fence), "--depends-on", "soon")
		fails(t, b.env, 2, `start date .* is after the due date`, "edit", id(fence), "--start", day(9))

		// dep adds by number or by words from the title, and refuses a loop.
		ok(t, b.env, "dep", "add", id(lights), id(fence), "buy paint")
		if got := b.get(t, lights.ID); !slices.Equal(got.DependsOn, []int{fence.ID, paint.ID}) {
			t.Fatalf("dep add: %v", got.DependsOn)
		}
		fails(t, b.env, 2, fmt.Sprintf(`Can't make #%d depend on #%d: #%d already depends on #%d \(#%d → #%d → #%d\), so that would be a loop`, paint.ID, lights.ID, lights.ID, paint.ID, lights.ID, fence.ID, paint.ID), "dep", "add", id(paint), id(lights))
		ok(t, b.env, "dep", "rm", id(lights), id(paint))
		if got := b.get(t, lights.ID); !slices.Equal(got.DependsOn, []int{fence.ID}) {
			t.Fatalf("dep rm: %v", got.DependsOn)
		}

		// ls filters by the new fields; for a pipe each row is as it always was.
		for _, c := range []struct {
			args []string
			want string
		}{
			{[]string{"ls", "--ready"}, "Buy paint"},
			{[]string{"ls", "--ready=false"}, "Paint fence, Hang lights"},
			{[]string{"ls", "--blocked-by-deps"}, "Paint fence, Hang lights"},
			{[]string{"ls", "--waiting"}, "Paint fence"},
			{[]string{"ls", "--has-start"}, "Paint fence"},
			{[]string{"ls", "--has-start=false", "--sort", "id"}, "Buy paint, Hang lights"},
			{[]string{"ls", "--start", "today"}, "Paint fence"},
			{[]string{"ls", "--search", "dry weather"}, "Paint fence"},
			{[]string{"ls", "--waiting", "--sort", "waiting"}, "Paint fence"},
		} {
			if got := titles(ok(t, b.env, c.args...)); got != c.want {
				t.Errorf("todos %s: %q, want %q", strings.Join(c.args, " "), got, c.want)
			}
		}
		fails(t, b.env, 2, `Invalid start "overdue"`, "ls", "--start", "overdue")

		// show says what it waits on, what waits on it, and its links.
		shown := ok(t, b.env, "show", id(fence))
		for _, want := range []string{
			"starts " + day(0), "estimate 1h30m",
			fmt.Sprintf("Not ready: waits on #%d Buy paint; waiting on Dry weather since today.", paint.ID),
			fmt.Sprintf("Depends on\n  [ ] #%d Buy paint  To do", paint.ID),
			fmt.Sprintf("Needed by\n  [ ] #%d Hang lights  To do", lights.ID),
			"Links\n  https://example.com/fence\n  ~/Notes/fence.md",
		} {
			if !strings.Contains(shown, want) {
				t.Errorf("todos show: no %q in\n%s", want, shown)
			}
		}

		// done says which tasks it unblocked: on a terminal only, so through --json here.
		res := decode[api.TaskResult](t, ok(t, b.env, "done", id(paint), "--json"))
		if len(res.Unblocked) != 1 || res.Unblocked[0].ID != fence.ID || res.Unblocked[0].Ready == nil || *res.Unblocked[0].Ready {
			t.Fatalf("done: unblocked %+v", res.Unblocked)
		}
		ok(t, b.env, "edit", id(fence), "--waiting-on", "")
		if got := b.get(t, fence.ID); got.WaitingOn != "" || got.WaitingSince != "" || got.Ready == nil || !*got.Ready {
			t.Fatalf("clearing waiting: %+v", got)
		}

		// today: the waiting group, from the app's Today view.
		b.add(t, "Cancel subscription")
		waits := b.get(t, b.add(t, "Reply to Raguram").ID)
		ok(t, b.env, "edit", id(*waits), "--waiting-on", "Raguram's reply")
		today := decode[api.Today](t, ok(t, b.env, "today", "--json"))
		if len(today.Waiting) != 1 || today.Waiting[0].ID != waits.ID {
			t.Fatalf("today: waiting %+v", today.Waiting)
		}
		// Clearing the rest.
		ok(t, b.env, "edit", id(fence), "--start", "", "--estimate", "", "--link", "", "--depends-on", "")
		if got := b.get(t, fence.ID); got.StartDate != "" || got.EstimateMinutes != 0 || len(got.Links) != 0 || len(got.DependsOn) != 0 {
			t.Fatalf("clearing: %+v", got)
		}
	})
}

func TestPlanningNeedsANewerApp(t *testing.T) {
	b := fakeSocket(t)
	b.fake.Configure(func(s *fakeserver.Server) { s.Revision = 7 })
	task := b.add(t, "On an older Mac")
	for _, args := range [][]string{
		{"ls", "--ready"},
		{"ls", "--start", "today"},
		{"ls", "--sort", "waiting"},
		{"dep", "add", fmt.Sprint(task.ID), fmt.Sprint(task.ID)},
		{"edit", fmt.Sprint(task.ID), "--estimate", "1h"},
	} {
		fails(t, b.env, 8, `need a newer Todos app: this one speaks API revision 7, and .* came with revision 8`, args...)
	}
	if got := b.get(t, task.ID); got.Rev != 1 {
		t.Fatalf("nothing should have changed: %+v", got)
	}
	// Everything else works as it did.
	ok(t, b.env, "ls")
	ok(t, b.env, "today")
}
