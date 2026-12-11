package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"todos/internal/hubsync"
	"todos/internal/store"
)

// A device's API, with sync never set up: everything answered from its own fold.

func newServer(t *testing.T) *Server {
	t.Helper()
	s, err := store.Open(t.TempDir(), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	loc, _ := time.LoadLocation("America/Los_Angeles")
	s.Loc, s.Zone = loc, "America/Los_Angeles"
	now := time.Date(2026, 12, 9, 22, 20, 0, 0, time.UTC) // 2:20 PM there, a Wednesday
	s.Now = func() time.Time { return now }
	return New(s, hubsync.New(s, "this laptop"), "test")
}

type answer struct {
	status int
	header http.Header
	body   map[string]any
}

func (a answer) task() map[string]any { return a.body["task"].(map[string]any) }

func call(t *testing.T, srv *Server, method, path, body string, headers ...string) answer {
	t.Helper()
	req := httptest.NewRequest(method, "http://todos"+path, strings.NewReader(body))
	if strings.HasPrefix(body, "{") && !strings.HasPrefix(path, "/api/v1/capture") {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	a := answer{status: rec.Code, header: rec.Header()}
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &a.body); err != nil {
			t.Fatalf("%s %s: %v: %s", method, path, err, rec.Body.String())
		}
	}
	return a
}

func code(a answer) string {
	e, _ := a.body["error"].(map[string]any)
	s, _ := e["code"].(string)
	return s
}

func TestTasks(t *testing.T) {
	srv := newServer(t)

	if a := call(t, srv, "GET", "/health", ""); a.status != 200 || a.body["status"] != "ok" {
		t.Fatalf("health: %+v", a)
	}
	info := call(t, srv, "GET", "/api/v1/info", "")
	if info.body["role"] != "device" || info.body["layout"] != 1.0 {
		t.Fatalf("info: %+v", info.body)
	}

	// Made here, numbered provisionally: id -1, named ~1.
	a := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Buy milk","due":"tomorrow","subtasks":["semi","oat"]}`, "X-Todos-Client", "a test")
	if a.status != 201 || a.task()["id"] != -1.0 || a.task()["ref"] != "~1" || a.task()["due"] != "2026-12-10" {
		t.Fatalf("create: %d %+v", a.status, a.body)
	}
	if a.header.Get("ETag") != `"1"` || a.header.Get("Location") != "/api/v1/tasks/~1" {
		t.Fatalf("headers: %v", a.header)
	}
	activity := a.task()["activity"].([]any)[0].(map[string]any)
	if activity["via"] != "a test" {
		t.Fatalf("via: %+v", activity)
	}

	// Either name leads to it.
	for _, ref := range []string{"~1", "-1", "%7E1"} {
		if a := call(t, srv, "GET", "/api/v1/tasks/"+ref, ""); a.status != 200 || a.task()["title"] != "Buy milk" {
			t.Fatalf("%s: %d %+v", ref, a.status, a.body)
		}
	}

	// A change says which revision it changes.
	if a := call(t, srv, "PATCH", "/api/v1/tasks/~1", `{"priority":"high"}`); a.status != 428 {
		t.Fatalf("no revision: %d", a.status)
	}
	if a := call(t, srv, "PATCH", "/api/v1/tasks/~1", `{"priority":"high"}`, "If-Match", `"7"`); a.status != 409 || code(a) != "conflict" {
		t.Fatalf("stale: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "PATCH", "/api/v1/tasks/~1", `{"priority":"high"}`, "If-Match", `"1"`); a.status != 200 || a.task()["priority"] != "high" {
		t.Fatalf("patch: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "PATCH", "/api/v1/tasks/~1", `{"colour":"red","rev":2}`); a.status != 400 || code(a) != "unknown_field" {
		t.Fatalf("unknown field: %d %+v", a.status, a.body)
	}

	// The same key makes a change once.
	for range 2 {
		if a := call(t, srv, "POST", "/api/v1/tasks/~1/comments", `{"text":"the blue one"}`, "Idempotency-Key", "key-00000001"); a.status != 201 {
			t.Fatalf("comment: %d %+v", a.status, a.body)
		}
	}
	act := call(t, srv, "GET", "/api/v1/tasks/~1/activity?kind=comment", "")
	if n := len(act.body["activity"].([]any)); n != 1 {
		t.Fatalf("%d comments", n)
	}
	if a := call(t, srv, "POST", "/api/v1/tasks/~1/comments", `{"text":"x"}`, "Idempotency-Key", "no"); a.status != 400 {
		t.Fatalf("bad key: %d", a.status)
	}

	// Capture, read as the app's quick capture reads it, as of when it was typed.
	c := call(t, srv, "POST", "/api/v1/capture", `{"text":"Call Bob fri 3pm !high","at":"2026-12-09T20:00:00Z"}`, "Content-Type", "application/json")
	if c.status != 201 || c.task()["due"] != "2026-12-11" || c.task()["remindAt"] != "2026-12-11T23:00:00.000Z" || c.task()["ref"] != "~2" {
		t.Fatalf("capture: %d %+v", c.status, c.body)
	}
	if p := call(t, srv, "POST", "/api/v1/capture/preview", "Paint the fence next week"); p.status != 200 || p.body["title"] != "Paint the fence" {
		t.Fatalf("preview: %+v", p.body)
	}

	// Done, with what that leaves.
	d := call(t, srv, "POST", "/api/v1/tasks/~1/complete", "")
	if d.status != 200 || d.task()["status"] != "done" || d.body["unblocked"] == nil {
		t.Fatalf("complete: %+v", d.body)
	}

	// Lists and views.
	list := call(t, srv, "GET", "/api/v1/tasks?status=all&sort=id", "")
	if list.body["total"] != 2.0 {
		t.Fatalf("list: %+v", list.body)
	}
	first := list.body["tasks"].([]any)[0].(map[string]any)
	if _, ok := first["activity"]; ok || first["comments"] == nil {
		t.Fatalf("a list's tasks are brief: %+v", first)
	}
	if a := call(t, srv, "GET", "/api/v1/tasks?sort=nonsense", ""); a.status != 400 {
		t.Fatalf("bad sort: %d", a.status)
	}
	for _, view := range []string{"/api/v1/due", "/api/v1/today", "/api/v1/summary"} {
		if a := call(t, srv, "GET", view, ""); a.status != 200 || a.body["date"] != "2026-12-09" {
			t.Fatalf("%s: %+v", view, a.body)
		}
	}

	// Deleted, listed, and restored.
	if a := call(t, srv, "DELETE", "/api/v1/tasks/~2", "", "If-Match", "*"); a.status != 204 {
		t.Fatalf("delete: %d", a.status)
	}
	gone := call(t, srv, "GET", "/api/v1/tasks?deleted=true", "")
	if gone.body["total"] != 1.0 {
		t.Fatalf("deleted: %+v", gone.body)
	}
	if a := call(t, srv, "POST", "/api/v1/tasks/~2/restore", ""); a.status != 200 || a.task()["title"] != "Call Bob" {
		t.Fatalf("restore: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/tasks/~2/restore", ""); a.status != 404 {
		t.Fatalf("restore twice: %d", a.status)
	}

	// Settling copies the task doesn't have.
	if a := call(t, srv, "POST", "/api/v1/tasks/~2/conflicts/1", `{"keep":true}`); a.status != 404 {
		t.Fatalf("no copy: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/tasks/~2/conflicts", `{"field":"due","keep":"current"}`); a.status != 400 {
		t.Fatalf("bad field: %d", a.status)
	}

	// Not here.
	if a := call(t, srv, "POST", "/api/v1/tasks/~2/claude-session", "{}"); a.status != 404 || code(a) != "not_here" {
		t.Fatalf("claude: %d", a.status)
	}
	if a := call(t, srv, "GET", "/api/v1/sync/hello", ""); a.status != 404 {
		t.Fatalf("a device is no hub: %d", a.status)
	}

	// Sync, never set up.
	st := call(t, srv, "GET", "/api/v1/sync/status", "")
	if st.body["state"] != "off" || st.body["line"] != "⇅ sync off" || st.body["unnumbered"] != 2.0 {
		t.Fatalf("status: %+v", st.body)
	}
	if a := call(t, srv, "POST", "/api/v1/sync/setup", `{"address":"http://192.168.1.4","token":"x"}`); a.status != 400 {
		t.Fatalf("setup over plain HTTP outside the tailnet: %d %+v", a.status, a.body)
	}
}

func TestClaudeSessionsAreCredited(t *testing.T) {
	srv := newServer(t)
	a := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Refactor"}`, "X-Todos-Claude-Session", "Claude Code · repo")
	if a.task()["createdBy"] != "Claude Code · repo" {
		t.Fatalf("by: %+v", a.task()["createdBy"])
	}
	b := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Other"}`, "X-Todos-Claude-Session", "Someone else")
	if b.task()["createdBy"] != "me" {
		t.Fatalf("by: %+v", b.task()["createdBy"])
	}
}

func TestRemindersWhenSyncIsOff(t *testing.T) {
	srv := newServer(t)
	var shown []string
	was := Notify
	Notify = func(title string) error { shown = append(shown, title); return nil }
	defer func() { Notify = was }()
	call(t, srv, "POST", "/api/v1/tasks", `{"title":"Soon","remindAt":"2026-12-09T22:19:00Z"}`)
	call(t, srv, "POST", "/api/v1/tasks", `{"title":"Due","remindAt":"2026-12-09T22:10:00Z"}`)
	if n := srv.Remind(); n != 1 || len(shown) != 1 || shown[0] != "Due" {
		t.Fatalf("shown %v", shown)
	}
	if srv.Remind() != 0 {
		t.Fatal("twice")
	}
	got := call(t, srv, "GET", "/api/v1/tasks/~2", "")
	if got.task()["remindedAt"] == nil {
		t.Fatal("not marked")
	}
}

// G-010: a reminder whose notification fails stays unmarked and is tried
// again, less and less often, and the failure is logged once.
func TestRemindersWhenTheNotifierFails(t *testing.T) {
	srv := newServer(t)
	now := srv.Store.Now()
	srv.Store.Now = func() time.Time { return now }
	var logged []string
	srv.Logf = func(format string, args ...any) { logged = append(logged, fmt.Sprintf(format, args...)) }
	var tries int
	broken := true
	was := Notify
	Notify = func(string) error {
		tries++
		if broken {
			return errors.New("no notification daemon")
		}
		return nil
	}
	defer func() { Notify = was }()
	call(t, srv, "POST", "/api/v1/tasks", `{"title":"Due","remindAt":"2026-12-09T22:10:00Z"}`)
	if n := srv.Remind(); n != 0 || tries != 1 {
		t.Fatalf("shown %d, tries %d", n, tries)
	}
	if got := call(t, srv, "GET", "/api/v1/tasks/~1", ""); got.task()["remindedAt"] != nil {
		t.Fatal("marked though it wasn't shown")
	}
	// Not before its retry: a minute, then two, then four.
	srv.Remind()
	if tries != 1 {
		t.Fatalf("tried again at once: %d", tries)
	}
	for i, wait := range []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute} {
		now = now.Add(wait - time.Second)
		srv.Remind()
		if tries != i+1 {
			t.Fatalf("retry %d came early: %d tries", i+1, tries)
		}
		now = now.Add(time.Second)
		srv.Remind()
		if tries != i+2 {
			t.Fatalf("retry %d didn't come: %d tries", i+1, tries)
		}
	}
	if len(logged) != 1 || !strings.Contains(logged[0], "no notification daemon") {
		t.Fatalf("logged %q", logged)
	}
	broken = false
	now = now.Add(8 * time.Minute)
	if n := srv.Remind(); n != 1 {
		t.Fatalf("shown %d once it works", n)
	}
	if got := call(t, srv, "GET", "/api/v1/tasks/~1", ""); got.task()["remindedAt"] == nil {
		t.Fatal("not marked once shown")
	}
	if len(logged) != 2 || !strings.Contains(logged[1], "again") {
		t.Fatalf("logged %q", logged)
	}
	if RemindRetry(1) != time.Minute || RemindRetry(3) != 4*time.Minute || RemindRetry(50) != time.Hour {
		t.Fatal("RemindRetry")
	}
}

// A task's key (revision 11): set on create and PATCH, found again with
// ?key=, one task's only, and not taken by a repeating task's next occurrence.
func TestTaskKeys(t *testing.T) {
	srv := newServer(t)
	if a := call(t, srv, "GET", "/api/v1/info", ""); a.body["apiVersion"].(map[string]any)["revision"] != 11.0 {
		t.Fatalf("revision: %+v", a.body)
	}
	a := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Reply to Raguram","key":" mail-1799, re: offer "}`)
	if a.status != 201 || a.task()["key"] != "mail-1799, re: offer" {
		t.Fatalf("create: %d %+v", a.status, a.body)
	}
	plain := call(t, srv, "POST", "/api/v1/tasks", `{"title":"No key"}`)
	if _, ok := plain.task()["key"]; ok {
		t.Fatalf("a task without a key has none at all: %+v", plain.task())
	}

	find := func(q string) []any {
		t.Helper()
		l := call(t, srv, "GET", "/api/v1/tasks?"+q, "")
		if l.status != 200 {
			t.Fatalf("%s: %d %+v", q, l.status, l.body)
		}
		return l.body["tasks"].([]any)
	}
	if got := find("key=mail-1799%2C+re%3A+offer"); len(got) != 1 || got[0].(map[string]any)["title"] != "Reply to Raguram" {
		t.Fatalf("by key: %+v", got)
	}
	if got := find("key=mail-1799"); len(got) != 0 {
		t.Fatalf("a prefix is not the key: %+v", got)
	}

	// Done, it is found only with a status that takes done tasks, and still holds its key.
	call(t, srv, "POST", "/api/v1/tasks/~1/complete", "")
	if got := find("key=mail-1799%2C+re%3A+offer"); len(got) != 0 {
		t.Fatalf("open only: %+v", got)
	}
	if got := find("status=all&key=mail-1799%2C+re%3A+offer"); len(got) != 1 {
		t.Fatalf("status=all: %+v", got)
	}
	dup := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Again","key":"mail-1799, re: offer"}`)
	if dup.status != 400 || dup.body["error"].(map[string]any)["message"] != `#-1 "Reply to Raguram" already has the key "mail-1799, re: offer". A key names one task.` {
		t.Fatalf("a second task with the key: %d %+v", dup.status, dup.body)
	}
	if a := call(t, srv, "PATCH", "/api/v1/tasks/~2", `{"key":"mail-1799, re: offer"}`, "If-Match", "*"); a.status != 400 {
		t.Fatalf("set to a key another has: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Bad","key":"two\nlines"}`); a.status != 400 {
		t.Fatalf("a key on two lines: %d", a.status)
	}

	// The next occurrence of a repeating task doesn't take its key.
	r := call(t, srv, "POST", "/api/v1/tasks", `{"title":"Water plants","due":"today","repeat":"weekly","key":"plants"}`)
	if r.status != 201 {
		t.Fatalf("repeating: %d %+v", r.status, r.body)
	}
	ref := r.task()["ref"].(string)
	d := call(t, srv, "POST", "/api/v1/tasks/"+ref+"/complete", "")
	next, _ := d.body["next"].(map[string]any)
	if next == nil || next["title"] != "Water plants" {
		t.Fatalf("next: %+v", d.body)
	}
	if _, ok := next["key"]; ok || d.task()["key"] != "plants" {
		t.Fatalf("the key stays with the one done: %+v / %+v", d.task()["key"], next["key"])
	}

	// Cleared with "", and then free for another task.
	if a := call(t, srv, "PATCH", "/api/v1/tasks/"+ref, `{"key":""}`, "If-Match", "*"); a.status != 200 || a.task()["key"] != nil {
		t.Fatalf("clear: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "PATCH", "/api/v1/tasks/~2", `{"key":"plants"}`, "If-Match", "*"); a.status != 200 || a.task()["key"] != "plants" {
		t.Fatalf("set: %d %+v", a.status, a.body)
	}
}
