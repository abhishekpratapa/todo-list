package store

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"time"

	"todos/internal/fold"
)

// Checkpoints (docs/SYNC.md, section 8): the fold after the first pos events
// in order, written to sync/fold/<pos>.json every CheckpointEvery events, so
// that starting up doesn't fold every event since the beginning. As on the
// Mac (src/history.js), one is only ever a shortcut: one that doesn't fit the
// logs (another layout, or logs that differ) is passed over, and failing to
// write one changes nothing.

// CheckpointEvery is how many events go between checkpoints. Tests make it
// small, as TODO_SYNC_CHECKPOINT_EVERY does for the Mac.
var CheckpointEvery = 2000

func init() {
	if n, err := strconv.Atoi(os.Getenv("TODO_SYNC_CHECKPOINT_EVERY")); err == nil && n > 0 {
		CheckpointEvery = n
	}
}

var checkpointName = regexp.MustCompile(`^(\d+)\.json$`)

func (s *Store) foldDir() string { return filepath.Join(s.SyncDir, "fold") }

// checkpoints are the checkpoint files, newest (furthest) first.
func (s *Store) checkpoints() []string {
	entries, err := os.ReadDir(s.foldDir())
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if checkpointName.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	pos := func(name string) int { n, _ := strconv.Atoi(checkpointName.FindStringSubmatch(name)[1]); return n }
	sort.Slice(names, func(i, j int) bool { return pos(names[i]) > pos(names[j]) })
	return names
}

// findCheckpoint is the furthest checkpoint that fits the logs as read, for
// events in order.
func (s *Store) findCheckpoint(sorted []*fold.Event) (int, *fold.Obj, bool) {
	for _, name := range s.checkpoints() {
		raw, err := os.ReadFile(filepath.Join(s.foldDir(), name))
		if err != nil {
			continue
		}
		v, err := fold.Decode(raw)
		cp, _ := v.(*fold.Obj)
		if err != nil || cp == nil || cp.Num("layout") != fold.Layout || cp.Obj("state") == nil {
			continue
		}
		pos := cp.Int("pos")
		if pos > len(sorted) {
			continue
		}
		counts, hashes := cp.Obj("counts"), cp.Obj("hashes")
		fits, sum := counts != nil && hashes != nil, 0
		for _, d := range counts.Keys() {
			n := counts.Int(d)
			sum += n
			if l := s.Logs[d]; l == nil || l.HashAt(n) == "" || l.HashAt(n) != hashes.Str(d) {
				fits = false
			}
		}
		for _, e := range sorted[:pos] {
			if !fits || e.S > counts.Int(e.D) {
				fits = false
				break
			}
		}
		if fits && sum == pos {
			return pos, cp.Obj("state"), true
		}
	}
	return 0, nil, false
}

// maybeCheckpoint writes one when enough events have been folded since the last.
func (s *Store) maybeCheckpoint() {
	if len(s.Folder.Order)-s.checkpointed >= CheckpointEvery {
		s.writeCheckpoint()
	}
}

func (s *Store) writeCheckpoint() {
	order := s.Folder.Order
	counts := fold.NewObj()
	for _, e := range order {
		if e.S > counts.Int(e.D) {
			counts.Set(e.D, float64(e.S))
		}
	}
	hashes := fold.NewObj()
	for _, d := range counts.Keys() {
		if l := s.Logs[d]; l != nil {
			hashes.Set(d, l.HashAt(counts.Int(d)))
		}
	}
	cp := fold.NewObj("layout", float64(fold.Layout), "pos", float64(len(order)), "written", fold.ISO(time.Now().UnixMilli()),
		"counts", counts, "hashes", hashes, "state", s.Folder.State)
	if err := WriteFile(filepath.Join(s.foldDir(), strconv.Itoa(len(order))+".json"), fold.Marshal(cp), 0o600); err != nil {
		return
	}
	s.checkpointed = len(order)
	s.pruneCheckpoints()
}

// pruneCheckpoints keeps the last five, and the newest of each month before them.
func (s *Store) pruneCheckpoints() {
	months := map[string]bool{}
	for i, name := range s.checkpoints() {
		file := filepath.Join(s.foldDir(), name)
		st, err := os.Stat(file)
		if err != nil {
			continue
		}
		month := st.ModTime().UTC().Format("2006-01")
		if i >= 5 && months[month] {
			os.Remove(file) //nolint:errcheck
			continue
		}
		months[month] = true
	}
}
