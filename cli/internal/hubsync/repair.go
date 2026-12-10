package hubsync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"todos/internal/fold"
	"todos/internal/store"
)

// Repair, as repair() in src/sync-client.js (docs/SYNC.md, section 14): what
// it would do about the problem sync stopped on, and with yes, doing it. Before
// changing anything it copies the data folder to backups/<time>-repair/.

// RepairResult is what repair found, and did.
type RepairResult struct {
	Problem *Problem `json:"problem"`
	Plan    []string `json:"plan"`
	Done    bool     `json:"done"`
	Backup  string   `json:"backup,omitempty"`
	Status  *Status  `json:"status,omitempty"`
}

// Repair says what it would do, and does it given yes.
func (c *Client) Repair(ctx context.Context, yes bool) (*RepairResult, error) {
	var problem *Problem
	if _, err := c.hello(ctx); err != nil {
		var e *Error
		if !errors.As(err, &e) || e.Code == "unreachable" || e.Code == "not_set_up" {
			return nil, err
		}
		if e.Problem != nil {
			problem = e.Problem
		} else {
			problem = &Problem{Code: e.Code, Message: e.Message}
		}
	}
	own := c.Store.Device.ID
	c.mu.Lock()
	sent := c.hub.Sent
	c.mu.Unlock()
	var count, ahead int
	_ = c.Store.Do(func() error {
		l := c.Store.Own()
		count = l.Count()
		limit := c.Store.Now().UnixMilli() + 60_000
		for _, e := range l.Events[min(sent, count):] {
			if e.T > limit {
				ahead++
			}
		}
		return nil
	})

	var plan []string
	clock := problem == nil || problem.Code == "clock_ahead"
	switch {
	case problem == nil && ahead == 0:
		return &RepairResult{Plan: []string{"Nothing to repair."}}, nil
	case clock:
		n := count - sent
		if n == 1 {
			plan = []string{"Date the event not yet sent as of now, keeping its place in order."}
		} else {
			plan = []string{fmt.Sprintf("Date the %d events not yet sent as of now, keeping their place in order.", n)}
		}
	case problem.Code == "restored":
		plan = []string{"Take back from the Mac the events of this device that this copy lost (it was restored from a backup). Nothing is lost."}
	case problem.Code == "diverged" && problem.Log != "" && problem.Log != own:
		plan = []string{fmt.Sprintf("This device's copy of %s differs from the Mac's: replace it with the Mac's.", problem.Log)}
	case problem.Code == "diverged" || problem.Code == "device_taken":
		plan = []string{"Make this install a device of its own: a new device id, with the events it made since it was copied, dated as of now. The history it shares with the other install stays that one's."}
	default:
		return &RepairResult{Problem: problem, Plan: []string{fmt.Sprintf("Repair can't help with this: %s.", c.word(*problem).Message)}}, nil
	}
	if !yes {
		return &RepairResult{Problem: problem, Plan: plan}, nil
	}

	kept, err := c.Backup("repair")
	if err != nil {
		return nil, err
	}
	switch {
	case clock:
		err = c.restamp(sent)
	case problem.Code == "restored":
		_, err = c.pull(ctx, true)
		if err == nil {
			err = c.Store.Do(c.Store.Reload)
		}
	case problem.Code == "diverged" && problem.Log != "" && problem.Log != own:
		err = c.replaceLog(ctx, problem.Log)
	default:
		err = c.becomeOwnDevice(ctx)
	}
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.hub.Problem = nil
	c.state = "ok"
	c.save()
	c.mu.Unlock()
	after := c.Sync(ctx)
	return &RepairResult{Problem: problem, Plan: plan, Done: true, Backup: kept, Status: &after}, nil
}

// topStamp is the latest stamp among events.
func topStamp(events []*fold.Event) fold.Stamp {
	var top fold.Stamp
	for _, e := range events {
		if s := (fold.Stamp{T: e.T, C: e.C}); s.After(top) {
			top = s
		}
	}
	return top
}

// restamp dates the events from `from` on as of now, in the same order. They
// never left this device, so nobody has them under their old stamps.
func (c *Client) restamp(from int) error {
	return c.Store.Do(func() error {
		err := store.WithLock(c.Store.Lock, func() error {
			own := c.Store.Own()
			var before []*fold.Event
			for id, l := range c.Store.Logs {
				if id != own.Device {
					before = append(before, l.Events...)
				}
			}
			before = append(before, own.Events[:min(from, own.Count())]...)
			top := topStamp(before)
			wall := c.Store.Now().UnixMilli()
			last := fold.Stamp{T: top.T, C: top.C}
			if wall > top.T {
				last = fold.Stamp{T: wall, C: -1}
			}
			var fresh []*fold.Event
			for _, e := range own.Events[min(from, own.Count()):] {
				last = fold.Stamp{T: last.T, C: last.C + 1}
				m := fold.CloneObj(e.M)
				m.Set("t", float64(last.T))
				m.Set("c", float64(last.C))
				m.Set("at", fold.ISO(wall))
				ev, err := fold.EventFrom(m)
				if err != nil {
					return err
				}
				fresh = append(fresh, ev)
			}
			if err := own.Cut(from); err != nil {
				return err
			}
			return own.Append(fresh)
		})
		if err != nil {
			return err
		}
		return c.Store.Reload()
	})
}

func (c *Client) replaceLog(ctx context.Context, id string) error {
	err := c.Store.Do(func() error {
		return store.WithLock(c.Store.Lock, func() error {
			if err := os.Remove(store.NewLog(c.Store.LogsDir, id).File); err != nil && !os.IsNotExist(err) {
				return err
			}
			return nil
		})
	})
	if err != nil {
		return err
	}
	if err := c.Store.Do(c.Store.Reload); err != nil {
		return err
	}
	_, err = c.pull(ctx, false)
	return err
}

// becomeOwnDevice makes a copy that went on by itself a device of its own.
// The events it shares with the hub's copy stay the other install's; its own
// since then go to a new log under a new id, dated as of now, with a token of
// its own.
func (c *Client) becomeOwnDevice(ctx context.Context) error {
	d := c.Store.Device
	fresh := strings.Split(d.ID, "-")[0] + "-" + store.RandomID()
	// A token of its own, bound at once to the new id with nothing of its own yet.
	made, err := c.call(ctx, "POST", "/api/v1/sync/devices", map[string]any{"name": d.Name}, "")
	if err != nil {
		return err
	}
	if made.status != 201 {
		return made.refusal()
	}
	var body struct {
		Token string `json:"token"`
	}
	raw, _ := json.Marshal(made.body)
	_ = json.Unmarshal(raw, &body)
	hi, err := c.call(ctx, "POST", "/api/v1/sync/hello", map[string]any{
		"device": fresh, "name": d.Name, "layout": fold.Layout, "app": "todosd (Go)", "now": fold.ISO(c.Store.Now().UnixMilli()), "logs": map[string]any{},
	}, body.Token)
	if err != nil {
		return err
	}
	var p *Problem
	hi.field("problem", &p)
	if hi.status != 200 || p != nil {
		return &Error{Code: "refused", Message: fmt.Sprintf("The Mac answered %d to the new device's hello.", hi.status)}
	}

	// The hub's copy of the old log, to find where the two went apart; every
	// other log is brought up to date on the way.
	var theirs []string
	for rounds := 0; ; rounds++ {
		var have []string
		_ = c.Store.Do(func() error {
			for id, l := range c.Store.Logs {
				if id != d.ID {
					have = append(have, fmt.Sprintf("%s:%d", id, l.Count()))
				}
			}
			return nil
		})
		have = append(have, fmt.Sprintf("%s:%d", d.ID, len(theirs)))
		got, err := c.call(ctx, "GET", "/api/v1/sync/pull?have="+url.QueryEscape(strings.Join(have, ","))+"&limit=5000", nil, body.Token)
		if err != nil {
			return err
		}
		if got.status != 200 {
			return got.refusal()
		}
		var lines []string
		var more bool
		got.field("events", &lines)
		got.field("more", &more)
		var mine, others []string
		for _, l := range lines {
			if strings.Contains(l, `"d":"`+d.ID+`"`) {
				if ev, err := fold.ParseEvent([]byte(l)); err == nil && ev.D == d.ID {
					mine = append(mine, l)
					continue
				}
			}
			others = append(others, l)
		}
		taken, _, err := c.Store.Take(others, false)
		if err != nil {
			return err
		}
		theirs = append(theirs, mine...)
		if !more {
			break
		}
		if (len(mine) == 0 && taken == 0) || rounds > 10_000 {
			return &Error{Code: "refused", Message: "The Mac's copy of this device's history couldn't be read."}
		}
	}

	return c.Store.Do(func() error {
		err := store.WithLock(c.Store.Lock, func() error {
			old := c.Store.Logs[d.ID]
			ownLines := old.Lines(0, old.Count())
			split := 0
			for split < len(ownLines) && split < len(theirs) && ownLines[split] == theirs[split] {
				split++
			}
			since := append([]*fold.Event(nil), old.Events[split:]...)
			// The old log becomes the hub's copy of it; what this install made since goes to the new one.
			if err := os.Remove(old.File); err != nil {
				return err
			}
			replaced := store.NewLog(c.Store.LogsDir, d.ID)
			var events []*fold.Event
			for _, l := range theirs {
				ev, err := fold.ParseEvent([]byte(l))
				if err != nil {
					return err
				}
				events = append(events, ev)
			}
			if err := replaced.AppendLines(theirs, events); err != nil {
				return err
			}
			c.Store.Logs[d.ID] = replaced
			var others []*fold.Event
			for _, l := range c.Store.Logs {
				others = append(others, l.Events...)
			}
			top := topStamp(others)
			wall := c.Store.Now().UnixMilli()
			last := top
			if wall > top.T {
				last = fold.Stamp{T: wall, C: -1}
			}
			next := func(m *fold.Obj) {
				last = fold.Stamp{T: last.T, C: last.C + 1}
				m.Set("t", float64(last.T))
				m.Set("c", float64(last.C))
				m.Set("at", fold.ISO(wall))
			}
			// Only what was made before the two went apart is renumbered: after it,
			// both installs went on from the same provisional counter, and the
			// copy's own keep their numbers under its new id.
			given := numbersGiven(others, d.ID, split)
			named := fold.NewObj("v", float64(fold.Layout), "d", fresh, "s", 1.0)
			next(named)
			named.Set("z", c.Store.Zone)
			named.Set("k", "device.name")
			named.Set("p", fold.NewObj("name", d.Name))
			var moved []*fold.Event
			first, _ := fold.EventFrom(named)
			moved = append(moved, first)
			for i, e := range since {
				m := fold.CloneObj(e.M)
				m.Set("d", fresh)
				m.Set("s", float64(i+2))
				next(m)
				m.Set("p", renumber(m.Get("p"), given, e.K, ""))
				ev, err := fold.EventFrom(m)
				if err != nil {
					return err
				}
				moved = append(moved, ev)
			}
			log := store.NewLog(c.Store.LogsDir, fresh)
			if err := log.Append(moved); err != nil {
				return err
			}
			c.Store.Device.CopiedFrom = d.ID
			c.Store.Device.ID = fresh
			if err := c.Store.SaveDevice(); err != nil {
				return err
			}
			if err := store.WriteFile(c.tokenFile(), []byte(body.Token+"\n"), 0o600); err != nil {
				return err
			}
			c.mu.Lock()
			c.hub.Sent = 0
			c.hub.BackedUp = ""
			c.mu.Unlock()
			return nil
		})
		if err != nil {
			return err
		}
		return c.Store.Reload()
	})
}

// given is a number the hub gave something a device made provisionally: the
// provisional first of its range, and the real first.
type given struct {
	typ          string
	start, first int
}

// numbersGiven is the numbers the hub gave a device's provisional things, from
// its hub.number events. An event with p.prov j made its things -j, -j+1, …
// (and its events -1000·j, …), which the hub numbered from `first`.
func numbersGiven(events []*fold.Event, device string, upTo int) []given {
	prov := map[string]int{}
	for _, e := range events {
		if e.D == device && e.S <= upTo {
			if j, ok := e.P.Get("prov").(float64); ok && j != 0 {
				prov[e.UID()] = int(j)
			}
		}
	}
	var out []given
	for _, e := range events {
		if e.K != "hub.number" {
			continue
		}
		f := e.P.Obj("for")
		for _, uid := range f.Keys() {
			j, ok := prov[uid]
			if !ok {
				continue
			}
			types := f.Obj(uid)
			for _, t := range types.Keys() {
				start := -j * 1000
				if t == "task" || t == "habit" || t == "asp" {
					start = -j
				}
				out = append(out, given{t, start, types.Int(t)})
			}
		}
	}
	return out
}

// The fields of a payload that name something by number, and of what type.
var refs = map[string]string{"task": "task", "habit": "habit", "aspiration": "asp", "id": "asp", "change": "change", "dependsOn": "task", "add": "task", "remove": "task", "add_depends_on": "task", "remove_depends_on": "task"}
var targets = map[string]string{"habit.undo": "hev", "asp.undo": "aev"}

// renumber replaces every provisional number of the old device's that the hub
// has numbered with the real one: under the new device id, its provisional
// numbers would mean nothing.
func renumber(v any, numbers []given, kind, typ string) any {
	switch x := v.(type) {
	case []any:
		out := make([]any, len(x))
		for i, y := range x {
			out[i] = renumber(y, numbers, kind, typ)
		}
		return out
	case *fold.Obj:
		out := fold.NewObj()
		for _, k := range x.Keys() {
			if k == "prov" {
				out.Set(k, x.Get(k))
				continue
			}
			t := refs[k]
			if t == "" && k == "targets" {
				t = targets[kind]
			}
			if t == "" {
				t = typ
			}
			out.Set(k, renumber(x.Get(k), numbers, kind, t))
		}
		return out
	case float64:
		n := int(x)
		if typ == "" || float64(n) != x || n >= 0 {
			return x
		}
		span := 1 << 62
		if typ == "hev" || typ == "aev" {
			span = 1000
		}
		var best *given
		for i := range numbers {
			g := &numbers[i]
			if g.typ == typ && g.start <= n && n-g.start < span && (best == nil || g.start > best.start) {
				best = g
			}
		}
		if best != nil {
			return float64(best.first + (n - best.start))
		}
		return x
	}
	return v
}
