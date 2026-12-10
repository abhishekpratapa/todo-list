package store

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"todos/internal/fold"
)

// Device is device.json: who this install is.
type Device struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Role       string `json:"role"`
	Layout     int    `json:"layout"`
	Created    string `json:"created"`
	CopiedFrom string `json:"copiedFrom,omitempty"`
}

// Store is a device's history: every log, and their fold. Everything that
// reads or changes the list goes through it, one at a time.
type Store struct {
	mu      sync.Mutex
	Dir     string // the data folder
	SyncDir string
	LogsDir string
	Lock    string
	Device  Device
	Logs    map[string]*Log
	Folder  *fold.Folder
	Zone    string         // where this device is, as an IANA name
	Loc     *time.Location // the same
	Now     func() time.Time

	last    fold.Stamp      // the latest stamp in any log
	prov    int             // the last provisional number this device gave
	touched map[string]bool // the parts the last change made changed

	checkpointed int // how many events the last checkpoint written or read holds

	// OnChange is called, holding nothing, after events are taken in or a
	// change is made, with the parts of the list that may have changed.
	OnChange func(touched map[string]bool, own bool)
}

const day = 24 * time.Hour

// Open opens (or makes) the history in dataDir. A new device is named name.
func Open(dataDir, name string) (*Store, error) {
	zone := LocalZone()
	loc, err := time.LoadLocation(zone)
	if err != nil {
		zone, loc = "UTC", time.UTC
	}
	// Habits and pre-habits count days where the user is; until a device has
	// said where that is, it is where this machine is.
	fold.SystemZone = zone
	s := &Store{
		Dir: dataDir, SyncDir: filepath.Join(dataDir, "sync"),
		Zone: zone, Loc: loc, Now: time.Now,
	}
	s.LogsDir = filepath.Join(s.SyncDir, "logs")
	s.Lock = filepath.Join(s.SyncDir, "lock")
	if err := os.MkdirAll(s.LogsDir, 0o700); err != nil {
		return nil, err
	}
	if err := s.loadDevice(name); err != nil {
		return nil, err
	}
	if err := s.Reload(); err != nil {
		return nil, err
	}
	if s.Logs[s.Device.ID].Count() == 0 {
		// A new device says who it is first, for "on laptop" in the activity.
		if _, _, err := s.commitLocked("device.name", fold.NewObj("name", s.Device.Name), Opts{}); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// LocalZone is this machine's time zone as an IANA name: TZ, or where
// /etc/localtime points, or UTC.
func LocalZone() string {
	if tz := os.Getenv("TZ"); tz != "" {
		if _, err := time.LoadLocation(strings.TrimPrefix(tz, ":")); err == nil {
			return strings.TrimPrefix(tz, ":")
		}
	}
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		if i := strings.Index(target, "zoneinfo/"); i >= 0 {
			name := target[i+len("zoneinfo/"):]
			if _, err := time.LoadLocation(name); err == nil {
				return name
			}
		}
	}
	if b, err := os.ReadFile("/etc/timezone"); err == nil {
		name := strings.TrimSpace(string(b))
		if _, err := time.LoadLocation(name); err == nil {
			return name
		}
	}
	return "UTC"
}

// RandomID is four characters that can't be mistaken for one another.
func RandomID() string {
	const letters = "abcdefghijkmnpqrstuvwxyz23456789"
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = letters[int(b[i])%len(letters)]
	}
	return string(b)
}

// ShortName starts a device id: what kind of machine it is.
func ShortName() string {
	switch runtime.GOOS {
	case "darwin":
		return "mac"
	case "linux":
		return "lin"
	}
	return "dev"
}

func (s *Store) deviceFile() string { return filepath.Join(s.SyncDir, "device.json") }

func (s *Store) loadDevice(name string) error {
	raw, err := os.ReadFile(s.deviceFile())
	if err == nil {
		if err := json.Unmarshal(raw, &s.Device); err != nil || s.Device.ID == "" {
			return fmt.Errorf("%s can't be read", s.deviceFile())
		}
		if s.Device.Role == "hub" {
			return fmt.Errorf("%s is a hub's history; the Go service only runs as a device", s.Dir)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if name == "" {
		name, _ = os.Hostname()
		name = strings.Split(name, ".")[0]
	}
	if name == "" {
		name = "this device"
	}
	s.Device = Device{ID: ShortName() + "-" + RandomID(), Name: name, Role: "device", Layout: fold.Layout, Created: time.Now().UTC().Format(time.RFC3339)}
	return s.SaveDevice()
}

// SaveDevice writes device.json.
func (s *Store) SaveDevice() error {
	b, _ := json.MarshalIndent(s.Device, "", "  ")
	return WriteFile(s.deviceFile(), append(b, '\n'), 0o600)
}

// WriteFile replaces a file in one step.
func WriteFile(file string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}

// Reload reads every log again from the start and folds them all.
func (s *Store) Reload() error {
	ids, err := ListLogs(s.LogsDir)
	if err != nil {
		return err
	}
	s.Logs = map[string]*Log{}
	var all []*fold.Event
	for _, id := range ids {
		l := NewLog(s.LogsDir, id)
		if err := l.Read(); err != nil {
			return err
		}
		s.Logs[id] = l
		all = append(all, l.Events...)
	}
	if s.Logs[s.Device.ID] == nil {
		s.Logs[s.Device.ID] = NewLog(s.LogsDir, s.Device.ID)
	}
	s.last = fold.Stamp{}
	for _, e := range all {
		if st := (fold.Stamp{T: e.T, C: e.C}); st.After(s.last) {
			s.last = st
		}
	}
	s.prov = 0
	for _, e := range s.Logs[s.Device.ID].Events {
		if n, ok := e.P.Get("prov").(float64); ok && int(n) > s.prov {
			s.prov = int(n)
		}
	}
	s.Folder = fold.NewFolder()
	sorted := append([]*fold.Event(nil), all...)
	sort.SliceStable(sorted, func(i, j int) bool { return fold.Compare(sorted[i], sorted[j]) < 0 })
	s.checkpointed = 0
	if pos, state, ok := s.findCheckpoint(sorted); ok {
		s.Folder.LoadFrom(sorted, pos, state)
		s.checkpointed = pos
	} else {
		s.Folder.Load(sorted)
	}
	s.maybeCheckpoint()
	return nil
}

// Do runs fn holding the store: nothing else reads or changes it meanwhile.
func (s *Store) Do(fn func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return fn()
}

// State is the fold's state. Only to be read inside Do.
func (s *Store) State() *fold.Obj { return s.Folder.State }

// Own is this device's log.
func (s *Store) Own() *Log { return s.Logs[s.Device.ID] }

// ---------- making a change ----------

// Opts are what a change records besides its payload, and what it is checked against.
type Opts struct {
	By, Via, Key string
	Pin          *int64 // the moment it was judged as of, when not now
	IfRev        *int
}

// ErrRefused wraps what the rules said when they refused a change.
type ErrRefused struct{ Err error }

func (e *ErrRefused) Error() string { return e.Err.Error() }
func (e *ErrRefused) Unwrap() error { return e.Err }

// Commit makes a change: the rules check it against this device's fold, and if
// they accept it, it is appended to this device's log and folded. It returns
// what the change returns, and the event (nil when there was nothing to do).
func (s *Store) Commit(kind string, p *fold.Obj, o Opts) (any, *fold.Event, error) {
	s.mu.Lock()
	value, ev, err := s.commitLocked(kind, p, o)
	touched := s.touched
	s.mu.Unlock()
	if err == nil && ev != nil && s.OnChange != nil {
		s.OnChange(touched, true)
	}
	return value, ev, err
}

func (s *Store) stamp(kind string, p *fold.Obj, o Opts) *fold.Event {
	now := s.Now().UnixMilli()
	st := s.last.Next(now)
	m := fold.NewObj("v", float64(fold.Layout), "d", s.Device.ID, "s", float64(s.Own().Count()+1), "t", float64(st.T), "c", float64(st.C),
		"at", fold.ISO(now), "z", s.Zone, "k", kind)
	if o.By != "" && o.By != "me" {
		m.Set("by", o.By)
	}
	if o.Via != "" {
		m.Set("via", o.Via)
	}
	if o.Key != "" {
		m.Set("key", o.Key)
	}
	if o.Pin != nil && *o.Pin != now {
		m.Set("pin", float64(*o.Pin))
	}
	m.Set("p", p)
	ev, err := fold.EventFrom(m)
	if err != nil {
		panic(err)
	}
	return ev
}

func (s *Store) commitLocked(kind string, draft *fold.Obj, o Opts) (any, *fold.Event, error) {
	var extra *fold.Live
	if o.IfRev != nil {
		extra = &fold.Live{IfRev: o.IfRev}
	}
	type tried struct {
		ev    *fold.Event
		trial *fold.Obj
		res   fold.Result
	}
	attempt := func(prov int) tried {
		p := fold.CloneObj(draft)
		if prov != 0 {
			p.Set("prov", float64(prov))
		}
		ev := s.stamp(kind, p, o)
		trial := fold.CloneObj(s.Folder.State)
		res := fold.ApplyEvent(trial, ev, true, s.Folder.Numbers, extra)
		return tried{ev, trial, res}
	}
	// A device numbers what it makes provisionally (docs/SYNC.md, section 4):
	// p.prov j numbers its things -j, -j+1, …, so the next j is the last plus
	// the most things of one type it made.
	t := attempt(s.prov + 1)
	made := t.trial.Obj("meta").Obj("unnumbered").Obj(t.ev.UID())
	if made == nil {
		t.ev.P.Delete("prov")
	} else {
		most := 1
		for _, k := range made.Keys() {
			most = max(most, made.Int(k))
		}
		if most > 1 {
			t = attempt(s.prov + most)
		}
	}
	switch t.res.Outcome {
	case fold.Unchanged:
		return t.res.Value, nil, nil
	case fold.Inert:
		err, _ := t.res.Value.(error)
		if err == nil {
			err = errors.New("the change was refused")
		}
		return nil, nil, &ErrRefused{err}
	}
	err := WithLock(s.Lock, func() error { return s.Own().Append([]*fold.Event{t.ev}) })
	if err != nil {
		return nil, nil, err
	}
	if made != nil {
		if n, ok := t.ev.P.Get("prov").(float64); ok {
			s.prov = int(n)
		}
	}
	s.last = fold.Stamp{T: t.ev.T, C: t.ev.C}
	s.touched = t.res.Touched
	s.Folder.Adopt(t.ev, t.trial)
	s.maybeCheckpoint()
	return t.res.Value, t.ev, nil
}

// ---------- taking in other devices' events ----------

// Take appends pulled lines to this device's copies of those logs, each
// carrying on from where its copy ends, and folds them. A line that doesn't
// carry on is left, to be asked for again. Nothing more than a day ahead of
// this device's clock is taken: that is the hub's clock gone wrong; its log
// is named in `ahead`.
func (s *Store) Take(lines []string, own bool) (taken int, ahead string, err error) {
	s.mu.Lock()
	var touched map[string]bool
	taken, ahead, touched, err = s.takeLocked(lines, own)
	s.mu.Unlock()
	if taken > 0 && s.OnChange != nil {
		s.OnChange(touched, false)
	}
	return taken, ahead, err
}

func (s *Store) takeLocked(lines []string, own bool) (int, string, map[string]bool, error) {
	type batch struct {
		lines  []string
		events []*fold.Event
	}
	byLog := map[string]*batch{}
	var order []string
	for _, line := range lines {
		ev, err := fold.ParseEvent([]byte(line))
		if err != nil {
			return 0, "", nil, fmt.Errorf("the Mac sent something that isn't an event")
		}
		if (ev.D == s.Device.ID) != own {
			continue // never its own back, except to repair a restored backup
		}
		b := byLog[ev.D]
		if b == nil {
			b = &batch{}
			byLog[ev.D] = b
			order = append(order, ev.D)
		}
		b.lines = append(b.lines, line)
		b.events = append(b.events, ev)
	}
	taken := 0
	ahead := ""
	var fresh []*fold.Event
	limit := s.Now().Add(day).UnixMilli()
	err := WithLock(s.Lock, func() error {
		for _, id := range order {
			b := byLog[id]
			l := s.Logs[id]
			if l == nil {
				l = NewLog(s.LogsDir, id)
				s.Logs[id] = l
			}
			start := -1
			for i, e := range b.events {
				if e.S == l.Count()+1 {
					start = i
					break
				}
			}
			if start < 0 {
				continue
			}
			end := start
			for end < len(b.events) && b.events[end].S == l.Count()+1+(end-start) {
				if !own && b.events[end].T > limit {
					ahead = id
					break
				}
				end++
			}
			if err := l.AppendLines(b.lines[start:end], b.events[start:end]); err != nil {
				return err
			}
			taken += end - start
			fresh = append(fresh, b.events[start:end]...)
		}
		return nil
	})
	if err != nil {
		return taken, ahead, nil, err
	}
	for _, e := range fresh {
		if st := (fold.Stamp{T: e.T, C: e.C}); st.After(s.last) {
			s.last = st
		}
	}
	touched := s.Folder.Add(fresh)
	s.maybeCheckpoint()
	return taken, ahead, touched, nil
}
