package fold

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"todos/internal/query"
)

// The rules for tasks: each kind of event that changes them, ported from
// src/store.js. Each runs live, when the change is asked for, and again
// whenever the history is folded, and must reach the same answer each time.

// TodoError is a change the rules refuse (400).
type TodoError struct{ Msg string }

func (e *TodoError) Error() string { return e.Msg }

// NotFoundError names something that isn't there (404).
type NotFoundError struct{ Msg string }

func (e *NotFoundError) Error() string { return e.Msg }

// ConflictError is a change based on a revision that is no longer the task's (409).
// Msg, when given, says what changed (a habit, an aspiration).
type ConflictError struct {
	Task *Obj
	Msg  string
}

func (e *ConflictError) Error() string {
	if e.Msg != "" {
		return e.Msg
	}
	return "This todo was changed by someone else since you loaded it"
}

var statusLabels = map[string]string{"todo": "To do", "in_progress": "In progress", "blocked": "Blocked", "done": "Done"}

func todos(state *Obj) *Obj { return state.Obj("todos") }

func taskList(state *Obj) []any { return todos(state).Arr("todos") }

func findTask(list []any, n int) *Obj {
	for _, x := range list {
		if t, ok := x.(*Obj); ok && t.Int("id") == n {
			return t
		}
	}
	return nil
}

// numberOf reads "12", "#12", "~4" or a number; ok is false for anything else.
func numberOf(v any) (int, bool) {
	switch v := v.(type) {
	case float64:
		return intOf(v)
	case int:
		return v, true
	case string:
		s := strings.TrimPrefix(strings.TrimSpace(v), "#")
		neg := strings.HasPrefix(s, "~")
		s = strings.TrimPrefix(s, "~")
		n, err := strconv.Atoi(s)
		if err != nil {
			return 0, false
		}
		if neg {
			return -n, true
		}
		return n, true
	}
	return 0, false
}

func findIn(state *Obj, id any, c *Ctx) (*Obj, error) {
	n, ok := numberOf(id)
	if ok {
		if t := findTask(taskList(state), c.Ref("task", n)); t != nil {
			return t, nil
		}
	}
	return nil, &NotFoundError{fmt.Sprintf("No todo with id #%v", idText(id))}
}

func idText(id any) string {
	if f, ok := id.(float64); ok {
		return formatNumber(f)
	}
	return fmt.Sprint(id)
}

func checkRev(todo *Obj, ifRev *int) error {
	if ifRev != nil && *ifRev != todo.Int("rev") {
		return &ConflictError{Task: todo}
	}
	return nil
}

// entry is an activity entry.
func entry(at, by, kind, text, via, key string) *Obj {
	e := NewObj("at", at, "by", by, "kind", kind, "text", text)
	if via != "" {
		e.Set("via", via)
	}
	if key != "" {
		e.Set("key", key)
	}
	return e
}

func push(o *Obj, field string, items ...any) {
	o.Set(field, append(append([]any{}, o.Arr(field)...), items...))
}

// alreadyDone says whether a change with this idempotency key was made to the task.
func alreadyDone(todo *Obj, key string) bool {
	if key == "" {
		return false
	}
	for _, a := range todo.Arr("activity") {
		if e, ok := a.(*Obj); ok && e.Str("key") == key {
			return true
		}
	}
	return false
}

func setByKey(n int, field string) string { return strconv.Itoa(n) + "." + field }

func noteSetter(meta *Obj, n int, field string, c *Ctx) {
	s := NewObj("uid", c.UID, "by", c.By)
	if c.Via != "" {
		s.Set("via", c.Via)
	}
	s.Set("at", c.Ev.At)
	meta.Obj("setBy").Set(setByKey(n, field), s)
}

func deviceName(state *Obj, device string) string {
	if n := state.Obj("meta").Obj("names").Str(device); n != "" {
		return n
	}
	return device
}

// findOrKeep finds a task. One that was deleted is kept, to be restored, with
// the changes that came after it from devices that didn't know: folding such a
// change keeps it there.
func findOrKeep(state *Obj, id any, c *Ctx) (*Obj, error) {
	n, ok := numberOf(id)
	if ok {
		n = c.Ref("task", n)
		if t := findTask(taskList(state), n); t != nil {
			return t, nil
		}
		gone := state.Obj("meta").Obj("deleted").Obj(strconv.Itoa(n))
		if gone != nil && !c.Live {
			// Kept with the numbers the hub gave it, to be applied again as it was.
			ev := CloneObj(c.Ev.M)
			if c.Num != nil && !c.Ev.P.Has("num") {
				ev.Obj("p").Set("num", CloneObj(c.Num))
			}
			push(gone, "after", ev)
			where := ""
			if w := gone.Str("where"); w != "" {
				where = " on " + w
			}
			return nil, &NotFoundError{fmt.Sprintf("Changed on %s after #%d was deleted%s.", deviceName(state, c.Device), n, where)}
		}
	}
	return nil, &NotFoundError{fmt.Sprintf("No todo with id #%v", idText(id))}
}

// ---------- dependencies ----------

type taskIndex map[int]*Obj

func indexOf(list []any) taskIndex {
	idx := taskIndex{}
	for _, x := range list {
		if t, ok := x.(*Obj); ok {
			idx[t.Int("id")] = t
		}
	}
	return idx
}

// chain is the chain of dependencies from task `from` to task `to`, or nil.
func chain(idx taskIndex, from, to int) []int {
	seen := map[int]bool{}
	var walk func(id int) []int
	walk = func(id int) []int {
		if id == to {
			return []int{id}
		}
		if seen[id] {
			return nil
		}
		seen[id] = true
		if t := idx[id]; t != nil {
			for _, next := range ints(t.Get("dependsOn")) {
				if rest := walk(next); rest != nil {
					return append([]int{id}, rest...)
				}
			}
		}
		return nil
	}
	return walk(from)
}

func hashes(ids []int) string {
	parts := make([]string, len(ids))
	for i, n := range ids {
		parts[i] = "#" + strconv.Itoa(n)
	}
	return strings.Join(parts, " → ")
}

// checkDependencies checks that todo can depend on each of ids: each is a todo,
// not this one, and none already depends on this one, which would be a loop.
func checkDependencies(state *Obj, todo *Obj, ids []int) error {
	idx := indexOf(taskList(state))
	me := todo.Int("id")
	for _, id := range ids {
		if id == me {
			return &TodoError{fmt.Sprintf("#%d can't depend on itself.", me)}
		}
		if idx[id] == nil {
			return &TodoError{fmt.Sprintf("Can't depend on #%d: there is no todo #%d.", id, id)}
		}
		if loop := chain(idx, id, me); loop != nil {
			return &TodoError{fmt.Sprintf("Can't make #%d depend on #%d: #%d already depends on #%d (%s), so that would be a loop.", me, id, id, me, hashes(loop))}
		}
	}
	return nil
}

// dependenciesThatFit is, while folding, the ids that still fit; each that
// doesn't (its todo was deleted elsewhere, or two devices made a loop) is left
// out with a note saying why.
func dependenciesThatFit(state *Obj, todo *Obj, ids []int, notes *[]string) []int {
	out := []int{}
	for _, id := range ids {
		if err := checkDependencies(state, todo, []int{id}); err != nil {
			msg := err.Error()
			if strings.HasPrefix(msg, "Can't") {
				if i := strings.Index(msg, ": "); i >= 0 {
					msg = msg[i+2:]
				}
			}
			*notes = append(*notes, fmt.Sprintf("#%d depends on #%d not added: %s", todo.Int("id"), id, msg))
			continue
		}
		out = append(out, id)
	}
	return out
}

func named(state *Obj, id int) string {
	if t := findTask(taskList(state), id); t != nil {
		return fmt.Sprintf("#%d %q", id, t.Str("title"))
	}
	return "#" + strconv.Itoa(id)
}

// quoted writes a title in double quotes, as JavaScript's template strings do
// (no escaping).
func quotedTitle(s string) string { return `"` + s + `"` }

func describeDependencies(state *Obj, from, to []int) []string {
	var added, removed []string
	for _, id := range to {
		if !containsInt(from, id) {
			added = append(added, namedPlain(state, id))
		}
	}
	for _, id := range from {
		if !containsInt(to, id) {
			removed = append(removed, namedPlain(state, id))
		}
	}
	var out []string
	if len(added) > 0 {
		out = append(out, "now depends on "+strings.Join(added, ", "))
	}
	if len(removed) > 0 {
		out = append(out, "no longer depends on "+strings.Join(removed, ", "))
	}
	return out
}

func namedPlain(state *Obj, id int) string {
	if t := findTask(taskList(state), id); t != nil {
		return "#" + strconv.Itoa(id) + " " + quotedTitle(t.Str("title"))
	}
	return "#" + strconv.Itoa(id)
}

// ---------- describing a change ----------

func stringOrNull(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

func describeChange(key string, from, to any, loc *time.Location) string {
	switch key {
	case "status":
		f, _ := from.(string)
		t, _ := to.(string)
		return fmt.Sprintf("moved %s → %s", jsUndefined(statusLabels[f], f), jsUndefined(statusLabels[t], t))
	case "notes":
		return "edited notes"
	case "title":
		return fmt.Sprintf("renamed to %s", quotedTitle(jsString(to)))
	case "tags":
		list := strs(to)
		if len(list) == 0 {
			return "cleared tags"
		}
		for i, t := range list {
			list[i] = "@" + t
		}
		return "set tags " + strings.Join(list, " ")
	case "assignee":
		if to == "me" {
			return "assigned to you"
		}
		return "assigned to Claude"
	case "repeat":
		if s, ok := stringOrNull(to); ok && s != "" {
			return "set to repeat " + jsUndefined(RepeatLabels[s], s)
		}
		return "stopped repeating"
	case "remindAt":
		if s, ok := stringOrNull(to); ok && s != "" {
			return "set a reminder for " + LocalStamp(s, loc)
		}
		return "cleared the reminder"
	case "startDate":
		if s, ok := stringOrNull(to); ok && s != "" {
			return "set the start date to " + s
		}
		return "cleared the start date"
	case "key":
		if s, ok := stringOrNull(to); ok && s != "" {
			return "set the key to " + s
		}
		return "cleared the key"
	case "estimateMinutes":
		if n, ok := intOf(to); ok && n != 0 {
			return "set the estimate to " + query.FormatEstimate(n)
		}
		return "cleared the estimate"
	case "waitingOn":
		t, _ := to.(string)
		f, _ := from.(string)
		switch {
		case t == "":
			return "stopped waiting on " + jsString(from)
		case f != "":
			return "now waiting on " + t
		}
		return "waiting on " + t
	case "links":
		fl, tl := strs(from), strs(to)
		var added, removed []string
		for _, l := range tl {
			if !containsStr(fl, l) {
				added = append(added, l)
			}
		}
		for _, l := range fl {
			if !containsStr(tl, l) {
				removed = append(removed, l)
			}
		}
		if len(added) == 0 && len(removed) == 0 {
			return "reordered links"
		}
		var parts []string
		if len(added) > 0 {
			parts = append(parts, "added link"+plural(len(added))+" "+strings.Join(added, ", "))
		}
		if len(removed) > 0 {
			parts = append(parts, "removed link"+plural(len(removed))+" "+strings.Join(removed, ", "))
		}
		return strings.Join(parts, " · ")
	}
	if to == nil {
		return "cleared " + key
	}
	return fmt.Sprintf("set %s to %s", key, jsString(to))
}

func plural(n int) string {
	if n > 1 {
		return "s"
	}
	return ""
}

// jsString is a value as JavaScript's template strings write it.
func jsString(v any) string {
	switch v := v.(type) {
	case nil:
		return "null"
	case string:
		return v
	case float64:
		return formatNumber(v)
	case bool:
		return strconv.FormatBool(v)
	case []any:
		parts := make([]string, len(v))
		for i, x := range v {
			if x == nil {
				continue
			}
			parts[i] = jsString(x)
		}
		return strings.Join(parts, ",")
	case *Obj:
		return "[object Object]"
	}
	return fmt.Sprint(v)
}

func jsUndefined(label, _ string) string {
	if label == "" {
		return "undefined"
	}
	return label
}

func strs(v any) []string {
	list, _ := v.([]any)
	out := make([]string, 0, len(list))
	for _, x := range list {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func containsStr(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// ---------- task.create ----------

func init() {
	defineKind("task.create", Kind{Domains: []string{"todos"}, Apply: applyCreate})
	defineKind("task.set", Kind{Domains: []string{"todos"}, Apply: applySet})
	defineKind("task.reminded", Kind{Domains: []string{"todos"}, Apply: applyReminded})
	defineKind("task.delete", Kind{Domains: []string{"todos"}, Apply: applyDelete})
	defineKind("task.restore", Kind{Domains: []string{"todos"}, Apply: applyRestore})
	defineKind("task.settle", Kind{Domains: []string{"todos"}, Apply: applySettle})
}

func applyCreate(state *Obj, p *Obj, c *Ctx) (any, error) {
	db := todos(state)
	if c.Key != "" {
		for _, x := range db.Arr("todos") {
			if t, ok := x.(*Obj); ok && alreadyDone(t, c.Key) {
				return unchanged{t}, nil
			}
		}
	}
	fields := p.Obj("fields")
	if fields == nil {
		fields = NewObj()
	}
	fields = CloneObj(fields)
	// A device names a task it made offline by its provisional number until the hub numbers it.
	if fields.Has("dependsOn") {
		deps := ints(fields.Get("dependsOn"))
		for i, d := range deps {
			deps[i] = c.Ref("task", d)
		}
		fields.Set("dependsOn", intList(deps))
	}
	ts := c.At
	next := db.Int("nextId")
	db.Set("nextId", float64(next+1))
	subs := []any{}
	for i, title := range p.Arr("subtasks") {
		subs = append(subs, NewObj("id", float64(i+1), "title", title, "done", false))
	}
	todo := NewObj(
		"id", float64(next),
		"title", fields.Get("title"),
		"notes", "",
		"status", "todo",
		"priority", "medium",
		"due", nil,
		"project", nil,
		"tags", []any{},
		"assignee", "me",
		"subtasks", subs,
		"repeat", nil,
		"remindAt", nil,
		"remindedAt", nil,
		"dependsOn", []any{},
		"startDate", nil,
		"estimateMinutes", nil,
		"waitingOn", nil,
		"waitingSince", nil,
		"links", []any{},
		"rev", 1.0,
		"createdBy", c.By,
		"createdAt", ts,
		"updatedAt", ts,
		"completedAt", nil,
		"activity", []any{entry(ts, c.By, "event", "created this task", c.Via, c.Key)},
	)
	if !fields.Has("title") {
		todo.Delete("title")
	}
	for _, k := range fields.Keys() {
		todo.Set(k, fields.Get(k))
	}
	if todo.Str("status") == "done" {
		todo.Set("completedAt", ts)
	}
	if w, _ := todo.Get("waitingOn").(string); w != "" {
		todo.Set("waitingSince", ts)
	}
	if c.Live {
		if err := checkDependencies(state, todo, ints(todo.Get("dependsOn"))); err != nil {
			return nil, err
		}
		if err := checkDates(todo); err != nil {
			return nil, err
		}
		if err := checkKey(state, todo, todo.Get("key")); err != nil {
			return nil, err
		}
	} else {
		var notes []string
		todo.Set("dependsOn", intList(dependenciesThatFit(state, todo, ints(todo.Get("dependsOn")), &notes)))
		if len(notes) > 0 {
			push(todo, "activity", entry(ts, c.By, "event", strings.Join(notes, " · "), c.Via, ""))
		}
	}
	if comment := p.Str("comment"); comment != "" {
		push(todo, "activity", entry(ts, c.By, "comment", comment, c.Via, c.Key))
	}
	push(db, "todos", todo)
	for _, f := range []string{"title", "notes"} {
		if fields.Has(f) {
			noteSetter(state.Obj("meta"), todo.Int("id"), f, c)
		}
	}
	return todo, nil
}

// checkKey: a key names one task, so a change that would give a second task
// (not deleted, done or not) a key another already has is refused. Only where
// the change is made (live): two devices that each gave a key offline both keep
// it, and GET /tasks?key= lists both.
func checkKey(state *Obj, todo *Obj, key any) error {
	k, _ := key.(string)
	if k == "" {
		return nil
	}
	for _, x := range taskList(state) {
		if t, ok := x.(*Obj); ok && t != todo && t.Get("key") == k {
			return &TodoError{fmt.Sprintf(`#%d "%s" already has the key "%s". A key names one task.`, t.Int("id"), t.Str("title"), k)}
		}
	}
	return nil
}

func checkDates(todo *Obj) error {
	start, _ := todo.Get("startDate").(string)
	due, _ := todo.Get("due").(string)
	if start != "" && due != "" && start > due {
		return &TodoError{fmt.Sprintf("The start date (%s) is after the due date (%s). A todo can't start after it is due: change one of them.", start, due)}
	}
	return nil
}

// ---------- task.set ----------

// SetResult is what a change to a task returns.
type SetResult struct {
	Todo      *Obj
	Next      *Obj
	Unblocked []*Obj
}

// dependenciesAfter is the dependencies a change leaves a todo with: dependsOn
// replaces the list, then add and remove add to it and take from it.
func dependenciesAfter(todo *Obj, fields *Obj, ops *Obj) ([]int, error) {
	ids := ints(todo.Get("dependsOn"))
	if fields.Has("dependsOn") {
		ids = ints(fields.Get("dependsOn"))
	}
	if ops.Has("add") {
		for _, id := range ints(ops.Get("add")) {
			if !containsInt(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	if ops.Has("remove") {
		remove := ints(ops.Get("remove"))
		for _, id := range remove {
			if !containsInt(ids, id) {
				return nil, &TodoError{fmt.Sprintf("#%d doesn't depend on #%d, so there is nothing to remove.", todo.Int("id"), id)}
			}
		}
		kept := []int{}
		for _, id := range ids {
			if !containsInt(remove, id) {
				kept = append(kept, id)
			}
		}
		ids = kept
	}
	return ids, nil
}

func applySet(state *Obj, p *Obj, c *Ctx) (any, error) {
	todo, err := findOrKeep(state, p.Get("task"), c)
	if err != nil {
		return nil, err
	}
	if alreadyDone(todo, c.Key) {
		return unchanged{&SetResult{Todo: todo}}, nil
	}
	if err := checkRev(todo, c.IfRev); err != nil {
		return nil, err
	}
	if p.Bool("files") {
		return applyFromFile(state, todo, p, c), nil
	}
	ts := c.At
	var changes []string
	pfields := p.Obj("fields")
	if pfields == nil {
		pfields = NewObj()
	}
	fields := CloneObj(pfields)
	fields.Delete("dependsOn")
	becameDone := fields.Get("status") == "done" && todo.Get("status") != "done"
	id := todo.Int("id")

	// Dependencies are kept per pair: what this change added and took away, as its
	// writer saw the list, so that another device's additions meanwhile stay.
	if c.Live && (pfields.Has("dependsOn") || p.Has("ops")) {
		ops := p.Obj("ops")
		list, err := dependenciesAfter(todo, pfields, ops)
		if err != nil {
			return nil, err
		}
		have := ints(todo.Get("dependsOn"))
		var add, remove []int
		for _, d := range list {
			if !containsInt(have, d) {
				add = append(add, d)
			}
		}
		for _, d := range have {
			if !containsInt(list, d) {
				remove = append(remove, d)
			}
		}
		if err := checkDependencies(state, todo, add); err != nil {
			return nil, err
		}
		p.Set("deps", NewObj("add", intList(add), "remove", intList(remove), "list", intList(list)))
	}
	var notes []string
	if deps := p.Obj("deps"); deps != nil {
		// By the numbers they have now: a task the writer made offline was named provisionally.
		r := func(list []int) []int {
			out := make([]int, len(list))
			for i, d := range list {
				out[i] = c.Ref("task", d)
			}
			return out
		}
		add, remove, want := r(ints(deps.Get("add"))), r(ints(deps.Get("remove"))), r(ints(deps.Get("list")))
		var list []int
		for _, d := range ints(todo.Get("dependsOn")) {
			if !containsInt(remove, d) {
				list = append(list, d)
			}
		}
		var adding []int
		for _, d := range add {
			if !containsInt(list, d) {
				adding = append(adding, d)
			}
		}
		if c.Live {
			list = append(list, adding...)
		} else {
			list = append(list, dependenciesThatFit(state, todo, adding, &notes)...)
		}
		if sameSet(list, want) {
			list = append([]int{}, want...)
		}
		changes = append(changes, describeDependencies(state, ints(todo.Get("dependsOn")), list)...)
		todo.Set("dependsOn", intList(list))
	}

	// Each field takes the value of the change that set it last. A title or notes
	// set by a device that didn't know of the last change keeps the value it
	// replaces as a conflict copy.
	meta := state.Obj("meta")
	if c.Live {
		for _, f := range []string{"title", "notes"} {
			if fields.Has(f) {
				var uid any
				if s := meta.Obj("setBy").Obj(setByKey(id, f)); s != nil {
					uid = s.Get("uid")
				}
				p.ObjAt("base").Set(f, uid)
			}
		}
	}
	if c.Live && fields.Has("key") && fields.Get("key") != todo.Get("key") {
		if err := checkKey(state, todo, fields.Get("key")); err != nil {
			return nil, err
		}
	}
	for _, field := range fields.Keys() {
		value := fields.Get(field)
		// A field the task doesn't have at all (a key never set) is not the same
		// as one that is null, as JSON.stringify(undefined) isn't "null".
		if todo.Has(field) && Same(todo.Get(field), value) {
			continue
		}
		if field == "title" || field == "notes" {
			keepCopy(state, todo, field, p.Obj("base").Get(field), c)
		}
		// A reminder's time is written in the activity as a local time: the writer's.
		changes = append(changes, describeChange(field, todo.Get(field), value, c.Zone))
		if field == "status" {
			if value == "done" {
				todo.Set("completedAt", ts)
			} else {
				todo.Set("completedAt", nil)
			}
		}
		if field == "remindAt" {
			todo.Set("remindedAt", nil)
		}
		if field == "waitingOn" {
			v, _ := value.(string)
			was, _ := todo.Get("waitingOn").(string)
			if !(v != "" && was != "") { // a new wait starts now; rewording one doesn't
				if v != "" {
					todo.Set("waitingSince", ts)
				} else {
					todo.Set("waitingSince", nil)
				}
			}
		}
		todo.Set(field, Clone(value))
	}
	for _, f := range []string{"title", "notes"} {
		if fields.Has(f) {
			noteSetter(meta, id, f, c)
		}
	}
	if c.Live {
		if err := checkDates(todo); err != nil {
			return nil, err
		}
	} else {
		crossedDates(state, todo, fields, &changes, c)
	}
	if err := applySubtaskOps(todo, p.Obj("subs"), &changes, c.Live); err != nil {
		return nil, err
	}
	var next *Obj
	if becameDone && todo.Get("repeat") != nil {
		next, err = spawnNext(state, todo, ts, c)
		if err != nil {
			return nil, err
		}
		changes = append(changes, fmt.Sprintf("next occurrence is #%d, due %s", next.Int("id"), next.Str("due")))
	}
	changes = append(changes, notes...)
	if len(changes) > 0 {
		push(todo, "activity", entry(ts, c.By, "event", strings.Join(changes, " · "), c.Via, c.Key))
	}
	comment := p.Str("comment")
	if comment != "" {
		push(todo, "activity", entry(ts, c.By, "comment", comment, c.Via, c.Key))
	}
	if len(changes) > 0 || comment != "" {
		todo.Set("updatedAt", ts)
		todo.Set("rev", float64(todo.Int("rev")+1))
	}
	res := &SetResult{Todo: todo, Next: next}
	if becameDone && c.Live {
		list := taskList(state)
		idx := indexOf(list)
		for _, x := range list {
			t := x.(*Obj)
			if t.Str("status") != "done" && containsInt(ints(t.Get("dependsOn")), id) && len(blockedBy(t, idx)) == 0 {
				res.Unblocked = append(res.Unblocked, t)
			}
		}
	}
	return res, nil
}

func sameSet(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	x := append([]int{}, a...)
	y := append([]int{}, b...)
	sort.Ints(x)
	sort.Ints(y)
	for i := range x {
		if x[i] != y[i] {
			return false
		}
	}
	return true
}

func blockedBy(t *Obj, idx taskIndex) []int {
	out := []int{}
	for _, id := range ints(t.Get("dependsOn")) {
		if d := idx[id]; d != nil && d.Str("status") != "done" {
			out = append(out, id)
		}
	}
	return out
}

// crossedDates: a start date after the due date, from two devices that each
// moved one. The later change stands and the other date is cleared, so no
// device is left with a todo the API would refuse.
func crossedDates(state *Obj, todo *Obj, fields *Obj, changes *[]string, c *Ctx) {
	start, _ := todo.Get("startDate").(string)
	due, _ := todo.Get("due").(string)
	if !(start != "" && due != "" && start > due) {
		return
	}
	where := deviceName(state, c.Device)
	if fields.Has("startDate") && !fields.Has("due") {
		*changes = append(*changes, fmt.Sprintf("due date %s cleared: it was before the start date set on %s", due, where))
		todo.Set("due", nil)
	} else {
		*changes = append(*changes, fmt.Sprintf("start date %s cleared: it was after the due date set on %s", start, where))
		todo.Set("startDate", nil)
	}
}

// keepCopy keeps the value a change replaces when the change didn't know of
// it: its writer based it on another change to the same field.
func keepCopy(state *Obj, todo *Obj, field string, base any, c *Ctx) {
	meta := state.Obj("meta")
	id := todo.Int("id")
	setter := meta.Obj("setBy").Obj(setByKey(id, field))
	var setterUID any
	if setter != nil {
		setterUID = setter.Get("uid")
	}
	if Same(setterUID, base) {
		return
	}
	key := strconv.Itoa(id)
	copies := meta.Obj("conflicts").Arr(key)
	most := 0
	for _, x := range copies {
		cp := x.(*Obj)
		if cp.Str("field") == field && Same(cp.Get("value"), todo.Get(field)) {
			return
		}
		most = max(most, cp.Int("id"))
	}
	cp := NewObj("id", float64(most+1), "field", field, "value", Clone(todo.Get(field)))
	if setter != nil && setter.Has("by") {
		cp.Set("by", setter.Get("by"))
	} else {
		cp.Set("by", nil)
	}
	if setter != nil && setter.Str("via") != "" {
		cp.Set("via", setter.Get("via"))
	}
	if uid := setter.Str("uid"); uid != "" {
		cp.Set("device", uid[:strings.LastIndex(uid, ":")])
	} else {
		cp.Set("device", nil)
	}
	if setter != nil && setter.Has("at") {
		cp.Set("at", setter.Get("at"))
	} else {
		cp.Set("at", nil)
	}
	if setter != nil && setter.Has("uid") {
		cp.Set("uid", setter.Get("uid"))
	} else {
		cp.Set("uid", nil)
	}
	meta.Obj("conflicts").Set(key, append(append([]any{}, copies...), cp))
}

// applyFromFile is a change an older copy of the app wrote to todos.json
// directly: its fields as it left them, its subtasks, the dependencies it
// added and took away, and the activity it wrote, word for word.
func applyFromFile(state *Obj, todo *Obj, p *Obj, c *Ctx) *SetResult {
	fields := p.Obj("fields")
	var notes []string
	for _, field := range fields.Keys() {
		if field == "title" || field == "notes" {
			keepCopy(state, todo, field, p.Obj("base").Get(field), c)
			noteSetter(state.Obj("meta"), todo.Int("id"), field, c)
		}
		todo.Set(field, Clone(fields.Get(field)))
	}
	if p.Has("subtasks") {
		todo.Set("subtasks", Clone(p.Get("subtasks")))
	}
	if deps := p.Obj("deps"); deps != nil {
		remove := ints(deps.Get("remove"))
		var kept []int
		for _, d := range ints(todo.Get("dependsOn")) {
			if !containsInt(remove, d) {
				kept = append(kept, d)
			}
		}
		var adding []int
		for _, d := range ints(deps.Get("add")) {
			if !containsInt(kept, d) {
				adding = append(adding, d)
			}
		}
		todo.Set("dependsOn", intList(append(kept, dependenciesThatFit(state, todo, adding, &notes)...)))
	}
	for _, e := range p.Arr("entries") {
		push(todo, "activity", Clone(e))
	}
	if len(notes) > 0 {
		push(todo, "activity", entry(c.At, c.By, "event", strings.Join(notes, " · "), c.Via, ""))
	}
	todo.Set("updatedAt", c.At)
	todo.Set("rev", float64(todo.Int("rev")+1))
	return &SetResult{Todo: todo}
}

// applySubtaskOps applies the subtask edits of a change. While folding, an
// edit to a subtask another device removed is left out.
func applySubtaskOps(todo *Obj, ops *Obj, changes *[]string, live bool) error {
	if ops == nil {
		return nil
	}
	quoted := func(list []*Obj) string {
		parts := make([]string, len(list))
		for i, s := range list {
			parts[i] = quotedTitle(jsString(s.Get("title")))
		}
		return strings.Join(parts, ", ")
	}
	subs := func() []*Obj {
		var out []*Obj
		for _, x := range todo.Arr("subtasks") {
			if s, ok := x.(*Obj); ok {
				out = append(out, s)
			}
		}
		return out
	}
	pick := func(v any) ([]*Obj, error) {
		list, ok := v.([]any)
		if !ok {
			list = []any{v}
		}
		var out []*Obj
		for _, id := range list {
			n, _ := numberOf(id)
			var found *Obj
			for _, s := range subs() {
				if s.Int("id") == n {
					found = s
					break
				}
			}
			if found == nil && live {
				return nil, &TodoError{fmt.Sprintf("Todo #%d has no subtask %s", todo.Int("id"), jsString(id))}
			}
			if found != nil {
				out = append(out, found)
			}
		}
		return out, nil
	}

	if ops.Has("add_subtasks") {
		next := 0
		for _, s := range subs() {
			next = max(next, s.Int("id"))
		}
		next++
		var added []*Obj
		for _, title := range ops.Arr("add_subtasks") {
			added = append(added, NewObj("id", float64(next), "title", title, "done", false))
			next++
		}
		for _, s := range added {
			push(todo, "subtasks", s)
		}
		if len(added) > 0 {
			*changes = append(*changes, "added subtask"+plural(len(added))+" "+quoted(added))
		}
	}
	if r := ops.Obj("rename_subtask"); r != nil {
		hit, err := pick(r.Get("id"))
		if err != nil {
			return err
		}
		title := r.Get("title")
		if len(hit) > 0 && !Same(title, hit[0].Get("title")) {
			*changes = append(*changes, fmt.Sprintf("renamed subtask %s to %s", quotedTitle(jsString(hit[0].Get("title"))), quotedTitle(jsString(title))))
			hit[0].Set("title", title)
		}
	}
	for _, op := range []struct {
		key  string
		done bool
		verb string
	}{{"check_subtasks", true, "checked off"}, {"uncheck_subtasks", false, "unchecked"}} {
		if !ops.Has(op.key) || ops.Get(op.key) == nil {
			continue
		}
		picked, err := pick(ops.Get(op.key))
		if err != nil {
			return err
		}
		var hit []*Obj
		for _, s := range picked {
			if s.Bool("done") != op.done {
				hit = append(hit, s)
			}
		}
		for _, s := range hit {
			s.Set("done", op.done)
		}
		if len(hit) > 0 {
			*changes = append(*changes, op.verb+" "+quoted(hit))
		}
	}
	if ops.Has("remove_subtasks") && ops.Get("remove_subtasks") != nil {
		gone, err := pick(ops.Get("remove_subtasks"))
		if err != nil {
			return err
		}
		var kept []any
		for _, s := range subs() {
			removed := false
			for _, g := range gone {
				if g == s {
					removed = true
				}
			}
			if !removed {
				kept = append(kept, s)
			}
		}
		if kept == nil {
			kept = []any{}
		}
		todo.Set("subtasks", kept)
		if len(gone) > 0 {
			*changes = append(*changes, "removed subtask"+plural(len(gone))+" "+quoted(gone))
		}
	}
	return nil
}

// spawnNext makes the next occurrence of a repeating todo that was just
// completed. The completed one stops repeating; the copy carries the repeat
// forward with a fresh checklist, and its reminder and start date move as far
// as its due date did. Its dates are the writer's local ones.
func spawnNext(state *Obj, todo *Obj, ts string, c *Ctx) (*Obj, error) {
	db := todos(state)
	today := Today(c.NowMs, c.Zone)
	due0, _ := todo.Get("due").(string)
	repeat, _ := todo.Get("repeat").(string)
	due, err := NextDue(due0, repeat, today)
	if err != nil {
		return nil, err
	}
	from := due0
	if from == "" {
		from = today
	}
	days := daysBetween(from, due)
	var remindAt any
	if r, ok := todo.Get("remindAt").(string); ok && r != "" {
		if t, err := time.Parse(time.RFC3339Nano, r); err == nil {
			shifted := t.In(c.Zone).AddDate(0, 0, days)
			if shifted.UnixMilli() > c.AtMs {
				remindAt = ISO(shifted.UnixMilli())
			}
		}
	}
	next := CloneObj(todo)
	id := db.Int("nextId")
	db.Set("nextId", float64(id+1))
	next.Set("id", float64(id))
	next.Set("status", "todo")
	next.Set("due", due)
	var subs []any
	for _, x := range todo.Arr("subtasks") {
		s := CloneObj(x.(*Obj))
		s.Set("done", false)
		subs = append(subs, s)
	}
	if subs == nil {
		subs = []any{}
	}
	next.Set("subtasks", subs)
	next.Set("remindAt", remindAt)
	next.Set("remindedAt", nil)
	next.Set("dependsOn", []any{})
	if s, ok := todo.Get("startDate").(string); ok && s != "" {
		next.Set("startDate", addDays(s, days))
	} else {
		next.Set("startDate", nil)
	}
	next.Set("waitingOn", nil)
	next.Set("waitingSince", nil)
	next.Set("rev", 1.0)
	next.Set("createdAt", ts)
	next.Set("updatedAt", ts)
	next.Set("completedAt", nil)
	next.Set("activity", []any{entry(ts, c.By, "event", fmt.Sprintf("created this task (repeats %s, follows #%d)", RepeatLabels[repeat], todo.Int("id")), c.Via, "")})
	// A key names one task: the one completed keeps it.
	next.Delete("key")
	push(db, "todos", next)
	meta := state.Obj("meta")
	meta.Obj("nextOf").Set(strconv.Itoa(todo.Int("id")), float64(id))
	for _, f := range []string{"title", "notes"} {
		if s := meta.Obj("setBy").Obj(setByKey(todo.Int("id"), f)); s != nil {
			meta.Obj("setBy").Set(setByKey(id, f), s)
		}
	}
	todo.Set("repeat", nil)
	return next, nil
}

// ---------- reminders, deletes, restores, conflict copies ----------

func applyReminded(state *Obj, p *Obj, c *Ctx) (any, error) {
	for _, x := range p.Arr("tasks") {
		r, ok := x.(*Obj)
		if !ok {
			continue
		}
		n, _ := numberOf(r.Get("task"))
		t := findTask(taskList(state), c.Ref("task", n))
		if t != nil && Same(t.Get("remindAt"), r.Get("remindAt")) {
			t.Set("remindedAt", c.At)
		}
	}
	return nil, nil
}

func applyDelete(state *Obj, p *Obj, c *Ctx) (any, error) {
	db := todos(state)
	todo, err := findIn(state, p.Get("task"), c)
	if err != nil {
		return nil, err
	}
	if err := checkRev(todo, c.IfRev); err != nil {
		return nil, err
	}
	var left []any
	for _, x := range db.Arr("todos") {
		if x != todo {
			left = append(left, x)
		}
	}
	if left == nil {
		left = []any{}
	}
	db.Set("todos", left)
	ts := c.At
	id := todo.Int("id")
	gone := NewObj("task", CloneObj(todo), "at", ts, "by", c.By)
	if c.Via != "" {
		gone.Set("via", c.Via)
	}
	gone.Set("uid", c.UID)
	if n := state.Obj("meta").Obj("names").Get(c.Device); n != nil {
		gone.Set("where", n)
	} else {
		gone.Set("where", nil)
	}
	gone.Set("after", []any{})
	state.Obj("meta").Obj("deleted").Set(strconv.Itoa(id), gone)
	for _, x := range left {
		t := x.(*Obj)
		deps := ints(t.Get("dependsOn"))
		if !containsInt(deps, id) {
			continue
		}
		var kept []int
		for _, d := range deps {
			if d != id {
				kept = append(kept, d)
			}
		}
		t.Set("dependsOn", intList(kept))
		push(t, "activity", entry(ts, c.By, "event", fmt.Sprintf("no longer depends on #%d %s, which was deleted", id, quotedTitle(todo.Str("title"))), c.Via, ""))
		t.Set("updatedAt", ts)
		t.Set("rev", float64(t.Int("rev")+1))
	}
	return todo, nil
}

func applyRestore(state *Obj, p *Obj, c *Ctx) (any, error) {
	db := todos(state)
	raw, _ := numberOf(p.Get("task"))
	n := c.Ref("task", raw)
	key := strconv.Itoa(n)
	gone := state.Obj("meta").Obj("deleted").Obj(key)
	if gone == nil {
		return nil, &NotFoundError{fmt.Sprintf("No deleted todo #%s", jsString(p.Get("task")))}
	}
	if findTask(db.Arr("todos"), n) != nil {
		return nil, &TodoError{fmt.Sprintf("#%d is not deleted.", n)}
	}
	state.Obj("meta").Obj("deleted").Delete(key)
	todo := gone.Obj("task")
	ts := c.At
	push(todo, "activity", entry(ts, c.By, "event", "restored this task", c.Via, c.Key))
	todo.Set("rev", float64(todo.Int("rev")+1))
	todo.Set("updatedAt", ts)
	list := db.Arr("todos")
	i := len(list)
	for j, x := range list {
		if x.(*Obj).Int("id") > n {
			i = j
			break
		}
	}
	out := append([]any{}, list[:i]...)
	out = append(out, todo)
	out = append(out, list[i:]...)
	db.Set("todos", out)
	for _, x := range gone.Arr("after") {
		ev, err := EventFrom(x.(*Obj))
		if err != nil {
			continue
		}
		ApplyEvent(state, ev, false, nil, nil)
	}
	return findTask(db.Arr("todos"), n), nil
}

func applySettle(state *Obj, p *Obj, c *Ctx) (any, error) {
	todo, err := findOrKeep(state, p.Get("task"), c)
	if err != nil {
		return nil, err
	}
	meta := state.Obj("meta")
	key := strconv.Itoa(todo.Int("id"))
	copies := meta.Obj("conflicts").Arr(key)
	left := copies
	keep := p.Get("keep")
	field := "" // the field it settles, when it keeps a value
	without := func(f string) []any {
		var out []any
		for _, x := range copies {
			if x.(*Obj).Str("field") != f {
				out = append(out, x)
			}
		}
		return out
	}
	switch {
	case p.Has("keep") && keep != "current":
		want, _ := numberOf(keep)
		var copy *Obj
		for _, x := range copies {
			if x.(*Obj).Int("id") == want {
				copy = x.(*Obj)
				break
			}
		}
		// Folding, a copy another device's settle already took is no reason to
		// refuse: the value this settle chose is in it (below).
		if copy == nil && (c.Live || !p.Has("value")) {
			return nil, &NotFoundError{fmt.Sprintf("#%d has no conflict copy %s.", todo.Int("id"), jsString(keep))}
		}
		if copy != nil {
			field = copy.Str("field")
		} else {
			field = p.Str("field")
		}
		left = without(field)
		if copy != nil && !Same(todo.Get(field), copy.Get("value")) {
			from := "another device"
			if d := copy.Str("device"); d != "" {
				from = deviceName(state, d)
			}
			push(todo, "activity", entry(c.At, c.By, "event", fmt.Sprintf("%s (kept the copy from %s)", describeChange(field, todo.Get(field), copy.Get("value"), c.Zone), from), c.Via, c.Key))
			todo.Set(field, Clone(copy.Get("value")))
			noteSetter(meta, todo.Int("id"), field, c)
			todo.Set("rev", float64(todo.Int("rev")+1))
			todo.Set("updatedAt", c.At)
		}
	case keep == "current":
		field = p.Str("field")
		if field == "" {
			return nil, &TodoError{`Say which field's copies to settle: "title" or "notes".`}
		}
		left = without(field)
	}
	if p.Has("drop") {
		drop := ints(p.Get("drop"))
		var kept []any
		for _, x := range left {
			if !containsInt(drop, x.(*Obj).Int("id")) {
				kept = append(kept, x)
			}
		}
		left = kept
	}
	if len(left) == len(copies) && !p.Has("keep") {
		return unchanged{Clone(copiesOrEmpty(copies))}, nil
	}
	if len(left) > 0 {
		meta.Obj("conflicts").Set(key, left)
	} else {
		meta.Obj("conflicts").Delete(key)
	}
	if field != "" && c.Live {
		// What it settled on, so that the later of two settles wins (docs/SYNC.md §6).
		p.Set("field", field)
		p.Set("value", Clone(todo.Get(field)))
	} else if field != "" && p.Has("value") && !Same(todo.Get(field), p.Get("value")) {
		// The field changed meanwhile on another device, earlier in the order (it
		// settled the same copies differently, or edited the field): this settle is
		// the later change and wins, and the value it replaces is kept as a copy.
		keepCopy(state, todo, field, c.UID, c)
		push(todo, "activity", entry(c.At, c.By, "event", fmt.Sprintf("%s (settled on %s)", describeChange(field, todo.Get(field), p.Get("value"), c.Zone), deviceName(state, c.Device)), c.Via, c.Key))
		todo.Set(field, Clone(p.Get("value")))
		noteSetter(meta, todo.Int("id"), field, c)
		todo.Set("rev", float64(todo.Int("rev")+1))
		todo.Set("updatedAt", c.At)
	}
	return copiesOrEmpty(meta.Obj("conflicts").Arr(key)), nil
}

func copiesOrEmpty(list []any) []any {
	if list == nil {
		return []any{}
	}
	return list
}
