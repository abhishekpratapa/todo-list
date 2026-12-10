package fold

import "testing"

// JavaScript's casing, as Node gives it (toLowerCase, toUpperCase).
func TestJSCase(t *testing.T) {
	for _, c := range []struct{ in, lower, upper string }{
		{"ΟΔΟΣ", "οδος", "ΟΔΟΣ"},
		{"ΣΑ", "σα", "ΣΑ"},
		{"Α Σ Β", "α σ β", "Α Σ Β"},
		{"ΟΔΟΣ.", "οδος.", "ΟΔΟΣ."},
		{"İstanbul", "i̇stanbul", "İSTANBUL"},
		{"ßtretch", "ßtretch", "SSTRETCH"},
		{"ﬁnish", "ﬁnish", "FINISH"},
		{"ŉ", "ŉ", "ʼN"},
		{"Straße", "straße", "STRASSE"},
		{"plain", "plain", "PLAIN"},
	} {
		if got := jsLower(c.in); got != c.lower {
			t.Errorf("lower %q: %q, want %q", c.in, got, c.lower)
		}
		if got := jsUpper(c.in); got != c.upper {
			t.Errorf("upper %q: %q, want %q", c.in, got, c.upper)
		}
	}
	if capital("\uFB01nish the book") != "FInish the book" {
		t.Error("capital")
	}
}
