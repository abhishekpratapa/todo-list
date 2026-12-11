// Package syncint tests the Go todosd against the real hub: the app's own
// src/server.js on port 7490, reached through a stand-in for `tailscale
// serve` on 7491 that can refuse connections or lose answers on the way back.
// The device is todosd's store, sync client and API, served on a socket of
// its own and spoken to with the todos command's own client.
//
// Covered: setup with the shared token; a task made offline, numbered ~1,
// then by the hub; syncs broken off and repeated, adding nothing twice;
// edits both ways; conflict copies; deleted and restored tasks; reminders
// while the Mac is unreachable; a restored backup, repaired.
package syncint

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"todos/internal/api"
	"todos/internal/hubsync"
	"todos/internal/realserver"
	"todos/internal/server"
	"todos/internal/store"
)

const (
	hubPort   = 7490
	relayPort = 7491
)

// relay stands in for `tailscale serve`, in plain HTTP on loopback (which
// todosd allows only in tests). rule decides what happens to a request:
// "down" refuses it, "drop" lets it reach the hub and loses the answer,
// "once" drops one and then passes again.
type relay struct {
	mu    sync.Mutex
	rules map[string]string // path prefix -> rule
	srv   *http.Server
	URL   string
}

func newRelay(t *testing.T, target string) *relay {
	t.Helper()
	to, _ := url.Parse(target)
	r := &relay{rules: map[string]string{}, URL: fmt.Sprintf("http://127.0.0.1:%d", relayPort)}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(to)
			pr.Out.Host = to.Host
			pr.Out.Header.Set("X-Forwarded-For", "100.64.0.7")
			pr.Out.Header.Set("X-Forwarded-Host", realserver.TailnetHost)
			pr.Out.Header.Set("X-Forwarded-Proto", "https")
			pr.Out.Header.Set("Tailscale-User-Login", realserver.Owner)
			pr.Out.Header.Set("Tailscale-User-Name", "Test Owner")
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusBadGateway) },
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", relayPort))
	if err != nil {
		t.Skipf("port %d is in use: %v", relayPort, err)
	}
	r.srv = &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		rule, prefix := "", ""
		for p, what := range r.rules {
			if strings.HasPrefix(req.URL.Path, p) {
				rule, prefix = what, p
			}
		}
		if rule == "once" {
			delete(r.rules, prefix)
		}
		r.mu.Unlock()
		hijack := func() {
			if h, ok := w.(http.Hijacker); ok {
				if c, _, err := h.Hijack(); err == nil {
					c.Close()
				}
			}
		}
		switch rule {
		case "down":
			hijack()
			return
		case "drop", "once":
			rec := &discard{header: http.Header{}}
			proxy.ServeHTTP(rec, req)
			hijack()
			return
		}
		proxy.ServeHTTP(w, req)
	})}
	go r.srv.Serve(ln) //nolint:errcheck
	t.Cleanup(func() { r.srv.Close() })
	return r
}

func (r *relay) rule(prefix, what string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if what == "" {
		delete(r.rules, prefix)
	} else {
		r.rules[prefix] = what
	}
}

type discard struct{ header http.Header }

func (d *discard) Header() http.Header         { return d.header }
func (d *discard) Write(b []byte) (int, error) { return len(b), nil }
func (d *discard) WriteHeader(int)             {}

// device is a todosd: its store, sync and API on a socket.
type device struct {
	dir    string
	store  *store.Store
	sync   *hubsync.Client
	srv    *server.Server
	client *api.Client
	stop   func()
}

func openDevice(t *testing.T, dir string) *device {
	t.Helper()
	s, err := store.Open(filepath.Join(dir, "data"), "laptop")
	if err != nil {
		t.Fatal(err)
	}
	c := hubsync.New(s, "this laptop")
	c.AllowLoopback = true
	srv := server.New(s, c, "test")
	s.OnChange = func(touched map[string]bool, own bool) { srv.Changed(touched) }
	c.OnSynced = srv.Synced
	sock := filepath.Join(dir, "d.sock")
	os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	h := &http.Server{Handler: srv.Handler()}
	go h.Serve(ln) //nolint:errcheck
	d := &device{dir: dir, store: s, sync: c, srv: srv, client: api.NewSocket(sock)}
	d.stop = func() {
		c.Stop()
		h.Close()
	}
	t.Cleanup(d.stop)
	return d
}

// hubClient reaches the hub's own socket, as the Mac's todos command does.
func hubClient(hub *realserver.Server) *api.Client { return api.NewSocket(hub.Socket) }

func titles(t *testing.T, c *api.Client) map[string]api.Task {
	t.Helper()
	list, err := c.ListAll(context.Background(), api.ListOptions{Status: "all"})
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]api.Task{}
	for _, task := range list.Tasks {
		out[task.Title] = task
	}
	return out
}

func syncNow(t *testing.T, d *device) *api.SyncStatus {
	t.Helper()
	st, err := d.client.SyncNow(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestTodosdWithTheHub(t *testing.T) {
	hub := realserver.StartOn(t, hubPort)
	rel := newRelay(t, hub.URL)
	ctx := context.Background()
	hc := hubClient(hub)
	for _, title := range []string{"Renew passport", "Paint the fence"} {
		if _, err := hc.Create(ctx, map[string]any{"title": title}); err != nil {
			t.Fatal(err)
		}
	}
	dir := realserver.ShortDir(t)
	outer := t // a device reopened in a subtest outlives it
	d := openDevice(t, dir)

	// Before setup: the list is this laptop's own, and sync is off.
	info, err := d.client.Info(ctx)
	if err != nil || info.Role != "device" || info.APIVersion.Revision != server.APIRevision {
		t.Fatalf("info: %+v %v", info, err)
	}
	if st, _ := d.client.SyncStatus(ctx); st.State != "off" || st.Line != "⇅ sync off" {
		t.Fatalf("before setup: %+v", st)
	}

	t.Run("setup trades the shared token for a device token, and takes the hub's list", func(t *testing.T) {
		st, err := d.client.SyncSetup(ctx, rel.URL, hub.Token())
		if err != nil {
			t.Fatal(err)
		}
		if st.State != "ok" || st.LastSync == "" {
			t.Fatalf("after setup: %+v", st)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "data", "sync", "token"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(string(raw), "tdv1_") || strings.Contains(string(raw), hub.Token()) {
			t.Fatal("the device token is kept, not the shared one")
		}
		if fi, _ := os.Stat(filepath.Join(dir, "data", "sync", "token")); fi.Mode().Perm() != 0o600 {
			t.Fatalf("token mode %v", fi.Mode().Perm())
		}
		got := titles(t, d.client)
		if got["Renew passport"].ID != 1 || got["Paint the fence"].ID != 2 {
			t.Fatalf("the hub's numbers: %+v", got)
		}
		// A wrong token is refused, and changes nothing.
		if _, err := d.client.SyncSetup(ctx, rel.URL, "not-the-token"); !api.IsStatus(err, 403) {
			t.Fatalf("wrong token: %v", err)
		}
	})

	t.Run("a task made while the Mac is unreachable is ~1, then the hub's number", func(t *testing.T) {
		rel.rule("/", "down")
		res, err := d.client.Create(ctx, map[string]any{"title": "Buy paint"})
		if err != nil {
			t.Fatal(err)
		}
		if res.Task.ID != -1 || api.Ref(res.Task.ID) != "~1" {
			t.Fatalf("offline: %+v", res.Task.ID)
		}
		st := syncNow(t, d)
		if st.State != "offline" || !strings.HasPrefix(st.Line, "⇅ Mac unreachable · ") {
			t.Fatalf("offline status: %+v", st)
		}
		// It can be changed by its provisional number.
		if _, err := d.client.Comment(ctx, -1, "two tins"); err != nil {
			t.Fatal(err)
		}
		rel.rule("/", "")
		if st := syncNow(t, d); st.State != "ok" || st.ToSend != 0 {
			t.Fatalf("back: %+v", st)
		}
		task, err := d.client.Get(ctx, -1) // the old number still leads to it
		if err != nil {
			t.Fatal(err)
		}
		if task.ID != 3 || task.Was != "~1" {
			t.Fatalf("numbered: id %d, was %q", task.ID, task.Was)
		}
		on, err := hc.Get(ctx, 3)
		if err != nil || on.Title != "Buy paint" || on.CommentCount() != 1 {
			t.Fatalf("on the hub: %+v %v", on, err)
		}
	})

	t.Run("a task made while the Mac answers is numbered before the answer", func(t *testing.T) {
		res, err := d.client.Create(ctx, map[string]any{"title": "Call the plumber"})
		if err != nil {
			t.Fatal(err)
		}
		if res.Task.ID != 4 || res.Task.Was != "~2" {
			t.Fatalf("got #%d (was %q)", res.Task.ID, res.Task.Was)
		}
	})

	t.Run("syncs broken off at each step finish next time, adding nothing twice", func(t *testing.T) {
		for _, step := range []string{"/api/v1/sync/hello", "/api/v1/sync/push", "/api/v1/sync/pull"} {
			title := "Broken at " + step
			// Made offline, so it goes in the sync that breaks.
			rel.rule("/", "down")
			if _, err := d.client.Create(ctx, map[string]any{"title": title}); err != nil {
				t.Fatal(err)
			}
			rel.rule("/", "")
			rel.rule(step, "once")
			syncNow(t, d)
			if st := syncNow(t, d); st.State != "ok" {
				t.Fatalf("%s: %+v", step, st)
			}
			n := 0
			for name := range titles(t, hc) {
				if name == title {
					n++
				}
			}
			if n != 1 {
				t.Fatalf("%s: %d on the hub", step, n)
			}
		}
		// And both sides agree on the whole list.
		mine, theirs := titles(t, d.client), titles(t, hc)
		if len(mine) != len(theirs) {
			t.Fatalf("%d here, %d on the hub", len(mine), len(theirs))
		}
		for title, task := range theirs {
			if mine[title].ID != task.ID || mine[title].Rev != task.Rev {
				t.Fatalf("%q: here #%d rev %d, hub #%d rev %d", title, mine[title].ID, mine[title].Rev, task.ID, task.Rev)
			}
		}
	})

	t.Run("an edit on each side reaches the other", func(t *testing.T) {
		got, _ := hc.Get(ctx, 1)
		if _, err := hc.Patch(ctx, 1, map[string]any{"priority": "high"}, got.Rev); err != nil {
			t.Fatal(err)
		}
		mine, _ := d.client.Get(ctx, 2)
		if _, err := d.client.Patch(ctx, 2, map[string]any{"due": "2026-12-24"}, mine.Rev); err != nil {
			t.Fatal(err)
		}
		syncNow(t, d)
		if task, _ := d.client.Get(ctx, 1); task.Priority != "high" {
			t.Fatalf("hub's edit here: %q", task.Priority)
		}
		if task, _ := hc.Get(ctx, 2); task.Due != "2026-12-24" {
			t.Fatalf("laptop's edit on the hub: %q", task.Due)
		}
	})

	t.Run("titles changed on both sides keep a conflict copy, settled from here", func(t *testing.T) {
		rel.rule("/", "down")
		mine, _ := d.client.Get(ctx, 3)
		if _, err := d.client.Patch(ctx, 3, map[string]any{"title": "Buy paint (white)"}, mine.Rev); err != nil {
			t.Fatal(err)
		}
		theirs, _ := hc.Get(ctx, 3)
		if _, err := hc.Patch(ctx, 3, map[string]any{"title": "Buy paint and brushes"}, theirs.Rev); err != nil {
			t.Fatal(err)
		}
		rel.rule("/", "")
		st := syncNow(t, d)
		if st.Conflicts != 1 || !strings.Contains(st.Line, "1 task with a conflict copy") {
			t.Fatalf("status: %+v", st)
		}
		here, _ := d.client.Get(ctx, 3)
		there, _ := hc.Get(ctx, 3)
		if here.Title != there.Title || len(here.Conflicts) != 1 || len(there.Conflicts) != 1 {
			t.Fatalf("here %q %+v, there %q %+v", here.Title, here.Conflicts, there.Title, there.Conflicts)
		}
		list := titles(t, hc)
		if list[here.Title].Copies != 1 {
			t.Fatalf("the hub's list says how many copies: %+v", list[here.Title])
		}
		copy := here.Conflicts[0]
		if _, err := d.client.SettleCopy(ctx, 3, copy.ID, true); err != nil {
			t.Fatal(err)
		}
		syncNow(t, d)
		there, _ = hc.Get(ctx, 3)
		if there.Title != copy.Value || len(there.Conflicts) != 0 {
			t.Fatalf("settled: %q %+v", there.Title, there.Conflicts)
		}
	})

	t.Run("a task deleted here while edited on the Mac can be restored with the edit", func(t *testing.T) {
		rel.rule("/", "down")
		if err := d.client.Delete(ctx, 2, api.AnyRev); err != nil {
			t.Fatal(err)
		}
		theirs, _ := hc.Get(ctx, 2)
		if _, err := hc.Comment(ctx, 2, "the green one"); err != nil {
			t.Fatal(err)
		}
		_ = theirs
		rel.rule("/", "")
		st := syncNow(t, d)
		if st.DeletedWhileEdited != 1 {
			t.Fatalf("status: %+v", st)
		}
		gone, err := d.client.Deleted(ctx)
		if err != nil || len(gone) != 1 || gone[0].ID != 2 || gone[0].Edits != 1 {
			t.Fatalf("deleted: %+v %v", gone, err)
		}
		if _, err := hc.Get(ctx, 2); !api.IsStatus(err, 404) {
			t.Fatalf("still on the hub: %v", err)
		}
		res, err := d.client.Restore(ctx, 2)
		if err != nil {
			t.Fatal(err)
		}
		if res.Task.CommentCount() != 1 {
			t.Fatalf("the comment made after: %+v", res.Task.Activity)
		}
		syncNow(t, d)
		back, err := hc.Get(ctx, 2)
		if err != nil || back.Title != "Paint the fence" || back.CommentCount() != 1 {
			t.Fatalf("on the hub: %+v %v", back, err)
		}
	})

	t.Run("a reminder is shown here only while the Mac can't be reached, and marked", func(t *testing.T) {
		var shown []string
		broken := true
		was := server.Notify
		server.Notify = func(title string) error {
			shown = append(shown, title)
			if broken {
				return errors.New("no desktop here")
			}
			return nil
		}
		defer func() { server.Notify = was }()
		when := time.Now().Add(-3 * time.Minute).UTC().Format("2006-01-02T15:04:05.000Z")
		res, err := hc.Create(ctx, map[string]any{"title": "Take the bins out", "remindAt": when})
		if err != nil {
			t.Fatal(err)
		}
		syncNow(t, d)
		// The Mac can be reached: it reminds, not this laptop.
		if n := d.srv.Remind(); n != 0 || len(shown) != 0 {
			t.Fatalf("shown while the Mac answers: %v", shown)
		}
		rel.rule("/", "down")
		syncNow(t, d)
		// The notification fails (G-010): it isn't marked, and is tried again later.
		if n := d.srv.Remind(); n != 0 || len(shown) != 1 || shown[0] != "Take the bins out" {
			t.Fatalf("shown: %v", shown)
		}
		if mine, _ := d.client.Get(ctx, res.Task.ID); mine.RemindedAt != "" {
			t.Fatal("marked though the notification failed")
		}
		if n := d.srv.Remind(); n != 0 || len(shown) != 1 {
			t.Fatalf("tried again at once: %v", shown)
		}
		// A minute on, with notifications working, it is shown and marked.
		broken = false
		realNow := d.store.Now
		d.store.Now = func() time.Time { return realNow().Add(time.Minute + time.Second) }
		n := d.srv.Remind()
		d.store.Now = realNow
		if n != 1 || len(shown) != 2 {
			t.Fatalf("shown: %v", shown)
		}
		if n := d.srv.Remind(); n != 0 {
			t.Fatal("shown twice")
		}
		rel.rule("/", "")
		syncNow(t, d)
		on, _ := hc.Get(ctx, res.Task.ID)
		if on.RemindedAt == "" {
			t.Fatal("the Mac doesn't know it was shown")
		}
	})

	t.Run("a laptop restored from a backup stops, and repair takes back what it lost", func(t *testing.T) {
		backup := filepath.Join(realserver.ShortDir(t), "backup")
		d.stop()
		if err := copyDir(filepath.Join(dir, "data"), filepath.Join(backup, "data")); err != nil {
			t.Fatal(err)
		}
		d = openDevice(outer, dir)
		if _, err := d.client.Create(ctx, map[string]any{"title": "Made after the backup"}); err != nil {
			t.Fatal(err)
		}
		syncNow(t, d)
		d.stop()
		if err := os.RemoveAll(filepath.Join(dir, "data")); err != nil {
			t.Fatal(err)
		}
		if err := copyDir(filepath.Join(backup, "data"), filepath.Join(dir, "data")); err != nil {
			t.Fatal(err)
		}
		d = openDevice(outer, dir)
		st := syncNow(t, d)
		if st.State != "stopped" || st.Problem == nil || st.Problem.Code != "restored" {
			t.Fatalf("restored: %+v", st)
		}
		plan, err := d.client.SyncRepair(ctx, false)
		if err != nil || plan.Done || len(plan.Plan) != 1 {
			t.Fatalf("plan: %+v %v", plan, err)
		}
		done, err := d.client.SyncRepair(ctx, true)
		if err != nil || !done.Done || done.Backup == "" {
			t.Fatalf("repair: %+v %v", done, err)
		}
		if _, err := os.Stat(done.Backup); err != nil {
			t.Fatalf("the backup: %v", err)
		}
		if _, ok := titles(t, d.client)["Made after the backup"]; !ok {
			t.Fatal("what the backup lacked is back")
		}
		if st := syncNow(t, d); st.State != "ok" {
			t.Fatalf("after repair: %+v", st)
		}
	})

	t.Run("repair after a push whose answer was lost dates again only what the Mac doesn't have", func(t *testing.T) {
		if st := syncNow(t, d); st.State != "ok" {
			t.Fatalf("before: %+v", st)
		}
		rel.rule("/api/v1/sync/push", "once") // it reaches the Mac; the answer doesn't come back
		if _, err := d.client.Create(ctx, map[string]any{"title": "Reached the Mac, answer lost"}); err != nil {
			t.Fatal(err)
		}
		rel.rule("/api/v1/sync/hello", "down") // and then the Mac can't be reached
		if _, ok := titles(t, hc)["Reached the Mac, answer lost"]; !ok {
			t.Fatal("the push reached the Mac")
		}
		// The clock jumps two days ahead and a change is made. The Mac is back, and
		// refuses the clock; then the clock is set right, and repair is run.
		d.store.Now = func() time.Time { return time.Now().Add(48 * time.Hour) }
		if _, err := d.client.Create(ctx, map[string]any{"title": "Dated ahead after the lost answer"}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(1500 * time.Millisecond) // the poke after the change, unanswered
		rel.rule("/api/v1/sync/hello", "")
		if st := syncNow(t, d); st.State != "stopped" || st.Problem == nil || st.Problem.Code != "clock_ahead" {
			t.Fatalf("clock ahead: %+v", st)
		}
		d.store.Now = time.Now
		plan, err := d.client.SyncRepair(ctx, false)
		if err != nil || len(plan.Plan) != 1 || !strings.HasPrefix(plan.Plan[0], "Date the event not yet sent") {
			t.Fatalf("plan: %+v %v", plan, err)
		}
		id := d.store.Device.ID
		done, err := d.client.SyncRepair(ctx, true)
		if err != nil || !done.Done {
			t.Fatalf("repair: %+v %v", done, err)
		}
		if st := syncNow(t, d); st.State != "ok" || d.store.Device.ID != id {
			t.Fatalf("after repair: %+v (device %s, was %s)", st, d.store.Device.ID, id)
		}
		list, err := hc.ListAll(ctx, api.ListOptions{Status: "all"})
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string]int{}
		for _, task := range list.Tasks {
			seen[task.Title]++
		}
		if seen["Reached the Mac, answer lost"] != 1 || seen["Dated ahead after the lost answer"] != 1 {
			t.Fatalf("on the Mac, each once: %v", seen)
		}
	})

	t.Run("sync off keeps the list and forgets the token", func(t *testing.T) {
		st, err := d.client.SyncOff(ctx)
		if err != nil || st.State != "off" {
			t.Fatalf("off: %+v %v", st, err)
		}
		if _, err := os.Stat(filepath.Join(dir, "data", "sync", "token")); !os.IsNotExist(err) {
			t.Fatal("the token is still there")
		}
		if len(titles(t, d.client)) == 0 {
			t.Fatal("the list went with it")
		}
	})
}

func copyDir(from, to string) error {
	return filepath.Walk(from, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(from, p)
		target := filepath.Join(to, rel)
		if fi.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !fi.Mode().IsRegular() {
			return nil
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, fi.Mode().Perm())
		if err != nil {
			return err
		}
		defer out.Close()
		_, err = io.Copy(out, in)
		return err
	})
}
