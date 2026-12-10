package fold

import (
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"todos/internal/query"
)

// Reading what a change asks for, as src/store.js reads it, before the change
// is made: dates in their many forms, reminder times, and the fields of a
// task, cleaned. This runs only where the change is asked for (live); the
// event records what was decided, so the fold never reads these again.

// Clock is the moment a change is judged as of, and where.
type Clock struct {
	Now time.Time
	Loc *time.Location
}

func (c Clock) local() time.Time { return c.Now.In(c.Loc) }

func (c Clock) today() string { return c.local().Format("2006-01-02") }

func (c Clock) addDays(n int) string { return c.local().AddDate(0, 0, n).Format("2006-01-02") }

var weekdays = []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"}
var months = []string{"january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"}

var (
	monthDayRE = regexp.MustCompile(`^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$`)
	dayMonthRE = regexp.MustCompile(`^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?(?:,?\s+(\d{4}))?$`)
	relDaysRE  = regexp.MustCompile(`^(?:\+|in\s+)(\d+)\s*(d|days?|w|wks?|weeks?)?$`)
	wordRE     = regexp.MustCompile(`^(?:next\s+)?([a-z]+)$`)
	isoDayRE   = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
)

// validDate is y-m-d when it is a real date.
func validDate(y, m, d int) (time.Time, bool) {
	t := time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.UTC)
	return t, t.Year() == y && int(t.Month()) == m && t.Day() == d
}

// parseMonthDay reads "oct 20", "october 20th", "20 oct", optionally with a
// year. Without one it is the next such date.
func parseMonthDay(v string, c Clock) string {
	var name, day, year string
	if m := monthDayRE.FindStringSubmatch(v); m != nil {
		name, day, year = m[1], m[2], m[3]
	} else if m := dayMonthRE.FindStringSubmatch(v); m != nil {
		day, name, year = m[1], m[2], m[3]
	} else {
		return ""
	}
	month := -1
	for i, mo := range months {
		if strings.HasPrefix(mo, name) {
			month = i
			break
		}
	}
	if month < 0 {
		return ""
	}
	dn, _ := strconv.Atoi(day)
	y := c.local().Year()
	if year != "" {
		y, _ = strconv.Atoi(year)
	}
	d, ok := validDate(y, month+1, dn)
	if ok && year == "" && d.Format("2006-01-02") < c.today() {
		d, ok = validDate(y+1, month+1, dn)
	}
	if !ok {
		return ""
	}
	return d.Format("2006-01-02")
}

// ParseDue reads a date: YYYY-MM-DD, today, tomorrow, yesterday, +3d, +2w,
// "in 3 days", "next week", a weekday ("fri", "next friday"), or a month and
// day ("oct 20"). "" for none. `what` names the date in the error.
func ParseDue(value any, what string, c Clock) (any, error) {
	if value == nil {
		return nil, nil
	}
	v := jsLower(strings.TrimSpace(jsString(value)))
	switch v {
	case "", "none", "null":
		return nil, nil
	case "today":
		return c.addDays(0), nil
	case "tomorrow", "tmrw", "tmr":
		return c.addDays(1), nil
	case "yesterday":
		return c.addDays(-1), nil
	case "next week":
		return c.addDays(7), nil
	}
	if m := relDaysRE.FindStringSubmatch(v); m != nil {
		n, _ := strconv.Atoi(m[1])
		if strings.HasPrefix(m[2], "w") {
			n *= 7
		}
		return c.addDays(n), nil
	}
	if m := wordRE.FindStringSubmatch(v); m != nil && len(m[1]) >= 3 {
		for i, w := range weekdays {
			if strings.HasPrefix(w, m[1]) {
				diff := (i - int(c.local().Weekday()) + 7) % 7
				if diff == 0 {
					diff = 7
				}
				return c.addDays(diff), nil
			}
		}
	}
	if isoDayRE.MatchString(v) {
		y, _ := strconv.Atoi(v[:4])
		mo, _ := strconv.Atoi(v[5:7])
		d, _ := strconv.Atoi(v[8:])
		if _, ok := validDate(y, mo, d); ok {
			return v, nil
		}
	}
	if d := parseMonthDay(v, c); d != "" {
		return d, nil
	}
	return nil, &TodoError{fmt.Sprintf(`Unrecognized %s "%s". Use YYYY-MM-DD, today, tomorrow, +3d, a weekday name, or a date like "oct 20".`, what, jsString(value))}
}

var (
	relTimeRE = regexp.MustCompile(`^(?:\+|in\s+)(\d+)\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?)$`)
	isoTimeRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}t[\d:.]+(z|[+-]\d{2}:?\d{2})$`)
	dayTimeRE = regexp.MustCompile(`^(.*?)(?:^|\s+at\s+|\s+|t)(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*(am|pm)?$`)
)

// ParseRemind reads a reminder time: "YYYY-MM-DD HH:MM", a day and a time
// ("tomorrow 9am", "fri 14:30"), a bare time (today), a bare day (9:00 that
// day), "+30m", "+2h", "in 2 days", or an ISO time with a zone. nil clears it.
func ParseRemind(value any, c Clock) (any, error) {
	if value == nil {
		return nil, nil
	}
	raw := strings.TrimSpace(jsString(value))
	v := jsLower(raw)
	if v == "" || v == "none" || v == "null" {
		return nil, nil
	}
	bad := &TodoError{fmt.Sprintf(`Unrecognized reminder time "%s". Use "YYYY-MM-DD HH:MM", "tomorrow 9am", "fri 14:30", or "+2h".`, jsString(value))}

	if m := relTimeRE.FindStringSubmatch(v); m != nil {
		n, _ := strconv.Atoi(m[1])
		unit := map[byte]int64{'m': 60e3, 'h': 3600e3, 'd': 864e5}[m[2][0]]
		return ISO(c.Now.UnixMilli() + int64(n)*unit), nil
	}
	if isoTimeRE.MatchString(v) {
		t, err := parseISO(raw)
		if err != nil {
			return nil, bad
		}
		return ISO(t.UnixMilli()), nil
	}

	var day string
	hour, minute := 9, 0
	if m := dayTimeRE.FindStringSubmatch(v); m != nil && (m[3] != "" || m[4] != "") { // a colon or am/pm makes it a time
		if strings.TrimSpace(m[1]) != "" {
			d, err := ParseDue(strings.TrimSpace(m[1]), "due date", c)
			if err != nil {
				return nil, bad
			}
			day, _ = d.(string)
		} else {
			day = c.today()
		}
		hour, _ = strconv.Atoi(m[2])
		minute, _ = strconv.Atoi(m[3])
		if m[4] == "pm" && hour < 12 {
			hour += 12
		}
		if m[4] == "am" && hour == 12 {
			hour = 0
		}
	} else {
		d, err := ParseDue(v, "due date", c)
		if err != nil {
			return nil, bad
		}
		day, _ = d.(string)
	}
	if day == "" || hour > 23 || minute > 59 {
		return nil, bad
	}
	d, _ := time.Parse("2006-01-02", day)
	at := time.Date(d.Year(), d.Month(), d.Day(), hour, minute, 0, 0, c.Loc)
	return ISO(at.UnixMilli()), nil
}

func parseISO(s string) (time.Time, error) {
	s = strings.ToUpper(s[:10]) + "T" + strings.ToUpper(s[11:])
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t, nil
	}
	// +0530, without the colon.
	if n := len(s); n > 5 && (s[n-5] == '+' || s[n-5] == '-') {
		return time.Parse(time.RFC3339Nano, s[:n-2]+":"+s[n-2:])
	}
	return time.Time{}, fmt.Errorf("not a time")
}

// ---------- cleaning a task's fields ----------

// Statuses, priorities and assignees a task can have.
var (
	Statuses   = []string{"todo", "in_progress", "blocked", "done"}
	Priorities = []string{"high", "medium", "low"}
	Assignees  = []string{"me", "claude"}
)

var aliases = map[string]string{
	"med": "medium", "normal": "medium", "doing": "in_progress", "complete": "done", "completed": "done", "open": "todo", "you": "me", "user": "me",
	"every_day": "daily", "every_weekday": "weekdays", "every_week": "weekly", "every_2_weeks": "biweekly", "fortnightly": "biweekly",
	"every_month": "monthly", "every_year": "yearly", "annually": "yearly",
}

var separators = regexp.MustCompile(`[\s-]+`)

// OneOf reads one of allowed, with the app's aliases ("med", "doing").
func OneOf(field string, value any, allowed []string) (string, error) {
	v := separators.ReplaceAllString(jsLower(strings.TrimSpace(jsString(value))), "_")
	if containsStr(allowed, v) {
		return v, nil
	}
	if a, ok := aliases[v]; ok && containsStr(allowed, a) {
		return a, nil
	}
	return "", &TodoError{fmt.Sprintf(`Invalid %s "%s". Expected one of: %s`, field, jsString(value), strings.Join(allowed, ", "))}
}

func cleanText(v any) string {
	if v == nil {
		return ""
	}
	return strings.TrimSpace(jsString(v))
}

// cut shortens s to n UTF-16 units, as JavaScript's slice does.
func cut(s string, n int) string {
	u := utf16.Encode([]rune(s))
	if len(u) <= n {
		return s
	}
	return string(utf16.Decode(u[:n]))
}

func cleanTags(v any) []any {
	var list []string
	if a, ok := v.([]any); ok {
		for _, x := range a {
			list = append(list, jsString(x))
		}
	} else {
		s := ""
		if v != nil {
			s = jsString(v)
		}
		list = strings.Split(s, ",")
	}
	out := []any{}
	seen := map[string]bool{}
	for _, t := range list {
		t = strings.TrimSpace(t)
		if strings.HasPrefix(t, "#") || strings.HasPrefix(t, "@") {
			t = t[1:]
		}
		t = jsLower(t)
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

func cleanRepeat(v any) (any, error) {
	s := jsLower(cleanText(v))
	if s == "" || s == "none" || s == "never" || s == "null" {
		return nil, nil
	}
	return OneOf("repeat", s, Repeats)
}

// CleanSubtaskTitles reads a list of subtask titles.
func CleanSubtaskTitles(v any) ([]any, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, &TodoError{"Subtasks must be a list of titles"}
	}
	out := []any{}
	for _, x := range list {
		if o, ok := x.(*Obj); ok {
			x = o.Get("title")
		}
		if t := cut(cleanText(x), 300); t != "" {
			out = append(out, t)
		}
	}
	return out, nil
}

var idArgRE = regexp.MustCompile(`^(~|-)?(\d+)$`)

// CleanIDs reads task numbers: a list (12, "12", "#12") or text with commas.
// On a device, a task it made offline is named "~4" (or -4).
func CleanIDs(v any, field string) ([]any, error) {
	if v == nil {
		return []any{}, nil
	}
	var list []any
	if a, ok := v.([]any); ok {
		list = a
	} else {
		for _, s := range strings.Split(jsString(v), ",") {
			if strings.TrimSpace(s) != "" {
				list = append(list, s)
			}
		}
	}
	out := []any{}
	seen := map[int]bool{}
	for _, x := range list {
		s := strings.TrimPrefix(strings.TrimSpace(jsString(x)), "#")
		m := idArgRE.FindStringSubmatch(s)
		if m == nil {
			return nil, &TodoError{fmt.Sprintf(`Invalid %s "%s". Expected todo ids, like 12 or #12.`, field, jsString(x))}
		}
		n, _ := strconv.Atoi(m[2])
		if m[1] != "" {
			n = -n
		}
		if !seen[n] {
			seen[n] = true
			out = append(out, float64(n))
		}
	}
	return out, nil
}

func cleanEstimate(v any) (any, error) {
	switch x := v.(type) {
	case nil:
		return nil, nil
	case float64:
		if math.IsInf(x, 0) || math.IsNaN(x) || x < 0 {
			return nil, &TodoError{fmt.Sprintf("Invalid estimate %s. Expected a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours).", formatNumber(x))}
		}
		whole := int(math.Floor(x + 0.5))
		if whole < 1 {
			return nil, &TodoError{fmt.Sprintf(`The estimate "%s" is less than a minute. Use a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours), or null to clear it.`, formatNumber(x))}
		}
		if whole > 1_000_000 {
			return nil, &TodoError{fmt.Sprintf(`The estimate "%s" is too long.`, formatNumber(x))}
		}
		return float64(whole), nil
	}
	n, err := query.ParseEstimate(jsString(v))
	if err != nil {
		return nil, &TodoError{err.Error()}
	}
	if n == 0 {
		return nil, nil
	}
	return float64(n), nil
}

var schemeRE = regexp.MustCompile(`(?i)^(https?|mailto|file):`)

// isLink: a URL (http, https, mailto or file) or a path to a file, from / or ~.
func isLink(s string) bool {
	if strings.HasPrefix(s, "/") || strings.HasPrefix(s, "~") {
		return !strings.ContainsAny(s, "\r\n")
	}
	if !schemeRE.MatchString(s) || strings.IndexFunc(s, func(r rune) bool { return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\f' || r == '\v' }) >= 0 {
		return false
	}
	u, err := url.Parse(s)
	return err == nil && u.Scheme != ""
}

func cleanLinks(v any) ([]any, error) {
	if v == nil {
		return []any{}, nil
	}
	list, ok := v.([]any)
	if !ok {
		list = []any{v}
	}
	out := []any{}
	seen := map[string]bool{}
	for _, x := range list {
		s := cleanText(x)
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	for _, x := range out {
		s := x.(string)
		if len(utf16.Encode([]rune(s))) > 2000 || !isLink(s) {
			return nil, &TodoError{fmt.Sprintf(`"%s" isn't a link. Use a URL that starts with https://, http://, mailto: or file://, or a path to a file that starts with / or ~.`, cut(s, 100))}
		}
	}
	if len(out) > 50 {
		return nil, &TodoError{"A todo can have at most 50 links."}
	}
	return out, nil
}

// cleanKey reads a task's key: a name another program gives the task so that it
// can find it again ("mail-1799…" for a mail follow-up). One line, at most 200
// characters (UTF-16 units, as JavaScript counts), any text; empty clears it. No
// two tasks that aren't deleted share one (see checkKey). Not the idempotency key
// of a request, which is kept on activity.
func cleanKey(v any) (any, error) {
	s := cleanText(v)
	if s == "" {
		return nil, nil
	}
	if len(utf16.Encode([]rune(s))) > 200 {
		return nil, &TodoError{"A key can be at most 200 characters."}
	}
	if strings.IndexFunc(s, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0 {
		return nil, &TodoError{"A key must be one line of text, with no control characters."}
	}
	return s, nil
}

func either(in *Obj, a, b string) any {
	if in.Has(a) {
		return in.Get(a)
	}
	return in.Get(b)
}

// CleanFields reads the fields of a task a change asks for, as cleanFields in
// src/store.js does, in its order. Unknown keys are left out.
func CleanFields(in *Obj, c Clock) (*Obj, error) {
	out := NewObj()
	if in.Has("title") {
		title := cleanText(in.Get("title"))
		if title == "" {
			return nil, &TodoError{"Title cannot be empty"}
		}
		out.Set("title", cut(title, 500))
	}
	if in.Has("notes") {
		out.Set("notes", cleanText(in.Get("notes")))
	}
	for _, f := range []struct {
		key     string
		allowed []string
	}{{"status", Statuses}, {"priority", Priorities}, {"assignee", Assignees}} {
		if in.Has(f.key) {
			v, err := OneOf(f.key, in.Get(f.key), f.allowed)
			if err != nil {
				return nil, err
			}
			out.Set(f.key, v)
		}
	}
	if in.Has("due") {
		v, err := ParseDue(in.Get("due"), "due date", c)
		if err != nil {
			return nil, err
		}
		out.Set("due", v)
	}
	if in.Has("project") {
		if p := cleanText(in.Get("project")); p != "" {
			out.Set("project", p)
		} else {
			out.Set("project", nil)
		}
	}
	if in.Has("tags") {
		out.Set("tags", cleanTags(in.Get("tags")))
	}
	if in.Has("repeat") {
		v, err := cleanRepeat(in.Get("repeat"))
		if err != nil {
			return nil, err
		}
		out.Set("repeat", v)
	}
	if in.Has("remindAt") || in.Has("remind_at") {
		r := in.Get("remindAt")
		if r == nil {
			r = in.Get("remind_at")
		}
		v, err := ParseRemind(r, c)
		if err != nil {
			return nil, err
		}
		out.Set("remindAt", v)
	}
	if in.Has("dependsOn") || in.Has("depends_on") {
		v, err := CleanIDs(either(in, "dependsOn", "depends_on"), "depends_on")
		if err != nil {
			return nil, err
		}
		out.Set("dependsOn", v)
	}
	if in.Has("startDate") || in.Has("start_date") {
		v, err := ParseDue(either(in, "startDate", "start_date"), "start date", c)
		if err != nil {
			return nil, err
		}
		out.Set("startDate", v)
	}
	if in.Has("estimate") {
		v, err := cleanEstimate(in.Get("estimate"))
		if err != nil {
			return nil, err
		}
		out.Set("estimateMinutes", v)
	} else if in.Has("estimateMinutes") {
		v := in.Get("estimateMinutes")
		if f, ok := v.(float64); v != nil && (!ok || f != math.Trunc(f)) {
			return nil, &TodoError{"estimateMinutes must be a whole number of minutes, or null."}
		}
		e, err := cleanEstimate(v)
		if err != nil {
			return nil, err
		}
		out.Set("estimateMinutes", e)
	}
	if in.Has("waitingOn") || in.Has("waiting_on") {
		if w := cut(cleanText(either(in, "waitingOn", "waiting_on")), 300); w != "" {
			out.Set("waitingOn", w)
		} else {
			out.Set("waitingOn", nil)
		}
	}
	if in.Has("links") {
		v, err := cleanLinks(in.Get("links"))
		if err != nil {
			return nil, err
		}
		out.Set("links", v)
	}
	if in.Has("key") {
		v, err := cleanKey(in.Get("key"))
		if err != nil {
			return nil, err
		}
		out.Set("key", v)
	}
	return out, nil
}

// CleanSubtaskOps reads the subtask edits of a change, as an event carries them.
func CleanSubtaskOps(patch *Obj) (*Obj, error) {
	out := NewObj()
	if v := patch.Get("add_subtasks"); v != nil {
		titles, err := CleanSubtaskTitles(v)
		if err != nil {
			return nil, err
		}
		out.Set("add_subtasks", titles)
	}
	if r := patch.Obj("rename_subtask"); r != nil {
		title := cut(cleanText(r.Get("title")), 300)
		if title == "" {
			return nil, &TodoError{"Subtask title cannot be empty"}
		}
		out.Set("rename_subtask", NewObj("id", r.Get("id"), "title", title))
	}
	for _, k := range []string{"check_subtasks", "uncheck_subtasks", "remove_subtasks"} {
		if v := patch.Get(k); v != nil {
			out.Set(k, v)
		}
	}
	return out, nil
}
