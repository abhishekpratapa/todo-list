package fold

// The conformance suite (spec/conformance/, docs/SYNC.md section 22), run by
// the Go fold. Every case is folded in every way a device might come to hold
// its events: one at a time as listed, log by log in every order, every event
// twice, half and half, from a checkpoint written out and read back. All must
// reach the same state, which must meet the case's expectations and its hash.
//
// Until habits and aspirations are folded here (phase 6), a case or random
// scenario holding their events can't reach the whole state's hash. For those,
// the tasks part of the state (the todos, and what the history knows about
// tasks) is checked against what the Node fold, the reference, makes of the
// same events, worked out by running it. That needs `node`; without it those
// are skipped and say so.

import (
	"encoding/json"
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
	name   string
	about  string
	hash   string
	expect *Obj
	logs   map[string][]*Event
	ids    []string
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
	c := confCase{name: strings.TrimSuffix(filepath.Base(file), ".json"), about: doc.Str("about"), hash: doc.Str("hash"), expect: doc.Obj("expect"), logs: map[string][]*Event{}}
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
		pos := len(sorted) / 2
		pre := NewFolder()
		pre.Load(sorted[:pos])
		// Written out and read back, as a checkpoint on disk is.
		back, err := Decode(Marshal(pre.State))
		if err != nil {
			panic(err)
		}
		f := NewFolder()
		f.LoadFrom(sorted, pos, back.(*Obj))
		out["from a checkpoint half way"] = f.State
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

// usesDeferred says whether the case holds an event this build doesn't fold yet.
func usesDeferred(events []*Event) bool {
	for _, e := range events {
		if deferred(e.K) {
			return true
		}
	}
	return false
}

func TestConformanceCases(t *testing.T) {
	var partial []confCase
	for _, file := range casesIn(t, filepath.Join(specDir, "cases")) {
		c := readCase(t, file)
		rel, _ := filepath.Rel(filepath.Join(specDir, "cases"), file)
		if usesDeferred(allEvents(c)) {
			c.name = rel
			partial = append(partial, c)
			continue
		}
		t.Run(rel, func(t *testing.T) {
			want := scratch(allEvents(c))
			if got := Hash(want); got != c.hash {
				t.Errorf("hash %s, want %s\n%s", got, c.hash, Canonical(want))
			}
			for name, state := range deliveries(c, rand.New(rand.NewSource(1))) {
				if Canonical(state) != Canonical(want) {
					t.Errorf("%s: a different state\n got %s\nwant %s", name, Canonical(state), Canonical(want))
				}
			}
			checkExpect(t, c, want)
		})
	}
	t.Run("tasks part, against Node", func(t *testing.T) {
		checkAgainstNode(t, partial, false)
	})
}

func TestConformanceRandom(t *testing.T) {
	var scenarios []confCase
	for _, file := range casesIn(t, filepath.Join(specDir, "random")) {
		c := readCase(t, file)
		c.name = filepath.Base(file)
		scenarios = append(scenarios, c)
	}
	if len(scenarios) == 0 {
		t.Fatal("no random scenarios")
	}
	checkAgainstNode(t, scenarios, true)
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

// ---------- the tasks part, against Node ----------

// TasksPart is what the state says about tasks: the todos part whole, and the
// history's notes on tasks. Habits and aspirations are left out.
func TasksPart(state *Obj, kinds map[string]string) *Obj {
	meta := state.Obj("meta")
	aliases := NewObj()
	for _, k := range meta.Obj("aliases").Keys() {
		if strings.Contains(k, ":task:") {
			aliases.Set(k, meta.Obj("aliases").Get(k))
		}
	}
	outcomes := NewObj()
	for _, uid := range meta.Obj("outcomes").Keys() {
		if k := kinds[uid]; strings.HasPrefix(k, "task.") || k == "import.task" {
			outcomes.Set(uid, meta.Obj("outcomes").Get(uid))
		}
	}
	return NewObj(
		"todos", state.Get("todos"),
		"hub", meta.Get("hub"), "names", meta.Get("names"),
		"deleted", meta.Get("deleted"), "conflicts", meta.Get("conflicts"), "setBy", meta.Get("setBy"),
		"nextOf", meta.Get("nextOf"), "aliases", aliases, "outcomes", outcomes,
	)
}

// The same, worked out by the Node fold. It prints one line per scenario.
const nodeScript = `
import fs from 'node:fs';
const root = process.argv[1];
const { Folder, canonical } = await import(root + '/src/fold.js');
for (const m of ['store', 'habits', 'aspirations', 'tuning', 'feedback', 'projection']) await import(root + '/src/' + m + '.js');
const files = JSON.parse(fs.readFileSync(0, 'utf8'));
for (const logs of files) {
  const events = Object.values(logs).flat();
  const kinds = Object.fromEntries(events.map((e) => [e.d + ':' + e.s, e.k]));
  const f = new Folder();
  f.load(events);
  const s = f.state;
  const m = s.meta;
  const pick = (o, keep) => Object.fromEntries(Object.entries(o).filter(([k]) => keep(k)));
  const part = {
    todos: s.todos, hub: m.hub, names: m.names, deleted: m.deleted, conflicts: m.conflicts, setBy: m.setBy, nextOf: m.nextOf,
    aliases: pick(m.aliases, (k) => k.includes(':task:')),
    outcomes: pick(m.outcomes, (uid) => (kinds[uid] ?? '').startsWith('task.') || kinds[uid] === 'import.task'),
  };
  console.log(canonical(part));
}
`

func nodeParts(t *testing.T, cases []confCase) []string {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed: the tasks part can't be checked against the Node fold")
	}
	root, _ := filepath.Abs(filepath.Join(specDir, "..", ".."))
	tmp := t.TempDir()
	var input []any
	for _, c := range cases {
		logs := NewObj()
		for _, d := range c.ids {
			var list []any
			for _, e := range c.logs[d] {
				list = append(list, e.M)
			}
			logs.Set(d, list)
		}
		input = append(input, logs)
	}
	cmd := exec.Command(node, "--input-type=module", "-e", nodeScript, "file://"+filepath.ToSlash(root))
	cmd.Env = append(os.Environ(), "TODO_DATA_FILE="+filepath.Join(tmp, "data", "todos.json"), "TODOS_USER_DATA="+filepath.Join(tmp, "user"))
	cmd.Stdin = strings.NewReader(string(Marshal(input)))
	outBytes, err := cmd.Output()
	if err != nil {
		var stderr string
		if x, ok := err.(*exec.ExitError); ok {
			stderr = string(x.Stderr)
		}
		t.Fatalf("node: %v\n%s", err, stderr)
	}
	lines := strings.Split(strings.TrimSpace(string(outBytes)), "\n")
	if len(lines) != len(cases) {
		t.Fatalf("node gave %d answers for %d cases", len(lines), len(cases))
	}
	return lines
}

func checkAgainstNode(t *testing.T, cases []confCase, random bool) {
	if len(cases) == 0 {
		return
	}
	want := nodeParts(t, cases)
	for i, c := range cases {
		kinds := map[string]string{}
		for _, e := range allEvents(c) {
			kinds[e.UID()] = e.K
		}
		t.Run(c.name, func(t *testing.T) {
			var r *rand.Rand
			if random {
				r = rand.New(rand.NewSource(int64(i + 1)))
			}
			states := deliveries(c, r)
			states["at once"] = scratch(allEvents(c))
			for name, state := range states {
				got := Canonical(TasksPart(state, kinds))
				if got != want[i] {
					t.Errorf("%s: the tasks part differs from Node's\n got %s\nwant %s", name, got, want[i])
				}
			}
		})
	}
}

var _ = json.Marshal
