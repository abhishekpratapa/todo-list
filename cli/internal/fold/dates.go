package fold

import (
	"fmt"
	"time"

	"todos/internal/query"
)

// Local dates, as src/store.js works them out with JavaScript's Date in the
// event's time zone.

// YMD is t's date in loc, YYYY-MM-DD.
func YMD(t time.Time, loc *time.Location) string { return t.In(loc).Format("2006-01-02") }

// Today is the date in loc at ms.
func Today(ms int64, loc *time.Location) string { return YMD(time.UnixMilli(ms), loc) }

// LocalStamp is "2026-10-05 09:58", an ISO time in loc.
func LocalStamp(iso string, loc *time.Location) string {
	t, err := time.Parse(time.RFC3339Nano, iso)
	if err != nil {
		return iso
	}
	return t.In(loc).Format("2006-01-02 15:04")
}

func parseYMD(s string) (time.Time, bool) {
	t, err := time.Parse("2006-01-02", s)
	return t, err == nil
}

// addMonths is the same day of the month n months later, clamped to the
// month's length (Jan 31 -> Feb 28).
func addMonths(d time.Time, n, day int) time.Time {
	first := time.Date(d.Year(), d.Month()+time.Month(n), 1, 0, 0, 0, 0, time.UTC)
	last := time.Date(first.Year(), first.Month()+1, 0, 0, 0, 0, 0, time.UTC).Day()
	return time.Date(first.Year(), first.Month(), min(day, last), 0, 0, 0, 0, time.UTC)
}

// Repeats are the ways a task can repeat.
var Repeats = []string{"daily", "weekdays", "weekly", "biweekly", "monthly", "yearly"}

// RepeatLabels say each in a sentence.
var RepeatLabels = map[string]string{"daily": "daily", "weekdays": "every weekday", "weekly": "weekly", "biweekly": "every 2 weeks", "monthly": "monthly", "yearly": "yearly"}

// NextDue is the next due date of a repeating task: one interval after `from`
// (its due date, or today if it had none), stepping on until it is after today,
// so a long-overdue task doesn't come back already overdue.
func NextDue(from, repeat, today string) (string, error) {
	start := from
	if start == "" {
		start = today
	}
	d, ok := parseYMD(start)
	if !ok {
		return "", &TodoError{fmt.Sprintf("Invalid date %q", start)}
	}
	anchor := d.Day()
	for {
		switch repeat {
		case "daily":
			d = d.AddDate(0, 0, 1)
		case "weekdays":
			for {
				d = d.AddDate(0, 0, 1)
				if d.Weekday() != time.Sunday && d.Weekday() != time.Saturday {
					break
				}
			}
		case "weekly":
			d = d.AddDate(0, 0, 7)
		case "biweekly":
			d = d.AddDate(0, 0, 14)
		case "monthly":
			d = addMonths(d, 1, anchor)
		case "yearly":
			d = addMonths(d, 12, anchor)
		default:
			return "", &TodoError{fmt.Sprintf("Invalid repeat %q", repeat)}
		}
		if s := d.Format("2006-01-02"); s > today {
			return s, nil
		}
	}
}

// daysBetween is how many days from a to b, both YYYY-MM-DD.
func daysBetween(a, b string) int {
	x, _ := parseYMD(a)
	y, _ := parseYMD(b)
	return int(y.Sub(x).Hours() / 24)
}

// addDays is query.AddDays: the day n days after day.
func addDays(day string, n int) string { return query.AddDays(day, n) }
