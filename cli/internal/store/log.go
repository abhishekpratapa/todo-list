// Package store is a device's history on disk: its own log and its copies of
// every other device's, the fold of all of them, and making a change (docs/SYNC.md,
// sections 2, 3 and 8). It is the Go port of src/log.js and of the parts of
// src/history.js a device needs; the hub's side stays in Node.
//
//	data/sync/device.json         { id, name, role, layout, created }
//	data/sync/logs/<device>.jsonl one per device, this one's included; one event per line
//	data/sync/lock                held while appending
package store

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"todos/internal/fold"
)

// Log is one device's log: a file of events, one to a line, that only that
// device ever appends to. A sync copies other devices' logs here the same way,
// keeping their lines exactly as they were written: the hash of a log is of
// its lines, so every copy of it must hold the same bytes.
type Log struct {
	Device string
	File   string
	Events []*fold.Event
	lines  []string
	hashes []string // hashes[i] is the hash up to and including line i
	bytes  int64    // how much of the file has been read, in whole lines
}

// chain is the hash of a log up to a line: h(i) = sha256(h(i-1) ‖ line i).
func chain(prev, line string) string {
	h := sha256.New()
	h.Write([]byte(prev))
	h.Write([]byte(line))
	return hex.EncodeToString(h.Sum(nil))
}

func NewLog(dir, device string) *Log {
	return &Log{Device: device, File: filepath.Join(dir, device+".jsonl")}
}

func (l *Log) Count() int { return len(l.Events) }

// Hash is the hash of the whole log ("" for none).
func (l *Log) Hash() string { return l.HashAt(len(l.hashes)) }

// HashAt is the hash of the first n lines ("" for none).
func (l *Log) HashAt(n int) string {
	if n <= 0 || n > len(l.hashes) {
		return ""
	}
	return l.hashes[n-1]
}

// Lines are lines from+1 to to (counting from 1), exactly as written.
func (l *Log) Lines(from, to int) []string {
	if to > len(l.lines) {
		to = len(l.lines)
	}
	if to <= from {
		return nil
	}
	return append([]string(nil), l.lines[from:to]...)
}

// Read reads the log from the start. A last line without its newline is a
// write a crash cut short: it is left, and cut off before the next append.
func (l *Log) Read() error {
	l.Events, l.lines, l.hashes, l.bytes = nil, nil, nil, 0
	raw, err := os.ReadFile(l.File)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	end := bytes.LastIndexByte(raw, '\n')
	if end < 0 {
		return nil
	}
	for _, line := range strings.Split(string(raw[:end]), "\n") {
		ev, err := fold.ParseEvent([]byte(line))
		if err != nil {
			return fmt.Errorf("line %d of %s is not an event", len(l.Events)+1, l.File)
		}
		if err := l.check(ev, len(l.Events)); err != nil {
			return err
		}
		l.take(line, ev)
	}
	l.bytes = int64(end + 1)
	return nil
}

func (l *Log) check(ev *fold.Event, at int) error {
	if ev.D != l.Device {
		return fmt.Errorf("line %d of %s is from device %s, not %s", at+1, l.File, ev.D, l.Device)
	}
	if ev.S != at+1 {
		return fmt.Errorf("line %d of %s has sequence number %d", at+1, l.File, ev.S)
	}
	return nil
}

func (l *Log) take(line string, ev *fold.Event) {
	l.hashes = append(l.hashes, chain(l.Hash(), line))
	l.lines = append(l.lines, line)
	l.Events = append(l.Events, ev)
}

// trim cuts off a last line a crash left without its newline.
func (l *Log) trim() error {
	st, err := os.Stat(l.File)
	if err != nil || st.Size() == l.bytes {
		return nil
	}
	return os.Truncate(l.File, l.bytes)
}

// Append writes events of this log's device, which must carry on from its
// last one, in one write, and syncs it to disk.
func (l *Log) Append(events []*fold.Event) error {
	lines := make([]string, len(events))
	for i, ev := range events {
		lines[i] = string(ev.Line())
	}
	return l.AppendLines(lines, events)
}

// AppendLines is Append for lines another device wrote, kept exactly.
func (l *Log) AppendLines(lines []string, events []*fold.Event) error {
	if len(events) == 0 {
		return nil
	}
	if err := l.trim(); err != nil {
		return err
	}
	var b strings.Builder
	for i, ev := range events {
		if err := l.check(ev, len(l.Events)+i); err != nil {
			return fmt.Errorf("event %s doesn't carry on %s's log at %d", ev.UID(), l.Device, len(l.Events))
		}
		if strings.ContainsAny(lines[i], "\r\n") {
			return fmt.Errorf("event %s is not one line", ev.UID())
		}
		b.WriteString(lines[i])
		b.WriteByte('\n')
	}
	if err := os.MkdirAll(filepath.Dir(l.File), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(l.File, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(b.String()); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	for i, ev := range events {
		l.take(lines[i], ev)
		l.bytes += int64(len(lines[i]) + 1)
	}
	return nil
}

// Cut cuts the log back to its first n events. Only repair does this, and only
// to events of this device's own that never left it.
func (l *Log) Cut(n int) error {
	if n >= len(l.Events) {
		return nil
	}
	var size int64
	for _, line := range l.lines[:n] {
		size += int64(len(line) + 1)
	}
	if err := os.Truncate(l.File, size); err != nil {
		return err
	}
	l.Events, l.lines, l.hashes, l.bytes = l.Events[:n], l.lines[:n], l.hashes[:n], size
	return nil
}

// ListLogs is the logs in a folder, by device id.
func ListLogs(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if name := e.Name(); strings.HasSuffix(name, ".jsonl") {
			out = append(out, strings.TrimSuffix(name, ".jsonl"))
		}
	}
	sort.Strings(out)
	return out, nil
}

// ---------- the lock ----------

// WithLock runs fn holding a lock folder, as every copy of Todos takes its
// locks: made to take it, removed to give it back, and taken over when it is
// ten seconds old (a writer that died).
func WithLock(dir string, fn func() error) error {
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return err
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := os.Mkdir(dir, 0o700)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrExist) {
			return err
		}
		if st, err := os.Stat(dir); err == nil && time.Since(st.ModTime()) > 10*time.Second {
			os.Remove(dir)
			continue
		}
		if time.Now().After(deadline) {
			return errors.New("timed out waiting for the todo store lock")
		}
		time.Sleep(15 * time.Millisecond)
	}
	defer os.RemoveAll(dir)
	return fn()
}
