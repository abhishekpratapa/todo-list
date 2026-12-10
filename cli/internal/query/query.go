// Package query is the Todos app's rules for which tasks a list shows and in
// what order (src/query.js in the app), in Go: for the fake server the tests
// use, the board, which sorts and filters what it has loaded, and checking
// --sort before it is sent. The app's rules, this package and the iPhone app's
// all pass the same cases, test/fixtures/query-cases.json in the repository.
//
// A sort is a list of keys, each ascending or descending; as text,
// "due,-priority,created". A filter is a set of fields: values within a field
// are OR'ed, and different fields are AND'ed.
//
// Whether a task is ready depends on other tasks (the ones it depends on), so
// what needs it takes an Index of the whole list.
//
// One difference from the app: titles and project names are compared by their
// lowercase letters, not in the reader's language's alphabetical order. The two
// only part for letters outside plain ASCII, which the shared cases avoid.
package query

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Error is a sort or filter the rules don't accept. Its message is the app's own.
type Error struct{ msg string }

func (e *Error) Error() string { return e.msg }

func errorf(format string, args ...any) error { return &Error{fmt.Sprintf(format, args...)} }

// Task is what the rules look at in a task.
type Task struct {
	ID                                int
	Title, Notes                      string
	Status, Priority, Assignee        string
	Due                               string // YYYY-MM-DD, or empty
	Project                           string // empty for none
	Tags                              []string
	Subtasks                          []string // their titles
	CreatedAt, UpdatedAt, CompletedAt string   // ISO timestamps, or empty
	DependsOn                         []int    // ids of the tasks it waits on
	StartDate                         string   // YYYY-MM-DD, or empty
	WaitingOn                         string   // someone or something outside the list, or empty
	WaitingSince                      string   // ISO timestamp, or empty
	Key                               string   // the name another program gave it, or empty
}

var (
	statuses   = []string{"todo", "in_progress", "blocked", "done"}
	open       = []string{"todo", "in_progress", "blocked"}
	priorities = []string{"high", "medium", "low"}
	assignees  = []string{"me", "claude"}
)

// ---------- dates ----------

var dateRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// AddDays is the day n days after day, both YYYY-MM-DD.
func AddDays(day string, n int) string {
	d, err := time.Parse("2006-01-02", day)
	if err != nil {
		return day
	}
	return d.AddDate(0, 0, n).Format("2006-01-02")
}

// ---------- readiness ----------

// A task can depend on other tasks (DependsOn), start on a later day
// (StartDate), and wait on something outside the list (WaitingOn). None of that
// is a status: whether a task is ready is worked out from those fields.
//
// Ready: open and not marked blocked, every task it depends on is done, its
// start date isn't after today, and it isn't waiting on anything. An id that
// names no task (one deleted by an older copy of the app) holds nothing up.

// Index is the tasks of a list by id: what readiness is worked out from.
type Index map[int]Task

// NewIndex indexes items. view says what each item is as a task.
func NewIndex[T any](items []T, view func(T) Task) Index {
	idx := make(Index, len(items))
	for _, item := range items {
		t := view(item)
		idx[t.ID] = t
	}
	return idx
}

// BlockedBy is the ids of the tasks t depends on that aren't done yet, in the
// order it lists them.
func (idx Index) BlockedBy(t Task) []int {
	out := []int{}
	for _, id := range t.DependsOn {
		if d, ok := idx[id]; ok && d.Status != "done" {
			out = append(out, id)
		}
	}
	return out
}

// IsScheduled says whether t isn't to be started before a later day.
func IsScheduled(t Task, today string) bool { return t.StartDate != "" && t.StartDate > today }

// IsReady says whether t can be worked on now.
func (idx Index) IsReady(t Task, today string) bool {
	return t.Status != "done" && t.Status != "blocked" && len(idx.BlockedBy(t)) == 0 && !IsScheduled(t, today) && t.WaitingOn == ""
}

// Dependents is, for each task id, the ids of the tasks that depend on it,
// lowest first.
func Dependents[T any](items []T, view func(T) Task) map[int][]int {
	tasks := make([]Task, len(items))
	for i, item := range items {
		tasks[i] = view(item)
	}
	sort.Slice(tasks, func(i, j int) bool { return tasks[i].ID < tasks[j].ID })
	out := map[int][]int{}
	for _, t := range tasks {
		for _, id := range t.DependsOn {
			out[id] = append(out[id], t.ID)
		}
	}
	return out
}

// ---------- estimates ----------

// An estimate is kept in minutes and read and written as "15m", "1h30m", "0.5d"
// or "1d4h". A day is a working day: 8 hours.
const DayMinutes = 8 * 60

const (
	maxEstimate   = 1_000_000
	estimateForms = "a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours)"
)

var estimatePart = regexp.MustCompile(`^(\d+(?:\.\d+)?|\.\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\s*`)

// ParseEstimate reads an estimate as minutes. Nothing at all ("", "none") is 0:
// no estimate.
func ParseEstimate(text string) (int, error) {
	v := strings.ToLower(strings.TrimSpace(text))
	if v == "" || v == "none" || v == "null" {
		return 0, nil
	}
	minutes := 0.0
	for rest := v; rest != ""; {
		m := estimatePart.FindStringSubmatch(rest)
		if m == nil {
			return 0, errorf("Invalid estimate %q. Expected %s.", text, estimateForms)
		}
		n, _ := strconv.ParseFloat(m[1], 64)
		minutes += n * map[byte]float64{'d': DayMinutes, 'h': 60, 'm': 1}[m[2][0]]
		rest = rest[len(m[0]):]
	}
	// Halves away from zero, as the app's Math.round does for these (never negative).
	whole := int(math.Floor(minutes + 0.5))
	if whole < 1 {
		return 0, errorf("The estimate %q is less than a minute. Use %s, or null to clear it.", text, estimateForms)
	}
	if whole > maxEstimate {
		return 0, errorf("The estimate %q is too long.", text)
	}
	return whole, nil
}

// FormatEstimate writes minutes the way ParseEstimate reads them: 90 is "1h30m",
// 480 "1d", 720 "1d4h". 0 is "".
func FormatEstimate(minutes int) string {
	if minutes <= 0 {
		return ""
	}
	var b strings.Builder
	for _, part := range []struct {
		n    int
		unit string
	}{{minutes / DayMinutes, "d"}, {minutes % DayMinutes / 60, "h"}, {minutes % 60, "m"}} {
		if part.n > 0 {
			fmt.Fprintf(&b, "%d%s", part.n, part.unit)
		}
	}
	return b.String()
}

// ---------- sorting ----------

// Default is the order every list had before sorting could be chosen, and still
// has unless another is picked: in progress, blocked, to do, then done. Open
// tasks go by priority, then due date (undated last); done tasks by most
// recently finished. Ties always go to the lower id.
const Default = "default"

// Keys are what a list can be sorted by. start is the start date, and waiting
// when a task started waiting, so ascending is the longest wait first.
var Keys = []string{Default, "status", "priority", "due", "start", "waiting", "created", "updated", "completed", "title", "project", "id"}

// Key is one key of a sort, and which way it runs.
type Key struct {
	Name string
	Desc bool
}

// Sort is an ordered list of keys.
type Sort []Key

// DefaultSort is the default order.
var DefaultSort = Sort{{Name: Default}}

var (
	statusRank   = map[string]int{"in_progress": 0, "blocked": 1, "todo": 2, "done": 3}
	priorityRank = map[string]int{"high": 0, "medium": 1, "low": 2} // so "priority" ascending is most important first
)

// ParseSort reads "due,-priority". Nothing at all is the default order. A key
// that isn't one of Keys is refused, naming the ones there are.
func ParseSort(text string) (Sort, error) {
	var out Sort
	for _, part := range strings.Split(text, ",") {
		part = strings.ToLower(strings.TrimSpace(part))
		if part == "" {
			continue
		}
		desc := strings.HasPrefix(part, "-")
		name := part
		if desc {
			name = strings.TrimSpace(part[1:])
		}
		if !contains(Keys, name) {
			return nil, errorf(`Unknown sort key %q. Sort by any of: %s. Separate keys with commas, and put - in front of one to reverse it, as in "due,-priority".`, name, strings.Join(Keys, ", "))
		}
		if desc && name == Default {
			return nil, errorf(`The default order can't be reversed. Name the keys to sort by instead, as in "-due".`)
		}
		out = append(out, Key{name, desc})
	}
	if len(out) == 0 {
		return DefaultSort, nil
	}
	return out, nil
}

// String is the text form, as ParseSort reads it.
func (s Sort) String() string {
	parts := make([]string, len(s))
	for i, k := range s {
		parts[i] = k.Name
		if k.Desc {
			parts[i] = "-" + k.Name
		}
	}
	return strings.Join(parts, ",")
}

// IsDefault says whether s is the default order.
func (s Sort) IsDefault() bool { return len(s) == 0 || (len(s) == 1 && s[0].Name == Default) }

// value is what a task has for one key: a number or text, or nothing.
type value struct {
	n  int64
	s  string
	ok bool
}

func stamp(iso string) value {
	t, err := time.Parse(time.RFC3339Nano, iso)
	if iso == "" || err != nil {
		return value{}
	}
	return value{n: t.UnixMilli(), ok: true}
}

func valueOf(name string, t Task) value {
	switch name {
	case "status":
		r, ok := statusRank[t.Status]
		return value{n: int64(r), ok: ok}
	case "priority":
		r, ok := priorityRank[t.Priority]
		return value{n: int64(r), ok: ok}
	case "due":
		return value{s: t.Due, ok: t.Due != ""}
	case "start":
		return value{s: t.StartDate, ok: t.StartDate != ""}
	case "waiting":
		if t.WaitingOn == "" {
			return value{}
		}
		return stamp(t.WaitingSince)
	case "created":
		return stamp(t.CreatedAt)
	case "updated":
		return stamp(t.UpdatedAt)
	case "completed":
		return stamp(t.CompletedAt)
	case "title":
		return value{s: strings.ToLower(t.Title), ok: true}
	case "project":
		return value{s: strings.ToLower(t.Project), ok: t.Project != ""}
	}
	return value{n: int64(t.ID), ok: true}
}

// byKey compares two tasks by one key. A task with nothing to compare goes last
// whichever way the key runs: undated tasks stay at the bottom of "due" and of
// "-due" alike.
func byKey(name string, desc bool, a, b Task) int {
	x, y := valueOf(name, a), valueOf(name, b)
	if !x.ok || !y.ok {
		return boolInt(!x.ok) - boolInt(!y.ok)
	}
	c := strings.Compare(x.s, y.s)
	if x.n != y.n {
		c = -1
		if x.n > y.n {
			c = 1
		}
	}
	if desc {
		return -c
	}
	return c
}

func byDefault(a, b Task) int {
	if c := byKey("status", false, a, b); c != 0 {
		return c
	}
	if a.Status == "done" {
		return byKey("completed", true, a, b)
	}
	if c := byKey("priority", false, a, b); c != 0 {
		return c
	}
	return byKey("due", false, a, b)
}

// Compare orders two tasks: below zero when a comes first. The id breaks every
// remaining tie, so the same tasks come out in the same order on every client.
func (s Sort) Compare(a, b Task) int {
	for _, k := range s {
		c := 0
		if k.Name == Default {
			c = byDefault(a, b)
		} else {
			c = byKey(k.Name, k.Desc, a, b)
		}
		if c != 0 {
			return c
		}
	}
	return byKey("id", false, a, b)
}

// Sorted is a sorted copy of items. view says what each item is as a task.
func Sorted[T any](items []T, view func(T) Task, s Sort) []T {
	out := append([]T(nil), items...)
	sort.SliceStable(out, func(i, j int) bool { return s.Compare(view(out[i]), view(out[j])) < 0 })
	return out
}

// ---------- filtering ----------

// DueValues are the words due takes. overdue: open, and due before today.
// week: today through 7 days out. A bare date is everything due on or before
// it; before: and after: leave that day out.
var DueValues = []string{"overdue", "today", "tomorrow", "week", "none", "any"}

// StartValues are the words start takes: due's, all but overdue.
var StartValues = []string{"today", "tomorrow", "week", "none", "any"}

// Filter is a filter that ParseFilter has checked. A nil list doesn't narrow
// anything; an empty one matches nothing. A nil true-or-false field doesn't
// narrow anything either.
type Filter struct {
	Status, Priority, Assignee, Project, Tag []string
	TagMode                                  string // "any" or "all"
	Due                                      string // empty for any
	Start                                    string // the start date, in due's forms; empty for any
	HasStart, Ready, BlockedByDeps, Waiting  *bool
	Words                                    []string
	Key                                      string // the task's key, exactly; empty for any
}

// FilterFields are the fields of a filter, as GET /api/v1/tasks names them.
var FilterFields = []string{"status", "priority", "assignee", "project", "tag", "tagMode", "due", "start", "hasStart", "ready", "blockedByDeps", "waiting", "q", "key"}

// NeedsIndex says whether the filter looks at other tasks: ready and
// blockedByDeps do.
func (f Filter) NeedsIndex() bool { return f.Ready != nil || f.BlockedByDeps != nil }

// ParseFilter reads a filter given as text, the way GET /api/v1/tasks takes
// it. A field that is missing, or empty, doesn't narrow the list, except
// project, where "" means no project. A field that is given but names nothing
// (",") matches nothing, as the API's filters always have.
func ParseFilter(fields map[string]string) (Filter, error) {
	f := Filter{TagMode: "any"}
	given := func(name string) (string, bool) {
		v, ok := fields[name]
		return v, ok && v != ""
	}
	var err error
	if v, ok := given("status"); ok {
		var list []string
		if list, err = oneOf("status", v, append([]string{"open", "all"}, statuses...)); err != nil {
			return f, err
		}
		f.Status = []string{}
		for _, s := range statuses {
			for _, x := range list {
				if x == s || x == "all" || (x == "open" && contains(open, s)) {
					f.Status = append(f.Status, s)
					break
				}
			}
		}
	}
	if v, ok := given("priority"); ok {
		if f.Priority, err = oneOf("priority", v, priorities); err != nil {
			return f, err
		}
	}
	if v, ok := given("assignee"); ok {
		if f.Assignee, err = oneOf("assignee", v, assignees); err != nil {
			return f, err
		}
	}
	// Projects are separated by commas, and an empty one means "no project". A
	// name with a comma in it still matches as a whole, as it did when this took
	// a single name.
	if v, ok := fields["project"]; ok {
		f.Project = values(v)
		if strings.Contains(v, ",") {
			f.Project = append(f.Project, strings.ToLower(strings.TrimSpace(v)))
		}
	}
	if v, ok := given("tag"); ok {
		f.Tag = []string{}
		for _, tag := range values(v) {
			if strings.HasPrefix(tag, "#") || strings.HasPrefix(tag, "@") {
				tag = tag[1:]
			}
			if tag != "" {
				f.Tag = append(f.Tag, tag)
			}
		}
	}
	if v, ok := given("tagMode"); ok {
		f.TagMode = strings.ToLower(strings.TrimSpace(v))
		if f.TagMode != "any" && f.TagMode != "all" {
			return f, errorf(`Invalid tagMode %q. Expected any or all.`, v)
		}
	}
	if v, ok := given("due"); ok {
		d := strings.ToLower(strings.TrimSpace(v))
		date := d
		if rest, cut := strings.CutPrefix(d, "before:"); cut {
			date = rest
		} else if rest, cut := strings.CutPrefix(d, "after:"); cut {
			date = rest
		}
		if !contains(DueValues, d) && !dateRE.MatchString(date) {
			return f, errorf(`Invalid due %q. Expected overdue, today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (due on or before it).`, v)
		}
		f.Due = d
	}
	if v, ok := given("start"); ok {
		d := strings.ToLower(strings.TrimSpace(v))
		date := d
		if rest, cut := strings.CutPrefix(d, "before:"); cut {
			date = rest
		} else if rest, cut := strings.CutPrefix(d, "after:"); cut {
			date = rest
		}
		if !contains(StartValues, d) && !dateRE.MatchString(date) {
			return f, errorf(`Invalid start %q. Expected today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (starting on or before it).`, v)
		}
		f.Start = d
	}
	for _, flag := range []struct {
		name string
		to   **bool
	}{{"hasStart", &f.HasStart}, {"ready", &f.Ready}, {"blockedByDeps", &f.BlockedByDeps}, {"waiting", &f.Waiting}} {
		if v, ok := given(flag.name); ok {
			switch strings.ToLower(strings.TrimSpace(v)) {
			case "true":
				*flag.to = &[]bool{true}[0]
			case "false":
				*flag.to = &[]bool{false}[0]
			default:
				return f, errorf("Invalid %s %q. Expected true or false.", flag.name, v)
			}
		}
	}
	if v, ok := given("q"); ok {
		f.Words = strings.Fields(strings.ToLower(v))
	}
	// One key, trimmed and matched whole: not split at commas, as a key may hold them.
	if v, ok := given("key"); ok {
		f.Key = strings.TrimSpace(v)
	}
	return f, nil
}

// values splits text at commas: each value trimmed and lowercased.
func values(v string) []string {
	parts := strings.Split(v, ",")
	for i, p := range parts {
		parts[i] = strings.ToLower(strings.TrimSpace(p))
	}
	return parts
}

func oneOf(field, v string, allowed []string) ([]string, error) {
	out := []string{}
	for _, x := range values(v) {
		if x == "" {
			continue
		}
		if !contains(allowed, x) {
			return nil, errorf("Invalid %s %q. Expected one of: %s.", field, x, strings.Join(allowed, ", "))
		}
		out = append(out, x)
	}
	return out, nil
}

func (f Filter) dueMatches(t Task, today string) bool {
	if f.Due == "overdue" {
		return t.Due != "" && t.Due < today && t.Status != "done"
	}
	return dayMatches(t.Due, f.Due, today)
}

// dayMatches says whether a day (a due or start date, or empty) is one a day
// filter names. week is today through 7 days out; a bare date is that day or
// before; before: and after: leave their day out.
func dayMatches(day, d, today string) bool {
	switch d {
	case "today":
		return day == today
	case "tomorrow":
		return day == AddDays(today, 1)
	case "week":
		return day != "" && day >= today && day <= AddDays(today, 7)
	case "none":
		return day == ""
	case "any":
		return day != ""
	}
	if day == "" {
		return false
	}
	if date, ok := strings.CutPrefix(d, "before:"); ok {
		return day < date
	}
	if date, ok := strings.CutPrefix(d, "after:"); ok {
		return day > date
	}
	return day <= d
}

func searchText(t Task) string {
	parts := append([]string{t.Title, t.Notes, t.Project}, t.Tags...)
	parts = append(parts, t.Subtasks...)
	return strings.ToLower(strings.Join(append(parts, t.WaitingOn), "\n"))
}

func is(want *bool, actual bool) bool { return want == nil || *want == actual }

func (f Filter) tagsMatch(t Task) bool {
	for _, tag := range f.Tag {
		has := contains(t.Tags, tag)
		if f.TagMode == "all" && !has {
			return false
		}
		if f.TagMode != "all" && has {
			return true
		}
	}
	return f.TagMode == "all"
}

// Matches says whether a task passes the filter, with today as YYYY-MM-DD. idx
// is the whole list, which ready and blockedByDeps need (see NeedsIndex); it
// panics without it then, as that would be a mistake in the caller.
func (f Filter) Matches(t Task, today string, idx Index) bool {
	if f.NeedsIndex() && idx == nil {
		panic("query: Matches needs the index of the whole list to tell whether a task is ready")
	}
	if (f.Status != nil && !contains(f.Status, t.Status)) ||
		(f.Priority != nil && !contains(f.Priority, t.Priority)) ||
		(f.Assignee != nil && !contains(f.Assignee, t.Assignee)) ||
		(f.Project != nil && !contains(f.Project, strings.ToLower(t.Project))) ||
		(f.Tag != nil && !f.tagsMatch(t)) ||
		(f.Due != "" && !f.dueMatches(t, today)) ||
		(f.Start != "" && !dayMatches(t.StartDate, f.Start, today)) ||
		!is(f.HasStart, t.StartDate != "") ||
		!is(f.Waiting, t.WaitingOn != "") ||
		(f.Key != "" && t.Key != f.Key) ||
		(f.BlockedByDeps != nil && *f.BlockedByDeps != (len(idx.BlockedBy(t)) > 0)) ||
		(f.Ready != nil && *f.Ready != idx.IsReady(t, today)) {
		return false
	}
	if len(f.Words) > 0 {
		text := searchText(t)
		for _, w := range f.Words {
			if !strings.Contains(text, w) {
				return false
			}
		}
	}
	return true
}

// Select is the items that pass the filter, in the sort's order. Readiness is
// worked out from items: the whole list.
func Select[T any](items []T, view func(T) Task, f Filter, s Sort, today string) []T {
	idx := NewIndex(items, view)
	var out []T
	for _, item := range items {
		if f.Matches(view(item), today, idx) {
			out = append(out, item)
		}
	}
	return Sorted(out, view, s)
}

// ---------- views ----------

// TodaySort is the Today view's order: most important first, then oldest first.
var TodaySort = Sort{{Name: "priority"}, {Name: "due"}}

// WaitingSort is the Today view's order for what is waiting: longest wait first.
var WaitingSort = Sort{{Name: "waiting"}}

var (
	yes        = true
	overdueNow = Filter{Status: open, TagMode: "any", Due: "overdue", Ready: &yes}
	dueNow     = Filter{Status: open, TagMode: "any", Due: "today", Ready: &yes}
	waitingNow = Filter{Status: open, TagMode: "any", Waiting: &yes}
)

// View is the Today view: open tasks that are ready and overdue, then ready and
// due today, each in the view's order; then what is waiting on something
// outside the list, longest first. Between them, the first two are what the
// Mac's Dock badge and menu bar count as due now. Held is what those two leave
// out for not being ready, other than what is waiting: open tasks overdue or due
// today that are marked blocked, depend on unfinished tasks, or haven't started.
type View[T any] struct {
	Overdue, Today, Waiting, Held []T
}

// Today is the Today view, worked out from items: the whole list. s replaces
// the view's own order (TodaySort), except the waiting group's.
func Today[T any](items []T, view func(T) Task, today string, s Sort) View[T] {
	idx := NewIndex(items, view)
	var held []T
	for _, item := range items {
		t := view(item)
		if t.Status != "done" && t.Due != "" && t.Due <= today && t.WaitingOn == "" && !idx.IsReady(t, today) {
			held = append(held, item)
		}
	}
	return View[T]{
		Overdue: Select(items, view, overdueNow, s, today),
		Today:   Select(items, view, dueNow, s, today),
		Waiting: Select(items, view, waitingNow, WaitingSort, today),
		Held:    Sorted(held, view, s),
	}
}

// InToday says whether a task is in the Today view's first two groups. idx is
// the whole list.
func InToday(t Task, today string, idx Index) bool {
	return overdueNow.Matches(t, today, idx) || dueNow.Matches(t, today, idx)
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
