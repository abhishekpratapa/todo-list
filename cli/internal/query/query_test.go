package query

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
)

// The cases the app's rules (src/query.js) and the iPhone app's pass too.
const fixture = "../../../test/fixtures/query-cases.json"

type fixtureCase struct {
	Name      string                   `json:"name"`
	Tasks     string                   `json:"tasks"`
	Today     string                   `json:"today"`
	Filter    map[string]string        `json:"filter"`
	Sort      string                   `json:"sort"`
	View      string                   `json:"view"`
	Error     string                   `json:"error"`
	Expect    json.RawMessage          `json:"expect"`
	Readiness map[string]readinessCase `json:"readiness"`
}

// What is worked out about one task.
type readinessCase struct {
	BlockedBy  []int `json:"blockedBy"`
	Dependents []int `json:"dependents"`
	Scheduled  bool  `json:"scheduled"`
	Ready      bool  `json:"ready"`
}

// A task as the fixture writes it: the app's JSON, with null where it has none.
type fixtureTask struct {
	ID       int      `json:"id"`
	Title    string   `json:"title"`
	Notes    string   `json:"notes"`
	Status   string   `json:"status"`
	Priority string   `json:"priority"`
	Due      *string  `json:"due"`
	Project  *string  `json:"project"`
	Tags     []string `json:"tags"`
	Assignee string   `json:"assignee"`
	Subtasks []struct {
		Title string `json:"title"`
	} `json:"subtasks"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
	CompletedAt  *string `json:"completedAt"`
	DependsOn    []int   `json:"dependsOn"`
	StartDate    *string `json:"startDate"`
	WaitingOn    *string `json:"waitingOn"`
	WaitingSince *string `json:"waitingSince"`
	Key          *string `json:"key"`
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (f fixtureTask) task() Task {
	t := Task{ID: f.ID, Title: f.Title, Notes: f.Notes, Status: f.Status, Priority: f.Priority, Assignee: f.Assignee,
		Due: deref(f.Due), Project: deref(f.Project), Tags: f.Tags, CreatedAt: f.CreatedAt, UpdatedAt: f.UpdatedAt, CompletedAt: deref(f.CompletedAt),
		DependsOn: f.DependsOn, StartDate: deref(f.StartDate), WaitingOn: deref(f.WaitingOn), WaitingSince: deref(f.WaitingSince), Key: deref(f.Key)}
	for _, s := range f.Subtasks {
		t.Subtasks = append(t.Subtasks, s.Title)
	}
	return t
}

// The estimates and how minutes are written, from the same file.
type estimates struct {
	Estimates []struct {
		Text    string `json:"text"`
		Minutes *int   `json:"minutes"`
		Error   bool   `json:"error"`
	} `json:"estimates"`
	Formats []struct {
		Minutes int    `json:"minutes"`
		Text    string `json:"text"`
	} `json:"formats"`
}

func read(t *testing.T, into any) {
	t.Helper()
	b, err := os.ReadFile(filepath.FromSlash(fixture))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatal(err)
	}
}

func load(t *testing.T) (map[string][]Task, string, []fixtureCase) {
	t.Helper()
	var file struct {
		Today    string                      `json:"today"`
		Defaults map[string]any              `json:"defaults"`
		Sets     map[string][]map[string]any `json:"taskSets"`
		Cases    []fixtureCase               `json:"cases"`
	}
	read(t, &file)
	sets := map[string][]Task{}
	for name, list := range file.Sets {
		for _, own := range list {
			merged := map[string]any{}
			for k, v := range file.Defaults {
				merged[k] = v
			}
			for k, v := range own {
				merged[k] = v
			}
			raw, _ := json.Marshal(merged)
			var ft fixtureTask
			if err := json.Unmarshal(raw, &ft); err != nil {
				t.Fatal(err)
			}
			sets[name] = append(sets[name], ft.task())
		}
	}
	return sets, file.Today, file.Cases
}

func ids(list []Task) []int {
	out := []int{}
	for _, t := range list {
		out = append(out, t.ID)
	}
	return out
}

func same(t Task) Task { return t }

func TestSharedCases(t *testing.T) {
	sets, today, cases := load(t)
	if len(cases) < 50 {
		t.Fatalf("only %d cases", len(cases))
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			set := c.Tasks
			if set == "" {
				set = "board"
			}
			// Backwards, so nothing can pass by leaving the tasks in the order they came.
			tasks := slices.Clone(sets[set])
			slices.Reverse(tasks)
			day := c.Today
			if day == "" {
				day = today
			}
			var refused *Error
			switch c.Error {
			case "sort":
				if _, err := ParseSort(c.Sort); !errors.As(err, &refused) {
					t.Fatalf("sort %q: want an error, got %v", c.Sort, err)
				}
				return
			case "filter":
				if _, err := ParseFilter(c.Filter); !errors.As(err, &refused) {
					t.Fatalf("filter %v: want an error, got %v", c.Filter, err)
				}
				return
			case "":
			default:
				t.Fatalf("an error is \"sort\" or \"filter\", not %q", c.Error)
			}
			if c.View == "today" {
				var want struct{ Overdue, Today, Waiting, Held []int }
				if err := json.Unmarshal(c.Expect, &want); err != nil {
					t.Fatal(err)
				}
				view := Today(tasks, same, day, TodaySort)
				for _, g := range []struct {
					name      string
					got, want []int
				}{{"overdue", ids(view.Overdue), want.Overdue}, {"today", ids(view.Today), want.Today}, {"waiting", ids(view.Waiting), want.Waiting}, {"held", ids(view.Held), want.Held}} {
					if !slices.Equal(g.got, g.want) {
						t.Errorf("%s: got %v, want %v", g.name, g.got, g.want)
					}
				}
				return
			}
			if c.View != "" {
				t.Fatalf("the only view is \"today\", not %q", c.View)
			}
			if c.Readiness != nil {
				idx := NewIndex(tasks, same)
				dependents := Dependents(tasks, same)
				for id, want := range c.Readiness {
					task := idx[atoi(t, id)]
					got := readinessCase{idx.BlockedBy(task), dependents[task.ID], IsScheduled(task, day), idx.IsReady(task, day)}
					if got.Dependents == nil {
						got.Dependents = []int{}
					}
					if !slices.Equal(got.BlockedBy, want.BlockedBy) || !slices.Equal(got.Dependents, want.Dependents) || got.Scheduled != want.Scheduled || got.Ready != want.Ready {
						t.Errorf("#%s: got %+v, want %+v", id, got, want)
					}
				}
				return
			}
			var want []int
			if err := json.Unmarshal(c.Expect, &want); err != nil {
				t.Fatal(err)
			}
			sort, err := ParseSort(c.Sort)
			if err != nil {
				t.Fatal(err)
			}
			filter, err := ParseFilter(c.Filter)
			if err != nil {
				t.Fatal(err)
			}
			if got := ids(Select(tasks, same, filter, sort, day)); !slices.Equal(got, want) {
				t.Errorf("got %v, want %v", got, want)
			}
		})
	}
}

func atoi(t *testing.T, s string) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestSharedEstimates(t *testing.T) {
	var file estimates
	read(t, &file)
	if len(file.Estimates) < 20 || len(file.Formats) < 5 {
		t.Fatalf("only %d estimates and %d formats", len(file.Estimates), len(file.Formats))
	}
	for _, c := range file.Estimates {
		got, err := ParseEstimate(c.Text)
		var refused *Error
		switch {
		case c.Error:
			if !errors.As(err, &refused) {
				t.Errorf("%q: want it refused, got %d", c.Text, got)
			}
		case err != nil:
			t.Errorf("%q: %v", c.Text, err)
		case c.Minutes == nil && got != 0, c.Minutes != nil && got != *c.Minutes:
			t.Errorf("%q: got %d, want %v", c.Text, got, *c.Minutes)
		}
	}
	for _, c := range file.Formats {
		if got := FormatEstimate(c.Minutes); got != c.Text {
			t.Errorf("%d: got %q, want %q", c.Minutes, got, c.Text)
		}
		if back, err := ParseEstimate(c.Text); err != nil || back != c.Minutes {
			t.Errorf("%q reads back as %d, %v", c.Text, back, err)
		}
	}
	if _, err := ParseEstimate("90"); err == nil || err.Error() != `Invalid estimate "90". Expected a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours).` {
		t.Errorf("the refusal is the app's own: %v", err)
	}
}

func TestReadyNeedsTheWholeList(t *testing.T) {
	f, err := ParseFilter(map[string]string{"ready": "true"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if recover() == nil {
			t.Error("Matches without an index should panic when it needs one")
		}
	}()
	f.Matches(Task{ID: 1, Status: "todo"}, "2026-10-16", nil)
}

func TestSortText(t *testing.T) {
	s, err := ParseSort(" Due , -PRIORITY ")
	if err != nil || s.String() != "due,-priority" || s.IsDefault() {
		t.Errorf("ParseSort: %v %v", s, err)
	}
	if s, _ := ParseSort(""); !s.IsDefault() || s.String() != "default" {
		t.Errorf("nothing is the default order: %v", s)
	}
	_, err = ParseSort("due,dew")
	if err == nil || err.Error() != `Unknown sort key "dew". Sort by any of: default, status, priority, due, start, waiting, created, updated, completed, title, project, id. Separate keys with commas, and put - in front of one to reverse it, as in "due,-priority".` {
		t.Errorf("the refusal is the app's own: %v", err)
	}
}

func TestInTodayIsTheViewsGroups(t *testing.T) {
	sets, today, _ := load(t)
	for _, set := range []string{"board", "planning"} {
		view := Today(sets[set], same, today, TodaySort)
		in := map[int]bool{}
		for _, task := range append(view.Overdue, view.Today...) {
			in[task.ID] = true
		}
		idx := NewIndex(sets[set], same)
		for _, task := range sets[set] {
			if InToday(task, today, idx) != in[task.ID] {
				t.Errorf("%s #%d: InToday says %v", set, task.ID, !in[task.ID])
			}
		}
	}
}
