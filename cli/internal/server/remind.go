package server

import (
	"context"
	"os/exec"
	"time"

	"todos/internal/fold"
	"todos/internal/store"
)

// The laptop's reminders (docs/SYNC.md, section 18). The Mac reminds while it
// can be reached, and the laptop learns of it at the next pull. The laptop
// shows a reminder only when it has been due for at least 2 minutes, the
// last try to reach the hub since then failed (or sync isn't set up, so there
// is no Mac to remind), and it isn't marked reminded. Then it writes
// task.reminded, which reaches the Mac at the next sync and keeps it quiet.

// RemindAfter is how long a reminder waits for the Mac before the laptop shows it.
var RemindAfter = 2 * time.Minute

// Notify shows a notification. Tests replace it.
var Notify = func(title string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "notify-send", "Todos", title, "--app-name=Todos").Run()
}

// Remind shows the reminders that are owed, and marks them.
func (s *Server) Remind() int {
	now := s.Store.Now()
	if s.Sync != nil && s.Sync.On() {
		if !s.Sync.Offline() {
			return 0
		}
	}
	var lastTry time.Time
	if s.Sync != nil && s.Sync.On() {
		lastTry = s.Sync.LastTry()
	}
	type owed struct {
		id       int
		title    string
		remindAt string
	}
	var list []owed
	_ = s.Store.Do(func() error {
		for _, t := range tasksOf(s.Store.State()) {
			at, _ := t.Get("remindAt").(string)
			if at == "" || t.Str("status") == "done" || t.Get("remindedAt") != nil {
				continue
			}
			when, err := time.Parse(time.RFC3339Nano, at)
			if err != nil || now.Sub(when) < RemindAfter {
				continue
			}
			// The Mac had its chance: a try since it came due failed.
			if !lastTry.IsZero() && lastTry.Before(when) {
				continue
			}
			list = append(list, owed{t.Int("id"), t.Str("title"), at})
		}
		return nil
	})
	if len(list) == 0 {
		return 0
	}
	marks := make([]any, len(list))
	for i, r := range list {
		// Marked even if notify-send fails, so it isn't tried every minute.
		_ = Notify(r.title)
		marks[i] = fold.NewObj("task", float64(r.id), "remindAt", r.remindAt)
	}
	_, _, _ = s.Store.Commit("task.reminded", fold.NewObj("tasks", marks), store.Opts{By: "me", Via: "reminder"})
	return len(list)
}

// RemindEvery runs Remind each minute until ctx ends.
func (s *Server) RemindEvery(ctx context.Context, every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			s.Remind()
		}
	}
}
