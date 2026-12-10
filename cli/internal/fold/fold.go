package fold

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The shape todos.json is written in (src/store.js has the same number).
const todoSchema = 2

// Domains are the parts of the state, each with its own version.
var Domains = []string{"todos", "habits", "aspirations"}

// EmptyState is the state before any event.
func EmptyState() *Obj {
	return NewObj(
		"todos", NewObj("version", 0.0, "nextId", 1.0, "updatedAt", nil, "todos", []any{}),
		"habits", NewObj("schema", 1.0, "version", 0.0, "nextId", 1.0, "nextEventId", 1.0, "updatedAt", nil, "zone", nil, "habits", []any{}, "events", []any{}),
		"aspirations", NewObj("schema", 1.0, "version", 0.0, "nextId", 1.0, "nextEventId", 1.0, "updatedAt", nil, "zone", nil, "aspirations", []any{}, "events", []any{}),
		"meta", emptyMeta(),
	)
}

func emptyMeta() *Obj {
	return NewObj(
		"hub", nil, // the hub's device id, from its device.name event
		"names", NewObj(), // device id -> its name ("laptop")
		"deleted", NewObj(), // task number -> the task as it was when deleted, and the events that came after
		"conflicts", NewObj(), // task number -> conflict copies of its title and notes
		"setBy", NewObj(), // "number.field" -> who last set a task's title or notes
		"nextOf", NewObj(), // task number -> the number of the occurrence its completion made
		"aliases", NewObj(), // "device:type:-n" -> the number the hub gave what that device called -n
		"outcomes", NewObj(), // uid -> { outcome, reason } for events that didn't simply apply
		"unnumbered", NewObj(), // uid -> { type: count } made provisionally, not yet numbered by the hub
	)
}

// Hash is the SHA-256 of the state's canonical form, as the conformance cases give it.
func Hash(state *Obj) string {
	sum := sha256.Sum256([]byte(Canonical(state)))
	return hex.EncodeToString(sum[:])
}

// ---------- numbering ----------

// The counters that number things, by type. A change that makes something takes
// the next number of its type; the hub records which numbers each event took,
// so that folding it again, anywhere and in any order, gives the same numbers.
var counterTypes = []string{"task", "habit", "hev", "asp", "aev", "change"}

var counterPaths = map[string][3]string{
	"task":   {"todos", "nextId", ""},
	"habit":  {"habits", "nextId", ""},
	"hev":    {"habits", "nextEventId", ""},
	"asp":    {"aspirations", "nextId", ""},
	"aev":    {"aspirations", "nextEventId", ""},
	"change": {"aspirations", "tuning", "nextChange"},
}

var objectTypes = map[string]bool{"task": true, "habit": true, "asp": true}

func readCounter(state *Obj, t string) int {
	p := counterPaths[t]
	db := state.Obj(p[0])
	if p[2] != "" {
		if n, ok := intOf(db.Obj(p[1]).Get(p[2])); ok {
			return n
		}
		return 1
	}
	n, _ := intOf(db.Get(p[1]))
	return n
}

func writeCounter(state *Obj, t string, value int) {
	p := counterPaths[t]
	db := state.Obj(p[0])
	if p[2] == "" {
		db.Set(p[1], float64(value))
		return
	}
	holder := db.Obj(p[1])
	// Tuning that is only there to hold a counter is taken away again when the
	// counter goes back to the start, so the state is as if it was never made.
	if holder != nil && value == 1 && holder.Obj("values").Len() == 0 && len(holder.Arr("history")) == 0 && holder.Len() == 3 {
		db.Delete(p[1])
	} else if holder != nil {
		holder.Set(p[2], float64(value))
	} else if value != 1 {
		db.Set(p[1], NewObj("values", NewObj(), "history", []any{}, "nextChange", float64(value)))
	}
}

func counters(state *Obj) map[string]int {
	out := map[string]int{}
	for _, t := range counterTypes {
		out[t] = readCounter(state, t)
	}
	return out
}

// The first provisional number of each type for a device's event that the hub
// hasn't numbered yet: negative, so it can't be taken for a real one.
func provisionalStart(j int) map[string]int {
	out := map[string]int{}
	for _, t := range counterTypes {
		if objectTypes[t] {
			out[t] = -j
		} else {
			out[t] = -j * 1000
		}
	}
	return out
}

func note(state *Obj, uid, outcome, reason string) {
	o := NewObj("outcome", outcome)
	if reason != "" {
		o.Set("reason", reason)
	}
	state.Obj("meta").Obj("outcomes").Set(uid, o)
}

// ---------- applying one event ----------

// Outcome is what came of applying an event.
type Outcome string

const (
	Applied   Outcome = "applied"
	Unchanged Outcome = "unchanged" // nothing to do: an idempotency key already seen
	Inert     Outcome = "inert"     // it no longer fits; the reason is kept in meta.outcomes
)

// Result is what applying an event gave.
type Result struct {
	Outcome Outcome
	Value   any             // what the change returns to whoever asked for it
	Touched map[string]bool // the parts it changed
}

// Live is what a change being asked for now is checked against, and isn't recorded.
type Live struct {
	IfRev *int // the task revision the change is based on
}

// Ctx is the event being applied.
type Ctx struct {
	Ev      *Event
	UID     string
	Live    bool
	State   *Obj
	Device  string
	At      string // the event's wall clock, as toISOString writes it
	AtMs    int64
	NowMs   int64 // the moment the change is judged as of: pin, or at
	Zone    *time.Location
	By      string
	Via     string
	Key     string
	Num     *Obj // the numbers the hub gave it, once known
	IfRev   *int
	touched map[string]bool
}

// Ref is the number an event means by n: a device that made something before
// the hub numbered it wrote a provisional (negative) number, and its later
// events still say it once the hub has numbered it.
func (c *Ctx) Ref(typ string, n int) int {
	if n >= 0 || c == nil {
		return n
	}
	if v, ok := intOf(c.State.Obj("meta").Obj("aliases").Get(c.Device + ":" + typ + ":" + strconv.Itoa(n))); ok {
		return v
	}
	return n
}

// Touch says a part of the state changed.
func (c *Ctx) Touch(name string) { c.touched[name] = true }

// Kind is how one kind of event changes the state. Apply runs twice in an
// event's life and must do the same both times (see src/kinds.js): live, it may
// refuse by returning an error, and records what it decided in the payload;
// folding, an error means the event no longer fits.
type Kind struct {
	Domains []string
	Apply   func(state *Obj, p *Obj, c *Ctx) (any, error)
}

// unchanged is what a change returns when there turned out to be nothing to do.
type unchanged struct{ value any }

var kinds = map[string]Kind{}

func defineKind(name string, k Kind) { kinds[name] = k }

// ApplyEvent applies one event to state.
func ApplyEvent(state *Obj, ev *Event, live bool, numbers map[string]*Obj, extra *Live) Result {
	uid := ev.UID()
	spec, ok := kinds[ev.K]
	if !ok {
		if live {
			return Result{Outcome: Inert, Value: fmt.Errorf("unknown kind of event: %s", ev.K), Touched: map[string]bool{}}
		}
		note(state, uid, "inert", fmt.Sprintf("unknown kind %q", ev.K))
		return Result{Outcome: Inert, Touched: map[string]bool{}}
	}
	p := ev.P
	atMs := ev.AtMs()
	now := atMs
	if ev.Pin != nil {
		now = *ev.Pin
	}
	zone := loadZone(ev.Z)
	by := ev.By
	if by == "" {
		by = "me"
	}
	c := &Ctx{
		Ev: ev, UID: uid, Live: live, State: state, Device: ev.D,
		At: ISO(atMs), AtMs: atMs, NowMs: now, Zone: zone,
		By: by, Via: ev.Via, Key: ev.Key, touched: map[string]bool{},
	}
	if extra != nil {
		c.IfRev = extra.IfRev
	}
	for _, d := range spec.Domains {
		c.touched[d] = true
	}

	saved := counters(state)
	given := p.Obj("num")
	if given == nil && numbers != nil {
		given = numbers[uid]
	}
	_, hasProv := intOf(p.Get("prov"))
	prov, _ := intOf(p.Get("prov"))
	// A device that isn't the hub numbers what it makes provisionally (p.prov),
	// live and folding alike, until the hub's hub.number gives the real numbers.
	provisional := given == nil && hasProv && prov != 0
	start := map[string]int{}
	for t, n := range saved {
		start[t] = n
	}
	switch {
	case given != nil:
		for _, t := range given.Keys() {
			if n, ok := intOf(given.Get(t)); ok {
				if _, known := counterPaths[t]; known {
					start[t] = n
				}
			}
		}
	case provisional:
		start = provisionalStart(prov)
	}
	c.Num = given
	for _, t := range counterTypes {
		if start[t] != saved[t] {
			writeCounter(state, t, start[t])
		}
	}
	restore := func() {
		for _, t := range counterTypes {
			if readCounter(state, t) != saved[t] {
				writeCounter(state, t, saved[t])
			}
		}
	}

	value, err := spec.Apply(state, p, c)
	if err != nil {
		restore()
		if live {
			return Result{Outcome: Inert, Value: err, Touched: map[string]bool{}}
		}
		note(state, uid, "inert", err.Error())
		return Result{Outcome: Inert, Touched: map[string]bool{}}
	}
	if u, ok := value.(unchanged); ok {
		restore()
		if !live {
			note(state, uid, "already", "")
		}
		return Result{Outcome: Unchanged, Value: u.value, Touched: map[string]bool{}}
	}

	after := counters(state)
	used := NewObj()
	made := NewObj()
	for _, t := range counterTypes {
		if after[t] != start[t] {
			used.Set(t, float64(start[t]))
			made.Set(t, float64(after[t]-start[t]))
		}
		if provisional {
			writeCounter(state, t, saved[t])
		} else {
			writeCounter(state, t, max(saved[t], after[t]))
		}
	}
	if live && given == nil && !provisional && used.Len() > 0 {
		p.Set("num", used)
	}
	// What the device that wrote it called the things it made, before they had numbers.
	if given != nil && hasProv && prov != 0 {
		ps := provisionalStart(prov)
		aliases := state.Obj("meta").Obj("aliases")
		for _, t := range used.Keys() {
			for i := 0; i < after[t]-start[t]; i++ {
				aliases.Set(ev.D+":"+t+":"+strconv.Itoa(ps[t]+i), float64(start[t]+i))
			}
		}
	}
	for _, name := range Domains {
		if !c.touched[name] {
			continue
		}
		db := state.Obj(name)
		v, _ := intOf(db.Get("version"))
		db.Set("version", float64(v+1))
		db.Set("updatedAt", ev.At)
		if name == "todos" {
			if s, ok := intOf(db.Get("schema")); !ok || s < todoSchema {
				db.Set("schema", float64(todoSchema))
			}
		}
	}
	if provisional && made.Len() > 0 {
		state.Obj("meta").Obj("unnumbered").Set(uid, made)
	} else if !live && given == nil && !provisional && !strings.HasPrefix(ev.K, "import.") && ev.K != "task.restore" && made.Len() > 0 {
		// Something an event made only here, folding, without numbers of its own (a
		// completion from a device that hadn't seen the task repeat): the hub numbers
		// it, so a late event sorting before it can't change its number (src/fold.js).
		// Not a restore: what it makes, the events it applies again make.
		state.Obj("meta").Obj("unnumbered").Set(uid, made)
	}
	// Applied after all (a deleted task's edit, when the task is restored).
	state.Obj("meta").Obj("outcomes").Delete(uid)
	return Result{Outcome: Applied, Value: value, Touched: c.touched}
}

var zones = map[string]*time.Location{}

func loadZone(name string) *time.Location {
	if name == "" {
		return time.Local
	}
	if z, ok := zones[name]; ok {
		return z
	}
	z, err := time.LoadLocation(name)
	if err != nil {
		z = time.UTC
	}
	zones[name] = z
	return z
}

// ---------- the folder ----------

// Folder folds events as they arrive, in any order and any number of times,
// keeping the state of all of them in the total order. An event that sorts
// after everything so far is applied on top; one that sorts earlier (a device
// that was offline) sends the fold back to the last snapshot before it.
type Folder struct {
	Every, Keep int
	State       *Obj
	Order       []*Event
	Seen        map[string]bool
	Numbers     map[string]*Obj // uid -> the numbers the hub gave it
	snapshots   []snapshot
}

type snapshot struct {
	pos   int
	state *Obj
}

func NewFolder() *Folder {
	return &Folder{Every: 2000, Keep: 5, State: EmptyState(), Seen: map[string]bool{}, Numbers: map[string]*Obj{}}
}

// Load starts again from a whole history.
func (f *Folder) Load(events []*Event) {
	f.Order = append([]*Event(nil), events...)
	sort.SliceStable(f.Order, func(i, j int) bool { return Compare(f.Order[i], f.Order[j]) < 0 })
	f.Seen = map[string]bool{}
	f.Numbers = map[string]*Obj{}
	for _, ev := range f.Order {
		f.Seen[ev.UID()] = true
		if ev.K == "hub.number" {
			f.takeNumbers(ev)
		}
	}
	f.snapshots = nil
	f.refold(0)
}

// LoadFrom starts again from a whole history and the state after its first pos
// events, which the caller has checked belongs to it (a checkpoint).
func (f *Folder) LoadFrom(events []*Event, pos int, state *Obj) {
	f.Order = append([]*Event(nil), events...)
	sort.SliceStable(f.Order, func(i, j int) bool { return Compare(f.Order[i], f.Order[j]) < 0 })
	f.Seen = map[string]bool{}
	f.Numbers = map[string]*Obj{}
	for _, ev := range f.Order {
		f.Seen[ev.UID()] = true
		if ev.K == "hub.number" {
			f.takeNumbers(ev)
		}
	}
	// A checkpoint taken before the hub numbered something in it is passed over.
	for _, uid := range state.Obj("meta").Obj("unnumbered").Keys() {
		if f.Numbers[uid] != nil {
			f.snapshots = nil
			f.refold(0)
			return
		}
	}
	// So is one before an event the hub numbered later: kept inert with a deleted
	// task, say, it isn't listed as waiting, yet a restore applies it again.
	before := map[string]bool{}
	for _, ev := range f.Order[:min(pos, len(f.Order))] {
		before[ev.UID()] = true
	}
	for _, ev := range f.Order[min(pos, len(f.Order)):] {
		if ev.K != "hub.number" || ev.P.Obj("for") == nil {
			continue
		}
		for _, uid := range ev.P.Obj("for").Keys() {
			if before[uid] {
				f.snapshots = nil
				f.refold(0)
				return
			}
		}
	}
	f.snapshots = []snapshot{{pos, CloneObj(state)}}
	f.State = state
	f.foldFrom(pos)
}

func (f *Folder) takeNumbers(ev *Event) {
	given := ev.P.Obj("for")
	for _, uid := range given.Keys() {
		if n := given.Obj(uid); n != nil {
			f.Numbers[uid] = n
		}
	}
}

// Last is the last event folded, in order.
func (f *Folder) Last() *Event {
	if len(f.Order) == 0 {
		return nil
	}
	return f.Order[len(f.Order)-1]
}

// Add takes in events. It returns the parts of the state that may have changed.
func (f *Folder) Add(events []*Event) map[string]bool {
	var fresh []*Event
	for _, ev := range events {
		uid := ev.UID()
		if f.Seen[uid] {
			continue
		}
		f.Seen[uid] = true
		fresh = append(fresh, ev)
	}
	touched := map[string]bool{}
	if len(fresh) == 0 {
		return touched
	}
	sort.SliceStable(fresh, func(i, j int) bool { return Compare(fresh[i], fresh[j]) < 0 })

	// Numbers given late to something already folded mean folding again from it.
	back := -1
	for _, ev := range fresh {
		if ev.K != "hub.number" {
			continue
		}
		given := ev.P.Obj("for")
		for _, target := range given.Keys() {
			n := given.Obj(target)
			if n == nil || (f.Numbers[target] != nil && Same(f.Numbers[target], n)) {
				continue
			}
			f.Numbers[target] = n
			for i, e := range f.Order {
				if e.UID() == target {
					if back < 0 || i < back {
						back = i
					}
					break
				}
			}
		}
	}

	last := f.Last()
	if back < 0 && (last == nil || Compare(fresh[0], last) > 0) {
		for _, ev := range fresh {
			f.Order = append(f.Order, ev)
			for name := range f.apply(ev) {
				touched[name] = true
			}
			f.snapshot()
		}
		return touched
	}
	// Merge in order, then fold again from the first change.
	from := len(f.Order)
	if back >= 0 {
		from = back
	}
	for _, ev := range fresh {
		i := len(f.Order)
		for i > 0 && Compare(f.Order[i-1], ev) > 0 {
			i--
		}
		f.Order = append(f.Order, nil)
		copy(f.Order[i+1:], f.Order[i:])
		f.Order[i] = ev
		if i < from {
			from = i
		}
	}
	f.refold(from)
	for _, d := range Domains {
		touched[d] = true
	}
	return touched
}

// Adopt takes an event applied live on a copy of the state, and the copy.
func (f *Folder) Adopt(ev *Event, state *Obj) {
	f.Seen[ev.UID()] = true
	f.Order = append(f.Order, ev)
	f.State = state
	f.snapshot()
}

func (f *Folder) apply(ev *Event) map[string]bool {
	return ApplyEvent(f.State, ev, false, f.Numbers, nil).Touched
}

// Numbering is the hub's numbers for what other devices made provisionally, as
// the payload of a hub.number event, or nil when there is nothing to number.
func (f *Folder) Numbering() *Obj {
	waiting := f.State.Obj("meta").Obj("unnumbered")
	if waiting.Len() == 0 {
		return nil
	}
	next := counters(f.State)
	given := NewObj()
	for _, ev := range f.Order {
		made := waiting.Obj(ev.UID())
		if made == nil {
			continue
		}
		nums := NewObj()
		for _, t := range made.Keys() {
			n, _ := intOf(made.Get(t))
			nums.Set(t, float64(next[t]))
			next[t] += n
		}
		given.Set(ev.UID(), nums)
	}
	return NewObj("for", given)
}

func (f *Folder) snapshot() {
	if f.Every <= 0 || len(f.Order)%f.Every != 0 {
		return
	}
	f.snapshots = append(f.snapshots, snapshot{len(f.Order), CloneObj(f.State)})
	if len(f.snapshots) > f.Keep {
		f.snapshots = f.snapshots[1:]
	}
}

func (f *Folder) refold(from int) {
	kept := f.snapshots[:0]
	for _, s := range f.snapshots {
		if s.pos <= from {
			kept = append(kept, s)
		}
	}
	f.snapshots = kept
	start := 0
	if n := len(f.snapshots); n > 0 {
		f.State = CloneObj(f.snapshots[n-1].state)
		start = f.snapshots[n-1].pos
	} else {
		f.State = EmptyState()
	}
	f.foldFrom(start)
}

func (f *Folder) foldFrom(start int) {
	// Only the last few snapshots are kept, so only those are taken.
	keepFrom := len(f.Order) - f.Every*f.Keep
	for i := start; i < len(f.Order); i++ {
		f.apply(f.Order[i])
		if f.Every > 0 && (i+1)%f.Every == 0 && i+1 > keepFrom {
			f.snapshots = append(f.snapshots, snapshot{i + 1, CloneObj(f.State)})
		}
	}
	for len(f.snapshots) > f.Keep {
		f.snapshots = f.snapshots[1:]
	}
}
