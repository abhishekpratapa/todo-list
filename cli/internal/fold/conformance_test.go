package fold

// The conformance suite (spec/conformance/, docs/SYNC.md section 22), run by
// the Go fold. Every case is folded in every way a device might come to hold
// its events: one at a time as listed, log by log in every order, every event
// twice, half and half, from a checkpoint written out and read back. All must
// reach the same state, which must meet the case's expectations and its hash,
// and answer the case's queries (what a reader is shown) as it says.
//
// TestAgainstNode goes further where Node is installed: Node makes fresh random
// scenarios (spec/conformance/generate.js) and answers a long list of reads of
// each (spec/conformance/reads.js); the Go fold must reach the same state and
// give the same answers, byte for byte.

import (
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

var specDir = filepath.Join("..", "..", "..", "spec", "conformance")

type confCase struct {
	name    string
	about   string
	hash    string
	expect  *Obj
	queries []any
	now     any
	zone    string
	logs    map[string][]*Event
	ids     []string
}

func readCase(t *testing.T, file string) confCase {
	t.Helper()
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	v, err := Decode(raw)
	if err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	doc := v.(*Obj)
	c := confCase{name: strings.TrimSuffix(filepath.Base(file), ".json"), about: doc.Str("about"), hash: doc.Str("hash"), expect: doc.Obj("expect"),
		queries: doc.Arr("queries"), now: doc.Get("now"), zone: doc.Str("zone"), logs: map[string][]*Event{}}
	defaults := doc.Obj("defaults")
	logs := doc.Obj("logs")
	for _, d := range logs.Keys() {
		c.ids = append(c.ids, d)
		for i, x := range logs.Arr(d) {
			e := NewObj("v", 1.0, "z", "UTC")
			for _, k := range defaults.Keys() {
				e.Set(k, Clone(defaults.Get(k)))
			}
			for _, k := range x.(*Obj).Keys() {
				e.Set(k, Clone(x.(*Obj).Get(k)))
			}
			e.Set("d", d)
			if !e.Has("s") {
				e.Set("s", float64(i+1))
			}
			if !e.Has("c") {
				e.Set("c", 0.0)
			}
			if !e.Has("t") {
				at, _ := time.Parse(time.RFC3339Nano, e.Str("at"))
				e.Set("t", float64(at.UnixMilli()))
			}
			if !e.Has("at") {
				e.Set("at", ISO(int64(e.Num("t"))))
			}
			ev, err := EventFrom(e)
			if err != nil {
				t.Fatalf("%s: %v", file, err)
			}
			c.logs[d] = append(c.logs[d], ev)
		}
	}
	sort.Strings(c.ids)
	return c
}

func allEvents(c confCase) []*Event {
	var out []*Event
	for _, d := range c.ids {
		out = append(out, c.logs[d]...)
	}
	return out
}

// fresh copies events, so no fold shares a payload with another.
func fresh(events []*Event) []*Event {
	out := make([]*Event, len(events))
	for i, e := range events {
		ev, err := EventFrom(CloneObj(e.M))
		if err != nil {
			panic(err)
		}
		out[i] = ev
	}
	return out
}

func casesIn(t *testing.T, dir string) []string {
	var out []string
	err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && strings.HasSuffix(p, ".json") {
			out = append(out, p)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

func permutations(list []string) [][]string {
	if len(list) <= 1 {
		return [][]string{list}
	}
	var out [][]string
	for i, x := range list {
		rest := append(append([]string{}, list[:i]...), list[i+1:]...)
		for _, p := range permutations(rest) {
			out = append(out, append([]string{x}, p...))
		}
	}
	return out
}

// deliveries folds the case's logs in every way the suite asks for.
func deliveries(c confCase, r *rand.Rand) map[string]*Obj {
	out := map[string]*Obj{}
	events := allEvents(c)
	{
		f := NewFolder()
		f.Every = 3
		for _, ev := range fresh(events) {
			f.Add([]*Event{ev})
		}
		out["one at a time, as listed"] = f.State
	}
	if len(c.ids) <= 4 {
		for _, order := range permutations(c.ids) {
			f := NewFolder()
			for _, d := range order {
				f.Add(fresh(c.logs[d]))
			}
			out["log by log: "+strings.Join(order, ", ")] = f.State
		}
	}
	{
		f := NewFolder()
		twice := fresh(events)
		for i := len(twice) - 1; i >= 0; i-- {
			f.Add([]*Event{twice[i]})
		}
		for _, ev := range fresh(events) {
			f.Add([]*Event{ev})
		}
		out["every event twice, newest first"] = f.State
	}
	{
		f := NewFolder()
		for _, d := range c.ids {
			l := fresh(c.logs[d])
			f.Add(l[:len(l)/2])
		}
		for _, d := range c.ids {
			l := fresh(c.logs[d])
			f.Add(l[len(l)/2:])
		}
		out["each log's first half, then the rest"] = f.State
	}
	{
		sorted := fresh(events)
		sort.SliceStable(sorted, func(i, j int) bool { return Compare(sorted[i], sorted[j]) < 0 })
		// At every point of a small history, as the Node runner does; half way otherwise.
		points := []int{len(sorted) / 2}
		if len(sorted) <= 30 {
			points = nil
			for i := 1; i <= len(sorted); i++ {
				points = append(points, i)
			}
		}
		for _, pos := range points {
			pre := NewFolder()
			pre.Load(fresh(sorted)[:pos])
			// Written out and read back, as a checkpoint on disk is.
			back, err := Decode(Marshal(pre.State))
			if err != nil {
				panic(err)
			}
			f := NewFolder()
			f.LoadFrom(fresh(sorted), pos, back.(*Obj))
			out[fmt.Sprintf("from a checkpoint at %d", pos)] = f.State
		}
	}
	if r != nil {
		f := NewFolder()
		f.Every = 7
		pool := fresh(events)
		for len(pool) > 0 {
			n := 1 + r.Intn(min(len(pool), 6))
			batch := []*Event{}
			for i := 0; i < n; i++ {
				j := r.Intn(len(pool))
				batch = append(batch, pool[j])
				if r.Intn(4) > 0 {
					pool = append(pool[:j], pool[j+1:]...)
				}
				if len(pool) == 0 {
					break
				}
			}
			f.Add(batch)
		}
		out["random batches with duplicates"] = f.State
	}
	return out
}

func scratch(events []*Event) *Obj {
	f := NewFolder()
	f.Load(fresh(events))
	return f.State
}

func TestConformanceCases(t *testing.T) {
	for _, file := range casesIn(t, filepath.Join(specDir, "cases")) {
		c := readCase(t, file)
		rel, _ := filepath.Rel(filepath.Join(specDir, "cases"), file)
		t.Run(rel, func(t *testing.T) { checkCase(t, c, rand.New(rand.NewSource(1))) })
	}
}

func TestConformanceRandom(t *testing.T) {
	files := casesIn(t, filepath.Join(specDir, "random"))
	if len(files) == 0 {
		t.Fatal("no random scenarios")
	}
	for i, file := range files {
		c := readCase(t, file)
		t.Run(filepath.Base(file), func(t *testing.T) { checkCase(t, c, rand.New(rand.NewSource(int64(i+1)))) })
	}
}

// checkCase folds a case every way and checks each against its hash and expectations.
func checkCase(t *testing.T, c confCase, r *rand.Rand) {
	t.Helper()
	want := scratch(allEvents(c))
	if got := Hash(want); got != c.hash {
		t.Errorf("hash %s, want %s\n%s", got, c.hash, Canonical(want))
	}
	for name, state := range deliveries(c, r) {
		if Canonical(state) != Canonical(want) {
			t.Errorf("%s: a different state\n got %s\nwant %s", name, Canonical(state), Canonical(want))
		}
	}
	checkExpect(t, c, want)
	for i, x := range c.queries {
		q := x.(*Obj)
		now, zone := c.now, c.zone
		if q.Has("now") {
			now = q.Get("now")
		}
		if z := q.Str("zone"); z != "" {
			zone = z
		}
		matchValue(t, fmt.Sprintf("query %d (%s)", i+1, q.Str("read")), q.Get("expect"), askRead(want, q, now, zone, ""))
	}
}

// askRead answers a query as spec/conformance/reads.js does: a read of state
// as of now (ISO time or milliseconds) on a device in zone. A refusal is
// answered { error, code }.
func askRead(state *Obj, q *Obj, now any, zone, device string) any {
	ms, ok := now.(float64)
	if !ok {
		t, _ := parseTime(now)
		ms = float64(t)
	}
	if zone == "" {
		zone = "UTC"
	}
	r := Reader{State: state, Now: int64(ms), Here: zone, Device: device}
	text := func(k string) string {
		s, _ := q.Get(k).(string)
		return s
	}
	var answer any
	var err error
	switch q.Str("read") {
	case "habits":
		answer = r.ListHabits(truthy(q.Get("archived")))
	case "habit":
		answer, err = r.Habit(q.Get("id"))
	case "habit.history":
		answer, err = r.HabitHistory(q.Get("id"), text("from"), text("to"))
	case "aspirations":
		answer, err = r.ListAspirations(q.Get("stage"), q.Get("faded"))
	case "aspiration":
		answer, err = r.Aspiration(q.Get("id"))
	case "aspiration.preview":
		answer, err = r.PreviewExpress(q.Get("text"))
	case "tuning":
		answer = r.TuningView()
	case "questions":
		answer = r.QuestionsDue()
	default:
		panic("unknown read " + q.Str("read"))
	}
	if err != nil {
		out := NewObj("error", err.Error())
		if c, ok := err.(*CodedError); ok && c.Code != "" {
			out.Set("code", c.Code)
		}
		return out
	}
	return answer
}

// ---------- expectations ----------

func checkExpect(t *testing.T, c confCase, state *Obj) {
	t.Helper()
	e := c.expect
	if e == nil {
		return
	}
	parts := map[string]string{"tasks": "todos.todos", "habits": "habits.habits", "aspirations": "aspirations.aspirations"}
	for _, k := range []string{"tasks", "habits", "aspirations"} {
		if e.Has(k) {
			matchValue(t, k, e.Get(k), pathIn(state, parts[k]))
		}
	}
	for _, x := range e.Arr("activity") {
		want := x.(*Obj)
		id := want.Int("id")
		task := findTask(state.Obj("todos").Arr("todos"), id)
		if task == nil {
			t.Errorf("activity: no task #%d", id)
			continue
		}
		matchValue(t, fmt.Sprintf("activity of #%d", id), want.Get("activity"), task.Get("activity"))
	}
	if s := e.Obj("state"); s != nil {
		for _, p := range s.Keys() {
			matchValue(t, p, s.Get(p), pathIn(state, p))
		}
	}
	if o := e.Obj("outcomes"); o != nil {
		outcomes := state.Obj("meta").Obj("outcomes")
		for _, uid := range o.Keys() {
			got := "applied"
			if x := outcomes.Obj(uid); x != nil {
				got = x.Str("outcome")
			}
			if got != o.Str(uid) {
				t.Errorf("outcome of %s: %s, want %s", uid, got, o.Str(uid))
			}
		}
	}
}

func pathIn(v any, p string) any {
	for _, k := range strings.Split(p, ".") {
		switch x := v.(type) {
		case *Obj:
			v = x.Get(k)
		case []any:
			if k == "length" {
				v = float64(len(x))
				continue
			}
			var i int
			if _, err := fmt.Sscan(k, &i); err != nil || i >= len(x) {
				return nil
			}
			v = x[i]
		default:
			return nil
		}
	}
	return v
}

// matchValue: an expected object is matched on the fields it gives (an empty
// one expects an empty one); a list in order and in full.
func matchValue(t *testing.T, where string, want, got any) {
	t.Helper()
	switch w := want.(type) {
	case *Obj:
		g, ok := got.(*Obj)
		if !ok {
			t.Errorf("%s: %s, want an object like %s", where, Canonical(got), Canonical(want))
			return
		}
		if w.Len() == 0 && g.Len() != 0 {
			t.Errorf("%s: %s, want {}", where, Canonical(got))
		}
		for _, k := range w.Keys() {
			matchValue(t, where+"."+k, w.Get(k), g.Get(k))
		}
	case []any:
		g, ok := got.([]any)
		if !ok || len(g) != len(w) {
			t.Errorf("%s: %s, want %s", where, Canonical(got), Canonical(want))
			return
		}
		for i := range w {
			matchValue(t, fmt.Sprintf("%s.%d", where, i), w[i], g[i])
		}
	default:
		if !Same(want, got) {
			t.Errorf("%s: %s, want %s", where, Canonical(got), Canonical(want))
		}
	}
}

// ---------- against Node ----------

// The Node side of TestAgainstNode: for each seed, the scenario generate.js
// makes, and reads.js's answers to every read of it at two moments, one line each.
const nodeScript = `
const root = process.argv[1];
const seeds = JSON.parse(process.argv[2]);
const G = await import(root + '/spec/conformance/generate.js');
const { ask } = await import(root + '/spec/conformance/reads.js');
const { canonical } = await import(root + '/src/fold.js');
const ZONES = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Tokyo'];
const TEXTS = ['read more', 'run in the morning', 'type faster', 'learn piano', 'cook at home', 'run more', 'drink water', 'I would like to', ''];
for (const seed of seeds) {
  const sc = G.scenario(seed);
  const s = sc.state;
  const queries = [
    { read: 'habits' }, { read: 'habits', archived: true },
    ...s.habits.habits.flatMap((h) => [{ read: 'habit', id: h.id }, { read: 'habit.history', id: h.id }]),
    { read: 'habit', id: 999 },
    { read: 'aspirations' }, { read: 'aspirations', stage: 'all' }, { read: 'aspirations', stage: 'wish' }, { read: 'aspirations', stage: 'wish', faded: true },
    { read: 'aspirations', stage: 'nonsense' },
    ...s.aspirations.aspirations.map((a) => ({ read: 'aspiration', id: a.id })),
    { read: 'aspiration', id: '#999' },
    ...TEXTS.map((text) => ({ read: 'aspiration.preview', text })),
    { read: 'tuning' }, { read: 'questions' },
  ];
  const last = Math.max(...Object.values(sc.logs).flat().map((e) => e.t));
  const moments = [last + 2 * 3600e3, last + 9 * 86400e3].map((now, i) => ({ now, zone: ZONES[(seed + i) % ZONES.length] }));
  const answers = moments.map((m) => queries.map((q) => canonical(ask(s, q, m))));
  console.log(JSON.stringify({ seed, hash: sc.hash, logs: sc.logs, queries, moments, answers }));
}
`

// TestAgainstNode: fresh random scenarios, folded here and by Node, must reach
// the same state and answer every read the same. Forty fixed seeds, and three
// new ones each run (a failure names its seed); CONFORMANCE_SEEDS asks for others.
func TestAgainstNode(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed: Go's answers can't be compared with the reference's")
	}
	seeds := []int{}
	for s := 101; s <= 140; s++ {
		seeds = append(seeds, s)
	}
	first := 100000 + rand.Intn(1000000)
	seeds = append(seeds, first, first+1, first+2)
	// CONFORMANCE_SEEDS=201-700 runs those instead, for a longer look.
	if span := os.Getenv("CONFORMANCE_SEEDS"); span != "" {
		var from, to int
		if _, err := fmt.Sscanf(span, "%d-%d", &from, &to); err != nil {
			t.Fatalf("CONFORMANCE_SEEDS=%s: want from-to", span)
		}
		seeds = nil
		for s := from; s <= to; s++ {
			seeds = append(seeds, s)
		}
	}
	root, _ := filepath.Abs(filepath.Join(specDir, "..", ".."))
	tmp := t.TempDir()
	cmd := exec.Command(node, "--input-type=module", "-e", nodeScript, "file://"+filepath.ToSlash(root), string(Marshal(intList(seeds))))
	cmd.Env = append(os.Environ(), "TODO_DATA_FILE="+filepath.Join(tmp, "data", "todos.json"), "TODOS_USER_DATA="+filepath.Join(tmp, "user"))
	out, err := cmd.Output()
	if err != nil {
		var stderr string
		if x, ok := err.(*exec.ExitError); ok {
			stderr = string(x.Stderr)
		}
		t.Fatalf("node: %v\n%s", err, stderr)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) != len(seeds) {
		t.Fatalf("node answered %d of %d seeds", len(lines), len(seeds))
	}
	for _, line := range lines {
		v, err := Decode([]byte(line))
		if err != nil {
			t.Fatal(err)
		}
		sc := v.(*Obj)
		t.Run(fmt.Sprintf("seed %s", jsString(sc.Get("seed"))), func(t *testing.T) {
			var events []*Event
			logs := sc.Obj("logs")
			for _, d := range logs.Keys() {
				for _, x := range logs.Arr(d) {
					ev, err := EventFrom(x.(*Obj))
					if err != nil {
						t.Fatal(err)
					}
					events = append(events, ev)
				}
			}
			state := scratch(events)
			if got := Hash(state); got != sc.Str("hash") {
				t.Fatalf("hash %s, want %s", got, sc.Str("hash"))
			}
			queries := sc.Arr("queries")
			for m, x := range sc.Arr("moments") {
				moment := x.(*Obj)
				answers := sc.Arr("answers")[m].([]any)
				for i, q := range queries {
					got := Canonical(askRead(state, q.(*Obj), moment.Get("now"), moment.Str("zone"), ""))
					if got != answers[i] {
						t.Errorf("%s at %s in %s:\n got %s\nwant %s", Canonical(q), ISO(int64(moment.Num("now"))), moment.Str("zone"), got, answers[i])
					}
				}
			}
		})
	}
}
