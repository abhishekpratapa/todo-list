package hubsync

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The status line in the same words as src/sync-status.js, for every device
// case in test/fixtures/sync-status-lines.json. The hub's own lines are the
// Mac's, and not said here.
func TestStatusLines(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "test", "fixtures", "sync-status-lines.json"))
	if err != nil {
		t.Skipf("the shared cases aren't next to this module: %v", err)
	}
	var fixture struct {
		Now   string `json:"now"`
		Cases []struct {
			Here   string          `json:"here"`
			Status json.RawMessage `json:"status"`
			Line   string          `json:"line"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	now, _ := time.Parse(time.RFC3339, fixture.Now)
	n := 0
	for _, c := range fixture.Cases {
		var s Status
		if err := json.Unmarshal(c.Status, &s); err != nil {
			t.Fatal(err)
		}
		if s.Role != "device" {
			continue
		}
		n++
		if got := Line(s, now, c.Here); got != c.Line {
			t.Errorf("%s\n got  %q\n want %q", c.Status, got, c.Line)
		}
	}
	if n == 0 {
		t.Fatal("no device cases")
	}
}

func TestBackoff(t *testing.T) {
	want := []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 16 * time.Minute, 30 * time.Minute, 30 * time.Minute}
	for i, w := range want {
		if got := Backoff(i + 1); got != w {
			t.Errorf("after %d failures: %v, want %v", i+1, got, w)
		}
	}
}

func TestAddresses(t *testing.T) {
	c := &Client{}
	for address, ok := range map[string]bool{
		"https://my-mac.tailnet.ts.net": true,
		"http://100.64.0.7:7420":        true,  // the tailnet, where WireGuard already encrypts
		"http://my-mac.tailnet.ts.net":  false, // a name could lead anywhere
		"http://192.168.1.4":            false,
		"http://127.0.0.1:7491":         false, // only in tests
		"ftp://my-mac":                  false,
	} {
		if _, err := c.CheckAddress(address); (err == nil) != ok {
			t.Errorf("%s: %v", address, err)
		}
	}
	c.AllowLoopback = true
	if _, err := c.CheckAddress("http://127.0.0.1:7491"); err != nil {
		t.Error(err)
	}
}
