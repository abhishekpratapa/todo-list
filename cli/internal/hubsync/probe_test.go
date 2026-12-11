package hubsync

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"todos/internal/fold"
	"todos/internal/store"
)

// G-021: while the hub is down, todosd logs once with why, keeps the last
// error in its status, asks /health on a short interval instead of waiting out
// the backoff, and syncs as soon as /health answers.
func TestUnreachableHubIsLoggedOnceAndProbed(t *testing.T) {
	var up atomic.Bool
	var probes, hellos atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !up.Load() {
			if h, ok := w.(http.Hijacker); ok {
				if c, _, err := h.Hijack(); err == nil {
					c.Close()
				}
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch r.URL.Path {
		case "/api/v1/health":
			probes.Add(1)
			fmt.Fprint(w, `{"status":"ok"}`)
		case "/api/v1/sync/hello":
			hellos.Add(1)
			json.NewEncoder(w).Encode(map[string]any{"hub": "mac-1", "name": "Mac", "layout": fold.Layout, "now": fold.ISO(time.Now().UnixMilli()), "logs": map[string]any{}}) //nolint:errcheck
		case "/api/v1/sync/push":
			from, _ := body["from"].(float64)
			events, _ := body["events"].([]any)
			json.NewEncoder(w).Encode(map[string]any{"n": int(from) - 1 + len(events)}) //nolint:errcheck
		case "/api/v1/sync/pull":
			fmt.Fprint(w, `{"events":[],"more":false}`)
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, `{"error":{"code":"not_found"}}`)
		}
	}))
	defer hub.Close()

	s, err := store.Open(t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(s.SyncDir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(Hub{Address: hub.URL})
	if err := os.WriteFile(filepath.Join(s.SyncDir, "hub.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.SyncDir, "token"), []byte("tdv1_test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	was := ProbeEvery
	ProbeEvery = 40 * time.Millisecond
	defer func() { ProbeEvery = was }()

	c := New(s, "this laptop")
	c.AllowLoopback = true
	var mu sync.Mutex
	var logged []string
	c.Logf = func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		logged = append(logged, fmt.Sprintf(format, args...))
	}
	lines := func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), logged...)
	}
	waitFor := func(what string, ok func() bool) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
			if ok() {
				return
			}
		}
		t.Fatalf("timed out waiting for %s; logged %q", what, lines())
	}

	c.Start()
	defer c.Stop()
	waitFor("offline", c.Offline)
	time.Sleep(300 * time.Millisecond) // several probes' worth, all failing
	got := lines()
	if len(got) != 1 || !strings.Contains(got[0], "can't reach the Mac at "+hub.URL) || !strings.Contains(got[0], "EOF") {
		t.Fatalf("logged %q", got)
	}
	st := c.Status()
	if st.LastError == nil || !strings.Contains(*st.LastError, "can't be reached: ") || st.LastErrorAt == nil {
		t.Fatalf("last error %v at %v", st.LastError, st.LastErrorAt)
	}
	c.mu.Lock()
	failures := c.hub.Failures
	c.mu.Unlock()
	if failures != 1 {
		t.Fatalf("probes counted as failures: %d", failures)
	}

	// The Mac is back: /health answers, and it syncs well before the 30 s backoff ends.
	up.Store(true)
	waitFor("synced", func() bool { return c.Status().State == "ok" })
	if probes.Load() == 0 || hellos.Load() != 1 {
		t.Fatalf("probes %d, hellos %d", probes.Load(), hellos.Load())
	}
	waitFor("the line saying so", func() bool { return len(lines()) == 2 })
	if got := lines(); !strings.Contains(got[1], "again") || !strings.Contains(got[1], "EOF") {
		t.Fatalf("logged %q", got)
	}
	// The last error stays in the status, for `todos sync status`.
	if st := c.Status(); st.LastError == nil {
		t.Fatal("last error forgotten")
	}
}
