package fold

import (
	"fmt"
	"strconv"
	"time"
)

// Layout is the layout of the history this code reads and writes: the
// envelope, the kinds, their payloads and the rules (docs/SYNC.md, section 13).
// The same number as LAYOUT in src/fold.js.
const Layout = 1

// Event is one event of a device's log. M is the event as JSON, exactly as it
// was read or will be written; the other fields are read from it.
type Event struct {
	M   *Obj
	P   *Obj // M's payload, the same object
	D   string
	S   int
	T   int64
	C   int
	K   string
	At  string
	Z   string
	By  string
	Via string
	Key string
	Pin *int64
}

// ParseEvent reads one line of a log.
func ParseEvent(line []byte) (*Event, error) {
	v, err := Decode(line)
	if err != nil {
		return nil, err
	}
	m, ok := v.(*Obj)
	if !ok {
		return nil, fmt.Errorf("not a JSON object")
	}
	return EventFrom(m)
}

// EventFrom reads an event from its JSON object, which it keeps (not a copy).
func EventFrom(m *Obj) (*Event, error) {
	e := &Event{M: m, D: m.Str("d"), K: m.Str("k"), At: m.Str("at"), Z: m.Str("z"), By: m.Str("by"), Via: m.Str("via"), Key: m.Str("key")}
	var ok bool
	if e.S, ok = intOf(m.Get("s")); !ok {
		return nil, fmt.Errorf("event without a sequence number")
	}
	t, ok := m.Get("t").(float64)
	if !ok {
		return nil, fmt.Errorf("event without a time")
	}
	e.T = int64(t)
	e.C, _ = intOf(m.Get("c"))
	if pin, ok := m.Get("pin").(float64); ok {
		p := int64(pin)
		e.Pin = &p
	}
	e.P = m.Obj("p")
	if e.P == nil {
		e.P = NewObj()
		m.Set("p", e.P)
	}
	return e, nil
}

// UID is the event's id everywhere: device:sequence.
func (e *Event) UID() string { return e.D + ":" + strconv.Itoa(e.S) }

// Line is the event as one line of a log.
func (e *Event) Line() []byte { return Marshal(e.M) }

// AtMs is the event's wall clock in milliseconds.
func (e *Event) AtMs() int64 {
	t, err := time.Parse(time.RFC3339Nano, e.At)
	if err != nil {
		return e.T
	}
	return t.UnixMilli()
}

// Compare is the total order of every event, the same on every device: the
// hybrid logical clock (t, then c), then the device id as text, then the
// sequence number.
func Compare(a, b *Event) int {
	switch {
	case a.T != b.T:
		return cmp64(a.T, b.T)
	case a.C != b.C:
		return cmp64(int64(a.C), int64(b.C))
	case a.D != b.D:
		if a.D < b.D {
			return -1
		}
		return 1
	}
	return cmp64(int64(a.S), int64(b.S))
}

func cmp64(a, b int64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// ISO writes milliseconds as JavaScript's toISOString does.
func ISO(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}

// Stamp is a hybrid logical clock reading.
type Stamp struct {
	T int64
	C int
}

// Next is the stamp for a new event: the wall clock when it is past the last
// stamp seen, otherwise the last stamp's counter plus one. So nothing a device
// writes is ever earlier than anything it has seen.
func (last Stamp) Next(now int64) Stamp {
	if now > last.T {
		return Stamp{now, 0}
	}
	return Stamp{last.T, last.C + 1}
}

// After says whether s is later than o.
func (s Stamp) After(o Stamp) bool { return s.T > o.T || (s.T == o.T && s.C > o.C) }
