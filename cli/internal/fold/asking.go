package fold

import (
	"regexp"
	"strconv"
	"strings"
)

// What a server checks and sends for a change to habits or aspirations before
// it is made: the wrappers in src/habits.js, src/aspirations.js and
// src/tuning.js that build an event's payload. The rules that decide what the
// change does are the kinds themselves.

var refRE = regexp.MustCompile(`^(#|~)?(\d+)$`)

// RefNumber is the number a path or a body names: 12, #12, or ~3 for the
// third thing this device made that the hub hasn't numbered yet (-3).
func RefNumber(v any) any {
	switch x := v.(type) {
	case float64:
		return x
	case string:
		m := refRE.FindStringSubmatch(strings.TrimSpace(x))
		if m == nil {
			return nil
		}
		n, _ := strconv.Atoi(m[2])
		if m[1] == "~" {
			n = -n
		}
		return float64(n)
	}
	return nil
}

// ExpressPayload is "I'd like to …": the words said (or `id`, the aspiration
// they count towards), and when and where, for something said earlier on
// another device.
func ExpressPayload(text, id, at, zone any) (*Obj, error) {
	said := cut(squash(text), 200)
	if id == nil && len(wordsOf(said).list) == 0 {
		if said != "" {
			return nil, &TodoError{`"` + said + `" doesn’t say what you’d like to do.`}
		}
		return nil, &TodoError{`Say what you’d like to do, for example "type faster".`}
	}
	p := NewObj("text", said)
	if id != nil {
		p.Set("id", RefNumber(id))
	}
	if at != nil {
		p.Set("at", at)
	}
	if zone != nil {
		p.Set("zone", zone)
	}
	return p, nil
}

// SettingPayload is a setting changed to value, checked first. Source is
// "owner", "feedback" or "claude".
func SettingPayload(key, value, reason any, source string) (*Obj, error) {
	if _, err := checkValue(key, value); err != nil {
		return nil, err
	}
	p := NewObj("key", key, "value", value)
	if reason != nil {
		p.Set("reason", reason)
	}
	p.Set("source", source)
	return p, nil
}

// SettingDefault is what a setting is when nobody has changed it.
func SettingDefault(key string) (any, error) {
	p, err := paramOf(key)
	if err != nil {
		return nil, err
	}
	return p.def, nil
}
