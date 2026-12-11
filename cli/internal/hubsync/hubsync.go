// Package hubsync is a device's side of sync with the hub (docs/SYNC.md,
// sections 11 to 15): the Go port of src/sync-client.js, in the same steps.
//
//  1. hello: how much of every log this device has, and the hash there. The
//     hub answers with its own counts, and a problem if anything is wrong.
//  2. push: what the hub lacks of this device's own log, in order.
//  3. pull: what this device lacks of every other log, the hub's own first.
//
// When the hub can't be reached it retries after 30 s, then twice as long each
// time, up to every 30 minutes; meanwhile it asks the hub's cheap /health every
// 30 s, and syncs at once when that answers, so a Mac that restarts is synced
// with within a minute. It logs once when the hub stops answering, with why,
// and once when it answers again; the last error is kept in the status.
package hubsync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"todos/internal/fold"
	"todos/internal/store"
)

const (
	day         = 24 * time.Hour
	firstWait   = 30 * time.Second
	longestWait = 30 * time.Minute
	// Every is how often it syncs while all is well.
	Every   = 5 * time.Minute
	timeout = 15 * time.Second
	// Under the hub's 4 MB, with room for the JSON around the lines.
	pushEvents = 500
	pushBytes  = 3_500_000
)

// ProbeEvery is how often, while it waits out a backoff, it asks the hub's
// /health whether it is back. Tests shorten it.
var ProbeEvery = 30 * time.Second

// Backoff is how long to wait after the nth failure in a row: 30 s, then
// twice as long each time, up to 30 minutes.
func Backoff(failures int) time.Duration {
	d := float64(firstWait) * math.Pow(2, float64(max(0, failures-1)))
	return time.Duration(math.Min(d, float64(longestWait)))
}

// Problem is why sync stopped, in this device's words, with what to do.
type Problem struct {
	Code    string `json:"code"`
	Message string `json:"message,omitempty"`
	Action  string `json:"action,omitempty"`
	Log     string `json:"log,omitempty"`
	S       int    `json:"s,omitempty"`
	SkewMs  *int64 `json:"skewMs,omitempty"`
}

// Hub is sync/hub.json: where the hub is and how syncing with it stands.
type Hub struct {
	Address  string         `json:"address,omitempty"`
	ID       string         `json:"id,omitempty"`
	Name     string         `json:"name,omitempty"`
	SkewMs   *int64         `json:"skewMs,omitempty"`
	Sent     int            `json:"sent"`
	LastSync string         `json:"lastSync,omitempty"`
	LastTry  string         `json:"lastTry,omitempty"`
	NextTry  string         `json:"nextTry,omitempty"`
	Failures int            `json:"failures,omitempty"`
	Problem  *Problem       `json:"problem,omitempty"`
	BackedUp string         `json:"backedUp,omitempty"`
	Logs     map[string]int `json:"logs,omitempty"`
	// The last sync that failed, and why, kept after syncing works again.
	LastError   string `json:"lastError,omitempty"`
	LastErrorAt string `json:"lastErrorAt,omitempty"`
}

// Error is something that stopped a sync.
type Error struct {
	Code    string
	Message string
	Problem *Problem
	// Cause is the error underneath, for the log: "dial tcp …: connection refused".
	Cause string
}

func (e *Error) Error() string { return e.Message }

// Reason is the message with the cause underneath it, if there is one.
func (e *Error) Reason() string {
	if e.Cause == "" || e.Cause == e.Message {
		return e.Message
	}
	return strings.TrimSuffix(e.Message, ".") + ": " + e.Cause
}

// cause is an HTTP error without the request around it ("Post \"…\": …").
func cause(err error) string {
	var ue *url.Error
	if errors.As(err, &ue) {
		err = ue.Err
	}
	return err.Error()
}

func fail(code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Status is what GET /api/v1/sync/status answers on a device.
type Status struct {
	State              string   `json:"state"`
	Role               string   `json:"role"`
	Device             string   `json:"device"`
	Hub                *string  `json:"hub"`
	LastSync           *string  `json:"lastSync"`
	LastTry            *string  `json:"lastTry"`
	NextTry            *string  `json:"nextTry"`
	ToSend             int      `json:"toSend"`
	Conflicts          int      `json:"conflicts"`
	DeletedWhileEdited int      `json:"deletedWhileEdited"`
	Unnumbered         int      `json:"unnumbered"`
	Clock              Clock    `json:"clock"`
	Problem            *Problem `json:"problem"`
	Line               string   `json:"line"`
	Pushed             int      `json:"pushed,omitempty"`
	Pulled             int      `json:"pulled,omitempty"`
	LastError          *string  `json:"lastError"`
	LastErrorAt        *string  `json:"lastErrorAt"`
}

type Clock struct {
	SkewMs int64 `json:"skewMs"`
}

// Client syncs one device's store with its hub.
type Client struct {
	Store *store.Store
	// Here is what this device is called in a sentence: "this laptop".
	Here string
	// Headers are sent with every request (tests: what `tailscale serve` adds).
	Headers map[string]string
	// AllowLoopback lets plain HTTP reach this machine (tests).
	AllowLoopback bool
	// OnSynced is called after each sync that reached the hub.
	OnSynced func()
	// Logf writes a line to todosd's log (the journal). Tests replace it.
	Logf func(format string, args ...any)

	mu      sync.Mutex // hub and state
	hub     Hub
	state   string
	running chan struct{} // closed when the sync under way ends
	result  Status
	runMu   sync.Mutex
	http    *http.Client
	timer   *time.Timer
	soon    *time.Timer
	stopped bool
	// logged is the state last written to the log: "ok", "offline" or
	// "stopped". The log has a line only when it changes.
	logged string
	// retryAt is when the backoff ends; until then the hub's /health is asked.
	retryAt time.Time
	// probeFailed: /health answered but the sync it started still failed, so
	// it waits out this backoff rather than try every ProbeEvery.
	probeFailed bool
}

// New makes the client for a store, reading sync/hub.json.
func New(s *store.Store, here string) *Client {
	c := &Client{Store: s, Here: here, state: "ok"}
	if raw, err := os.ReadFile(c.hubFile()); err == nil {
		_ = json.Unmarshal(raw, &c.hub)
	}
	if c.hub.Problem != nil {
		c.state = "stopped"
	}
	c.logged = c.state
	c.http = &http.Client{
		Timeout:       timeout,
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true, TLSHandshakeTimeout: 10 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return c
}

func (c *Client) logf(format string, args ...any) {
	if c.Logf != nil {
		c.Logf(format, args...)
		return
	}
	fmt.Fprintf(os.Stderr, "todosd: "+format+"\n", args...)
}

func (c *Client) hubFile() string   { return filepath.Join(c.Store.SyncDir, "hub.json") }
func (c *Client) tokenFile() string { return filepath.Join(c.Store.SyncDir, "token") }

func (c *Client) save() {
	b, _ := json.MarshalIndent(c.hub, "", "  ")
	_ = store.WriteFile(c.hubFile(), append(b, '\n'), 0o600)
}

func (c *Client) token() string {
	b, err := os.ReadFile(c.tokenFile())
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// On says whether sync is set up: an address and a token.
func (c *Client) On() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hub.Address != "" && c.token() != ""
}

// ---------- reaching the hub ----------

// inTailnet: a Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48).
func inTailnet(ip net.IP) bool {
	if v4 := ip.To4(); v4 != nil {
		return v4[0] == 100 && v4[1] >= 64 && v4[1] < 128
	}
	return strings.HasPrefix(strings.ToLower(ip.String()), "fd7a:115c:a1e0:")
}

// CheckAddress allows HTTPS anywhere, and plain HTTP only to a Tailscale address.
func (c *Client) CheckAddress(address string) (*url.URL, error) {
	u, err := url.Parse(address)
	if err != nil || u.Host == "" {
		return nil, fail("bad_address", "%s is not an address, such as https://studio.tail1234.ts.net.", address)
	}
	if u.Scheme == "https" {
		return u, nil
	}
	if u.Scheme == "http" {
		host := u.Hostname()
		if ip := net.ParseIP(host); ip != nil && (inTailnet(ip) || (c.AllowLoopback && ip.IsLoopback())) {
			return u, nil
		}
		if c.AllowLoopback && host == "localhost" {
			return u, nil
		}
	}
	return nil, fail("bad_address", "The Mac is reached over HTTPS (tailscale serve), or over plain HTTP only at a Tailscale address.")
}

type answer struct {
	status int
	body   map[string]json.RawMessage
}

func (a answer) field(name string, out any) bool {
	raw, ok := a.body[name]
	return ok && json.Unmarshal(raw, out) == nil
}

func (a answer) refusal() *Error {
	var e struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		S       int    `json:"s"`
		N       *int   `json:"n"`
	}
	a.field("error", &e)
	if e.Code == "" {
		e.Code = "refused"
	}
	if e.Message == "" {
		e.Message = fmt.Sprintf("The Mac answered %d.", a.status)
	}
	return &Error{Code: e.Code, Message: e.Message, Problem: &Problem{Code: e.Code, Message: e.Message, S: e.S}}
}

func (c *Client) call(ctx context.Context, method, path string, body any, token string) (answer, error) {
	c.mu.Lock()
	address := c.hub.Address
	c.mu.Unlock()
	if token == "" {
		token = c.token()
	}
	if address == "" {
		return answer{}, fail("not_set_up", "Sync isn't set up: todos sync setup <address>.")
	}
	if token == "" {
		return answer{}, fail("not_set_up", "There is no token for the Mac: todos sync setup <address>.")
	}
	base, err := c.CheckAddress(address)
	if err != nil {
		return answer{}, err
	}
	target := base.ResolveReference(&url.URL{Path: strings.TrimRight(base.Path, "/") + strings.SplitN(path, "?", 2)[0]})
	if i := strings.Index(path, "?"); i >= 0 {
		target.RawQuery = path[i+1:]
	}
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return answer{}, err
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, target.String(), reader)
	if err != nil {
		return answer{}, err
	}
	for k, v := range c.Headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Todos-Client", "todosd")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		e := fail("unreachable", "The Mac can't be reached.")
		e.Cause = cause(err)
		return answer{}, e
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		e := fail("unreachable", "The Mac's answer was cut off.")
		e.Cause = cause(err)
		return answer{}, e
	}
	a := answer{status: res.StatusCode}
	if res.StatusCode == 401 {
		return a, &Error{Code: "token_refused", Message: "The Mac no longer accepts this device's token."}
	}
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		return a, fail("unreachable", "The Mac's address answered with a redirect (%d), which isn't followed.", res.StatusCode)
	}
	if len(raw) > 0 && json.Unmarshal(raw, &a.body) != nil {
		return a, fail("unreachable", "Something at %s answered that isn't Todos (%d).", address, res.StatusCode)
	}
	if a.body == nil && res.StatusCode != 204 {
		return a, fail("unreachable", "Something at %s answered that isn't Todos (%d).", address, res.StatusCode)
	}
	return a, nil
}

// word puts a problem in this device's words, with what to do about it.
func (c *Client) word(p Problem) *Problem {
	theMac := "the Mac"
	here := c.Here
	switch p.Code {
	case "layout_hub_newer":
		p.Message, p.Action = theMac+" has a newer Todos", "update todosd on "+here
	case "layout_device_newer":
		p.Message, p.Action = here+"'s Todos is newer than "+theMac+"'s", "update Todos on the Mac"
	case "diverged", "restored", "device_taken":
		p.Message, p.Action = here+"'s history and "+theMac+"'s differ (a copy or a restored backup)", "todos sync repair"
	case "clock_ahead":
		skew := int64(day / time.Millisecond)
		if p.SkewMs != nil {
			skew = *p.SkewMs
		}
		days := int(math.Round(float64(skew) / float64(day/time.Millisecond)))
		if days == 0 {
			days = 1
		}
		s := ""
		if skew >= 2*int64(day/time.Millisecond) {
			s = "s"
		}
		p.Message, p.Action = fmt.Sprintf("%s's clock is %d day%s ahead", here, days, s), "set it right, then todos sync (or todos sync repair)"
	case "clock_behind":
		p.Message, p.Action = here+"'s clock is more than a day behind", "set it right, then todos sync"
	case "token_refused":
		p.Message, p.Action = theMac+" no longer accepts "+here+"'s token", "todos sync setup <address>"
	case "wrong_device":
		p.Message, p.Action = "this token belongs to another device", "todos sync setup <address> with a token of its own"
	default:
		if p.Action == "" {
			p.Action = "todos sync status"
		}
	}
	return &p
}

// ---------- one sync ----------

type logCount struct {
	N    int    `json:"n"`
	Hash string `json:"hash"`
}

type helloAnswer struct {
	Hub     string              `json:"hub"`
	Name    string              `json:"name"`
	Layout  int                 `json:"layout"`
	Now     string              `json:"now"`
	First   bool                `json:"first"`
	Logs    map[string]logCount `json:"logs"`
	Problem *Problem            `json:"problem"`
}

func (c *Client) counts() map[string]logCount {
	out := map[string]logCount{}
	_ = c.Store.Do(func() error {
		for id, l := range c.Store.Logs {
			out[id] = logCount{N: l.Count(), Hash: l.Hash()}
		}
		return nil
	})
	return out
}

func (c *Client) hello(ctx context.Context) (*helloAnswer, error) {
	d := c.Store.Device
	a, err := c.call(ctx, "POST", "/api/v1/sync/hello", map[string]any{
		"device": d.ID, "name": d.Name, "layout": fold.Layout, "app": "todosd (Go)",
		"now": fold.ISO(c.Store.Now().UnixMilli()), "logs": c.counts(),
	}, "")
	if err != nil {
		return nil, err
	}
	if a.status != 200 {
		return nil, a.refusal()
	}
	var h helloAnswer
	raw, _ := json.Marshal(a.body)
	if err := json.Unmarshal(raw, &h); err != nil {
		return nil, fail("unreachable", "The Mac's answer to hello can't be read.")
	}
	c.mu.Lock()
	if h.Name != "" {
		c.hub.Name = h.Name
	}
	c.hub.ID = h.Hub
	if t, err := time.Parse(time.RFC3339Nano, h.Now); err == nil {
		skew := c.Store.Now().UnixMilli() - t.UnixMilli() // ahead is positive
		c.hub.SkewMs = &skew
	}
	// How much of this device's log the hub has, even when it names a problem:
	// repair dates again only what the hub doesn't have, and a push whose answer
	// was lost may have reached it.
	if own, ok := h.Logs[c.Store.Device.ID]; ok {
		c.hub.Sent = own.N
	}
	c.mu.Unlock()
	if h.Problem != nil {
		return &h, &Error{Code: h.Problem.Code, Message: h.Problem.Message, Problem: h.Problem}
	}
	// Where this device has more of a log than the hub, it checks the hub's
	// hash at the hub's count against its own.
	var diverged string
	_ = c.Store.Do(func() error {
		for id, theirs := range h.Logs {
			l := c.Store.Logs[id]
			if l == nil || theirs.N == 0 || l.Count() <= theirs.N {
				continue
			}
			if l.HashAt(theirs.N) != theirs.Hash {
				diverged = id
			}
		}
		return nil
	})
	if diverged != "" {
		return &h, &Error{Code: "diverged", Message: fmt.Sprintf("This device's copy of %s and the Mac's differ.", diverged), Problem: &Problem{Code: "diverged", Log: diverged}}
	}
	return &h, nil
}

func (c *Client) push(ctx context.Context, from int) (int, error) {
	pushed := 0
	for {
		var lines []string
		var count int
		_ = c.Store.Do(func() error {
			own := c.Store.Own()
			count = own.Count()
			bytes := 0
			for _, line := range own.Lines(from-1, min(count, from-1+pushEvents)) {
				if len(lines) > 0 && bytes+len(line) > pushBytes {
					break
				}
				lines = append(lines, line)
				bytes += len(line) + 8
			}
			return nil
		})
		if from > count {
			return pushed, nil
		}
		a, err := c.call(ctx, "POST", "/api/v1/sync/push", map[string]any{"device": c.Store.Device.ID, "from": from, "events": lines}, "")
		if err != nil {
			return pushed, err
		}
		if a.status != 200 {
			var e struct {
				N *int `json:"n"`
			}
			a.field("error", &e)
			if e.N != nil {
				c.mu.Lock()
				c.hub.Sent = *e.N
				c.mu.Unlock()
			}
			return pushed, a.refusal()
		}
		var n int
		a.field("n", &n)
		c.mu.Lock()
		c.hub.Sent = n
		c.mu.Unlock()
		pushed += n - from + 1
		from = n + 1
	}
}

func (c *Client) pull(ctx context.Context, own bool) (int, error) {
	taken := 0
	for rounds := 0; rounds < 10_000; rounds++ {
		var have []string
		_ = c.Store.Do(func() error {
			for id, l := range c.Store.Logs {
				if own || id != c.Store.Device.ID {
					have = append(have, fmt.Sprintf("%s:%d", id, l.Count()))
				}
			}
			return nil
		})
		path := "/api/v1/sync/pull?have=" + url.QueryEscape(strings.Join(have, ","))
		if own {
			path += "&own=true"
		}
		a, err := c.call(ctx, "GET", path, nil, "")
		if err != nil {
			return taken, err
		}
		if a.status != 200 {
			return taken, a.refusal()
		}
		var lines []string
		var more bool
		a.field("events", &lines)
		a.field("more", &more)
		got, ahead, err := c.Store.Take(lines, own)
		if err != nil {
			return taken, &Error{Code: "error", Message: err.Error()}
		}
		taken += got
		if ahead != "" {
			return taken, &Error{Code: "hub_clock_ahead", Message: fmt.Sprintf("Events from %s are dated more than a day ahead of this device's clock.", ahead),
				Problem: &Problem{Code: "hub_clock_ahead", Message: "the Mac's clock, or this device's, is more than a day out"}}
		}
		if !more || (got == 0 && len(lines) == 0) {
			break
		}
	}
	counts := map[string]int{}
	_ = c.Store.Do(func() error {
		for id, l := range c.Store.Logs {
			counts[id] = l.Count()
		}
		return nil
	})
	c.mu.Lock()
	c.hub.Logs = counts
	c.mu.Unlock()
	return taken, nil
}

// Sync syncs once, and answers the status. A sync already under way is
// waited for rather than started again. What went wrong is in the status.
func (c *Client) Sync(ctx context.Context) Status {
	c.runMu.Lock()
	if c.running != nil {
		wait := c.running
		c.runMu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
		}
		return c.Status()
	}
	done := make(chan struct{})
	c.running = done
	c.runMu.Unlock()
	defer func() {
		c.runMu.Lock()
		c.running = nil
		close(done)
		c.runMu.Unlock()
	}()
	// The sync itself runs to its end even if whoever asked stops waiting.
	result := make(chan Status, 1)
	go func() { result <- c.syncOnce(context.WithoutCancel(ctx)) }()
	select {
	case s := <-result:
		return s
	case <-ctx.Done():
		return c.Status()
	}
}

func (c *Client) syncOnce(ctx context.Context) Status {
	c.mu.Lock()
	c.state = "syncing"
	c.hub.LastTry = fold.ISO(c.Store.Now().UnixMilli())
	c.mu.Unlock()
	pushed, pulled, err := c.exchange(ctx)
	c.mu.Lock()
	if err == nil {
		c.hub.LastSync = fold.ISO(c.Store.Now().UnixMilli())
		c.hub.Failures = 0
		c.hub.Problem = nil
		c.hub.NextTry = ""
		c.state = "ok"
		c.probeFailed = false
		if c.logged != "ok" {
			after := ""
			if c.hub.LastError != "" {
				after = "; the last error was: " + c.hub.LastError
			}
			c.logf("synced with the Mac at %s again%s", c.hub.Address, after)
		}
	} else {
		var e *Error
		if !errors.As(err, &e) {
			e = &Error{Code: "error", Message: err.Error()}
		}
		c.hub.LastError = e.Reason()
		c.hub.LastErrorAt = c.hub.LastTry
		if e.Code == "unreachable" {
			c.hub.Failures++
			c.hub.NextTry = fold.ISO(c.Store.Now().Add(Backoff(c.hub.Failures)).UnixMilli())
			c.state = "offline"
		} else {
			p := Problem{Code: e.Code, Message: e.Message}
			if e.Problem != nil {
				p = *e.Problem
				if p.Message == "" {
					p.Message = e.Message
				}
			}
			c.hub.Problem = c.word(p)
			c.state = "stopped"
		}
		if c.logged != c.state {
			if c.state == "offline" {
				c.logf("can't reach the Mac at %s: %s; trying again in %s, and asking its /health every %s meanwhile",
					c.hub.Address, c.hub.LastError, Backoff(c.hub.Failures), ProbeEvery)
			} else {
				action := ""
				if c.hub.Problem.Action != "" {
					action = " (" + c.hub.Problem.Action + ")"
				}
				c.logf("sync with the Mac at %s stopped: %s%s", c.hub.Address, c.hub.LastError, action)
			}
		}
	}
	c.logged = c.state
	c.save()
	c.mu.Unlock()
	if err == nil && c.OnSynced != nil {
		c.OnSynced()
	}
	s := c.Status()
	s.Pushed, s.Pulled = pushed, pulled
	return s
}

func (c *Client) exchange(ctx context.Context) (int, int, error) {
	h, err := c.hello(ctx)
	if err != nil {
		return 0, 0, err
	}
	if h.First {
		if err := c.backUpFirst(); err != nil {
			return 0, 0, err
		}
	}
	own := h.Logs[c.Store.Device.ID].N
	c.mu.Lock()
	c.hub.Sent = own
	c.mu.Unlock()
	pushed, err := c.push(ctx, own+1)
	if err != nil {
		return pushed, 0, err
	}
	pulled, err := c.pull(ctx, false)
	return pushed, pulled, err
}

// ---------- backups ----------

func (c *Client) backUpFirst() error {
	c.mu.Lock()
	done := c.hub.BackedUp != ""
	c.mu.Unlock()
	if done {
		return nil
	}
	dir, err := c.Backup("first-sync")
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.hub.BackedUp = dir
	c.save()
	c.mu.Unlock()
	return nil
}

// Backup copies the data folder to backups/<time>-<label>/: everything but
// the backups themselves, checkpoints, locks and the token.
func (c *Client) Backup(label string) (string, error) {
	dataDir := c.Store.Dir
	stamp := strings.ReplaceAll(c.Store.Now().UTC().Format("2006-01-02T15:04:05Z"), ":", "-")
	backups := filepath.Join(dataDir, "backups")
	dir := filepath.Join(backups, stamp+"-"+label)
	for i := 2; exists(dir); i++ {
		dir = filepath.Join(backups, fmt.Sprintf("%s-%s-%d", stamp, label, i))
	}
	skip := map[string]bool{backups: true, filepath.Join(c.Store.SyncDir, "fold"): true, c.Store.Lock: true, c.tokenFile(): true}
	err := c.Store.Do(func() error {
		return store.WithLock(c.Store.Lock, func() error {
			return filepath.Walk(dataDir, func(p string, info os.FileInfo, err error) error {
				if err != nil {
					return err
				}
				if skip[p] || strings.HasSuffix(p, ".lock") || strings.HasSuffix(p, ".tmp") || strings.HasSuffix(p, ".sock") {
					if info.IsDir() {
						return filepath.SkipDir
					}
					return nil
				}
				rel, _ := filepath.Rel(dataDir, p)
				to := filepath.Join(dir, rel)
				if info.IsDir() {
					return os.MkdirAll(to, 0o700)
				}
				if !info.Mode().IsRegular() {
					return nil
				}
				b, err := os.ReadFile(p)
				if err != nil {
					return err
				}
				return os.WriteFile(to, b, 0o600)
			})
		})
	})
	return dir, err
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// ---------- when to sync ----------

// Start syncs now, then every five minutes, or by the backoff while the hub
// can't be reached, asking its /health every ProbeEvery meanwhile.
func (c *Client) Start() {
	c.mu.Lock()
	c.stopped = false
	c.mu.Unlock()
	c.schedule(0)
}

func (c *Client) schedule(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.timer != nil {
		c.timer.Stop()
	}
	if c.stopped {
		return
	}
	c.timer = time.AfterFunc(d, c.tick)
}

// tick syncs when it is time. While a backoff runs, it asks the hub's /health
// instead, and syncs at once if it answers.
func (c *Client) tick() {
	if !c.On() {
		c.schedule(Every)
		return
	}
	c.mu.Lock()
	offline, left, probeFailed := c.state == "offline", time.Until(c.retryAt), c.probeFailed
	c.mu.Unlock()
	probed := false
	if offline && left > time.Second {
		if probeFailed || !c.probe() {
			c.schedule(min(left, ProbeEvery))
			return
		}
		probed = true
	}
	s := c.Sync(context.Background())
	next := Every
	if s.State == "offline" {
		c.mu.Lock()
		wait := Backoff(c.hub.Failures)
		c.retryAt = time.Now().Add(wait)
		c.probeFailed = probed
		c.mu.Unlock()
		next = min(wait, ProbeEvery)
	}
	c.schedule(next)
}

// probe asks the hub's /health, which answers quickly and needs nothing.
func (c *Client) probe() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	a, err := c.call(ctx, "GET", "/api/v1/health", nil, "")
	if err != nil || a.status != 200 {
		return false
	}
	var status string
	return a.field("status", &status) && status == "ok"
}

// Poke syncs within a second of a change, several changes going together.
// While the hub can't be reached it tries once, without resetting the backoff.
func (c *Client) Poke() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.soon != nil || c.stopped || c.state == "stopped" || c.hub.Address == "" {
		return
	}
	c.soon = time.AfterFunc(time.Second, func() {
		c.mu.Lock()
		c.soon = nil
		failures := c.hub.Failures
		c.mu.Unlock()
		s := c.Sync(context.Background())
		if s.State == "offline" {
			c.mu.Lock()
			c.hub.Failures = failures
			c.save()
			c.mu.Unlock()
		} else {
			c.schedule(Every)
		}
	})
}

// Stop stops syncing by itself.
func (c *Client) Stop() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stopped = true
	if c.timer != nil {
		c.timer.Stop()
	}
	if c.soon != nil {
		c.soon.Stop()
		c.soon = nil
	}
}

// ---------- status ----------

// Status is how syncing stands, with its line.
func (c *Client) Status() Status {
	var toSend, conflicts, deletedEdited, unnumbered int
	_ = c.Store.Do(func() error {
		meta := c.Store.State().Obj("meta")
		for _, k := range meta.Obj("conflicts").Keys() {
			if len(meta.Obj("conflicts").Arr(k)) > 0 {
				conflicts++
			}
		}
		for _, k := range meta.Obj("deleted").Keys() {
			if len(meta.Obj("deleted").Obj(k).Arr("after")) > 0 {
				deletedEdited++
			}
		}
		unnumbered = meta.Obj("unnumbered").Len()
		toSend = c.Store.Own().Count()
		return nil
	})
	on := c.On()
	c.mu.Lock()
	defer c.mu.Unlock()
	toSend = max(0, toSend-c.hub.Sent)
	opt := func(s string) *string {
		if s == "" {
			return nil
		}
		return &s
	}
	s := Status{
		State: c.state, Role: "device", Device: c.Store.Device.ID, Hub: opt(c.hub.Address),
		LastSync: opt(c.hub.LastSync), LastTry: opt(c.hub.LastTry), NextTry: opt(c.hub.NextTry),
		ToSend: toSend, Conflicts: conflicts, DeletedWhileEdited: deletedEdited, Unnumbered: unnumbered,
		Problem: c.hub.Problem, LastError: opt(c.hub.LastError), LastErrorAt: opt(c.hub.LastErrorAt),
	}
	if !on {
		s.State = "off"
	}
	if c.hub.SkewMs != nil {
		s.Clock.SkewMs = *c.hub.SkewMs
	}
	s.Line = Line(s, c.Store.Now(), c.Here)
	return s
}

// Offline says whether the last try to reach the hub failed for want of it.
func (c *Client) Offline() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state == "offline"
}

// LastTry is when it last tried to reach the hub.
func (c *Client) LastTry() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	t, _ := time.Parse(time.RFC3339Nano, c.hub.LastTry)
	return t
}

// ---------- setting up, and stopping ----------

// Setup sets sync up with the hub at address, with a device token or the
// shared access token, which is traded for a device token and forgotten.
// The token is kept in sync/token, readable by this user alone.
func (c *Client) Setup(ctx context.Context, address, token string) (Status, error) {
	address = strings.TrimRight(strings.TrimSpace(address), "/")
	if !strings.Contains(address, "://") {
		address = "https://" + address
	}
	if _, err := c.CheckAddress(address); err != nil {
		return Status{}, err
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return Status{}, fail("invalid", "The token is empty.")
	}
	c.mu.Lock()
	previous := c.hub.Address
	c.hub.Address = address
	c.mu.Unlock()
	undo := func() {
		c.mu.Lock()
		c.hub.Address = previous
		c.mu.Unlock()
	}
	if !strings.HasPrefix(token, "tdv1_") {
		a, err := c.call(ctx, "POST", "/api/v1/sync/devices", map[string]any{"name": c.Store.Device.Name}, token)
		if err != nil {
			undo()
			var e *Error
			if errors.As(err, &e) && e.Code == "token_refused" {
				return Status{}, fail("token_refused", "The Mac didn't accept that token: copy it again from Todos → Remote Access.")
			}
			return Status{}, err
		}
		if a.status != 201 {
			undo()
			return Status{}, a.refusal()
		}
		var made struct {
			Token string `json:"token"`
		}
		raw, _ := json.Marshal(a.body)
		_ = json.Unmarshal(raw, &made)
		if made.Token == "" {
			return Status{}, fail("refused", "The Mac didn't give a device token.")
		}
		token = made.Token
	}
	if err := store.WriteFile(c.tokenFile(), []byte(token+"\n"), 0o600); err != nil {
		undo()
		return Status{}, err
	}
	c.mu.Lock()
	if previous != address {
		c.hub.Sent, c.hub.LastSync, c.hub.Logs = 0, "", nil
	}
	c.hub.Problem, c.hub.Failures, c.hub.NextTry = nil, 0, ""
	c.state = "ok"
	c.stopped = false
	c.save()
	c.mu.Unlock()
	s := c.Sync(ctx)
	c.schedule(Every)
	return s, nil
}

// Off forgets the token and stops syncing. The list and its history stay.
func (c *Client) Off() Status {
	c.Stop()
	os.Remove(c.tokenFile())
	c.mu.Lock()
	c.hub.Problem, c.hub.Failures, c.hub.NextTry = nil, 0, ""
	c.state = "ok"
	c.save()
	c.mu.Unlock()
	return c.Status()
}
