// Package fold is the list worked out from the events of every device's log:
// the Go port of src/fold.js and of the rules for tasks in src/store.js and
// src/projection.js (docs/SYNC.md, sections 2 to 7). It is a pure function of
// the events, and must reach exactly the state the Node hub reaches from the
// same events, byte for byte in its canonical form: the conformance suite in
// spec/conformance/ checks that.
//
// The state is kept as JSON values rather than Go structs, as the Node fold
// keeps it: a task imported from an older file may carry fields this code has
// never heard of, and they must survive; and the order of an object's keys is
// kept, because the rules walk a change's fields in the order its writer wrote
// them, and the activity they write follows that order.
package fold

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"unicode/utf8"
)

// Obj is a JSON object that keeps its keys in the order they were set, as a
// JavaScript object does.
type Obj struct {
	keys []string
	m    map[string]any
}

// NewObj makes an object from key, value pairs, in that order.
func NewObj(kv ...any) *Obj {
	o := &Obj{m: map[string]any{}}
	for i := 0; i+1 < len(kv); i += 2 {
		o.Set(kv[i].(string), kv[i+1])
	}
	return o
}

func (o *Obj) Get(k string) any {
	if o == nil {
		return nil
	}
	return o.m[k]
}

func (o *Obj) Has(k string) bool {
	if o == nil {
		return false
	}
	_, ok := o.m[k]
	return ok
}

func (o *Obj) Set(k string, v any) {
	if _, ok := o.m[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.m[k] = v
}

func (o *Obj) Delete(k string) {
	if _, ok := o.m[k]; !ok {
		return
	}
	delete(o.m, k)
	for i, x := range o.keys {
		if x == k {
			o.keys = append(o.keys[:i:i], o.keys[i+1:]...)
			break
		}
	}
}

// Keys are the object's keys in the order they were set.
func (o *Obj) Keys() []string {
	if o == nil {
		return nil
	}
	return o.keys
}

func (o *Obj) Len() int {
	if o == nil {
		return 0
	}
	return len(o.keys)
}

// Obj, Arr, Str, Num and Bool read a field as that type, or its zero.
func (o *Obj) Obj(k string) *Obj {
	v, _ := o.Get(k).(*Obj)
	return v
}

func (o *Obj) Arr(k string) []any {
	v, _ := o.Get(k).([]any)
	return v
}

func (o *Obj) Str(k string) string {
	v, _ := o.Get(k).(string)
	return v
}

func (o *Obj) Num(k string) float64 {
	v, _ := o.Get(k).(float64)
	return v
}

func (o *Obj) Int(k string) int { return int(o.Num(k)) }

func (o *Obj) Bool(k string) bool {
	v, _ := o.Get(k).(bool)
	return v
}

// IsNull says whether the field is null or missing.
func (o *Obj) IsNull(k string) bool { return o.Get(k) == nil }

// ObjAt makes the field an object if it isn't one, and returns it.
func (o *Obj) ObjAt(k string) *Obj {
	if v := o.Obj(k); v != nil {
		return v
	}
	v := NewObj()
	o.Set(k, v)
	return v
}

func (o *Obj) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	writeJSON(&b, o, false)
	return b.Bytes(), nil
}

func (o *Obj) UnmarshalJSON(data []byte) error {
	v, err := Decode(data)
	if err != nil {
		return err
	}
	x, ok := v.(*Obj)
	if !ok {
		return fmt.Errorf("expected a JSON object")
	}
	*o = *x
	return nil
}

// Decode reads JSON into values: *Obj, []any, string, float64, bool and nil.
func Decode(data []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(data))
	v, err := decodeValue(d)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, fmt.Errorf("more than one JSON value")
	}
	return v, nil
}

func decodeValue(d *json.Decoder) (any, error) {
	t, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch t := t.(type) {
	case json.Delim:
		switch t {
		case '{':
			o := NewObj()
			for d.More() {
				k, err := d.Token()
				if err != nil {
					return nil, err
				}
				v, err := decodeValue(d)
				if err != nil {
					return nil, err
				}
				o.Set(k.(string), v)
			}
			_, err := d.Token()
			return o, err
		case '[':
			list := []any{}
			for d.More() {
				v, err := decodeValue(d)
				if err != nil {
					return nil, err
				}
				list = append(list, v)
			}
			_, err := d.Token()
			return list, err
		}
		return nil, fmt.Errorf("unexpected %v", t)
	default:
		return t, nil
	}
}

// Clone copies a value deeply, as structuredClone does.
func Clone(v any) any {
	switch v := v.(type) {
	case *Obj:
		if v == nil {
			return (*Obj)(nil)
		}
		o := &Obj{keys: append([]string(nil), v.keys...), m: make(map[string]any, len(v.m))}
		for k, x := range v.m {
			o.m[k] = Clone(x)
		}
		return o
	case []any:
		if v == nil {
			return []any(nil)
		}
		out := make([]any, len(v))
		for i, x := range v {
			out[i] = Clone(x)
		}
		return out
	default:
		return v
	}
}

// CloneObj is Clone for an object.
func CloneObj(o *Obj) *Obj { return Clone(o).(*Obj) }

// FromGo turns plain Go values (maps, slices, ints) into JSON values, through JSON.
func FromGo(v any) any {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	out, err := Decode(b)
	if err != nil {
		panic(err)
	}
	return out
}

// Canonical is the value as canonical JSON (spec/conformance/README.md): keys
// sorted by UTF-16 code unit at every level, no whitespace, strings and numbers
// as JavaScript's JSON.stringify writes them.
func Canonical(v any) string {
	var b bytes.Buffer
	writeJSON(&b, v, true)
	return b.String()
}

// Marshal writes a value as JSON with its keys in their order, as
// JSON.stringify does: what a device's log lines are.
func Marshal(v any) []byte {
	var b bytes.Buffer
	writeJSON(&b, v, false)
	return b.Bytes()
}

// Same says whether two values are the same JSON.
func Same(a, b any) bool { return Canonical(a) == Canonical(b) }

func writeJSON(b *bytes.Buffer, v any, sorted bool) {
	switch v := v.(type) {
	case nil:
		b.WriteString("null")
	case *Obj:
		if v == nil {
			b.WriteString("null")
			return
		}
		keys := v.keys
		if sorted {
			keys = append([]string(nil), keys...)
			sort.Slice(keys, func(i, j int) bool { return utf16Less(keys[i], keys[j]) })
		}
		b.WriteByte('{')
		first := true
		for _, k := range keys {
			if !first {
				b.WriteByte(',')
			}
			first = false
			writeString(b, k)
			b.WriteByte(':')
			writeJSON(b, v.m[k], sorted)
		}
		b.WriteByte('}')
	case []any:
		b.WriteByte('[')
		for i, x := range v {
			if i > 0 {
				b.WriteByte(',')
			}
			writeJSON(b, x, sorted)
		}
		b.WriteByte(']')
	case string:
		writeString(b, v)
	case bool:
		if v {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case float64:
		b.WriteString(formatNumber(v))
	case int:
		b.WriteString(strconv.Itoa(v))
	case int64:
		b.WriteString(strconv.FormatInt(v, 10))
	case []string:
		list := make([]any, len(v))
		for i, s := range v {
			list[i] = s
		}
		writeJSON(b, list, sorted)
	case []int:
		list := make([]any, len(v))
		for i, n := range v {
			list[i] = float64(n)
		}
		writeJSON(b, list, sorted)
	default:
		// Anything else (a Go struct in an answer) goes through encoding/json.
		raw, err := json.Marshal(v)
		if err != nil {
			b.WriteString("null")
			return
		}
		x, err := Decode(raw)
		if err != nil {
			b.Write(raw)
			return
		}
		writeJSON(b, x, sorted)
	}
}

// utf16Less orders strings by UTF-16 code unit, as JavaScript's sort does.
func utf16Less(a, b string) bool {
	ra, rb := []rune(a), []rune(b)
	unit := func(r []rune, i int) []uint16 {
		if r[i] >= 0x10000 {
			x := r[i] - 0x10000
			return []uint16{uint16(0xD800 + (x >> 10)), uint16(0xDC00 + (x & 0x3FF))}
		}
		return []uint16{uint16(r[i])}
	}
	var ua, ub []uint16
	for i := range ra {
		ua = append(ua, unit(ra, i)...)
	}
	for i := range rb {
		ub = append(ub, unit(rb, i)...)
	}
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

const hexDigits = "0123456789abcdef"

func writeString(b *bytes.Buffer, s string) {
	b.WriteByte('"')
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\b':
			b.WriteString(`\b`)
		case r == '\f':
			b.WriteString(`\f`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20:
			b.WriteString(`\u00`)
			b.WriteByte(hexDigits[r>>4])
			b.WriteByte(hexDigits[r&0xF])
		default:
			b.WriteString(s[i : i+size])
		}
		i += size
	}
	b.WriteByte('"')
}

// formatNumber writes a number as JavaScript does.
func formatNumber(f float64) string {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "null"
	}
	if f == math.Trunc(f) && math.Abs(f) < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	if a := math.Abs(f); a >= 1e-6 && a < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	s := strconv.FormatFloat(f, 'e', -1, 64) // 1e-07 -> 1e-7, 1e+21 stays
	if i := bytes.IndexByte([]byte(s), 'e'); i >= 0 {
		mant, exp := s[:i], s[i+1:]
		sign := exp[0]
		digits := exp[1:]
		for len(digits) > 1 && digits[0] == '0' {
			digits = digits[1:]
		}
		s = mant + "e" + string(sign) + digits
	}
	return s
}

// ---------- small readers ----------

// num reads a JSON number as an int, and says whether it was one.
func intOf(v any) (int, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) {
		return 0, false
	}
	return int(f), true
}

// ints reads a list of numbers.
func ints(v any) []int {
	list, _ := v.([]any)
	out := make([]int, 0, len(list))
	for _, x := range list {
		if n, ok := intOf(x); ok {
			out = append(out, n)
		}
	}
	return out
}

func intList(ns []int) []any {
	out := make([]any, len(ns))
	for i, n := range ns {
		out[i] = float64(n)
	}
	return out
}

func containsInt(list []int, n int) bool {
	for _, x := range list {
		if x == n {
			return true
		}
	}
	return false
}
