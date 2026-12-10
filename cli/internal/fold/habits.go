package fold

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Habits: routines to check in on and the check-ins themselves. The Go port of
// src/habits.js. A check-in is an event; so is a skipped day; undoing either is
// a third event naming what it takes back. Nothing is edited in place, which is
// what lets a device that was offline send its events late and arrive at the
// same answer. Streaks are never stored: streaks.go works them out.

var (
	HabitKinds   = []string{"daily", "days", "weekly"}
	HabitColors  = []string{"red", "orange", "yellow", "green", "mint", "teal", "blue", "indigo", "purple", "pink", "gray"}
	HabitSources = []string{"manual", "notification", "widget", "shortcut", "claude", "health"}
)

const (
	maxSlots        = 6
	defaultDayStart = "03:00"
	keysKept        = 20
	maxHistoryDays  = 800
)

var (
	weekShort = []string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"}
	weekFull  = []string{"monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"}
)

// SystemZone is where this machine is, as an IANA name: the zone a read falls
// back to until some device has said where the user is. The store sets it.
var SystemZone = "UTC"

// CodedError is a refusal with a code a client can act on: "too_late",
// "skip_limit", "bar_not_met"... Check is the graduation checklist, when the
// refusal is that the bar isn't met.
type CodedError struct {
	Code  string
	Msg   string
	Check *Obj
}

func (e *CodedError) Error() string { return e.Msg }

func coded(code, format string, args ...any) *CodedError {
	return &CodedError{Code: code, Msg: fmt.Sprintf(format, args...)}
}

// ---------- the moment a rule runs at ----------

// scope is what a rule or a view reads besides the state: now, where this
// device is, whether views are wanted (not while folding), and the device whose
// provisional numbers to read.
type scope struct {
	now    int64
	here   string
	live   bool
	device string
	state  *Obj
}

func scopeOf(c *Ctx) scope {
	here := c.Ev.Z
	if here == "" {
		here = SystemZone
	}
	return scope{now: c.NowMs, here: here, live: c.Live, device: c.Device, state: c.State}
}

func (s scope) ref(typ string, n int) int {
	if n >= 0 || s.state == nil {
		return n
	}
	if v, ok := intOf(s.state.Obj("meta").Obj("aliases").Get(s.device + ":" + typ + ":" + strconv.Itoa(n))); ok {
		return v
	}
	return n
}

// Reader answers the reads of habits and aspirations as of a moment: what the
// API serves, and the conformance suite's queries.
type Reader struct {
	State  *Obj
	Now    int64  // milliseconds
	Here   string // this device's zone, until a device says where the user is
	Device string // whose provisional numbers a path may name
}

func (r Reader) scope() scope {
	here := r.Here
	if here == "" {
		here = SystemZone
	}
	return scope{now: r.Now, here: here, live: true, device: r.Device, state: r.State}
}

// ---------- reading input ----------

var clockRE = regexp.MustCompile(`^(\d{1,2}):(\d{2})$`)

// cleanTime reads a time of day, "07:30". Times are floating: 07:30 wherever the user is.
func cleanTime(field string, value any, required bool) (any, error) {
	if value == nil || value == "" {
		if required {
			return nil, &TodoError{fmt.Sprintf("A %s is needed, for example 07:30.", field)}
		}
		return nil, nil
	}
	m := clockRE.FindStringSubmatch(cleanText(value))
	if m == nil {
		return nil, &TodoError{fmt.Sprintf(`Invalid %s "%s". Use a time like 07:30 or 21:00.`, field, jsString(value))}
	}
	h, _ := strconv.Atoi(m[1])
	mm, _ := strconv.Atoi(m[2])
	if h > 23 || mm > 59 {
		return nil, &TodoError{fmt.Sprintf(`Invalid %s "%s". Use a time like 07:30 or 21:00.`, field, jsString(value))}
	}
	return fmt.Sprintf("%02d:%s", h, m[2]), nil
}

// cleanDays reads days of the week, "mon" or "monday", in week order.
func cleanDays(value any) ([]any, error) {
	list, _ := value.([]any)
	seen := map[string]bool{}
	for _, d := range list {
		name := strings.ToLower(cleanText(d))
		i := -1
		for j, full := range weekFull {
			if len(name) >= 3 && strings.HasPrefix(full, name) {
				i = j
				break
			}
		}
		if i < 0 {
			return nil, &TodoError{fmt.Sprintf(`Invalid day "%s". Use mon, tue, wed, thu, fri, sat or sun.`, jsString(d))}
		}
		seen[weekShort[i]] = true
	}
	if len(seen) == 0 {
		return nil, &TodoError{`Say which days, for example ["mon", "wed", "fri"].`}
	}
	out := []any{}
	for _, d := range weekShort {
		if seen[d] {
			out = append(out, d)
		}
	}
	return out, nil
}

// pick is one of allowed, lower-cased, without the aliases a task's fields take.
func pick(field string, value any, allowed []string) (string, error) {
	v := strings.ToLower(cleanText(value))
	if !containsStr(allowed, v) {
		return "", &TodoError{fmt.Sprintf(`Invalid %s "%s". Expected one of: %s`, field, jsString(value), strings.Join(allowed, ", "))}
	}
	return v, nil
}

func onlyKeys(what string, o *Obj, allowed []string) error {
	var unknown []string
	for _, k := range o.Keys() {
		if !containsStr(allowed, k) {
			unknown = append(unknown, k)
		}
	}
	if len(unknown) == 0 {
		return nil
	}
	s := ""
	if len(unknown) > 1 {
		s = "s"
	}
	return &TodoError{fmt.Sprintf("Unknown %s field%s: %s. Allowed: %s.", what, s, strings.Join(unknown, ", "), strings.Join(allowed, ", "))}
}

var (
	slugBad  = regexp.MustCompile(`[^a-z0-9]+`)
	slugEnds = regexp.MustCompile(`^-+|-+$`)
	slotID   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,23}$`)
)

func slug(text string) string {
	return cut(slugEnds.ReplaceAllString(slugBad.ReplaceAllString(strings.ToLower(text), "-"), ""), 24)
}

var slotFields = []string{"id", "name", "remind", "from", "until", "nudge"}

func cleanSlots(value any) ([]any, error) {
	list, ok := value.([]any)
	if !ok || len(list) == 0 {
		return nil, &TodoError{`A habit needs at least one slot, for example [{ "name": "Morning", "remind": "07:30" }].`}
	}
	if len(list) > maxSlots {
		return nil, &TodoError{fmt.Sprintf("A habit can have at most %d slots.", maxSlots)}
	}
	seen := map[string]bool{}
	out := []any{}
	for i, x := range list {
		raw, ok := x.(*Obj)
		if !ok {
			return nil, &TodoError{`Each slot must be an object, for example { "name": "Morning", "remind": "07:30" }.`}
		}
		if err := onlyKeys("slot", raw, slotFields); err != nil {
			return nil, err
		}
		name := cut(cleanText(raw.Get("name")), 40)
		id := strings.ToLower(cleanText(raw.Get("id")))
		if id == "" {
			id = slug(name)
		}
		if id == "" {
			if len(list) == 1 {
				id = "once"
			} else {
				id = fmt.Sprintf("slot-%d", i+1)
			}
		}
		if !slotID.MatchString(id) {
			return nil, &TodoError{fmt.Sprintf(`Invalid slot id "%s". Use lower-case letters, digits and hyphens.`, jsUndef(raw.Get("id"), raw.Has("id")))}
		}
		if seen[id] {
			return nil, &TodoError{fmt.Sprintf(`Two slots are called "%s".`, id)}
		}
		seen[id] = true
		slot := NewObj("id", id, "name", name)
		for _, f := range []struct{ key, label string }{{"remind", "reminder time"}, {"from", "window start"}, {"until", "window end"}, {"nudge", "nudge time"}} {
			v, err := cleanTime(f.label, raw.Get(f.key), false)
			if err != nil {
				return nil, err
			}
			slot.Set(f.key, v)
		}
		if (slot.Get("from") == nil) != (slot.Get("until") == nil) {
			return nil, &TodoError{`A window needs both "from" and "until".`}
		}
		out = append(out, slot)
	}
	return out, nil
}

// jsUndef is a value in a message as JavaScript writes one that may be missing.
func jsUndef(v any, present bool) string {
	if !present {
		return "undefined"
	}
	return jsString(v)
}

func isInteger(v any) (int, bool) {
	f, ok := v.(float64)
	if !ok {
		return 0, false
	}
	return intOf(f)
}

func cleanHabitSchedule(input any) (*Obj, error) {
	in, ok := input.(*Obj)
	if !ok {
		return nil, &TodoError{`A habit needs a schedule, for example { "kind": "daily", "slots": [{ "name": "Morning", "remind": "07:30" }] }.`}
	}
	kind, err := pick("schedule kind", jsUndefOr(in, "kind"), HabitKinds)
	if err != nil {
		return nil, err
	}
	if kind == "weekly" {
		if err := onlyKeys("schedule", in, []string{"kind", "target", "remind"}); err != nil {
			return nil, err
		}
		target, ok := isInteger(in.Get("target"))
		if !ok || target < 1 || target > 7 {
			return nil, &TodoError{`"target" is how many days a week, a whole number from 1 to 7.`}
		}
		var remind any
		if r := in.Get("remind"); r != nil {
			ro, ok := r.(*Obj)
			if !ok {
				return nil, &TodoError{`"remind" must be { "days": [...], "time": "17:30" } or null.`}
			}
			if err := onlyKeys("reminder", ro, []string{"days", "time"}); err != nil {
				return nil, err
			}
			days, err := cleanDays(ro.Get("days"))
			if err != nil {
				return nil, err
			}
			t, err := cleanTime("reminder time", ro.Get("time"), true)
			if err != nil {
				return nil, err
			}
			remind = NewObj("days", days, "time", t)
		}
		return NewObj("kind", kind, "target", float64(target), "remind", remind), nil
	}
	allowed := []string{"kind", "slots"}
	if kind == "days" {
		allowed = []string{"kind", "days", "slots"}
	}
	if err := onlyKeys("schedule", in, allowed); err != nil {
		return nil, err
	}
	rawSlots := in.Get("slots")
	if rawSlots == nil {
		rawSlots = []any{NewObj()}
	}
	slots, err := cleanSlots(rawSlots)
	if err != nil {
		return nil, err
	}
	if kind == "days" {
		days, err := cleanDays(in.Get("days"))
		if err != nil {
			return nil, err
		}
		return NewObj("kind", kind, "days", days, "slots", slots), nil
	}
	return NewObj("kind", kind, "slots", slots), nil
}

// jsUndefOr is a field as JavaScript reads it: a missing one is undefined,
// which String() writes as "undefined".
func jsUndefOr(o *Obj, k string) any {
	if !o.Has(k) {
		return "undefined"
	}
	return o.Get(k)
}

// counted is the part of a schedule that decides whether a day or week counts.
func counted(s *Obj) *Obj {
	if s.Str("kind") == "weekly" {
		return NewObj("target", s.Get("target"))
	}
	var days any
	if s.Str("kind") == "days" {
		days = Clone(s.Get("days"))
	}
	ids := []any{}
	for _, x := range s.Arr("slots") {
		ids = append(ids, x.(*Obj).Get("id"))
	}
	return NewObj("days", days, "slots", ids)
}

func cleanFlag(field string, v any) (bool, error) {
	b, ok := v.(bool)
	if !ok {
		return false, &TodoError{fmt.Sprintf(`"%s" must be true or false.`, field)}
	}
	return b, nil
}

// CleanHabitFields reads the fields of a habit a client may set. Unknown keys are ignored.
func CleanHabitFields(in *Obj) (*Obj, error) {
	out := NewObj()
	if in.Has("name") {
		name := cleanText(in.Get("name"))
		if name == "" {
			return nil, &TodoError{"A habit needs a name"}
		}
		out.Set("name", cut(name, 80))
	}
	if in.Has("icon") {
		r := []rune(cleanText(in.Get("icon")))
		if len(r) > 8 {
			r = r[:8] // an emoji can be several characters
		}
		if len(r) == 0 {
			out.Set("icon", nil)
		} else {
			out.Set("icon", string(r))
		}
	}
	if in.Has("color") {
		c, err := pick("color", in.Get("color"), HabitColors)
		if err != nil {
			return nil, err
		}
		out.Set("color", c)
	}
	if in.Has("dayStart") {
		d, err := cleanTime("day start", in.Get("dayStart"), true)
		if err != nil {
			return nil, err
		}
		out.Set("dayStart", d)
	}
	if in.Has("schedule") {
		s, err := cleanHabitSchedule(in.Get("schedule"))
		if err != nil {
			return nil, err
		}
		out.Set("schedule", s)
	}
	for _, f := range []string{"paused", "archived"} {
		if in.Has(f) {
			b, err := cleanFlag(f, in.Get(f))
			if err != nil {
				return nil, err
			}
			out.Set(f, b)
		}
	}
	return out, nil
}

// HabitFields is the fields of a new habit, cleaned, or a refusal.
func HabitFields(in *Obj) (*Obj, error) {
	f, err := CleanHabitFields(in)
	if err != nil {
		return nil, err
	}
	if !f.Has("name") {
		return nil, &TodoError{"A habit needs a name"}
	}
	if !f.Has("schedule") {
		return nil, &TodoError{`A habit needs a schedule, for example { "kind": "daily", "slots": [{ "name": "Morning", "remind": "07:30" }] }.`}
	}
	return f, nil
}

// ---------- the list ----------

func habitsDB(state *Obj) *Obj { return state.Obj("habits") }

func objs(list []any) []*Obj {
	out := make([]*Obj, 0, len(list))
	for _, x := range list {
		if o, ok := x.(*Obj); ok {
			out = append(out, o)
		}
	}
	return out
}

func idOfRaw(id any) (int, bool) {
	switch v := id.(type) {
	case float64:
		return intOf(v)
	case string:
		return numberOf(v)
	}
	return 0, false
}

func findHabit(db *Obj, id any, s scope) (*Obj, error) {
	if n, ok := idOfRaw(id); ok {
		n = s.ref("habit", n)
		for _, h := range objs(db.Arr("habits")) {
			if h.Int("id") == n {
				return h, nil
			}
		}
	}
	return nil, &NotFoundError{fmt.Sprintf("No habit with id #%s", strings.TrimPrefix(idText(id), "#"))}
}

func habitEvents(db *Obj, habit *Obj) []*Obj {
	var out []*Obj
	id := habit.Get("id")
	for _, e := range objs(db.Arr("events")) {
		if Same(e.Get("habit"), id) {
			out = append(out, e)
		}
	}
	return out
}

// habitZone is the zone the user is in, as far as anyone has said: the one
// named by the most recent check-in or zone report, else this device's.
func habitZone(db *Obj, s scope) string {
	if z := db.Obj("zone"); z != nil && z.Str("name") != "" {
		return z.Str("name")
	}
	return s.here
}

// parseTime reads a timestamp as Date.parse reads the ones clients send.
func parseTime(v any) (int64, bool) {
	s, ok := v.(string)
	if !ok {
		return 0, false
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04Z07:00", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UnixMilli(), true
		}
	}
	return 0, false
}

// moment is when and where something happened: what the client says, or here
// and now. Something sent late by a device that was offline is judged as of
// when it happened.
func moment(in *Obj, s scope, zoneOf func() string) (when int64, zone string, named bool, err error) {
	when = s.now
	if at := in.Get("at"); at != nil {
		t, ok := parseTime(at)
		if !ok {
			return 0, "", false, &TodoError{`"at" must be a timestamp, for example 2026-10-12T18:30:00Z.`}
		}
		if t > s.now+5*60_000 {
			return 0, "", false, &TodoError{`"at" is when it happened, so it cannot be in the future.`}
		}
		when = t
	}
	if z := in.Get("zone"); z != nil {
		name, ok := z.(string)
		if !ok || !IsZone(name) {
			return 0, "", false, &TodoError{fmt.Sprintf(`Unknown time zone "%s". Use a name like America/Chicago.`, jsString(z))}
		}
		return when, name, true, nil
	}
	return when, zoneOf(), false, nil
}

// noteZone: a device said where it is. Later news wins; something delivered
// late doesn't move the user back to where they were.
func noteZone(db *Obj, zone string, when int64) {
	if z := db.Obj("zone"); z != nil {
		if at, ok := parseTime(z.Get("at")); ok && at > when {
			return
		}
	}
	db.Set("zone", NewObj("name", zone, "at", ISO(when)))
}

var dayRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// habitCountedDay is which habit day a change is for: the day it happened,
// unless `asked` says yesterday, allowed until today ends and no further back.
func habitCountedDay(habit *Obj, when int64, zone string, asked any) (day, today string, backfilled bool, err error) {
	day = HabitDay(when, zone, habit.Str("dayStart"))
	if asked == nil || asked == "today" || asked == day {
		return day, day, false, nil
	}
	yesterday := AddDays(day, -1)
	if asked == "yesterday" || asked == yesterday {
		return yesterday, day, true, nil
	}
	a, ok := asked.(string)
	if !ok || !dayRE.MatchString(a) {
		return "", "", false, &TodoError{`"day" must be a date (YYYY-MM-DD), "today" or "yesterday".`}
	}
	if a > day {
		return "", "", false, coded("too_early", "That day hasn’t come yet.")
	}
	return "", "", false, coded("too_late", "You can log yesterday until the end of today, but no further back.")
}

func inWindow(clock, from, until string) bool {
	if from <= until {
		return clock >= from && clock < until
	}
	return clock >= from || clock < until
}

// pickSlot is the slot a check-in is for. Named, it is that one. Not named, it
// is the one still to do: if several are, the one whose window this is, else
// the earliest. "" when there is nothing left to check in.
func pickSlot(habit *Obj, idx *habitIndex, day string, asked any, when int64, zone string) (string, error) {
	known := append(objs(habit.Obj("schedule").Arr("slots")), objs(habit.Arr("retired"))...)
	that := dayState(habit, idx, day, day)
	var ids []string
	if len(that.slots) > 0 {
		for _, s := range that.slots {
			ids = append(ids, s.id)
		}
	} else {
		for _, s := range objs(habit.Obj("schedule").Arr("slots")) {
			ids = append(ids, s.Str("id"))
		}
	}
	slotNamed := func(id string) *Obj {
		for _, s := range known {
			if s.Str("id") == id {
				return s
			}
		}
		return nil
	}
	if asked != nil {
		wanted := strings.ToLower(cleanText(asked))
		for _, x := range ids {
			if x == wanted {
				return x, nil
			}
		}
		for _, x := range ids {
			if s := slotNamed(x); s != nil && strings.ToLower(s.Str("name")) == wanted {
				return x, nil
			}
		}
		return "", coded("no_such_slot", `"%s" has no slot "%s". It has: %s.`, habit.Str("name"), jsString(asked), strings.Join(ids, ", "))
	}
	var open []string
	for _, id := range ids {
		if len(idx.done[day].get(id)) == 0 {
			open = append(open, id)
		}
	}
	if len(open) == 0 {
		return "", nil
	}
	if len(open) < 2 {
		return open[0], nil
	}
	_, clock := localParts(when, zone)
	for _, id := range open {
		if s := slotNamed(id); s != nil && s.Str("from") != "" && inWindow(clock, s.Str("from"), s.Str("until")) {
			return id, nil
		}
	}
	return open[0], nil
}

// ---------- what clients are shown ----------

func sessionView(d any) *Obj {
	o := d.(*Obj)
	ids := []any{}
	for _, e := range o.Arr("checkins") {
		ids = append(ids, e.(*Obj).Get("id"))
	}
	return NewObj("day", o.Get("day"), "done", o.Get("done"), "checkins", ids)
}

// habitView is a habit as the API shows it: what it is, how today stands, and
// its streak. While folding, only its id and name, since nobody reads it.
func habitView(db, habit *Obj, s scope) *Obj {
	if !s.live {
		return NewObj("id", habit.Get("id"), "name", habit.Get("name"))
	}
	zone := habitZone(db, s)
	sum := summarize(habit, habitEvents(db, habit), HabitDay(s.now, zone, habit.Str("dayStart")), zone)
	paused := false
	for _, p := range objs(habit.Arr("pauses")) {
		if p.Get("to") == nil {
			paused = true
		}
	}
	out := NewObj(
		"id", habit.Get("id"), "name", habit.Get("name"), "icon", habit.Get("icon"), "color", habit.Get("color"),
		"dayStart", habit.Get("dayStart"), "schedule", Clone(habit.Get("schedule")),
		"paused", paused, "archived", habit.Get("archivedAt") != nil,
		"rev", habit.Get("rev"), "createdAt", habit.Get("createdAt"), "updatedAt", habit.Get("updatedAt"),
	)
	if isWeekly(habit) {
		out.Set("today", sessionView(sum.today))
		out.Set("yesterday", sessionView(sum.yesterday))
		out.Set("week", sum.week)
		out.Set("lastWeek", sum.lastWeek)
	} else {
		out.Set("today", sum.today)
		out.Set("yesterday", sum.yesterday)
	}
	out.Set("streak", sum.streak)
	out.Set("rates", sum.rates)
	out.Set("skipsLeft", float64(sum.skipsLeft))
	return out
}

// ---------- reading ----------

// ListHabits is GET /habits: every habit (archived ones only when asked), the
// zone the user is in, and the version.
func (r Reader) ListHabits(archived bool) *Obj {
	s := r.scope()
	db := habitsDB(r.State)
	list := []any{}
	for _, h := range objs(db.Arr("habits")) {
		if archived || h.Get("archivedAt") == nil {
			list = append(list, habitView(db, h, s))
		}
	}
	return CloneObj(NewObj("habits", list, "zone", habitZone(db, s), "version", db.Get("version")))
}

// Habit is GET /habits/{id}.
func (r Reader) Habit(id any) (*Obj, error) {
	s := r.scope()
	db := habitsDB(r.State)
	h, err := findHabit(db, id, s)
	if err != nil {
		return nil, err
	}
	return CloneObj(habitView(db, h, s)), nil
}

// HabitHistory is a stretch of a habit's past for a calendar: one character a
// day, and the check-ins and skips behind them. The last 365 days unless from
// and to say otherwise.
func (r Reader) HabitHistory(id any, from, to string) (*Obj, error) {
	s := r.scope()
	db := habitsDB(r.State)
	habit, err := findHabit(db, id, s)
	if err != nil {
		return nil, err
	}
	today := HabitDay(s.now, habitZone(db, s), habit.Str("dayStart"))
	for _, x := range []struct{ name, v string }{{"from", from}, {"to", to}} {
		if x.v != "" && !dayRE.MatchString(x.v) {
			return nil, &TodoError{fmt.Sprintf(`"%s" must be a date, YYYY-MM-DD.`, x.name)}
		}
	}
	end := to
	if end == "" {
		end = today
	}
	start := from
	if start == "" {
		start = AddDays(end, -364)
	}
	if start > end {
		return nil, &TodoError{`"from" must not be after "to".`}
	}
	if AddDays(start, maxHistoryDays) < end {
		return nil, &TodoError{fmt.Sprintf("Ask for at most %d days at a time.", maxHistoryDays)}
	}
	events := habitEvents(db, habit)
	undone := undoneSet(events)
	out := NewObj("from", start, "to", end, "today", today)
	cal := calendar(habit, events, start, end, today)
	for _, k := range cal.Keys() {
		out.Set(k, cal.Get(k))
	}
	list := []any{}
	for _, e := range events {
		if e.Str("kind") == "undo" || e.Str("day") < start || e.Str("day") > end {
			continue
		}
		x := CloneObj(e)
		id, _ := e.Get("id").(float64)
		x.Set("undone", undone[id])
		list = append(list, x)
	}
	out.Set("events", list)
	return CloneObj(out), nil
}

// ---------- the kinds ----------

func init() {
	defineKind("habit.create", Kind{Domains: []string{"habits"}, Apply: func(state, p *Obj, c *Ctx) (any, error) {
		return makeHabit(state, p.Obj("fields"), c.By, c.Via, c.Key, scopeOf(c))
	}})
	defineKind("habit.set", Kind{Domains: []string{"habits"}, Apply: applyHabitSet})
	defineKind("habit.delete", Kind{Domains: []string{"habits"}, Apply: applyHabitDelete})
	defineKind("habit.checkin", Kind{Domains: []string{"habits"}, Apply: applyCheckin})
	defineKind("habit.undo", Kind{Domains: []string{"habits"}, Apply: applyHabitUndo})
	defineKind("habit.skip", Kind{Domains: []string{"habits"}, Apply: applySkip})
	defineKind("zone.set", Kind{Domains: []string{"habits"}, Apply: applyZoneSet})
}

func remember(o *Obj, key string) {
	if key == "" {
		return
	}
	keys := append(append([]any{}, o.Arr("keys")...), key)
	if len(keys) > keysKept {
		keys = keys[len(keys)-keysKept:]
	}
	o.Set("keys", keys)
}

func hasKey(o *Obj, key string) bool {
	for _, k := range o.Arr("keys") {
		if k == key {
			return true
		}
	}
	return false
}

func takeNext(db *Obj, counter string) float64 {
	n := db.Num(counter)
	db.Set(counter, n+1)
	return n
}

// makeHabit makes a habit from cleaned fields, inside a change: for
// habit.create, and for an aspiration's graduation. Returns it as clients see
// it, or unchanged when a habit was made with this key already.
func makeHabit(state, fields *Obj, by, via, key string, s scope) (any, error) {
	db := habitsDB(state)
	if key != "" {
		for _, h := range objs(db.Arr("habits")) {
			if hasKey(h, key) {
				return unchanged{habitView(db, h, s)}, nil
			}
		}
	}
	if fields == nil || fields.Obj("schedule") == nil {
		return nil, &TodoError{"A habit needs a schedule"}
	}
	ts := ISO(s.now)
	dayStart := defaultDayStart
	if d, ok := fields.Get("dayStart").(string); ok {
		dayStart = d
	}
	today := HabitDay(s.now, habitZone(db, s), dayStart)
	color := any("indigo")
	if c := fields.Get("color"); c != nil {
		color = c
	}
	first := NewObj("from", today)
	rule := counted(fields.Obj("schedule"))
	for _, k := range rule.Keys() {
		first.Set(k, rule.Get(k))
	}
	pauses := []any{}
	if fields.Bool("paused") {
		pauses = append(pauses, NewObj("from", today, "to", nil))
	}
	habit := NewObj(
		"id", takeNext(db, "nextId"), "name", fields.Get("name"), "icon", fields.Get("icon"), "color", color,
		"dayStart", dayStart, "schedule", CloneObj(fields.Obj("schedule")),
		"retired", []any{}, "history", []any{first}, "pauses", pauses,
		"archivedAt", nil, "archivedDay", nil, "rev", 1.0, "createdBy", by,
	)
	if via != "" {
		habit.Set("createdVia", via)
	}
	habit.Set("createdAt", ts)
	habit.Set("updatedAt", ts)
	keys := []any{}
	if key != "" {
		keys = append(keys, key)
	}
	habit.Set("keys", keys)
	push(db, "habits", habit)
	return habitView(db, habit, s), nil
}

func kindChange() error {
	return coded("invalid", "A habit counted in days can’t become one counted in weeks, or the other way round: its streak would mean nothing. Make a new habit instead.")
}

// HabitConflict is a change based on a revision the habit is no longer at.
func habitConflict(view *Obj) error {
	return &ConflictError{Task: view, Msg: fmt.Sprintf(`"%s" has changed since you loaded it (it is now at revision %s)`, view.Str("name"), jsString(view.Get("rev")))}
}

func sameJSON(a, b any) bool { return string(Marshal(a)) == string(Marshal(b)) }

// applySchedule: a changed schedule counts from today on; the days before keep
// the schedule they had. A new weekly target counts from next week.
func applySchedule(habit, next *Obj, today string) error {
	was := habit.Obj("schedule")
	if isWeekly(habit) != (next.Str("kind") == "weekly") {
		return kindChange()
	}
	if next.Str("kind") != "weekly" {
		kept := map[string]bool{}
		for _, s := range objs(next.Arr("slots")) {
			kept[s.Str("id")] = true
		}
		all := append(objs(habit.Arr("retired")), objs(was.Arr("slots"))...)
		retired := []any{}
		seen := map[string]bool{}
		for _, s := range all {
			id := s.Str("id")
			first := !seen[id]
			seen[id] = true
			if !kept[id] && first {
				retired = append(retired, s)
			}
		}
		habit.Set("retired", retired)
	}
	habit.Set("schedule", next)
	history := historyOf(habit)
	from := today
	if next.Str("kind") == "weekly" && history[0].Str("from") < WeekStart(today) {
		from = AddDays(WeekStart(today), 7)
	}
	var earlier []any
	for _, r := range history {
		if r.Str("from") < from {
			earlier = append(earlier, r)
		}
	}
	rule := counted(next)
	last := NewObj()
	if len(earlier) > 0 {
		e := earlier[len(earlier)-1].(*Obj)
		for _, k := range e.Keys() {
			if k != "from" {
				last.Set(k, e.Get(k))
			}
		}
	}
	if sameJSON(last, rule) {
		habit.Set("history", orEmpty(earlier))
		return nil
	}
	start := from
	if len(earlier) == 0 {
		start = history[0].Str("from")
	}
	entry := NewObj("from", start)
	for _, k := range rule.Keys() {
		entry.Set(k, rule.Get(k))
	}
	habit.Set("history", append(orEmpty(earlier), entry))
	return nil
}

func orEmpty(list []any) []any {
	if list == nil {
		return []any{}
	}
	return list
}

func setPaused(habit *Obj, on bool, today string) bool {
	pauses := objs(habit.Arr("pauses"))
	var open *Obj
	for _, p := range pauses {
		if p.Get("to") == nil {
			open = p
			break
		}
	}
	if on == (open != nil) {
		return false
	}
	switch {
	case on:
		push(habit, "pauses", NewObj("from", today, "to", nil))
	case open.Str("from") == today:
		// Paused and resumed the same day: as if never.
		kept := []any{}
		for _, p := range pauses {
			if p != open {
				kept = append(kept, p)
			}
		}
		habit.Set("pauses", kept)
	default:
		open.Set("to", today)
	}
	return true
}

// setArchived: an archived habit is out of sight with its history kept. If it
// comes back, the time away reads as a pause.
func setArchived(habit *Obj, on bool, today, ts string) bool {
	if on == (habit.Get("archivedAt") != nil) {
		return false
	}
	if on {
		habit.Set("archivedAt", ts)
		habit.Set("archivedDay", today)
		return true
	}
	if d, ok := habit.Get("archivedDay").(string); ok && d < today {
		push(habit, "pauses", NewObj("from", d, "to", today))
	}
	habit.Set("archivedAt", nil)
	habit.Set("archivedDay", nil)
	return true
}

func applyHabitSet(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := habitsDB(state)
	fields := p.Obj("fields")
	habit, err := findHabit(db, p.Get("habit"), s)
	if err != nil {
		return nil, err
	}
	if c.Key != "" && hasKey(habit, c.Key) {
		return unchanged{habitView(db, habit, s)}, nil
	}
	if c.IfRev != nil && *c.IfRev != habit.Int("rev") {
		return nil, habitConflict(habitView(db, habit, scope{now: s.now, here: s.here, live: true, device: s.device, state: s.state}))
	}
	if sch := fields.Obj("schedule"); sch != nil && isWeekly(habit) != (sch.Str("kind") == "weekly") {
		return nil, kindChange()
	}
	changed := false
	for _, f := range []string{"name", "icon", "color", "dayStart"} {
		if !fields.Has(f) || Same(fields.Get(f), habit.Get(f)) {
			continue
		}
		habit.Set(f, Clone(fields.Get(f)))
		changed = true
	}
	today := HabitDay(s.now, habitZone(db, s), habit.Str("dayStart"))
	if sch := fields.Obj("schedule"); sch != nil && !sameJSON(sch, habit.Get("schedule")) {
		if err := applySchedule(habit, CloneObj(sch), today); err != nil {
			return nil, err
		}
		changed = true
	}
	if b, ok := fields.Get("paused").(bool); ok && setPaused(habit, b, today) {
		changed = true
	}
	if b, ok := fields.Get("archived").(bool); ok && setArchived(habit, b, today, ISO(s.now)) {
		changed = true
	}
	if !changed {
		return unchanged{habitView(db, habit, s)}, nil
	}
	habit.Set("rev", habit.Num("rev")+1)
	habit.Set("updatedAt", ISO(s.now))
	remember(habit, c.Key)
	return habitView(db, habit, s), nil
}

func applyHabitDelete(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := habitsDB(state)
	habit, err := findHabit(db, p.Get("habit"), s)
	if err != nil {
		return nil, err
	}
	if c.IfRev != nil && *c.IfRev != habit.Int("rev") {
		s.live = true
		return nil, habitConflict(habitView(db, habit, s))
	}
	keep := []any{}
	for _, h := range objs(db.Arr("habits")) {
		if h != habit {
			keep = append(keep, h)
		}
	}
	db.Set("habits", keep)
	events := []any{}
	for _, e := range objs(db.Arr("events")) {
		if !Same(e.Get("habit"), habit.Get("id")) {
			events = append(events, e)
		}
	}
	db.Set("events", events)
	return NewObj("id", habit.Get("id"), "name", habit.Get("name")), nil
}

func findKeyed(list []any, key string, kind string) *Obj {
	if key == "" {
		return nil
	}
	for _, e := range objs(list) {
		if e.Str("key") == key && (kind == "" || e.Str("kind") == kind) {
			return e
		}
	}
	return nil
}

func applyCheckin(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := habitsDB(state)
	habit, err := findHabit(db, p.Get("habit"), s)
	if err != nil {
		return nil, err
	}
	if repeated := findKeyed(db.Arr("events"), c.Key, ""); repeated != nil {
		return unchanged{NewObj("habit", habitView(db, habit, s), "checkin", repeated)}, nil
	}
	if habit.Get("archivedAt") != nil {
		return nil, coded("archived", `"%s" is archived. Bring it back to check in.`, habit.Str("name"))
	}
	// What the check-in is for is decided where it is made, and recorded.
	if c.Live {
		in := p.Obj("input")
		if in == nil {
			in = NewObj()
		}
		when, zone, named, err := moment(in, s, func() string { return habitZone(db, s) })
		if err != nil {
			return nil, err
		}
		day, _, backfilled, err := habitCountedDay(habit, when, zone, in.Get("day"))
		if err != nil {
			return nil, err
		}
		source := "manual"
		if in.Get("source") != nil {
			if source, err = pick("source", in.Get("source"), HabitSources); err != nil {
				return nil, err
			}
		}
		var slot any
		if isWeekly(habit) {
			if in.Get("slot") != nil {
				return nil, coded("no_such_slot", `"%s" has no slots.`, habit.Str("name"))
			}
		} else {
			id, err := pickSlot(habit, indexEvents(habitEvents(db, habit)), day, in.Get("slot"), when, zone)
			if err != nil {
				return nil, err
			}
			if id == "" {
				return unchanged{NewObj("habit", habitView(db, habit, s), "checkin", nil)}, nil
			}
			slot = id
		}
		p.Delete("input")
		p.Set("at", ISO(when))
		p.Set("zone", zone)
		if named {
			p.Set("named", true)
		}
		p.Set("day", day)
		if backfilled {
			p.Set("backfilled", true)
		}
		p.Set("source", source)
		p.Set("slot", slot)
	}
	day := p.Str("day")
	// Someone who starts a habit today and logs last night's brushing started yesterday.
	if h := historyOf(habit); len(h) > 0 && day < h[0].Str("from") {
		h[0].Set("from", day)
	}
	checkin := NewObj("id", takeNext(db, "nextEventId"), "habit", habit.Get("id"), "kind", "done", "slot", p.Get("slot"),
		"day", day, "at", p.Get("at"), "zone", p.Get("zone"), "by", c.By)
	if c.Via != "" {
		checkin.Set("via", c.Via)
	}
	checkin.Set("source", p.Get("source"))
	if p.Bool("backfilled") {
		checkin.Set("backfilled", true)
	}
	if c.Key != "" {
		checkin.Set("key", c.Key)
	}
	push(db, "events", checkin)
	if p.Bool("named") {
		at, _ := parseTime(p.Get("at"))
		noteZone(db, p.Str("zone"), at)
	}
	return NewObj("habit", habitView(db, habit, s), "checkin", checkin), nil
}

func listOf(v any) []any {
	switch x := v.(type) {
	case nil:
		return nil
	case []any:
		return x
	}
	return []any{v}
}

// jsNumber is Number(v): a string of digits is its number; anything else NaN.
func jsNumber(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case bool:
		if x {
			return 1
		}
		return 0
	case nil:
		return 0
	case string:
		t := strings.TrimSpace(x)
		if t == "" {
			return 0
		}
		if f, err := strconv.ParseFloat(t, 64); err == nil {
			return f
		}
	}
	return nan
}

var nan = func() float64 { var z float64; return z / z }()

func standingOf(events []*Obj, keep func(*Obj) bool) []*Obj {
	undone := undoneSet(events)
	var out []*Obj
	for _, e := range events {
		id, _ := e.Get("id").(float64)
		if keep(e) && !undone[id] {
			out = append(out, e)
		}
	}
	return out
}

// targetsOf picks, from the events still standing, the ones an undo names by
// id or by key.
func targetsOf(standing []*Obj, idsIn, keysIn any) []*Obj {
	var ids []float64
	for _, x := range listOf(idsIn) {
		ids = append(ids, jsNumber(x))
	}
	var keys []string
	for _, x := range listOf(keysIn) {
		keys = append(keys, jsString(x))
	}
	var out []*Obj
	for _, e := range standing {
		id, _ := e.Get("id").(float64)
		hit := false
		for _, n := range ids {
			if n == id {
				hit = true
			}
		}
		if k := e.Str("key"); k != "" && containsStr(keys, k) {
			hit = true
		}
		if hit {
			out = append(out, e)
		}
	}
	return out
}

func idsOf(list []*Obj) []any {
	out := []any{}
	for _, e := range list {
		out = append(out, e.Get("id"))
	}
	return out
}

func applyHabitUndo(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := habitsDB(state)
	habit, err := findHabit(db, p.Get("habit"), s)
	if err != nil {
		return nil, err
	}
	result := func() any { return NewObj("habit", habitView(db, habit, s)) }
	if findKeyed(db.Arr("events"), c.Key, "") != nil {
		return unchanged{result()}, nil
	}
	events := habitEvents(db, habit)
	standing := standingOf(events, func(e *Obj) bool { return e.Str("kind") != "undo" })
	if c.Live {
		in := p.Obj("input")
		if in == nil {
			in = NewObj()
		}
		when, zone, _, err := moment(in, s, func() string { return habitZone(db, s) })
		if err != nil {
			return nil, err
		}
		var targets []*Obj
		if in.Has("checkins") || in.Has("keys") {
			targets = targetsOf(standing, in.Get("checkins"), in.Get("keys"))
		} else {
			day, _, _, err := habitCountedDay(habit, when, zone, in.Get("day"))
			if err != nil {
				return nil, err
			}
			if truthy(in.Get("skip")) {
				want := day
				if isWeekly(habit) {
					want = WeekStart(day)
				}
				for _, e := range standing {
					if e.Str("kind") == "skip" && e.Str("day") == want {
						targets = append(targets, e)
					}
				}
			} else {
				slot := ""
				named := in.Get("slot") != nil && !isWeekly(habit)
				if named {
					if slot, err = pickSlot(habit, indexEvents(events), day, in.Get("slot"), when, zone); err != nil {
						return nil, err
					}
				}
				for _, e := range standing {
					if e.Str("kind") == "done" && e.Str("day") == day && (!named || e.Str("slot") == slot) {
						targets = append(targets, e)
					}
				}
			}
		}
		if len(targets) == 0 {
			return unchanged{result()}, nil
		}
		p.Delete("input")
		p.Set("at", ISO(when))
		p.Set("targets", idsOf(targets))
	}
	// Folding, only what still stands is taken back: another device may have taken some back first.
	targets := []any{}
	for _, x := range p.Arr("targets") {
		n, ok := intOf(x)
		if !ok {
			continue
		}
		n = s.ref("hev", n)
		for _, e := range standing {
			if e.Int("id") == n {
				targets = append(targets, float64(n))
				break
			}
		}
	}
	if len(targets) == 0 {
		return unchanged{result()}, nil
	}
	undo := NewObj("id", takeNext(db, "nextEventId"), "habit", habit.Get("id"), "kind", "undo", "targets", targets, "at", p.Get("at"), "by", c.By)
	if c.Via != "" {
		undo.Set("via", c.Via)
	}
	if c.Key != "" {
		undo.Set("key", c.Key)
	}
	push(db, "events", undo)
	return result(), nil
}

// truthy is JavaScript's truth of a value.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case float64:
		return x != 0 && x == x
	case string:
		return x != ""
	}
	return true
}

func pluralOf(n int, word string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func skipLimitText(habit *Obj) string {
	name := habit.Str("name")
	if isWeekly(habit) {
		return fmt.Sprintf(`You can skip %s in any %d. For a longer break, pause "%s": its streak waits for you.`, pluralOf(skipWeeks.max, "week"), skipWeeks.weeks, name)
	}
	var parts []string
	for _, l := range skipLimits {
		parts = append(parts, fmt.Sprintf("%s in any %d", pluralOf(l.max, "day"), l.days))
	}
	return fmt.Sprintf(`You can skip %s. For a longer break, pause "%s": its streak waits for you.`, strings.Join(parts, " and "), name)
}

// applySkip marks a day (for a habit counted in weeks, a week) as a rest. The
// limits are judged where the skip is made: two devices that each skip a day
// while apart both keep theirs, even if together they go over.
func applySkip(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := habitsDB(state)
	habit, err := findHabit(db, p.Get("habit"), s)
	if err != nil {
		return nil, err
	}
	if repeated := findKeyed(db.Arr("events"), c.Key, ""); repeated != nil {
		return unchanged{NewObj("habit", habitView(db, habit, s), "skip", repeated)}, nil
	}
	if habit.Get("archivedAt") != nil {
		return nil, coded("archived", `"%s" is archived. Bring it back first.`, habit.Str("name"))
	}
	if c.Live {
		in := p.Obj("input")
		if in == nil {
			in = NewObj()
		}
		when, zone, named, err := moment(in, s, func() string { return habitZone(db, s) })
		if err != nil {
			return nil, err
		}
		day, today, _, err := habitCountedDay(habit, when, zone, in.Get("day"))
		if err != nil {
			return nil, err
		}
		idx := indexEvents(habitEvents(db, habit))
		var state string
		if isWeekly(habit) {
			day = WeekStart(day)
			state = weekState(habit, idx, day, today).state
		} else {
			state = dayState(habit, idx, day, today).state
		}
		if state != "open" {
			return unchanged{NewObj("habit", habitView(db, habit, s), "skip", nil)}, nil
		}
		if skipRoom(habit, idx, day, today) == 0 {
			return nil, coded("skip_limit", "%s", skipLimitText(habit))
		}
		reason := cut(cleanText(in.Get("reason")), 200)
		p.Delete("input")
		p.Set("at", ISO(when))
		p.Set("zone", zone)
		if named {
			p.Set("named", true)
		}
		p.Set("day", day)
		if reason != "" {
			p.Set("reason", reason)
		}
	}
	skip := NewObj("id", takeNext(db, "nextEventId"), "habit", habit.Get("id"), "kind", "skip", "slot", nil, "day", p.Get("day"),
		"at", p.Get("at"), "zone", p.Get("zone"), "by", c.By)
	if c.Via != "" {
		skip.Set("via", c.Via)
	}
	if r := p.Str("reason"); r != "" {
		skip.Set("reason", r)
	}
	if c.Key != "" {
		skip.Set("key", c.Key)
	}
	push(db, "events", skip)
	if p.Bool("named") {
		at, _ := parseTime(p.Get("at"))
		noteZone(db, p.Str("zone"), at)
	}
	return NewObj("habit", habitView(db, habit, s), "skip", skip), nil
}

// applyZoneSet: a device reports the zone it is in, so "today" follows the user
// when they travel, even before their next check-in.
func applyZoneSet(state, p *Obj, c *Ctx) (any, error) {
	s := scopeOf(c)
	db := habitsDB(state)
	zone := p.Str("zone")
	if z := db.Obj("zone"); z != nil && z.Str("name") == zone {
		return unchanged{NewObj("zone", zone)}, nil
	}
	noteZone(db, zone, s.now)
	return NewObj("zone", habitZone(db, s)), nil
}
