package fold

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// One-line task entry, ported from src/quickadd.js:
// "Renew passport fri !high #personal @errand every month at 9am".
//
//	dates    today, tomorrow, fri, next friday, next week, in 3 days, +2w, oct 20, 2026-10-20
//	times    3pm, 9:30am, 15:00, noon  -> a reminder at that time (and due that day)
//	repeats  every day / weekday / week / 2 weeks / month / year / friday
//	!high !med !low (or !1 !2 !3)      -> priority
//	#name                              -> project
//	@name                              -> tag   (@claude / @me set the assignee)
//
// Dates, times and repeats are picked up anywhere in the line. The ! # @
// markers only count at the start or end of the line, next to other markers or
// dates, so "Reply to @sam about PR #42" keeps its title intact. A leading
// backslash (\friday) keeps any word literal.

var priorityWords = map[string]string{"high": "high", "hi": "high", "h": "high", "1": "high", "medium": "medium", "med": "medium", "m": "medium", "2": "medium", "low": "low", "lo": "low", "l": "low", "3": "low"}

const (
	weekdayPat = `(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*`
	monthPat   = `(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?`
)

var (
	datePhrases = []*regexp.Regexp{
		regexp.MustCompile(`^(?:today|tomorrow|tmrw|tmr|next week|(?:next )?` + weekdayPat + `)$`),
		regexp.MustCompile(`^(?:in \d+ (?:days?|weeks?)|\+\d+[dw])$`),
		regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`),
		regexp.MustCompile(`^` + monthPat + ` \d{1,2}(?:st|nd|rd|th)?(?: \d{4})?$`),
		regexp.MustCompile(`^\d{1,2}(?:st|nd|rd|th)? ` + monthPat + `(?: \d{4})?$`),
	}
	repeatPhrases = []struct {
		re     *regexp.Regexp
		repeat string
	}{
		{regexp.MustCompile(`^every day$`), "daily"},
		{regexp.MustCompile(`^every weekday$`), "weekdays"},
		{regexp.MustCompile(`^every week$`), "weekly"},
		{regexp.MustCompile(`^every (?:2|two) weeks$|^every other week$`), "biweekly"},
		{regexp.MustCompile(`^every month$`), "monthly"},
		{regexp.MustCompile(`^every year$`), "yearly"},
	}
	everyWeekday = regexp.MustCompile(`^every (` + weekdayPat + `)$`)
	timeRE       = regexp.MustCompile(`^(?:(\d{1,2})(?::(\d{2}))?(am|pm)|(\d{1,2}):(\d{2})|(noon))$`)
	trailComma   = regexp.MustCompile(`,( |$)`)
	nameRE       = regexp.MustCompile(`^[\w-]+$`)
	digitsRE     = regexp.MustCompile(`^\d+$`)
	spaceRE      = regexp.MustCompile(`\s+`)
)

// Words that introduce a date or time and go with it.
var leadIn = map[string]map[string]bool{"date": {"on": true, "by": true, "due": true}, "time": {"at": true, "@": true}, "repeat": {}}

type item struct {
	typ               string // word, date, repeat, time, marker
	n                 int
	text              string
	hasText           bool
	due, repeat       string
	hour, minute      int
	priority, project string
	assignee, tag     string
}

func tryDue(phrase string, c Clock) string {
	v, err := ParseDue(phrase, "due date", c)
	if err != nil {
		return ""
	}
	s, _ := v.(string)
	return s
}

func classify(tokens []string, i int, c Clock) item {
	word := tokens[i]
	if strings.HasPrefix(word, `\`) && len(word) > 1 {
		return item{typ: "word", n: 1, text: word[1:], hasText: true}
	}
	for n := min(3, len(tokens)-i); n >= 1; n-- {
		phrase := trailComma.ReplaceAllString(strings.ToLower(strings.Join(tokens[i:i+n], " ")), "$1")
		for _, r := range repeatPhrases {
			if r.re.MatchString(phrase) {
				return item{typ: "repeat", n: n, repeat: r.repeat}
			}
		}
		if m := everyWeekday.FindStringSubmatch(phrase); m != nil {
			if due := tryDue(m[1], c); due != "" {
				return item{typ: "repeat", n: n, repeat: "weekly", due: due}
			}
		}
		for _, re := range datePhrases {
			if re.MatchString(phrase) {
				if due := tryDue(phrase, c); due != "" {
					return item{typ: "date", n: n, due: due}
				}
				break
			}
		}
	}

	if t := timeRE.FindStringSubmatch(strings.ToLower(word)); t != nil {
		hour := 0
		switch {
		case t[6] != "":
			hour = 12
		case t[1] != "":
			hour, _ = strconv.Atoi(t[1])
		default:
			hour, _ = strconv.Atoi(t[4])
		}
		minute := 0
		if t[2] != "" {
			minute, _ = strconv.Atoi(t[2])
		} else if t[5] != "" {
			minute, _ = strconv.Atoi(t[5])
		}
		if t[3] == "pm" && hour < 12 {
			hour += 12
		}
		if t[3] == "am" && hour == 12 {
			hour = 0
		}
		if t[4] != "" && hour >= 1 && hour <= 7 {
			hour += 12 // a bare "3:30" means the afternoon
		}
		valid := hour <= 23
		if t[3] != "" {
			h, _ := strconv.Atoi(t[1])
			valid = h >= 1 && h <= 12
		}
		if valid && minute <= 59 {
			return item{typ: "time", n: 1, hour: hour, minute: minute}
		}
	}

	if len(word) > 0 {
		name := word[1:]
		switch word[0] {
		case '!':
			if p := priorityWords[strings.ToLower(name)]; p != "" {
				return item{typ: "marker", n: 1, priority: p}
			}
		case '#':
			if nameRE.MatchString(name) && !digitsRE.MatchString(name) {
				return item{typ: "marker", n: 1, project: name}
			}
		case '@':
			if nameRE.MatchString(name) {
				who := strings.ToLower(name)
				if who == "claude" || who == "me" {
					return item{typ: "marker", n: 1, assignee: who}
				}
				return item{typ: "marker", n: 1, tag: who}
			}
		}
	}
	return item{typ: "word", n: 1, text: word, hasText: true}
}

// Parsed is a line read as a task: its title, and the fields it gave, with
// the keys a new task takes.
type Parsed struct {
	Title  string
	Fields *Obj
}

// ParseQuickAdd reads one line. The title may be empty if the line was all markers.
func ParseQuickAdd(text string, c Clock) Parsed {
	tokens := strings.Fields(strings.TrimSpace(text))
	var items []item
	for i := 0; i < len(tokens); {
		it := classify(tokens, i, c)
		if !it.hasText {
			it.text = strings.Join(tokens[i:i+it.n], " ")
		}
		if len(items) > 0 {
			prev := items[len(items)-1]
			if prev.typ == "word" && leadIn[it.typ][strings.ToLower(prev.text)] {
				items = items[:len(items)-1]
			}
		}
		items = append(items, it)
		i += it.n
	}

	// Markers count only in an unbroken run of non-title items at either end of the line.
	start := 0
	for start < len(items) && items[start].typ != "word" {
		start++
	}
	end := len(items)
	for end > start && items[end-1].typ != "word" {
		end--
	}
	for i := range items {
		if items[i].typ == "marker" && i >= start && i < end {
			items[i] = item{typ: "word", text: items[i].text}
		}
	}

	fields := NewObj()
	var tags []any
	seenTag := map[string]bool{}
	var tm *item
	explicitDate := false
	for i := range items {
		it := &items[i]
		switch it.typ {
		case "date":
			fields.Set("due", it.due)
			explicitDate = true
		case "repeat":
			fields.Set("repeat", it.repeat)
			if it.due != "" && !explicitDate {
				fields.Set("due", it.due)
			}
		case "time":
			tm = it
		case "marker":
			if it.priority != "" {
				fields.Set("priority", it.priority)
			}
			if it.project != "" {
				fields.Set("project", it.project)
			}
			if it.assignee != "" {
				fields.Set("assignee", it.assignee)
			}
			if it.tag != "" && !seenTag[it.tag] {
				seenTag[it.tag] = true
				tags = append(tags, it.tag)
			}
		}
	}
	if len(tags) > 0 {
		fields.Set("tags", tags)
	}

	// A time means "remind me then". With no date it is today, or tomorrow if that time has passed.
	if tm != nil {
		day := fields.Str("due")
		if day == "" {
			day = c.today()
		}
		d, _ := time.Parse("2006-01-02", day)
		at := time.Date(d.Year(), d.Month(), d.Day(), tm.hour, tm.minute, 0, 0, c.Loc)
		if !fields.Has("due") && at.UnixMilli() <= c.Now.UnixMilli() {
			at = at.AddDate(0, 0, 1)
		}
		if !fields.Has("due") {
			fields.Set("due", at.Format("2006-01-02"))
		}
		if at.UnixMilli() > c.Now.UnixMilli() {
			fields.Set("remindAt", ISO(at.UnixMilli()))
		}
	}

	var words []string
	for _, it := range items {
		if it.typ == "word" {
			words = append(words, it.text)
		}
	}
	return Parsed{Title: strings.Join(words, " "), Fields: fields}
}

// ParseWish says whether a line is a wish rather than a task ("~ …" or "wish: …").
func ParseWish(text string) (string, bool) {
	line := strings.TrimSpace(text)
	m := wishRE.FindString(line)
	if m == "" {
		return "", false
	}
	return strings.TrimSpace(line[len(m):]), true
}

var wishRE = regexp.MustCompile(`(?i)^(?:~|wish:)\s*`)

var _ = spaceRE
