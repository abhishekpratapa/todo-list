package buildinfo

import "testing"

func TestString(t *testing.T) {
	v, c := version, commit
	defer func() { version, commit = v, c }()
	version, commit = "1.12.0", "5332631"
	if got := String("0.1.0"); got != "1.12.0+5332631" {
		t.Fatalf("stamped: %q", got)
	}
	version, commit = "1.12.0", "v1.12.0-3-g5332631-dirty"
	if got := String("0.1.0"); got != "1.12.0+v1.12.0-3-g5332631-dirty" {
		t.Fatalf("described: %q", got)
	}
	version, commit = "", "abc1234"
	if got := String("0.1.0"); got != "0.1.0+abc1234" {
		t.Fatalf("unstamped version: %q", got)
	}
}
