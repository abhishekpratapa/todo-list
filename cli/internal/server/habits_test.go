package server

import (
	"strings"
	"testing"
	"time"
)

// Habits, aspirations and their settings on a device, answered from its own
// fold. The rules themselves are checked by the conformance suite
// (spec/conformance); these check the routes around them.

func TestHabits(t *testing.T) {
	srv := newServer(t)

	a := call(t, srv, "POST", "/api/v1/habits", `{"name":"Floss","schedule":{"kind":"daily","slots":[{"name":"Evening"}]}}`)
	if a.status != 201 || a.header.Get("Location") != "/api/v1/habits/~1" || a.header.Get("ETag") != `"1"` {
		t.Fatalf("create: %d %v %+v", a.status, a.header, a.body)
	}
	habit := a.body["habit"].(map[string]any)
	if habit["id"] != -1.0 || habit["name"] != "Floss" {
		t.Fatalf("habit: %+v", habit)
	}
	if a := call(t, srv, "POST", "/api/v1/habits", `{"name":"No schedule"}`); a.status != 400 {
		t.Fatalf("no schedule: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/habits", `{"name":"x","colour":"red"}`); a.status != 400 || code(a) != "unknown_field" {
		t.Fatalf("unknown field: %d %+v", a.status, a.body)
	}

	// A check-in is made (201); the same slot again changes nothing (200).
	a = call(t, srv, "POST", "/api/v1/habits/~1/checkins", "")
	if a.status != 201 || a.body["checkin"] == nil {
		t.Fatalf("check in: %d %+v", a.status, a.body)
	}
	if h := a.body["habit"].(map[string]any); h["streak"] == nil {
		t.Fatalf("no streak: %+v", h)
	}
	if a := call(t, srv, "POST", "/api/v1/habits/~1/checkins", ""); a.status != 200 {
		t.Fatalf("again: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/habits/~1/undo", `{"day":"today"}`); a.status != 200 || a.body["habit"] == nil {
		t.Fatalf("undo: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/habits/~1/skips", `{"day":"today","reason":"travel"}`); a.status != 201 || a.body["skip"] == nil {
		t.Fatalf("skip: %d %+v", a.status, a.body)
	}

	// An edit names the revision it is based on.
	if a := call(t, srv, "PATCH", "/api/v1/habits/~1", `{"name":"Floss teeth"}`); a.status != 428 || !strings.Contains(a.body["error"].(map[string]any)["message"].(string), "habit's rev") {
		t.Fatalf("no rev: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "PATCH", "/api/v1/habits/~1", `{"name":"Floss teeth","rev":7}`); a.status != 409 || a.body["error"].(map[string]any)["current"] == nil {
		t.Fatalf("stale: %d %+v", a.status, a.body)
	}
	rev := call(t, srv, "GET", "/api/v1/habits/~1", "").header.Get("ETag")
	if a := call(t, srv, "PATCH", "/api/v1/habits/~1", `{"name":"Floss teeth"}`, "If-Match", rev); a.status != 200 || a.body["habit"].(map[string]any)["name"] != "Floss teeth" {
		t.Fatalf("edit: %d %+v", a.status, a.body)
	}

	list := call(t, srv, "GET", "/api/v1/habits", "")
	if habits := list.body["habits"].([]any); len(habits) != 1 || list.body["zone"] != "America/Los_Angeles" {
		t.Fatalf("list: %+v", list.body)
	}
	if a := call(t, srv, "GET", "/api/v1/habits?archived=maybe", ""); a.status != 400 {
		t.Fatalf("archived=maybe: %d", a.status)
	}
	if a := call(t, srv, "GET", "/api/v1/habits/~1/history?from=2026-12-01", ""); a.status != 200 || a.body["days"] == nil {
		t.Fatalf("history: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/habits/zone", `{"zone":"Europe/Paris"}`); a.status != 200 || a.body["zone"] != "Europe/Paris" {
		t.Fatalf("zone: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/habits/zone", `{"zone":"Mars/Base"}`); a.status != 400 {
		t.Fatalf("bad zone: %d %+v", a.status, a.body)
	}

	if a := call(t, srv, "GET", "/api/v1/habits/9", ""); a.status != 404 {
		t.Fatalf("missing: %d %+v", a.status, a.body)
	}
	rev = call(t, srv, "GET", "/api/v1/habits/~1", "").header.Get("ETag")
	if a := call(t, srv, "DELETE", "/api/v1/habits/~1?rev="+strings.Trim(rev, `"`), ""); a.status != 204 {
		t.Fatalf("delete: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "GET", "/api/v1/habits/~1", ""); a.status != 404 {
		t.Fatalf("deleted: %d", a.status)
	}
}

func TestAspirations(t *testing.T) {
	srv := newServer(t)

	// A wish, said once, stays a wish, out of the list unless asked for.
	a := call(t, srv, "POST", "/api/v1/aspirations", "I'd like to type faster")
	if a.status != 201 || a.body["created"] != true || a.header.Get("Location") != "/api/v1/aspirations/~1" {
		t.Fatalf("express: %d %v %+v", a.status, a.header, a.body)
	}
	if asp := a.body["aspiration"].(map[string]any); asp["stage"] != "wish" {
		t.Fatalf("stage: %+v", asp)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations", `{"text":"  "}`); a.status != 400 {
		t.Fatalf("empty: %d", a.status)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations", `{"text":3}`); a.status != 400 {
		t.Fatalf("not text: %d", a.status)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/preview", `{"text":"type faster"}`); a.status != 200 || a.body["match"] == nil {
		t.Fatalf("preview: %d %+v", a.status, a.body)
	}
	if list := call(t, srv, "GET", "/api/v1/aspirations", ""); list.body["wishes"] != 1.0 {
		t.Fatalf("list: %+v", list.body)
	}

	// Made a pre-habit by hand, then logged.
	a = call(t, srv, "POST", "/api/v1/aspirations/~1/promote", "")
	if a.status != 200 || a.body["aspiration"].(map[string]any)["stage"] != "prehabit" {
		t.Fatalf("promote: %d %+v", a.status, a.body)
	}
	a = call(t, srv, "POST", "/api/v1/aspirations/~1/attempts", `{"outcome":"done"}`, "Idempotency-Key", "attempt-0001")
	if a.status != 201 || a.body["attempt"] == nil {
		t.Fatalf("attempt: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/~1/attempts", `{"outcome":"done"}`, "Idempotency-Key", "attempt-0001"); a.status != 200 {
		t.Fatalf("attempt again: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/~1/attempts", `{"outcome":"maybe"}`); a.status != 400 {
		t.Fatalf("bad outcome: %d %+v", a.status, a.body)
	}

	// Graduating before the bar is met says what isn't met.
	a = call(t, srv, "POST", "/api/v1/aspirations/~1/graduate", "")
	if a.status != 400 || code(a) != "bar_not_met" || a.body["error"].(map[string]any)["check"] == nil {
		t.Fatalf("graduate early: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/~1/graduate", `{"force":"yes"}`); a.status != 400 {
		t.Fatalf("force: %d", a.status)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/~1/drop", `{"why":"busy","rev":7}`); a.status != 409 {
		t.Fatalf("stale drop: %d %+v", a.status, a.body)
	}
	a = call(t, srv, "POST", "/api/v1/aspirations/~1/graduate", `{"force":true,"habit":{"name":"Typing"}}`)
	if a.status != 201 || a.body["habit"] == nil || a.body["aspiration"].(map[string]any)["stage"] != "habit" {
		t.Fatalf("graduate: %d %+v", a.status, a.body)
	}
	if list := call(t, srv, "GET", "/api/v1/habits", ""); len(list.body["habits"].([]any)) != 1 {
		t.Fatalf("no habit made: %+v", list.body)
	}

	rev := call(t, srv, "GET", "/api/v1/aspirations/~1", "").header.Get("ETag")
	if a := call(t, srv, "PATCH", "/api/v1/aspirations/~1", `{"note":"for work"}`, "If-Match", rev); a.status != 200 || a.body["aspiration"].(map[string]any)["note"] != "for work" {
		t.Fatalf("edit: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "DELETE", "/api/v1/aspirations/~1", ""); a.status != 428 {
		t.Fatalf("delete without rev: %d", a.status)
	}
	if a := call(t, srv, "DELETE", "/api/v1/aspirations/~1", "", "If-Match", "*"); a.status != 204 {
		t.Fatalf("delete: %d %+v", a.status, a.body)
	}
}

func TestTuningAndFeedback(t *testing.T) {
	srv := newServer(t)

	a := call(t, srv, "POST", "/api/v1/aspirations/tuning/settings", `{"key":"round.length","value":21}`, "X-Todos-Claude-Session", "Claude Code · repo")
	change, _ := a.body["change"].(map[string]any)
	if a.status != 200 || change == nil || change["source"] != "claude" || a.body["tuning"] == nil {
		t.Fatalf("set: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/tuning/settings", `{"key":"round.length","value":20}`); a.status != 400 {
		t.Fatalf("off step: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/tuning/undo", `{"change":`+jsText(change["id"])+`}`); a.status != 200 || a.body["change"] == nil {
		t.Fatalf("undo: %d %+v", a.status, a.body)
	}
	call(t, srv, "POST", "/api/v1/aspirations/tuning/settings", `{"key":"queue.max","value":3}`)
	if a := call(t, srv, "POST", "/api/v1/aspirations/tuning/reset", `{"key":"queue.max"}`); a.status != 200 || len(a.body["changes"].([]any)) != 1 {
		t.Fatalf("reset one: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/tuning/reset", ""); a.status != 200 || len(a.body["changes"].([]any)) != 0 {
		t.Fatalf("reset all: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/tuning/proposals", `{"proposal":"x","decision":"maybe"}`); a.status != 400 {
		t.Fatalf("decision: %d", a.status)
	}
	if a := call(t, srv, "GET", "/api/v1/aspirations/tuning", ""); a.status != 200 || a.body["settings"] == nil {
		t.Fatalf("tuning: %d %+v", a.status, a.body)
	}

	if a := call(t, srv, "GET", "/api/v1/aspirations/feedback", ""); a.status != 200 || a.body["due"] == nil {
		t.Fatalf("questions: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/feedback/asks", `{"ask":"merge","asking":false}`); a.status != 200 || len(a.body["stopped"].([]any)) != 1 {
		t.Fatalf("stop asking: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/feedback", `{"question":"promote:1:1","choice":"stop"}`); a.status != 200 || len(a.body["stopped"].([]any)) != 2 {
		t.Fatalf("stop from a question: %d %+v", a.status, a.body)
	}
	if a := call(t, srv, "POST", "/api/v1/aspirations/feedback/asks", `{"ask":"nothing","asking":true}`); a.status != 400 {
		t.Fatalf("bad ask: %d %+v", a.status, a.body)
	}
}

// The live stream says what changed: habits and aspirations by name.
func TestHabitEvents(t *testing.T) {
	srv := newServer(t)
	ch := make(chan string, 16)
	srv.mu.Lock()
	srv.streams[ch] = true
	srv.mu.Unlock()
	srv.Store.OnChange = func(touched map[string]bool, own bool) { srv.Changed(touched) }

	call(t, srv, "POST", "/api/v1/habits", `{"name":"Floss","schedule":{"kind":"daily","slots":[{"name":"Evening"}]}}`)
	call(t, srv, "POST", "/api/v1/aspirations", "I'd like to read more")
	var got []string
	for len(got) < 2 {
		select {
		case msg := <-ch:
			got = append(got, msg)
		case <-time.After(time.Second):
			t.Fatalf("got %q", got)
		}
	}
	if !strings.HasPrefix(got[0], "event: habits\ndata: {\"version\":") || !strings.Contains(got[0], `"habits":`) {
		t.Fatalf("habits: %q", got[0])
	}
	if !strings.HasPrefix(got[1], "event: aspirations\n") || !strings.Contains(got[1], `"aspirations":`) {
		t.Fatalf("aspirations: %q", got[1])
	}
}
