package cli

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"todos/internal/hubsync"
	"todos/internal/server"
	"todos/internal/store"
)

// The commands on a laptop with todosd: the real service, in this process,
// answering on the harness's socket. Sync is never set up, so nothing leaves.

func withTodosd(t *testing.T) *harness {
	t.Helper()
	h := newHarness(t, false, false)
	s, err := store.Open(filepath.Join(t.TempDir(), "data"), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	srv := server.New(s, hubsync.New(s, "this laptop"), "0.1.0")
	ln, err := net.Listen("unix", h.socket)
	if err != nil {
		t.Fatal(err)
	}
	hs := &http.Server{Handler: srv.Handler()}
	go hs.Serve(ln) //nolint:errcheck
	t.Cleanup(func() { hs.Close() })
	return h
}

func TestOnALaptopWithTodosd(t *testing.T) {
	h := withTodosd(t)
	expect := func(want int, args ...string) string {
		t.Helper()
		if code := h.run(args...); code != want {
			t.Fatalf("todos %s: exit %d, want %d\nout: %s\nerr: %s", strings.Join(args, " "), code, want, h.out.String(), h.err.String())
		}
		return h.out.String()
	}

	// Made here before the Mac has numbered it: ~1, and found by that name.
	if out := expect(0, "add", "Buy milk tomorrow"); !strings.HasPrefix(out, "~1\t") {
		t.Fatalf("add: %q", out)
	}
	if out := expect(0, "show", "~1"); !strings.Contains(out, "Buy milk") {
		t.Fatalf("show: %q", out)
	}
	expect(0, "done", "#~1")

	// Sync, not set up.
	if out := expect(0, "sync", "status"); !strings.HasPrefix(out, "⇅ sync off\ndevice      mac-") || !strings.Contains(out, "unnumbered  1 (the Mac") {
		t.Fatalf("status: %q", out)
	}
	if out := expect(0, "status"); !strings.Contains(out, "sync     ⇅ sync off") || !strings.Contains(out, "todosd") {
		t.Fatalf("todos status: %q", out)
	}
	h.App.json = false
	if code := h.run("sync", "setup", "https://my-mac.example.ts.net"); code != ExitUsage || !strings.Contains(h.err.String(), "--token-stdin") {
		t.Fatalf("setup with no terminal: %d %s", code, h.err.String())
	}
	h.App.In = strings.NewReader("tok\n")
	if code := h.run("sync", "setup", "http://192.168.1.4", "--token-stdin"); code != ExitUsage || !strings.Contains(h.err.String(), "plain HTTP") {
		t.Fatalf("setup over plain HTTP: %d %s", code, h.err.String())
	}
	if code := h.run("sync", "repair"); code != ExitUsage || !strings.Contains(h.err.String(), "Sync isn't set up") {
		t.Fatalf("repair: %d %s", code, h.err.String())
	}

	// Deleted, and restored.
	if out := expect(0, "deleted"); out != "Nothing has been deleted.\n" {
		t.Fatalf("deleted: %q", out)
	}
	expect(0, "rm", "~1", "--yes")
	if out := expect(0, "deleted"); !strings.HasPrefix(out, "#~1    Buy milk") {
		t.Fatalf("deleted: %q", out)
	}
	if out := expect(0, "restore", "~1"); !strings.Contains(out, "Buy milk") {
		t.Fatalf("restore: %q", out)
	}
	expect(ExitNotFound, "restore", "~1")

	// No copies here.
	if out := expect(0, "copies"); out != "No task has a conflict copy.\n" {
		t.Fatalf("copies: %q", out)
	}
	if out := expect(0, "copies", "~1"); out != "#~1 has no conflict copies.\n" {
		t.Fatalf("copies ~1: %q", out)
	}
	expect(ExitNotFound, "copies", "~1", "keep", "1")

	// Habits and aspirations are kept here too.
	if out := expect(0, "habit", "ls"); out != "" {
		t.Fatalf("habits: %q", out)
	}
	if out := expect(0, "wish", "type faster"); !strings.HasPrefix(out, "A new wish: “Type faster”.") {
		t.Fatalf("wish: %q", out)
	}
	if out := expect(0, "prehabit", "ls", "--all"); !strings.Contains(out, "\twish\t1/3\t") || !strings.HasSuffix(out, "\tType faster\n") {
		t.Fatalf("aspirations: %q", out)
	}
}

// The sync commands are about a device's own todosd: the Mac has none of them.
func TestSyncCommandsNeedADevice(t *testing.T) {
	h := newHarness(t, false, true)
	if code := h.run("sync", "status"); code != ExitProfile || !strings.Contains(h.err.String(), "this is the Mac") {
		t.Fatalf("%d %s", code, h.err.String())
	}
}

// Off a Mac, with todosd installed, the local todosd is the default even with
// a saved profile for the Mac, and is started with systemd when it isn't running.
func TestLinuxStartsTodosd(t *testing.T) {
	h := newHarness(t, false, false)
	h.App.GOOS = "linux"
	if code := h.run("ls"); code != ExitProfile || len(h.ran) != 0 {
		t.Fatalf("without todosd: %d %v", code, h.ran)
	}
	bin := filepath.Join(h.App.Home, ".local", "bin")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "todosd"), nil, 0o700); err != nil {
		t.Fatal(err)
	}
	h.env["TODOS_START_TIMEOUT"] = "0.3"
	h.run("ls")
	if len(h.ran) != 1 || strings.Join(h.ran[0], " ") != "systemctl --user start todosd" {
		t.Fatalf("ran: %v", h.ran)
	}
}
