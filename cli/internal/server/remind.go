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

// A reminder is marked only once its notification was shown. When showing it
// fails, it is tried again at a later tick: after 1 minute, then twice as long
// each time, up to every hour, so a broken notifier isn't asked every minute.
// The failure is logged once, when notifications start failing, and again
// when they work again.

// RemindAfter is how long a reminder waits for the Mac before the laptop shows it.
var RemindAfter = 2 * time.Minute

// Notify shows a notification. Tests replace it.
var Notify = func(title string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "notify-send", "Todos", title, "--app-name=Todos").Run()
}

// RemindRetry is how long a reminder whose notification failed n times in a
// row waits before it is tried again: 1 minute, doubling, up to an hour.
func RemindRetry(n int) time.Duration {
	d := time.Minute
	for i := 1; i < n && d < time.Hour; i++ {
		d *= 2
	}
	return min(d, time.Hour)
}

// remindFailure is how showing one reminder has gone wrong so far.
type remindFailure struct {
	remindAt string // the reminder it was for; a new time starts afresh
	count    int
	next     time.Time
}

// Remind shows the reminders that are owed, and marks those it showed.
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
	s.mu.Lock()
	if s.remindFailed == nil {
		s.remindFailed = map[int]*remindFailure{}
	}
	s.mu.Unlock()
	var marks []any
	for _, r := range list {
		s.mu.Lock()
		f := s.remindFailed[r.id]
		if f != nil && f.remindAt != r.remindAt {
			delete(s.remindFailed, r.id)
			f = nil
		}
		wait := f != nil && now.Before(f.next)
		s.mu.Unlock()
		if wait {
			continue
		}
		if err := Notify(r.title); err != nil {
			s.mu.Lock()
			if f == nil {
				f = &remindFailure{remindAt: r.remindAt}
				s.remindFailed[r.id] = f
			}
			f.count++
			f.next = now.Add(RemindRetry(f.count))
			first := !s.notifyFailing
			s.notifyFailing = true
			s.mu.Unlock()
			if first {
				s.logf("a reminder couldn't be shown (%v); it stays unshown and is tried again, after 1 minute, then less often, up to every hour", err)
			}
			continue
		}
		s.mu.Lock()
		delete(s.remindFailed, r.id)
		again := s.notifyFailing
		s.notifyFailing = false
		s.mu.Unlock()
		if again {
			s.logf("reminders are shown again")
		}
		marks = append(marks, fold.NewObj("task", float64(r.id), "remindAt", r.remindAt))
	}
	if len(marks) == 0 {
		return 0
	}
	_, _, _ = s.Store.Commit("task.reminded", fold.NewObj("tasks", marks), store.Opts{By: "me", Via: "reminder"})
	return len(marks)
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
