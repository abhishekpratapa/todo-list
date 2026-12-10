package store

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"todos/internal/fold"
)

func TestANewDeviceSaysWhoItIs(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir, "laptop")
	if err != nil {
		t.Fatal(err)
	}
	own := s.Own()
	if own.Count() != 1 || own.Events[0].K != "device.name" {
		t.Fatalf("first event: %+v", own.Events)
	}
	if fi, _ := os.Stat(filepath.Join(s.LogsDir, s.Device.ID+".jsonl")); fi == nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("the log: %v", fi)
	}
	// Opened again, it is the same device, and says nothing new.
	again, err := Open(dir, "other name")
	if err != nil {
		t.Fatal(err)
	}
	if again.Device.ID != s.Device.ID || again.Own().Count() != 1 {
		t.Fatalf("again: %s, %d events", again.Device.ID, again.Own().Count())
	}
}

func TestATornLastLineIsDropped(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir, "laptop")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Commit("task.create", fold.NewObj("fields", fold.NewObj("title", "Buy milk")), Opts{By: "me"}); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(s.LogsDir, s.Device.ID+".jsonl")
	f, _ := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"v":1,"d":"` + s.Device.ID + `","s":3,"t":`) // the power went
	f.Close()
	again, err := Open(dir, "laptop")
	if err != nil {
		t.Fatal(err)
	}
	if again.Own().Count() != 2 {
		t.Fatalf("%d events", again.Own().Count())
	}
	if _, _, err := again.Commit("task.create", fold.NewObj("fields", fold.NewObj("title", "Post letter")), Opts{By: "me"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(file)
	if lines := strings.Split(strings.TrimSpace(string(raw)), "\n"); len(lines) != 3 {
		t.Fatalf("%d lines:\n%s", len(lines), raw)
	}
}

func TestEventsFromADayAheadWait(t *testing.T) {
	s, err := Open(t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	line := func(device string, seq int, at time.Time) string {
		return string(fold.Marshal(fold.NewObj("v", 1.0, "d", device, "s", float64(seq), "t", float64(at.UnixMilli()), "c", 0.0,
			"at", fold.ISO(at.UnixMilli()), "z", "UTC", "k", "device.name", "p", fold.NewObj("name", "Mac"))))
	}
	taken, ahead, err := s.Take([]string{line("mac-hub1", 1, now), line("mac-hub1", 2, now.Add(25*time.Hour))}, false)
	if err != nil {
		t.Fatal(err)
	}
	if taken != 1 || ahead != "mac-hub1" {
		t.Fatalf("taken %d, ahead %q", taken, ahead)
	}
	// Its own events come back only to repair a restored backup.
	if taken, _, _ := s.Take([]string{line(s.Device.ID, 2, now)}, false); taken != 0 {
		t.Fatal("took its own event back")
	}
}
