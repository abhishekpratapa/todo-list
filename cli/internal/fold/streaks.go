package fold

import (
	"math"
	"strconv"
	"time"
)

// Streaks for habits, worked out from check-in events: the Go port of
// src/streaks.js. Everything here is a pure function of a habit, its events and
// which day is "today", so every device that asks gets the same numbers.
//
// A habit day runs from the habit's day start (03:00 unless changed) to the
// next one, and is named by the date it starts on. A day is "open" while it can
// still change: today, and yesterday until today ends. Days a habit isn't
// scheduled, is paused or was skipped are passed over.

// Rest days can't keep a streak alive forever: at most max skipped days in any
// stretch of that many days. Longer breaks are a pause.
var skipLimits = []struct{ days, max int }{{7, 2}, {30, 6}}

// And for a habit counted in weeks: one skipped week in any four.
var skipWeeks = struct{ weeks, max int }{4, 1}

var weekdayNames = []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}

// ---------- dates ----------

func utcDay(day string) time.Time {
	t, err := time.Parse("2006-01-02", day)
	if err != nil {
		return time.Unix(0, 0).UTC()
	}
	return t
}

func minutesOfTime(clock string) int {
	if len(clock) < 5 {
		return 0
	}
	h, _ := strconv.Atoi(clock[0:2])
	m, _ := strconv.Atoi(clock[3:5])
	return h*60 + m
}

// AddDays is the day n days after day.
func AddDays(day string, n int) string { return utcDay(day).AddDate(0, 0, n).Format("2006-01-02") }

func weekdayOf(day string) string { return weekdayNames[utcDay(day).Weekday()] }

// WeekStart is the Monday of the week a day is in.
func WeekStart(day string) string {
	return AddDays(day, -((int(utcDay(day).Weekday()) + 6) % 7))
}

// IsZone says whether name is a time zone this machine knows.
func IsZone(name string) bool {
	if name == "" {
		return false
	}
	_, err := time.LoadLocation(name)
	return err == nil
}

// localParts is what a clock on the wall says at an instant in a zone.
func localParts(ms int64, zone string) (date, clock string) {
	t := time.UnixMilli(ms).In(loadZone(zone))
	return t.Format("2006-01-02"), t.Format("15:04")
}

// HabitDay is the habit day an instant belongs to.
func HabitDay(ms int64, zone, dayStart string) string {
	date, clock := localParts(ms, zone)
	if clock < dayStart {
		return AddDays(date, -1)
	}
	return date
}

// zonedInstant is the instant a wall-clock time on a date happens in a zone,
// found as src/streaks.js finds it, so a time the clocks skip lands the same.
func zonedInstant(date, clock, zone string) int64 {
	wanted := utcDay(date).UnixMilli() + int64(minutesOfTime(clock))*60_000
	at := wanted
	for i := 0; i < 3; i++ {
		d, c := localParts(at, zone)
		reading := utcDay(d).UnixMilli() + int64(minutesOfTime(c))*60_000
		if reading == wanted {
			break
		}
		at += wanted - reading
	}
	return at
}

func dayEnd(day, zone, dayStart string) int64 { return zonedInstant(AddDays(day, 1), dayStart, zone) }

// ---------- events ----------

// slotChecks is a day's check-ins by slot, in the order the slots were first checked.
type slotChecks struct {
	keys []string
	m    map[string][]*Obj
}

func (s *slotChecks) get(slot string) []*Obj {
	if s == nil {
		return nil
	}
	return s.m[slot]
}

func (s *slotChecks) size() int {
	if s == nil {
		return 0
	}
	return len(s.keys)
}

type habitIndex struct {
	done  map[string]*slotChecks
	skips map[string]*Obj
	order []string // the days skipped, in the order first seen
}

func undoneSet(events []*Obj) map[float64]bool {
	out := map[float64]bool{}
	for _, e := range events {
		if e.Str("kind") == "undo" {
			for _, x := range e.Arr("targets") {
				if n, ok := x.(float64); ok {
					out[n] = true
				}
			}
		}
	}
	return out
}

// indexEvents is the check-ins and skips that still stand, by day.
func indexEvents(events []*Obj) *habitIndex {
	undone := undoneSet(events)
	idx := &habitIndex{done: map[string]*slotChecks{}, skips: map[string]*Obj{}}
	for _, e := range events {
		if id, ok := e.Get("id").(float64); ok && undone[id] {
			continue
		}
		day := e.Str("day")
		switch e.Str("kind") {
		case "done":
			s := idx.done[day]
			if s == nil {
				s = &slotChecks{m: map[string][]*Obj{}}
				idx.done[day] = s
			}
			slot := e.Str("slot") // a habit without slots: ""
			if _, ok := s.m[slot]; !ok {
				s.keys = append(s.keys, slot)
			}
			s.m[slot] = append(s.m[slot], e)
		case "skip":
			if _, ok := idx.skips[day]; !ok {
				idx.skips[day] = e
				idx.order = append(idx.order, day)
			}
		}
	}
	return idx
}

func historyOf(habit *Obj) []*Obj {
	var out []*Obj
	for _, x := range habit.Arr("history") {
		if o, ok := x.(*Obj); ok {
			out = append(out, o)
		}
	}
	return out
}

func firstFrom(habit *Obj) string {
	h := historyOf(habit)
	if len(h) == 0 {
		return ""
	}
	return h[0].Str("from")
}

func ruleOn(habit *Obj, day string) *Obj {
	h := historyOf(habit)
	for i := len(h) - 1; i >= 0; i-- {
		if h[i].Str("from") <= day {
			return h[i]
		}
	}
	return nil
}

func pausedOn(habit *Obj, day string) bool {
	if a, ok := habit.Get("archivedDay").(string); ok && day >= a {
		return true
	}
	for _, x := range habit.Arr("pauses") {
		p, ok := x.(*Obj)
		if !ok {
			continue
		}
		to, open := p.Get("to").(string)
		if p.Str("from") <= day && (!open || day < to) {
			return true
		}
	}
	return false
}

// ---------- habits with slots ----------

type slotState struct {
	id       string
	checkins []*Obj
}

type dayInfo struct {
	state       string // off, done, skipped, open, partial, missed
	done, total int
	missing     []string
	slots       []slotState
}

// dayState is how one day stands (see src/streaks.js).
func dayState(habit *Obj, idx *habitIndex, day, today string) dayInfo {
	rule := ruleOn(habit, day)
	off := dayInfo{state: "off", missing: []string{}}
	if rule == nil || pausedOn(habit, day) {
		return off
	}
	if days, ok := rule.Get("days").([]any); ok && !containsStr(strs(days), weekdayOf(day)) {
		return off
	}
	checked := idx.done[day]
	info := dayInfo{missing: []string{}}
	for _, id := range strs(rule.Get("slots")) {
		s := slotState{id: id, checkins: checked.get(id)}
		info.slots = append(info.slots, s)
		if len(s.checkins) == 0 {
			info.missing = append(info.missing, id)
		}
	}
	info.total = len(info.slots)
	info.done = info.total - len(info.missing)
	_, skipped := idx.skips[day]
	switch {
	case len(info.missing) == 0:
		info.state = "done"
	case skipped:
		info.state = "skipped"
	case day >= AddDays(today, -1):
		info.state = "open"
	case info.done > 0:
		info.state = "partial"
	default:
		info.state = "missed"
	}
	return info
}

type runItem struct {
	key, state string
}

type runs struct {
	current, best, atWatch int
	previous               *struct {
		length int
		last   string
	}
}

func countRuns(items []runItem, counts, breaks []string, watch string) runs {
	var r runs
	run := 0
	last := ""
	for _, it := range items {
		if it.key == watch {
			r.atWatch = run
		}
		if containsStr(counts, it.state) {
			run++
			last = it.key
			r.best = max(r.best, run)
		} else if containsStr(breaks, it.state) && run > 0 {
			r.previous = &struct {
				length int
				last   string
			}{run, last}
			run = 0
		}
	}
	r.current = run
	return r
}

// jsRound rounds as JavaScript's Math.round does: halves up, towards +∞.
func jsRound(x float64) float64 {
	r := math.Floor(x)
	if x-r >= 0.5 {
		r++
	}
	return r
}

// ratio is num/den to four places, or nil without a denominator.
func ratio(num, den float64) any {
	if den == 0 {
		return nil
	}
	return jsRound(num/den*1e4) / 1e4
}

var rateWindows = []struct {
	name string
	days int
}{{"d7", 7}, {"d30", 30}, {"d365", 365}}

func slotView(s slotState) *Obj {
	if len(s.checkins) == 0 {
		return NewObj("id", s.id, "done", false)
	}
	first := s.checkins[0]
	out := NewObj("id", s.id, "done", true, "at", first.Get("at"), "by", first.Get("by"))
	if v := first.Str("via"); v != "" {
		out.Set("via", v)
	}
	out.Set("source", first.Get("source"))
	ids := []any{}
	for _, e := range s.checkins {
		ids = append(ids, e.Get("id"))
	}
	out.Set("checkins", ids)
	return out
}

func dayViewOf(day string, d dayInfo) *Obj {
	slots := []any{}
	for _, s := range d.slots {
		slots = append(slots, slotView(s))
	}
	return NewObj("day", day, "state", d.state, "done", float64(d.done), "total", float64(d.total), "slots", slots)
}

// summary is what summarize() works out: today and yesterday as clients see
// them, and the numbers.
type summary struct {
	today, yesterday, week, lastWeek any
	streak, rates                    *Obj
	skipsLeft                        int
}

func daySummary(habit *Obj, idx *habitIndex, today, zone string) summary {
	var items []runItem
	var infos []dayInfo
	var last string
	for day := firstFrom(habit); day != "" && day <= today; day = AddDays(day, 1) {
		s := dayState(habit, idx, day, today)
		items = append(items, runItem{day, s.state})
		infos = append(infos, s)
		last = s.state
	}
	yesterday := AddDays(today, -1)
	r := countRuns(items, []string{"done"}, []string{"missed", "partial"}, yesterday)
	y := dayState(habit, idx, yesterday, today)

	rates := NewObj()
	for _, w := range rateWindows {
		since := AddDays(today, -(w.days - 1))
		num, den := 0, 0
		for i, it := range items {
			if it.key < since {
				continue
			}
			s := infos[i]
			if s.state == "off" || s.state == "skipped" {
				continue
			}
			num += s.done
			if s.state == "open" {
				den += s.done
			} else {
				den += s.total
			}
		}
		rates.Set(w.name, ratio(float64(num), float64(den)))
	}

	streak := NewObj("current", float64(r.current), "best", float64(r.best), "unit", "days")
	if y.state == "open" && r.atWatch > 0 {
		missing := []any{}
		for _, m := range y.missing {
			missing = append(missing, m)
		}
		streak.Set("atRisk", NewObj("day", yesterday, "missing", missing, "until", ISO(dayEnd(today, zone, habit.Str("dayStart")))))
	} else {
		streak.Set("atRisk", nil)
	}
	if r.previous != nil {
		streak.Set("previous", NewObj("length", float64(r.previous.length), "lastDay", r.previous.last))
	} else {
		streak.Set("previous", nil)
	}
	return summary{
		today:     dayViewOf(today, dayState(habit, idx, today, today)),
		yesterday: dayViewOf(yesterday, y),
		streak:    streak,
		rates:     rates,
		skipsLeft: skipsLeft(habit, idx, today, last),
	}
}

// ---------- habits counted in weeks ----------

type weekInfo struct {
	state         string // met, skipped, open, missed, off
	count, target int
	days          []string
	whole         bool
}

func weekState(habit *Obj, idx *habitIndex, week, today string) weekInfo {
	rule := ruleOn(habit, AddDays(week, 6))
	var w weekInfo
	w.days = []string{}
	active := 0
	from := firstFrom(habit)
	for i := 0; i < 7; i++ {
		day := AddDays(week, i)
		if day >= from && !pausedOn(habit, day) {
			active++
		}
		if idx.done[day].size() > 0 {
			w.days = append(w.days, day)
		}
	}
	w.count = len(w.days)
	if rule != nil {
		w.target = rule.Int("target")
	}
	_, skipped := idx.skips[week]
	switch {
	case rule == nil || active == 0:
		w.state = "off"
	case w.count >= w.target:
		w.state = "met"
	case skipped:
		w.state = "skipped"
	case today <= AddDays(week, 7):
		w.state = "open"
	case active == 7:
		w.state = "missed"
	default:
		w.state = "off"
	}
	w.whole = active == 7
	return w
}

func weekView(start string, w weekInfo) *Obj {
	return NewObj("start", start, "state", w.state, "count", float64(w.count), "target", float64(w.target), "days", strList(w.days), "whole", w.whole)
}

func strList(list []string) []any {
	out := make([]any, len(list))
	for i, s := range list {
		out[i] = s
	}
	return out
}

func weekSummary(habit *Obj, idx *habitIndex, today, zone string) summary {
	type item struct {
		key string
		w   weekInfo
	}
	var items []item
	thisWeek := WeekStart(today)
	if from := firstFrom(habit); from != "" {
		for week := WeekStart(from); week <= thisWeek; week = AddDays(week, 7) {
			items = append(items, item{week, weekState(habit, idx, week, today)})
		}
	}
	lastWeek := AddDays(thisWeek, -7)
	var list []runItem
	for _, it := range items {
		list = append(list, runItem{it.key, it.w.state})
	}
	r := countRuns(list, []string{"met"}, []string{"missed"}, lastWeek)
	var last *item
	for i := range items {
		if items[i].key == lastWeek {
			last = &items[i]
			break
		}
	}
	sunday := AddDays(lastWeek, 6)
	savable := last != nil && last.w.state == "open" && r.atWatch > 0 && last.w.count == last.w.target-1 && !containsStr(last.w.days, sunday)

	rates := NewObj()
	for _, w := range rateWindows {
		since := AddDays(today, -(w.days - 1))
		num, den := 0, 0
		for _, it := range items {
			if AddDays(it.key, 6) < since || it.w.state == "off" || it.w.state == "skipped" {
				continue
			}
			c := min(it.w.count, it.w.target)
			num += c
			if it.w.state == "open" {
				den += c
			} else {
				den += it.w.target
			}
		}
		rates.Set(w.name, ratio(float64(num), float64(den)))
	}

	day := func(d string) *Obj {
		checkins := []any{}
		s := idx.done[d]
		if s != nil {
			for _, k := range s.keys {
				for _, e := range s.m[k] {
					checkins = append(checkins, e)
				}
			}
		}
		return NewObj("day", d, "done", s.size() > 0, "checkins", checkins)
	}
	var current item
	if len(items) > 0 {
		current = items[len(items)-1]
	}
	streak := NewObj("current", float64(r.current), "best", float64(r.best), "unit", "weeks")
	if savable {
		streak.Set("atRisk", NewObj("day", sunday, "week", lastWeek, "missing", []any{}, "until", ISO(dayEnd(today, zone, habit.Str("dayStart")))))
	} else {
		streak.Set("atRisk", nil)
	}
	if r.previous != nil {
		streak.Set("previous", NewObj("length", float64(r.previous.length), "lastWeek", r.previous.last))
	} else {
		streak.Set("previous", nil)
	}
	s := summary{
		today:     day(today),
		yesterday: day(AddDays(today, -1)),
		week:      weekView(current.key, current.w),
		streak:    streak,
		rates:     rates,
		skipsLeft: skipsLeft(habit, idx, today, current.w.state),
	}
	if last != nil {
		s.lastWeek = weekView(last.key, last.w)
	}
	return s
}

// ---------- what clients are shown ----------

func isWeekly(habit *Obj) bool { return habit.Obj("schedule").Str("kind") == "weekly" }

// summarize is today, yesterday, the streak, completion rates and how many
// skips are left.
func summarize(habit *Obj, events []*Obj, today, zone string) summary {
	idx := indexEvents(events)
	if isWeekly(habit) {
		return weekSummary(habit, idx, today, zone)
	}
	return daySummary(habit, idx, today, zone)
}

// skipRoom is how many rest days (or weeks) could be taken at day, leaving
// aside whether it is one already: the least room any limit leaves. Only skips
// that are doing something count.
func skipRoom(habit *Obj, idx *habitIndex, day, today string) int {
	if isWeekly(habit) {
		week := WeekStart(day)
		var skipped []string
		for _, w := range idx.order {
			if w != week && weekState(habit, idx, w, today).state == "skipped" {
				skipped = append(skipped, w)
			}
		}
		worst := 0
		for i := 0; i < skipWeeks.weeks; i++ {
			from := AddDays(week, -7*i)
			to := AddDays(from, 7*(skipWeeks.weeks-1))
			n := 0
			for _, w := range skipped {
				if w >= from && w <= to {
					n++
				}
			}
			worst = max(worst, n)
		}
		return max(0, skipWeeks.max-worst)
	}
	var skipped []string
	for _, d := range idx.order {
		if d != day && dayState(habit, idx, d, today).state == "skipped" {
			skipped = append(skipped, d)
		}
	}
	room := math.MaxInt
	for _, l := range skipLimits {
		worst := 0
		for i := 0; i < l.days; i++ {
			from := AddDays(day, -i)
			to := AddDays(from, l.days-1)
			n := 0
			for _, d := range skipped {
				if d >= from && d <= to {
					n++
				}
			}
			worst = max(worst, n)
		}
		room = min(room, l.max-worst)
	}
	return max(0, room)
}

func skipsLeft(habit *Obj, idx *habitIndex, today, state string) int {
	n := skipRoom(habit, idx, today, today)
	if state == "skipped" {
		n--
	}
	return max(0, n)
}

// calendar is one character per day from `from` to `to`, for drawing one:
// d done, p partial, x missed, s skipped, o open, . nothing expected, _ to come.
// For a habit counted in weeks, `weeks` says how each week went.
func calendar(habit *Obj, events []*Obj, from, to, today string) *Obj {
	idx := indexEvents(events)
	codes := map[string]string{"done": "d", "partial": "p", "missed": "x", "skipped": "s", "open": "o", "off": "."}
	days := ""
	if !isWeekly(habit) {
		for day := from; day <= to; day = AddDays(day, 1) {
			if day > today {
				days += "_"
			} else {
				days += codes[dayState(habit, idx, day, today).state]
			}
		}
		return NewObj("days", days)
	}
	weeks := []any{}
	stateOf := map[string]string{}
	for week := WeekStart(from); week <= to; week = AddDays(week, 7) {
		if week > today {
			break
		}
		w := weekState(habit, idx, week, today)
		weeks = append(weeks, NewObj("start", week, "state", w.state, "count", float64(w.count), "target", float64(w.target)))
		stateOf[week] = w.state
	}
	for day := from; day <= to; day = AddDays(day, 1) {
		switch {
		case day > today:
			days += "_"
		case idx.done[day].size() > 0:
			days += "d"
		case stateOf[WeekStart(day)] == "skipped":
			days += "s"
		default:
			days += "."
		}
	}
	return NewObj("days", days, "weeks", weeks)
}
