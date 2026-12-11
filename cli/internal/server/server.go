// Package server is the Go todosd's API: the parts of API v1 the todos
// command uses, served on the local socket with no sign-in, as the Mac's
// socket serves them (docs/SYNC.md, section 17), answered from this device's
// own fold so that they work with or without the hub. Plus the sync routes a
// device has: its status, sync now, setup, repair and off.
//
// Habits, aspirations, their settings and the feedback questions are served
// too (habits.go), worked out by the same rules as on the Mac (package fold).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"todos/internal/fold"
	"todos/internal/hubsync"
	"todos/internal/query"
	"todos/internal/store"
)

// APIRevision is the revision of API v1 this serves (src/api-v1.js, API_REVISION).
const APIRevision = 11

// NumberWait is how long a new task waits for the hub to number it before
// the answer goes back with a provisional number.
var NumberWait = 1500 * time.Millisecond

// Server answers API v1 from a device's store.
type Server struct {
	Store   *store.Store
	Sync    *hubsync.Client
	Version string // todosd's own

	// Logf writes a line to todosd's log (the journal). Tests replace it.
	Logf func(format string, args ...any)

	mu      sync.Mutex
	streams map[chan string]bool
	Ping    time.Duration

	remindFailed  map[int]*remindFailure // under mu
	notifyFailing bool                   // under mu: the last notification failed
}

func New(s *store.Store, c *hubsync.Client, version string) *Server {
	return &Server{Store: s, Sync: c, Version: version, streams: map[chan string]bool{}, Ping: 25 * time.Second}
}

func (s *Server) logf(format string, args ...any) {
	if s.Logf != nil {
		s.Logf(format, args...)
		return
	}
	fmt.Fprintf(os.Stderr, "todosd: "+format+"\n", args...)
}

// ---------- answers ----------

type apiError struct {
	status  int
	code    string
	message string
	extra   map[string]any
}

func (e *apiError) Error() string { return e.message }

func refuse(status int, code, format string, args ...any) *apiError {
	return &apiError{status: status, code: code, message: fmt.Sprintf(format, args...)}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write(fold.Marshal(body)) //nolint:errcheck
	w.Write([]byte("\n"))       //nolint:errcheck
}

func writeError(w http.ResponseWriter, err error) {
	var a *apiError
	var conflict *fold.ConflictError
	var notFound *fold.NotFoundError
	var todo *fold.TodoError
	var coded *fold.CodedError
	switch {
	case errors.As(err, &a):
	case errors.As(err, &conflict):
		msg := conflict.Msg
		if msg == "" {
			msg = "This task was changed since you loaded it. Here is the current version."
		}
		a = &apiError{status: 409, code: "conflict", message: msg, extra: map[string]any{"current": conflict.Task}}
	case errors.As(err, &notFound):
		a = &apiError{status: 404, code: "not_found", message: notFound.Msg}
	case errors.As(err, &coded):
		// Habits and aspirations give some refusals a code of their own, and
		// graduating before the bar is met says what isn't met.
		a = &apiError{status: 400, code: coded.Code, message: coded.Msg}
		if coded.Code == "not_found" {
			a.status = 404
		}
		if coded.Check != nil {
			a.extra = map[string]any{"check": coded.Check}
		}
	case errors.As(err, &todo):
		a = &apiError{status: 400, code: "invalid", message: todo.Msg}
	default:
		a = &apiError{status: 500, code: "internal", message: err.Error()}
	}
	e := fold.NewObj("code", a.code, "message", a.message)
	for k, v := range a.extra {
		e.Set(k, v)
	}
	writeJSON(w, a.status, fold.NewObj("error", e))
}

// ---------- reading a request ----------

func readBody(r *http.Request, textOK bool) (*fold.Obj, error) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1_000_001))
	if err != nil {
		return nil, refuse(400, "invalid", "The request body couldn't be read.")
	}
	if len(raw) > 1_000_000 {
		return nil, refuse(413, "too_large", "The request body is too large.")
	}
	if textOK && !strings.Contains(r.Header.Get("Content-Type"), "json") {
		return fold.NewObj("text", string(raw)), nil
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil, refuse(400, "invalid", "Expected a JSON object.")
	}
	v, err := fold.Decode(raw)
	if err != nil {
		return nil, refuse(400, "invalid", "The body is not valid JSON.")
	}
	o, ok := v.(*fold.Obj)
	if !ok {
		return nil, refuse(400, "invalid", "Expected a JSON object.")
	}
	return o, nil
}

func hasBody(r *http.Request) bool { return r.ContentLength > 0 }

// only refuses fields the route doesn't take.
func only(body *fold.Obj, allowed ...string) error {
	var unknown []string
	for _, k := range body.Keys() {
		found := false
		for _, a := range allowed {
			if a == k {
				found = true
			}
		}
		if !found {
			unknown = append(unknown, k)
		}
	}
	if len(unknown) > 0 {
		s := ""
		if len(unknown) > 1 {
			s = "s"
		}
		return refuse(400, "unknown_field", "Unknown field%s: %s. Allowed: %s.", s, strings.Join(unknown, ", "), strings.Join(allowed, ", "))
	}
	return nil
}

var revRE = regexp.MustCompile(`^(?:W/)?"?(\d+)"?$`)

// expectedRev is the revision a change is based on: If-Match, or rev in the
// body or query. * overwrites regardless; leaving it out is refused.
func expectedRev(r *http.Request, fallback any) (*int, error) {
	raw := ""
	if h, ok := r.Header["If-Match"]; ok && len(h) > 0 {
		raw = strings.TrimSpace(h[0])
	} else if fallback != nil {
		raw = strings.TrimSpace(fmt.Sprint(fallback))
		if f, ok := fallback.(float64); ok {
			raw = strconv.FormatFloat(f, 'f', -1, 64)
		}
	}
	if raw == "" {
		return nil, refuse(428, "precondition_required", `Say which revision you are changing: send If-Match with the task's rev (or "rev" in the body). If-Match: * overwrites regardless.`)
	}
	if raw == "*" {
		return nil, nil
	}
	m := revRE.FindStringSubmatch(raw)
	if m == nil {
		return nil, refuse(400, "invalid", `The revision must be the task's rev, for example If-Match: "3".`)
	}
	n, _ := strconv.Atoi(m[1])
	return &n, nil
}

var keyRE = regexp.MustCompile(`^[\w-]{8,64}$`)

func idempotencyKey(r *http.Request) (string, error) {
	h, ok := r.Header["Idempotency-Key"]
	if !ok {
		return "", nil
	}
	key := strings.TrimSpace(h[0])
	if !keyRE.MatchString(key) {
		return "", refuse(400, "invalid", "Idempotency-Key must be 8 to 64 letters, digits, hyphens or underscores.")
	}
	return key, nil
}

var labelBad = regexp.MustCompile(`[^\w .,()'’·-]`)
var spaces = regexp.MustCompile(`\s+`)

func cleanLabel(s string) string {
	s = strings.TrimSpace(spaces.ReplaceAllString(labelBad.ReplaceAllString(s, ""), " "))
	if r := []rune(s); len(r) > 40 {
		s = string(r[:40])
	}
	return s
}

var claudeRE = regexp.MustCompile(`^(Claude|Cowork)\b`)

// author is who a change is by: "me", unless the request says it comes from a
// Claude session.
func author(r *http.Request) string {
	raw, ok := r.Header["X-Todos-Claude-Session"]
	if !ok {
		return "me"
	}
	label := strings.TrimSpace(spaces.ReplaceAllString(labelBad.ReplaceAllString(raw[0], ""), " "))
	if rs := []rune(label); len(rs) > 60 {
		label = string(rs[:60])
	}
	if claudeRE.MatchString(label) {
		return label
	}
	return "me"
}

// opts is what every change records: who, through what, and its key.
func opts(r *http.Request) (store.Opts, error) {
	key, err := idempotencyKey(r)
	if err != nil {
		return store.Opts{}, err
	}
	via := cleanLabel(r.Header.Get("X-Todos-Client"))
	if via == "" {
		via = "command line"
	}
	return store.Opts{By: author(r), Via: via, Key: key}, nil
}

// ---------- routing ----------

// Handler serves API v1 on the socket.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path == "/health" {
			if r.Method != "GET" {
				writeError(w, refuse(405, "method_not_allowed", "Use GET."))
				return
			}
			writeJSON(w, 200, s.health())
			return
		}
		if !strings.HasPrefix(path, "/api/v1/") {
			writeError(w, refuse(404, "not_found", "No such route: %s %s", r.Method, path))
			return
		}
		if err := s.route(w, r, strings.TrimPrefix(path, "/api/v1")); err != nil {
			writeError(w, err)
		}
	})
}

func (s *Server) health() *fold.Obj {
	return fold.NewObj("status", "ok", "appVersion", s.Version, "apiVersion", fold.NewObj("version", 1.0, "revision", float64(APIRevision)))
}

func (s *Server) route(w http.ResponseWriter, r *http.Request, path string) error {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	m := r.Method
	is := func(method string, n int) bool { return m == method && len(parts) == n }
	switch parts[0] {
	case "health":
		if is("GET", 1) {
			writeJSON(w, 200, fold.NewObj("status", "ok"))
			return nil
		}
	case "meta":
		if is("GET", 1) {
			writeJSON(w, 200, fold.NewObj("api", fold.NewObj("version", 1.0, "revision", float64(APIRevision)), "app", fold.NewObj("name", "todosd", "version", s.Version)))
			return nil
		}
	case "info":
		if is("GET", 1) {
			out := s.health()
			out.Set("layout", float64(fold.Layout))
			out.Set("role", "device")
			out.Set("device", s.Store.Device.ID)
			out.Set("minClientVersions", fold.NewObj("cli", "0.1.0"))
			writeJSON(w, 200, out)
			return nil
		}
	case "events":
		if is("GET", 1) {
			s.events(w, r)
			return nil
		}
	case "tasks":
		return s.tasksRoute(w, r, parts)
	case "capture":
		switch {
		case is("POST", 1):
			return s.capture(w, r, false)
		case is("POST", 2) && parts[1] == "preview":
			return s.capture(w, r, true)
		}
	case "due":
		if is("GET", 1) {
			return s.due(w)
		}
	case "today":
		if is("GET", 1) {
			return s.today(w)
		}
	case "summary":
		if is("GET", 1) {
			return s.summary(w)
		}
	case "sync":
		return s.syncRoute(w, r, parts)
	case "habits":
		return s.habitsRoute(w, r, parts)
	case "aspirations":
		return s.aspirationsRoute(w, r, parts)
	}
	return refuse(404, "not_found", "No such route: %s /api/v1%s", m, path)
}

// ---------- tasks ----------

var editable = []string{"title", "notes", "status", "priority", "due", "project", "tags", "assignee", "repeat", "remindAt",
	"dependsOn", "startDate", "estimate", "estimateMinutes", "waitingOn", "links", "key"}

func (s *Server) clock() fold.Clock { return fold.Clock{Now: s.Store.Now(), Loc: s.Store.Loc} }

func (s *Server) todayDate() string { return s.clock().Now.In(s.Store.Loc).Format("2006-01-02") }

// taskNumber reads a task's number from a path: 23, ~4 or -4.
func taskNumber(raw string) (int, bool) {
	raw = strings.TrimPrefix(raw, "%23")
	if strings.HasPrefix(raw, "~") || strings.HasPrefix(raw, "%7E") || strings.HasPrefix(raw, "%7e") {
		n, err := strconv.Atoi(strings.TrimLeft(strings.TrimPrefix(strings.TrimPrefix(strings.TrimPrefix(raw, "~"), "%7E"), "%7e"), ""))
		return -n, err == nil && n > 0
	}
	n, err := strconv.Atoi(strings.TrimPrefix(raw, "#"))
	return n, err == nil
}

// resolve is the task a number names now: a provisional one this device gave
// leads to the hub's number once there is one.
func (s *Server) resolve(n int) int {
	if n >= 0 {
		return n
	}
	aliases := s.Store.State().Obj("meta").Obj("aliases")
	if v, ok := aliases.Get(s.Store.Device.ID + ":task:" + strconv.Itoa(n)).(float64); ok {
		return int(v)
	}
	return n
}

func (s *Server) findTask(raw string) (*fold.Obj, error) {
	n, ok := taskNumber(raw)
	if ok {
		n = s.resolve(n)
		for _, t := range tasksOf(s.Store.State()) {
			if t.Int("id") == n {
				return t, nil
			}
		}
	}
	return nil, &fold.NotFoundError{Msg: fmt.Sprintf("No todo with id #%s", strings.TrimPrefix(raw, "#"))}
}

func (s *Server) describer() *describer {
	return newDescriber(s.Store.State(), s.Store.Device.ID, s.todayDate())
}

// sendTask answers with a task, described, with its revision as the ETag.
func (s *Server) sendTask(w http.ResponseWriter, status int, n int, extra *fold.Obj) error {
	return s.Store.Do(func() error {
		var task *fold.Obj
		for _, t := range tasksOf(s.Store.State()) {
			if t.Int("id") == s.resolve(n) {
				task = t
			}
		}
		if task == nil {
			return &fold.NotFoundError{Msg: fmt.Sprintf("No todo with id #%s", Ref(n))}
		}
		d := s.describer()
		out := fold.NewObj("task", s.withConflicts(d.describe(task)))
		for _, k := range extra.Keys() {
			v := extra.Get(k)
			if t, ok := v.(*fold.Obj); ok && t.Has("id") && k == "next" {
				v = d.describe(t)
			}
			if list, ok := v.([]*fold.Obj); ok {
				v = briefs(d, list)
			}
			out.Set(k, v)
		}
		w.Header().Set("ETag", fmt.Sprintf(`"%d"`, task.Int("rev")))
		if status == 201 {
			w.Header().Set("Location", "/api/v1/tasks/"+Ref(task.Int("id")))
		}
		writeJSON(w, status, out)
		return nil
	})
}

// withConflicts adds a task's conflict copies, when it has any (revision 10),
// as the Mac does.
func (s *Server) withConflicts(t *fold.Obj) *fold.Obj {
	if copies := s.Store.State().Obj("meta").Obj("conflicts").Arr(strconv.Itoa(t.Int("id"))); len(copies) > 0 {
		t.Set("conflicts", fold.Clone(copies))
	}
	return t
}

// commit makes a change, and returns what it returned. When it made a task
// and the hub can be reached, it waits a moment for the hub to number it.
func (s *Server) commit(kind string, p *fold.Obj, o store.Opts) (any, error) {
	value, ev, err := s.Store.Commit(kind, p, o)
	var refused *store.ErrRefused
	if errors.As(err, &refused) {
		return nil, refused.Err
	}
	if err != nil {
		return nil, err
	}
	if ev != nil && ev.P.Has("prov") && s.Sync != nil && s.Sync.On() {
		ctx, cancel := context.WithTimeout(context.Background(), NumberWait)
		s.Sync.Sync(ctx)
		cancel()
	}
	return value, nil
}

func (s *Server) tasksRoute(w http.ResponseWriter, r *http.Request, parts []string) error {
	m := r.Method
	if len(parts) == 1 {
		switch m {
		case "GET":
			return s.list(w, r)
		case "POST":
			return s.create(w, r)
		}
		return refuse(405, "method_not_allowed", "Use GET or POST.")
	}
	id := parts[1]
	switch {
	case len(parts) == 2 && m == "GET":
		var n int
		if err := s.Store.Do(func() error {
			t, err := s.findTask(id)
			if err == nil {
				n = t.Int("id")
			}
			return err
		}); err != nil {
			return err
		}
		return s.sendTask(w, 200, n, nil)
	case len(parts) == 2 && m == "PATCH":
		body, err := readBody(r, false)
		if err != nil {
			return err
		}
		if err := only(body, append(append([]string{}, editable...), "rev")...); err != nil {
			return err
		}
		rev := body.Get("rev")
		body.Delete("rev")
		ifRev, err := expectedRev(r, rev)
		if err != nil {
			return err
		}
		return s.update(w, r, id, body, ifRev, 200)
	case len(parts) == 2 && m == "DELETE":
		ifRev, err := expectedRev(r, nilIfEmpty(r.URL.Query().Get("rev")))
		if err != nil {
			return err
		}
		o, err := opts(r)
		if err != nil {
			return err
		}
		o.IfRev, o.Key = ifRev, ""
		n, ok := taskNumber(id)
		if !ok {
			return &fold.NotFoundError{Msg: "No todo with id #" + id}
		}
		if _, err := s.commit("task.delete", fold.NewObj("task", float64(n)), o); err != nil {
			return err
		}
		w.WriteHeader(204)
		return nil
	case len(parts) == 3 && parts[2] == "complete" && m == "POST":
		body := fold.NewObj()
		if hasBody(r) {
			b, err := readBody(r, false)
			if err != nil {
				return err
			}
			if err := only(b, "comment"); err != nil {
				return err
			}
			body = b
		}
		patch := fold.NewObj("status", "done")
		if body.Has("comment") {
			patch.Set("comment", body.Get("comment"))
		}
		return s.update(w, r, id, patch, nil, 200)
	case len(parts) == 3 && parts[2] == "dependencies" && m == "POST":
		body, err := readBody(r, false)
		if err != nil {
			return err
		}
		if err := only(body, "id", "ids"); err != nil {
			return err
		}
		var ids []any
		if body.Get("id") != nil {
			ids = append(ids, body.Get("id"))
		}
		for _, x := range body.Arr("ids") {
			if x != nil {
				ids = append(ids, x)
			}
		}
		if len(ids) == 0 {
			return refuse(400, "invalid", `Send "id", or "ids" as a list: the tasks this one depends on.`)
		}
		return s.update(w, r, id, fold.NewObj("add_depends_on", ids), nil, 201)
	case len(parts) == 4 && parts[2] == "dependencies" && m == "DELETE":
		dep, _ := taskNumber(parts[3])
		var found bool
		if err := s.Store.Do(func() error {
			t, err := s.findTask(id)
			if err != nil {
				return err
			}
			for _, d := range t.Arr("dependsOn") {
				if int(d.(float64)) == s.resolve(dep) {
					found = true
				}
			}
			if !found {
				return &fold.NotFoundError{Msg: fmt.Sprintf("Task #%s doesn't depend on #%s", Ref(t.Int("id")), parts[3])}
			}
			return nil
		}); err != nil {
			return err
		}
		return s.update(w, r, id, fold.NewObj("remove_depends_on", []any{float64(s.resolveLocked(dep))}), nil, 200)
	case len(parts) == 3 && parts[2] == "subtasks" && m == "POST":
		body, err := readBody(r, false)
		if err != nil {
			return err
		}
		if err := only(body, "title", "titles"); err != nil {
			return err
		}
		var titles []any
		for _, x := range append([]any{body.Get("title")}, body.Arr("titles")...) {
			if t, ok := x.(string); ok && strings.TrimSpace(t) != "" {
				titles = append(titles, t)
			}
		}
		if len(titles) == 0 {
			return refuse(400, "invalid", `Send "title", or "titles" as a list.`)
		}
		return s.update(w, r, id, fold.NewObj("add_subtasks", titles), nil, 201)
	case len(parts) == 4 && parts[2] == "subtasks" && (m == "PATCH" || m == "DELETE"):
		sub, err := strconv.Atoi(parts[3])
		if err == nil {
			err = s.Store.Do(func() error {
				t, err := s.findTask(id)
				if err != nil {
					return err
				}
				for _, x := range t.Arr("subtasks") {
					if x.(*fold.Obj).Int("id") == sub {
						return nil
					}
				}
				return &fold.NotFoundError{Msg: fmt.Sprintf("Task #%s has no subtask %s", Ref(t.Int("id")), parts[3])}
			})
		} else {
			err = &fold.NotFoundError{Msg: "No subtask " + parts[3]}
		}
		if err != nil {
			return err
		}
		if m == "DELETE" {
			return s.update(w, r, id, fold.NewObj("remove_subtasks", []any{float64(sub)}), nil, 200)
		}
		body, err := readBody(r, false)
		if err != nil {
			return err
		}
		if err := only(body, "title", "done"); err != nil {
			return err
		}
		patch := fold.NewObj()
		if body.Has("title") {
			patch.Set("rename_subtask", fold.NewObj("id", float64(sub), "title", body.Get("title")))
		}
		switch body.Get("done") {
		case true:
			patch.Set("check_subtasks", []any{float64(sub)})
		case false:
			patch.Set("uncheck_subtasks", []any{float64(sub)})
		default:
			if body.Has("done") {
				return refuse(400, "invalid", `"done" must be true or false.`)
			}
		}
		return s.update(w, r, id, patch, nil, 200)
	case len(parts) == 3 && parts[2] == "comments" && m == "POST":
		body, err := readBody(r, false)
		if err != nil {
			return err
		}
		if err := only(body, "text"); err != nil {
			return err
		}
		text, _ := body.Get("text").(string)
		if strings.TrimSpace(text) == "" {
			return refuse(400, "invalid", `A comment needs "text".`)
		}
		return s.update(w, r, id, fold.NewObj("comment", text), nil, 201)
	case len(parts) == 3 && parts[2] == "activity" && m == "GET":
		kind := r.URL.Query().Get("kind")
		if kind != "" && kind != "comment" && kind != "event" {
			return refuse(400, "invalid", "kind must be comment or event.")
		}
		return s.Store.Do(func() error {
			t, err := s.findTask(id)
			if err != nil {
				return err
			}
			list := []any{}
			for _, a := range t.Arr("activity") {
				if kind == "" || a.(*fold.Obj).Str("kind") == kind {
					list = append(list, a)
				}
			}
			writeJSON(w, 200, fold.NewObj("activity", list))
			return nil
		})
	case len(parts) == 3 && parts[2] == "restore" && m == "POST":
		o, err := opts(r)
		if err != nil {
			return err
		}
		n, ok := taskNumber(id)
		if !ok {
			return &fold.NotFoundError{Msg: "No deleted todo #" + id}
		}
		v, err := s.commit("task.restore", fold.NewObj("task", float64(n)), o)
		if err != nil {
			return err
		}
		return s.sendTask(w, 200, v.(*fold.Obj).Int("id"), nil)
	case len(parts) >= 3 && parts[2] == "conflicts" && m == "POST":
		return s.settle(w, r, id, parts[3:])
	case len(parts) == 3 && parts[2] == "claude-session":
		return refuse(404, "not_here", "Start a Claude session from the Mac: this device's todosd doesn't start them.")
	}
	return refuse(404, "not_found", "No such route: %s %s", m, r.URL.Path)
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (s *Server) resolveLocked(n int) int {
	var out int
	_ = s.Store.Do(func() error {
		out = s.resolve(n)
		return nil
	})
	return out
}

// update makes a task.set from a patch, as updateTodo in src/store.js does,
// and answers with the task.
func (s *Server) update(w http.ResponseWriter, r *http.Request, id string, patch *fold.Obj, ifRev *int, status int) error {
	o, err := opts(r)
	if err != nil {
		return err
	}
	o.IfRev = ifRev
	fields, err := fold.CleanFields(patch, s.clock())
	if err != nil {
		return err
	}
	n, ok := taskNumber(id)
	if !ok {
		return &fold.NotFoundError{Msg: "No todo with id #" + id}
	}
	p := fold.NewObj("task", float64(n), "fields", fields)
	if c := strings.TrimSpace(str(patch.Get("comment"))); c != "" {
		p.Set("comment", c)
	}
	subs, err := fold.CleanSubtaskOps(patch)
	if err != nil {
		return err
	}
	if subs.Len() > 0 {
		p.Set("subs", subs)
	}
	ops := fold.NewObj()
	if patch.Has("add_depends_on") {
		ids, err := fold.CleanIDs(patch.Get("add_depends_on"), "add_depends_on")
		if err != nil {
			return err
		}
		ops.Set("add", ids)
	}
	if patch.Has("remove_depends_on") {
		ids, err := fold.CleanIDs(patch.Get("remove_depends_on"), "remove_depends_on")
		if err != nil {
			return err
		}
		ops.Set("remove", ids)
	}
	if ops.Len() > 0 {
		p.Set("ops", ops)
	}
	v, err := s.commit("task.set", p, o)
	if err != nil {
		return err
	}
	res := v.(*fold.SetResult)
	extra := fold.NewObj()
	if patch.Get("status") == "done" || patch.Has("status") {
		if res.Next != nil {
			extra.Set("next", res.Next)
		} else {
			extra.Set("next", nil)
		}
		unblocked := res.Unblocked
		if unblocked == nil {
			unblocked = []*fold.Obj{}
		}
		extra.Set("unblocked", unblocked)
	}
	return s.sendTask(w, status, res.Todo.Int("id"), extra)
}

func (s *Server) create(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(r, false)
	if err != nil {
		return err
	}
	if err := only(body, append(append([]string{}, editable...), "subtasks")...); err != nil {
		return err
	}
	if !body.Has("title") {
		return refuse(400, "invalid", "A task needs a title.")
	}
	o, err := opts(r)
	if err != nil {
		return err
	}
	fields, err := fold.CleanFields(body, s.clock())
	if err != nil {
		return err
	}
	p := fold.NewObj("fields", fields)
	if body.Has("subtasks") {
		subs, err := fold.CleanSubtaskTitles(body.Get("subtasks"))
		if err != nil {
			return err
		}
		if len(subs) > 0 {
			p.Set("subtasks", subs)
		}
	}
	v, err := s.commit("task.create", p, o)
	if err != nil {
		return err
	}
	return s.sendTask(w, 201, v.(*fold.Obj).Int("id"), nil)
}

func (s *Server) capture(w http.ResponseWriter, r *http.Request, preview bool) error {
	body, err := readBody(r, true)
	if err != nil {
		return err
	}
	if err := only(body, "text", "at"); err != nil {
		return err
	}
	clock := s.clock()
	var pin *int64
	if at := body.Get("at"); at != nil {
		t, err := time.Parse(time.RFC3339Nano, str(at))
		if err != nil {
			return refuse(400, "invalid", `"at" must be a timestamp, for example 2026-10-12T18:30:00Z.`)
		}
		if t.After(clock.Now.Add(5 * time.Minute)) {
			return refuse(400, "invalid", `"at" is when the line was typed, so it cannot be in the future.`)
		}
		clock.Now = t
		ms := t.UnixMilli()
		pin = &ms
	}
	text, _ := body.Get("text").(string)
	if !preview && strings.TrimSpace(text) == "" {
		return refuse(400, "invalid", `Send the line to capture as "text".`)
	}
	parsed := fold.ParseQuickAdd(text, clock)
	answer := fold.NewObj("title", parsed.Title, "fields", parsed.Fields)
	if preview {
		writeJSON(w, 200, answer)
		return nil
	}
	if parsed.Title == "" {
		return refuse(400, "invalid", "That line has no title, only dates and markers.")
	}
	o, err := opts(r)
	if err != nil {
		return err
	}
	o.Pin = pin
	in := fold.CloneObj(parsed.Fields)
	in.Set("title", parsed.Title)
	fields, err := fold.CleanFields(in, clock)
	if err != nil {
		return err
	}
	v, err := s.commit("task.create", fold.NewObj("fields", fields), o)
	if err != nil {
		return err
	}
	return s.sendTask(w, 201, v.(*fold.Obj).Int("id"), fold.NewObj("parsed", answer))
}

// ---------- lists and views ----------

func (s *Server) list(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	if q.Get("deleted") == "true" {
		return s.deleted(w)
	}
	fields := map[string]string{}
	for _, name := range query.FilterFields {
		if v, ok := q[name]; ok {
			fields[name] = v[0]
		}
	}
	if fields["status"] == "" {
		fields["status"] = "open"
	}
	filter, err := query.ParseFilter(fields)
	if err != nil {
		return refuse(400, "invalid", "%s", err)
	}
	order, err := query.ParseSort(q.Get("sort"))
	if err != nil {
		return refuse(400, "invalid", "%s", err)
	}
	number := func(name string, fallback, most int) (int, error) {
		raw := q.Get(name)
		if raw == "" {
			return fallback, nil
		}
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 {
			return 0, refuse(400, "invalid", "%s must be a whole number.", name)
		}
		return min(n, most), nil
	}
	limit, err := number("limit", 200, 500)
	if err != nil {
		return err
	}
	offset, err := number("offset", 0, 1<<30)
	if err != nil {
		return err
	}
	return s.Store.Do(func() error {
		list := tasksOf(s.Store.State())
		today := s.todayDate()
		matching := query.Select(list, view, filter, order, today)
		total := len(matching)
		offset = min(offset, total)
		end := min(offset+limit, total)
		writeJSON(w, 200, fold.NewObj(
			"tasks", briefs(s.describer(), matching[offset:end]), "total", float64(total),
			"summary", summarize(list, today, s.Store.Now()), "version", s.Store.State().Obj("todos").Get("version"),
		))
		return nil
	})
}

// deleted lists the deleted tasks, newest first (revision 10).
func (s *Server) deleted(w http.ResponseWriter) error {
	return s.Store.Do(func() error {
		gone := s.Store.State().Obj("meta").Obj("deleted")
		var list []*fold.Obj
		for _, k := range gone.Keys() {
			d := gone.Obj(k)
			t := d.Obj("task")
			e := fold.NewObj("id", t.Get("id"), "ref", Ref(t.Int("id")), "title", t.Get("title"), "deletedAt", d.Get("at"), "by", d.Get("by"))
			if d.Has("via") {
				e.Set("via", d.Get("via"))
			}
			if d.Get("where") != nil {
				e.Set("where", d.Get("where"))
			}
			e.Set("edits", float64(len(d.Arr("after"))))
			list = append(list, e)
		}
		sortDeleted(list)
		out := make([]any, len(list))
		for i, e := range list {
			out[i] = e
		}
		writeJSON(w, 200, fold.NewObj("deleted", out, "total", float64(len(out))))
		return nil
	})
}

func sortDeleted(list []*fold.Obj) {
	for i := 1; i < len(list); i++ {
		for j := i; j > 0; j-- {
			a, b := list[j-1], list[j]
			if a.Str("deletedAt") < b.Str("deletedAt") || (a.Str("deletedAt") == b.Str("deletedAt") && a.Int("id") < b.Int("id")) {
				list[j-1], list[j] = b, a
			}
		}
	}
}

func (s *Server) settle(w http.ResponseWriter, r *http.Request, id string, rest []string) error {
	body := fold.NewObj()
	if hasBody(r) {
		b, err := readBody(r, false)
		if err != nil {
			return err
		}
		body = b
	}
	o, err := opts(r)
	if err != nil {
		return err
	}
	n, ok := taskNumber(id)
	if !ok {
		return &fold.NotFoundError{Msg: "No todo with id #" + id}
	}
	p := fold.NewObj("task", float64(n))
	switch len(rest) {
	case 1: // POST /tasks/{id}/conflicts/{n}: { keep: true } or { drop: true }
		if err := only(body, "keep", "drop"); err != nil {
			return err
		}
		c, err := strconv.Atoi(rest[0])
		if err != nil {
			return &fold.NotFoundError{Msg: "No conflict copy " + rest[0]}
		}
		switch {
		case body.Get("keep") == true:
			p.Set("keep", float64(c))
		case body.Get("drop") == true:
			p.Set("drop", []any{float64(c)})
		default:
			return refuse(400, "invalid", `Send { "keep": true } to make this copy the value, or { "drop": true } to drop it.`)
		}
	case 0: // POST /tasks/{id}/conflicts: { field, keep: "current" }
		if err := only(body, "field", "keep"); err != nil {
			return err
		}
		field, _ := body.Get("field").(string)
		if field != "title" && field != "notes" {
			return refuse(400, "invalid", `Say which field's copies to settle: "title" or "notes".`)
		}
		if body.Get("keep") != "current" {
			return refuse(400, "invalid", `Send { "field": "%s", "keep": "current" } to keep the value it has and drop its copies.`, field)
		}
		p.Set("field", field)
		p.Set("keep", "current")
	default:
		return refuse(404, "not_found", "No such route")
	}
	v, err := s.commit("task.settle", p, o)
	if err != nil {
		return err
	}
	_ = v
	return s.sendTask(w, 200, n, nil)
}

func (s *Server) due(w http.ResponseWriter) error {
	return s.Store.Do(func() error {
		list := tasksOf(s.Store.State())
		today := s.todayDate()
		week := s.Store.Now().In(s.Store.Loc).AddDate(0, 0, 7).Format("2006-01-02")
		groups := dueGroups(list, today, week)
		d := s.describer()
		out := fold.NewObj()
		counts := fold.NewObj()
		for _, name := range []string{"overdue", "today", "upcoming", "undated", "later"} {
			out.Set(name, briefs(d, groups[name]))
			counts.Set(name, float64(len(groups[name])))
		}
		out.Set("counts", counts)
		out.Set("date", today)
		writeJSON(w, 200, out)
		return nil
	})
}

func (s *Server) today(w http.ResponseWriter) error {
	return s.Store.Do(func() error {
		list := tasksOf(s.Store.State())
		today := s.todayDate()
		v := query.Today(list, view, today, nil)
		d := s.describer()
		counts := fold.NewObj("overdue", float64(len(v.Overdue)), "today", float64(len(v.Today)), "total", float64(len(v.Overdue)+len(v.Today)),
			"waiting", float64(len(v.Waiting)), "held", float64(len(v.Held)))
		writeJSON(w, 200, fold.NewObj("overdue", briefs(d, v.Overdue), "today", briefs(d, v.Today), "waiting", briefs(d, v.Waiting), "held", briefs(d, v.Held), "counts", counts, "date", today))
		return nil
	})
}

func (s *Server) summary(w http.ResponseWriter) error {
	return s.Store.Do(func() error {
		list := tasksOf(s.Store.State())
		today := s.todayDate()
		title, body, tasks := dailySummary(list, today)
		var daily any
		if tasks != nil {
			bs := make([]any, len(tasks))
			for i, t := range tasks {
				bs[i] = brief(t)
			}
			daily = fold.NewObj("title", title, "body", body, "tasks", bs)
		}
		writeJSON(w, 200, fold.NewObj("counts", summarize(list, today, s.Store.Now()), "daily", daily, "date", today))
		return nil
	})
}

// ---------- sync ----------

func (s *Server) syncRoute(w http.ResponseWriter, r *http.Request, parts []string) error {
	if s.Sync == nil {
		return refuse(404, "not_found", "Sync isn't available here.")
	}
	m := r.Method
	switch {
	case len(parts) == 1 && m == "POST": // sync now
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
		defer cancel()
		if !s.Sync.On() {
			writeJSON(w, 200, s.Sync.Status())
			return nil
		}
		writeJSON(w, 200, s.Sync.Sync(ctx))
		return nil
	case len(parts) == 2 && parts[1] == "status" && m == "GET":
		writeJSON(w, 200, s.Sync.Status())
		return nil
	case len(parts) == 2 && parts[1] == "setup" && m == "POST":
		body, err := readBody(r, false)
		if err != nil {
			return err
		}
		if err := only(body, "address", "token"); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
		defer cancel()
		status, err := s.Sync.Setup(ctx, str(body.Get("address")), str(body.Get("token")))
		if err != nil {
			return syncRefusal(err)
		}
		writeJSON(w, 200, status)
		return nil
	case len(parts) == 2 && parts[1] == "repair" && (m == "GET" || m == "POST"):
		yes := false
		if m == "POST" && hasBody(r) {
			body, err := readBody(r, false)
			if err != nil {
				return err
			}
			if err := only(body, "yes"); err != nil {
				return err
			}
			yes = body.Get("yes") == true
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		res, err := s.Sync.Repair(ctx, yes)
		if err != nil {
			return syncRefusal(err)
		}
		writeJSON(w, 200, res)
		return nil
	case len(parts) == 2 && parts[1] == "off" && m == "POST":
		writeJSON(w, 200, s.Sync.Off())
		return nil
	}
	return refuse(404, "not_found", "No such route: %s %s", m, r.URL.Path)
}

func syncRefusal(err error) error {
	var e *hubsync.Error
	if errors.As(err, &e) {
		status := 400
		switch e.Code {
		case "unreachable":
			status = 502
		case "token_refused":
			status = 401
		}
		if status == 401 {
			// Not 401 to the command: it would take it for its own token being refused.
			status = 403
		}
		return refuse(status, e.Code, "%s", e.Message)
	}
	return err
}

// ---------- live updates ----------

// Changed tells the streams what changed: "change" for tasks, "habits" and
// "aspirations" for those, each with the versions, as the Mac sends them.
func (s *Server) Changed(touched map[string]bool) {
	var versions *fold.Obj
	_ = s.Store.Do(func() error {
		st := s.Store.State()
		versions = fold.NewObj("todos", st.Obj("todos").Get("version"), "habits", st.Obj("habits").Get("version"), "aspirations", st.Obj("aspirations").Get("version"))
		return nil
	})
	todos := versions.Get("todos")
	if touched["todos"] {
		s.broadcast("event: change\ndata: " + string(fold.Marshal(fold.NewObj("version", todos))) + "\n\n")
	}
	for _, part := range []string{"habits", "aspirations"} {
		if touched[part] {
			s.broadcast("event: " + part + "\ndata: " + string(fold.Marshal(fold.NewObj("version", todos, part, versions.Get(part)))) + "\n\n")
		}
	}
}

// Synced tells the streams a sync ended.
func (s *Server) Synced() {
	if s.Sync == nil {
		return
	}
	st := s.Sync.Status()
	b, _ := json.Marshal(map[string]any{"state": st.State, "line": st.Line})
	s.broadcast("event: sync\ndata: " + string(b) + "\n\n")
}

func (s *Server) broadcast(msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for ch := range s.streams {
		select {
		case ch <- msg:
		default:
		}
	}
}

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, refuse(500, "internal", "streaming is not supported"))
		return
	}
	ch := make(chan string, 16)
	var version any
	_ = s.Store.Do(func() error {
		version = s.Store.State().Obj("todos").Get("version")
		return nil
	})
	s.mu.Lock()
	s.streams[ch] = true
	ping := s.Ping
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.streams, ch)
		s.mu.Unlock()
	}()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	io.WriteString(w, "event: hello\ndata: "+string(fold.Marshal(fold.NewObj("version", version)))+"\n\n") //nolint:errcheck
	flusher.Flush()
	tick := time.NewTicker(ping)
	defer tick.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case msg := <-ch:
			io.WriteString(w, msg) //nolint:errcheck
			flusher.Flush()
		case <-tick.C:
			io.WriteString(w, ": ping\n\n") //nolint:errcheck
			flusher.Flush()
		}
	}
}
