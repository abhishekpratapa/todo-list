package cli

import "testing"

// Habits and aspirations this device made before the hub numbered them are
// named ~n, as tasks are, and ~n, -n, #n and n are all read back.
func TestHabitAndAspirationNumbers(t *testing.T) {
	for in, want := range map[string]int{"3": 3, "#3": 3, "~3": -3, "#~3": -3, "-3": -3} {
		m := numberRE.FindStringSubmatch(in)
		if m == nil || numberOf(m) != want {
			t.Errorf("%q read as %v, want %d", in, m, want)
		}
	}
	for _, in := range []string{"", "~", "3a", "~-3", "gym"} {
		if numberRE.MatchString(in) {
			t.Errorf("%q read as a number", in)
		}
	}
	if num(4) != "4" || num(-4) != "~4" {
		t.Errorf("num: %q %q", num(4), num(-4))
	}
}
