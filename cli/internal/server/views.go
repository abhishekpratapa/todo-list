package server

import (
	"sort"
	"strconv"
	"strings"
	"time"

	"todos/internal/fold"
	"todos/internal/query"
)

// What the API answers about tasks, worked out from the fold the way
// src/api-v1.js and src/store.js work it out.

func tasksOf(state *fold.Obj) []*fold.Obj {
	list := state.Obj("todos").Arr("todos")
	ids := map[int]bool{}
	for _, x := range list {
		ids[x.(*fold.Obj).Int("id")] = true
	}
	out := make([]*fold.Obj, 0, len(list))
	for _, x := range list {
		t := x.(*fold.Obj)
		// A task deleted by an older copy of the app is still named by the ones
		// that depended on it. It holds nothing up, and is left out of what is shown.
		deps := t.Arr("dependsOn")
		dangling := false
		for _, d := range deps {
			if n, _ := d.(float64); !ids[int(n)] {
				dangling = true
			}
		}
		if dangling {
			t = fold.CloneObj(t)
			var kept []any
			for _, d := range deps {
				if n, _ := d.(float64); ids[int(n)] {
					kept = append(kept, d)
				}
			}
			if kept == nil {
				kept = []any{}
			}
			t.Set("dependsOn", kept)
		}
		out = append(out, t)
	}
	return out
}

func str(v any) string {
	s, _ := v.(string)
	return s
}

// view is a task as the rules for lists see it.
func view(t *fold.Obj) query.Task {
	q := query.Task{
		ID: t.Int("id"), Title: str(t.Get("title")), Notes: str(t.Get("notes")),
		Status: str(t.Get("status")), Priority: str(t.Get("priority")), Assignee: str(t.Get("assignee")),
		Due: str(t.Get("due")), Project: str(t.Get("project")),
		CreatedAt: str(t.Get("createdAt")), UpdatedAt: str(t.Get("updatedAt")), CompletedAt: str(t.Get("completedAt")),
		StartDate: str(t.Get("startDate")), WaitingOn: str(t.Get("waitingOn")), WaitingSince: str(t.Get("waitingSince")),
		Key: str(t.Get("key")),
	}
	for _, x := range t.Arr("tags") {
		q.Tags = append(q.Tags, str(x))
	}
	for _, x := range t.Arr("subtasks") {
		if s, ok := x.(*fold.Obj); ok {
			q.Subtasks = append(q.Subtasks, str(s.Get("title")))
		}
	}
	for _, x := range t.Arr("dependsOn") {
		if n, ok := x.(float64); ok {
			q.DependsOn = append(q.DependsOn, int(n))
		}
	}
	return q
}

// describer adds to each task what is worked out from the whole list
// (blockedBy, dependents, scheduled, ready), and on a device what only it
// knows: the provisional number a task had here, and its conflict copies.
type describer struct {
	idx        query.Index
	dependents map[int][]int
	today      string
	was        map[int]int // real number -> the provisional one this device gave it
	copies     map[int]int
}

func newDescriber(state *fold.Obj, device, today string) *describer {
	list := tasksOf(state)
	d := &describer{
		idx:        query.NewIndex(list, view),
		dependents: query.Dependents(list, view),
		today:      today,
		was:        map[int]int{},
		copies:     map[int]int{},
	}
	meta := state.Obj("meta")
	prefix := device + ":task:"
	for _, k := range meta.Obj("aliases").Keys() {
		if strings.HasPrefix(k, prefix) {
			n, _ := strconv.Atoi(k[len(prefix):])
			d.was[meta.Obj("aliases").Int(k)] = n
		}
	}
	for _, k := range meta.Obj("conflicts").Keys() {
		n, _ := strconv.Atoi(k)
		d.copies[n] = len(meta.Obj("conflicts").Arr(k))
	}
	return d
}

func ints(list []int) []any {
	out := make([]any, len(list))
	for i, n := range list {
		out[i] = float64(n)
	}
	return out
}

// Ref is how a task is named: "23", or "~4" for one this device made that
// the hub hasn't numbered yet.
func Ref(id int) string {
	if id < 0 {
		return "~" + strconv.Itoa(-id)
	}
	return strconv.Itoa(id)
}

func (d *describer) describe(t *fold.Obj) *fold.Obj {
	out := fold.CloneObj(t)
	q := view(t)
	out.Set("blockedBy", ints(d.idx.BlockedBy(q)))
	deps := d.dependents[q.ID]
	if deps == nil {
		deps = []int{}
	}
	out.Set("dependents", ints(deps))
	out.Set("scheduled", query.IsScheduled(q, d.today))
	out.Set("ready", d.idx.IsReady(q, d.today))
	// Revision 10, on a device.
	out.Set("ref", Ref(q.ID))
	if was, ok := d.was[q.ID]; ok {
		out.Set("was", Ref(was))
	}
	if n := d.copies[q.ID]; n > 0 {
		out.Set("copies", float64(n))
	}
	return out
}

// brief leaves out a task's activity, and says how many comments it has.
func brief(t *fold.Obj) *fold.Obj {
	out := fold.NewObj()
	comments := 0
	for _, k := range t.Keys() {
		if k == "activity" {
			for _, a := range t.Arr("activity") {
				if e, ok := a.(*fold.Obj); ok && e.Str("kind") == "comment" {
					comments++
				}
			}
			continue
		}
		out.Set(k, t.Get(k))
	}
	out.Set("comments", float64(comments))
	return out
}

func briefs(d *describer, list []*fold.Obj) []any {
	out := make([]any, len(list))
	for i, t := range list {
		out[i] = brief(d.describe(t))
	}
	return out
}

// summarize is the counts on the dashboard's tiles (summarize in src/store.js).
func summarize(list []*fold.Obj, today string, now time.Time) *fold.Obj {
	idx := query.NewIndex(list, view)
	weekAgo := fold.ISO(now.Add(-7 * 24 * time.Hour).UnixMilli())
	v := query.Today(list, view, today, nil)
	var open, inProgress, blocked, claude, done7, ready, blockedByDeps, waiting int
	for _, t := range list {
		q := view(t)
		if q.Status == "done" {
			if q.CompletedAt >= weekAgo && q.CompletedAt != "" {
				done7++
			}
			continue
		}
		open++
		switch q.Status {
		case "in_progress":
			inProgress++
		case "blocked":
			blocked++
		}
		if q.Assignee == "claude" {
			claude++
		}
		if idx.IsReady(q, today) {
			ready++
		}
		if len(idx.BlockedBy(q)) > 0 {
			blockedByDeps++
		}
		if q.WaitingOn != "" {
			waiting++
		}
	}
	return fold.NewObj(
		"open", float64(open), "in_progress", float64(inProgress), "blocked", float64(blocked),
		"overdue", float64(len(v.Overdue)), "due_today", float64(len(v.Today)), "claude", float64(claude),
		"done_7d", float64(done7), "ready", float64(ready), "blocked_by_deps", float64(blockedByDeps), "waiting", float64(waiting),
	)
}

// dueGroups is open tasks grouped by when they are due (dueGroups in src/store.js).
func dueGroups(list []*fold.Obj, today, week string) map[string][]*fold.Obj {
	v := query.Today(list, view, today, query.DefaultSort)
	groups := map[string][]*fold.Obj{"overdue": v.Overdue, "today": v.Today, "upcoming": {}, "undated": {}, "later": {}}
	for _, t := range query.Sorted(list, view, query.DefaultSort) {
		q := view(t)
		if q.Status == "done" {
			continue
		}
		switch {
		case q.Due == "":
			groups["undated"] = append(groups["undated"], t)
		case q.Due > today && q.Due <= week:
			groups["upcoming"] = append(groups["upcoming"], t)
		case q.Due > week:
			groups["later"] = append(groups["later"], t)
		}
	}
	for _, name := range []string{"upcoming", "later"} {
		g := groups[name]
		sort.SliceStable(g, func(i, j int) bool { return view(g[i]).Due < view(g[j]).Due })
	}
	return groups
}

// dailySummary is what the 9 AM summary would say: nil when nothing is due
// today or overdue. Like the Today view, it counts only what is ready.
func dailySummary(list []*fold.Obj, today string) (title, body string, tasks []*fold.Obj) {
	idx := query.NewIndex(list, view)
	for _, t := range list {
		q := view(t)
		if q.Status != "done" && q.Due != "" && q.Due <= today && idx.IsReady(q, today) {
			tasks = append(tasks, t)
		}
	}
	if len(tasks) == 0 {
		return "", "", nil
	}
	overdue := 0
	for _, t := range tasks {
		if view(t).Due < today {
			overdue++
		}
	}
	dueToday := len(tasks) - overdue
	var parts []string
	if dueToday > 0 {
		parts = append(parts, strconv.Itoa(dueToday)+" due today")
	}
	if overdue > 0 {
		parts = append(parts, strconv.Itoa(overdue)+" overdue")
	}
	var titles []string
	for i, t := range tasks {
		if i == 4 {
			break
		}
		titles = append(titles, str(t.Get("title")))
	}
	body = strings.Join(titles, ", ")
	if len(tasks) > 4 {
		body += ", and " + strconv.Itoa(len(tasks)-4) + " more"
	}
	return strings.Join(parts, " · "), body, tasks
}
