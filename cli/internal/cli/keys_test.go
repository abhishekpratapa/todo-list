package cli

// A task's key (API revision 11) from the command line: `todos ls --key`,
// `todos edit --key`, and `todos add` with field flags, against an app that
// speaks the revision and one that doesn't.

import (
	"encoding/json"
	"strings"
	"testing"

	"todos/internal/fakeserver"
)

// keyed makes a harness whose app speaks API revision rev, with a task that
// has a key, a done one that has another, and one with none.
func keyed(t *testing.T, rev int) *harness {
	t.Helper()
	h := newHarness(t, false, true)
	h.fake.Configure(func(s *fakeserver.Server) { s.Revision = rev })
	h.fake.Add("Reply to Raguram", func(t *fakeserver.Task) { t.Key = str("mail-1799123456789012345") })
	h.fake.Add("Reply to Mom", func(t *fakeserver.Task) { t.Status, t.Key = "done", str("imessage-;-;+1 555, 0100") })
	h.fake.Add("No key")
	return h
}

// posted is the body of every change of method to path the app received.
func posted(t *testing.T, h *harness, method, path string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, r := range h.fake.Requests() {
		if r.Method == method && r.Path == path {
			var body map[string]any
			if err := json.Unmarshal([]byte(r.Body), &body); err != nil {
				t.Fatalf("%s %s: %v %q", method, path, err, r.Body)
			}
			out = append(out, body)
		}
	}
	return out
}

func TestListByKey(t *testing.T) {
	h := keyed(t, 11)
	if code := h.run("ls", "--key", "mail-1799123456789012345"); code != 0 || strings.Join(titles(h.out.String()), ", ") != "Reply to Raguram" {
		t.Fatalf("ls --key: exit %d %q %q", code, h.out.String(), h.err.String())
	}
	if q := asked(h, "/api/v1/tasks?"); len(q) != 1 || !strings.Contains(q[0], "key=mail-1799123456789012345") {
		t.Errorf("the key goes to the app: %v", q)
	}
	// One key, commas and all; a done task only when the status takes it.
	if code := h.run("ls", "--key", "imessage-;-;+1 555, 0100"); code != 0 || len(titles(h.out.String())) != 0 {
		t.Errorf("a done task isn't open: exit %d %q", code, h.out.String())
	}
	if code := h.run("ls", "--all", "--key", "imessage-;-;+1 555, 0100"); code != 0 || strings.Join(titles(h.out.String()), ", ") != "Reply to Mom" {
		t.Errorf("ls --all --key: exit %d %q %q", code, h.out.String(), h.err.String())
	}
	if code := h.run("ls", "--key", "mail-1799"); code != 0 || len(titles(h.out.String())) != 0 {
		t.Errorf("a prefix is not the key: %q", h.out.String())
	}
	if code := h.run("ls", "--key", " "); code != ExitUsage {
		t.Errorf("an empty key: exit %d", code)
	}

	// An app from before keys would ignore the filter and list everything.
	old := keyed(t, 10)
	if code := old.run("ls", "--key", "mail-1799123456789012345"); code != ExitVersion || !strings.Contains(old.err.String(), "lists by key (--key) need a newer Todos app") {
		t.Errorf("revision 10: exit %d %q", code, old.err.String())
	}
	if q := asked(old, "/api/v1/tasks?"); len(q) != 0 {
		t.Errorf("revision 10 was asked for %v", q)
	}
}

func TestEditKey(t *testing.T) {
	h := keyed(t, 11)
	if code := h.run("edit", "3", "--key", " todo-3 "); code != 0 {
		t.Fatalf("edit --key: exit %d %q", code, h.err.String())
	}
	if got, _ := h.fake.Task(3); got.Key == nil || *got.Key != "todo-3" {
		t.Fatalf("set: %+v", got.Key)
	}
	if b := posted(t, h, "PATCH", "/api/v1/tasks/3"); len(b) != 1 || b[0]["key"] != " todo-3 " || len(b[0]) != 1 {
		t.Errorf("sent: %+v", b)
	}

	// A key another task has, done or not, is refused with the app's own words.
	if code := h.run("edit", "3", "--key", "imessage-;-;+1 555, 0100"); code != ExitUsage ||
		!strings.Contains(h.err.String(), `#2 "Reply to Mom" already has the key "imessage-;-;+1 555, 0100". A key names one task.`) {
		t.Errorf("a key another has: exit %d %q", code, h.err.String())
	}
	if got, _ := h.fake.Task(3); *got.Key != "todo-3" {
		t.Errorf("refused, it keeps its own: %q", *got.Key)
	}

	if code := h.run("edit", "3", "--key", ""); code != 0 {
		t.Fatalf("edit --key \"\": exit %d %q", code, h.err.String())
	}
	if got, _ := h.fake.Task(3); got.Key != nil {
		t.Errorf("cleared: %q", *got.Key)
	}

	old := keyed(t, 10)
	if code := old.run("edit", "3", "--key", "todo-3"); code != ExitVersion || !strings.Contains(old.err.String(), "keys (--key) need a newer Todos app") {
		t.Errorf("revision 10: exit %d %q", code, old.err.String())
	}
	if b := posted(t, old, "PATCH", "/api/v1/tasks/3"); len(b) != 0 {
		t.Errorf("revision 10 was sent %+v", b)
	}
}

func TestAddWithFields(t *testing.T) {
	h := keyed(t, 11)
	h.App.In = strings.NewReader("From the thread.\n")

	// --title is the title as given: nothing in it is read.
	if code := h.run("add", "--title", "Reply to #2 by fri !low", "--key", "mail-42", "--tags", "mail, followup", "--link", "https://example.com/a",
		"--link", "https://example.com/b", "--notes", "-", "--priority", "high"); code != 0 {
		t.Fatalf("add --title: exit %d %q", code, h.err.String())
	}
	if p := posted(t, h, "POST", "/api/v1/capture/preview"); len(p) != 0 {
		t.Errorf("--title is not read: %+v", p)
	}
	sent := posted(t, h, "POST", "/api/v1/tasks")
	want := `{"key":"mail-42","links":["https://example.com/a","https://example.com/b"],"notes":"From the thread.","priority":"high","tags":["mail","followup"],"title":"Reply to #2 by fri !low"}`
	if got, _ := json.Marshal(sent); len(sent) != 1 || string(got) != "["+want+"]" {
		t.Fatalf("sent %s, want %s", got, want)
	}
	if got := strings.TrimSpace(h.out.String()); !strings.HasPrefix(got, "4\t") {
		t.Errorf("printed %q", got)
	}
	made, _ := h.fake.Task(4)
	if made.Title != "Reply to #2 by fri !low" || made.Due != nil || *made.Key != "mail-42" || len(made.Links) != 2 || made.Notes != "From the thread." {
		t.Errorf("made %+v", made)
	}

	// A line is read by the app, and then made with one POST /tasks; the flags win.
	if code := h.run("add", "Call", "the", "bank", "fri", "!high", "#home", "--priority", "low", "--key", "bank-1", "--json"); code != 0 {
		t.Fatalf("add a line with flags: exit %d %q", code, h.err.String())
	}
	if p := posted(t, h, "POST", "/api/v1/capture/preview"); len(p) != 1 || p[0]["text"] != "Call the bank fri !high #home" {
		t.Errorf("preview: %+v", p)
	}
	if c := posted(t, h, "POST", "/api/v1/capture"); len(c) != 0 {
		t.Errorf("not captured: %+v", c)
	}
	sent = posted(t, h, "POST", "/api/v1/tasks")
	if last := sent[len(sent)-1]; len(sent) != 2 || last["title"] != "Call the bank" || last["priority"] != "low" || last["project"] != "home" || last["due"] == nil || last["key"] != "bank-1" {
		t.Errorf("sent %+v", sent)
	}
	var answer struct {
		Task struct {
			ID                   int
			Title, Key, Priority string
		}
		Parsed struct{ Title string }
	}
	if err := json.Unmarshal(h.out.Bytes(), &answer); err != nil || answer.Task.ID != 5 || answer.Task.Key != "bank-1" || answer.Task.Priority != "low" || answer.Parsed.Title != "Call the bank" {
		t.Errorf("--json: %v %s", err, h.out.String())
	}

	// A key another task has is refused, with the app's words, and nothing is made.
	if code := h.run("add", "--title", "Again", "--key", "mail-1799123456789012345"); code != ExitUsage ||
		!strings.Contains(h.err.String(), `#1 "Reply to Raguram" already has the key "mail-1799123456789012345". A key names one task.`) {
		t.Errorf("a second task with the key: exit %d %q", code, h.err.String())
	}
	if n := len(h.fake.Tasks()); n != 5 {
		t.Errorf("%d tasks", n)
	}

	// What can't be asked for.
	for _, args := range [][]string{
		{"add", "--title", "Call", "the bank"},
		{"add", "--key", "k"},
		{"add", "-", "--key", "k"},
		{"add", "Call the bank", "--priority", "urgent"},
		{"add", "--title", " "},
	} {
		if code := h.run(args...); code != ExitUsage {
			t.Errorf("%v: exit %d %q", args, code, h.err.String())
		}
	}

	// Without field flags, add is as it was: the line captured.
	if code := h.run("add", "Post letter fri"); code != 0 {
		t.Fatalf("add a line: exit %d %q", code, h.err.String())
	}
	if c := posted(t, h, "POST", "/api/v1/capture"); len(c) != 1 {
		t.Errorf("captured: %+v", c)
	}

	// An app from before keys is not sent the task at all.
	old := keyed(t, 10)
	if code := old.run("add", "--title", "Reply", "--key", "mail-42"); code != ExitVersion || !strings.Contains(old.err.String(), "keys (--key) need a newer Todos app") {
		t.Errorf("revision 10: exit %d %q", code, old.err.String())
	}
	if b := posted(t, old, "POST", "/api/v1/tasks"); len(b) != 0 {
		t.Errorf("revision 10 was sent %+v", b)
	}
	// Other field flags work with it.
	if code := old.run("add", "--title", "Reply to #2", "--tags", "mail"); code != 0 {
		t.Errorf("revision 10, --title: exit %d %q", code, old.err.String())
	}
}

func TestAddWithFieldsIsNeverSavedForLater(t *testing.T) {
	h, g, spawned := paired(t, false)
	h.fake.Configure(func(s *fakeserver.Server) { s.Revision = 11 })
	g.Shut()
	if code := h.run("add", "Call the bank fri", "--key", "bank-1"); code != ExitUnreachable {
		t.Errorf("unreachable: exit %d %q %q", code, h.out.String(), h.err.String())
	}
	if items := h.queued(t); len(items) != 0 || len(*spawned) != 0 {
		t.Errorf("saved for later: %+v %v", items, *spawned)
	}
}

func TestNextOccurrenceDoesNotTakeTheKey(t *testing.T) {
	h := keyed(t, 11)
	h.fake.Add("Water plants", func(t *fakeserver.Task) { t.Repeat, t.Key = str("weekly"), str("plants") })
	if code := h.run("done", "4"); code != 0 {
		t.Fatalf("done: exit %d %q", code, h.err.String())
	}
	done, _ := h.fake.Task(4)
	next, ok := h.fake.Task(5)
	if !ok || next.Title != "Water plants" || next.Key != nil || done.Key == nil || *done.Key != "plants" {
		t.Errorf("the key stays with the one done: %+v / %+v", done.Key, next)
	}
	if code := h.run("ls", "--all", "--key", "plants"); code != 0 || len(titles(h.out.String())) != 1 {
		t.Errorf("one task has it: %q", h.out.String())
	}
}
