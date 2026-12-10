package hubsync

import (
	"fmt"
	"math"
	"strings"
	"time"
)

// The sync status line, in the same words on every device (docs/SYNC.md,
// section 15): the port of src/sync-status.js, checked against
// test/fixtures/sync-status-lines.json.

// Ago is how long ago, as short as it can be said: "just now", "3m ago".
func Ago(when string, now time.Time) string {
	t, err := time.Parse(time.RFC3339Nano, when)
	if err != nil {
		return "just now"
	}
	ms := now.Sub(t).Milliseconds()
	if ms < 60_000 {
		return "just now"
	}
	m := ms / 60_000
	if m < 60 {
		return fmt.Sprintf("%dm ago", m)
	}
	hours := m / 60
	if hours < 48 {
		return fmt.Sprintf("%dh ago", hours)
	}
	return fmt.Sprintf("%dd ago", hours/24)
}

func plural(n int, one string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, one)
	}
	return fmt.Sprintf("%d %ss", n, one)
}

// round is JavaScript's Math.round (halves go up).
func round(x float64) int64 { return int64(math.Floor(x + 0.5)) }

// Skew is how far off a clock is, in words: "5m", "2 days".
func Skew(ms int64) string {
	a := ms
	if a < 0 {
		a = -a
	}
	switch {
	case a >= 2*86_400_000:
		return fmt.Sprintf("%d days", round(float64(a)/86_400_000))
	case a >= 3_600_000:
		return plural(int(round(float64(a)/3_600_000)), "hour")
	}
	return fmt.Sprintf("%dm", max(1, round(float64(a)/60_000)))
}

func extras(s Status, here string) []string {
	var out []string
	if s.Conflicts > 0 {
		out = append(out, plural(s.Conflicts, "task")+" with a conflict copy")
	}
	if s.DeletedWhileEdited > 0 {
		out = append(out, plural(s.DeletedWhileEdited, "task")+" deleted while edited here")
	}
	off := s.Clock.SkewMs
	a := off
	if a < 0 {
		a = -a
	}
	if off != 0 && a > 2*60_000 && a <= 86_400_000 {
		way := "slow"
		if off > 0 {
			way = "fast"
		}
		out = append(out, fmt.Sprintf("%s's clock is %s %s", here, Skew(off), way))
	}
	return out
}

// Line is the status line for a device's status at now. here is what the
// device is called in a sentence ("this laptop").
func Line(s Status, now time.Time, here string) string {
	send := "nothing to send"
	if s.ToSend > 0 {
		send = fmt.Sprintf("%d to send", s.ToSend)
	}
	var line string
	switch s.State {
	case "off":
		return "⇅ sync off"
	case "syncing":
		line = "⇅ syncing…"
	case "offline":
		line = "⇅ Mac unreachable · " + send
	case "stopped":
		msg, action := "sync failed", ""
		if s.Problem != nil {
			if s.Problem.Message != "" {
				msg = s.Problem.Message
			}
			action = s.Problem.Action
		}
		if action != "" {
			return "⇅ stopped: " + msg + ": " + action
		}
		return "⇅ stopped: " + msg
	default:
		if s.LastSync != nil {
			line = "⇅ synced " + Ago(*s.LastSync, now)
		} else {
			line = "⇅ not synced yet"
		}
	}
	return strings.Join(append([]string{line}, extras(s, here)...), " · ")
}
