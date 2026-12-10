package fold

import "fmt"

// The kinds that put things exactly as a file had them (the migration, and
// what an older Claude session wrote), and the kinds about devices: ported
// from src/projection.js.

func init() {
	defineKind("import.meta", Kind{Apply: applyImportMeta})
	defineKind("import.task", Kind{Domains: []string{"todos"}, Apply: applyImportTask})
	defineKind("import.habit", Kind{Domains: []string{"habits"}, Apply: putter("habits", "habits", "habit", "nextId")})
	defineKind("import.habit-event", Kind{Domains: []string{"habits"}, Apply: putter("habits", "events", "event", "nextEventId")})
	defineKind("import.aspiration", Kind{Domains: []string{"aspirations"}, Apply: putter("aspirations", "aspirations", "aspiration", "nextId")})
	defineKind("import.asp-event", Kind{Domains: []string{"aspirations"}, Apply: putter("aspirations", "events", "event", "nextEventId")})
	defineKind("import.feedback", Kind{Domains: []string{"aspirations"}, Apply: putter("aspirations", "feedback", "entry", "nextEventId")})
	defineKind("import.tuning", Kind{Domains: []string{"aspirations"}, Apply: applyImportTuning})
	defineKind("device.name", Kind{Apply: applyDeviceName})
	// The hub numbers what other devices made. The folder reads these ahead of
	// the events they number, so applying one changes nothing.
	defineKind("hub.number", Kind{Apply: func(*Obj, *Obj, *Ctx) (any, error) { return nil, nil }})
}

// quiet: migration events put things back exactly and are not changes; they
// leave each part's version as the file had it.
func quiet(p *Obj, c *Ctx) {
	if p.Str("from") == "migration" {
		c.touched = map[string]bool{}
	}
}

func applyImportMeta(state *Obj, p *Obj, c *Ctx) (any, error) {
	for _, name := range Domains {
		given := p.Obj(name)
		if given == nil {
			continue
		}
		if p.Str("from") == "migration" {
			state.Set(name, CloneObj(given))
			continue
		}
		db := state.Obj(name)
		for _, k := range []string{"nextId", "nextEventId"} {
			if n, ok := given.Get(k).(float64); ok {
				if have, ok := db.Get(k).(float64); !ok || n > have {
					// JavaScript's `>` with undefined is false: only a counter that is there moves on.
					if ok {
						db.Set(k, n)
					}
				}
			}
		}
		if z := given.Get("zone"); z != nil && z != "" && z != false {
			db.Set("zone", Clone(z))
		}
		c.Touch(name)
	}
	quiet(p, c)
	return nil, nil
}

// withDefaults fills in a task's fields that a later version added, as an
// older version's load() did.
func withDefaults(t *Obj) *Obj {
	defaults := []struct {
		k string
		v func() any
	}{
		{"subtasks", func() any { return []any{} }},
		{"repeat", nil},
		{"remindAt", nil},
		{"remindedAt", nil},
		{"rev", func() any { return 1.0 }},
		{"dependsOn", func() any { return []any{} }},
		{"startDate", nil},
		{"estimateMinutes", nil},
		{"waitingOn", nil},
		{"waitingSince", nil},
		{"links", func() any { return []any{} }},
	}
	for _, d := range defaults {
		if t.Get(d.k) == nil {
			var v any
			if d.v != nil {
				v = d.v()
			}
			t.Set(d.k, v)
		}
	}
	return t
}

func applyImportTask(state *Obj, p *Obj, c *Ctx) (any, error) {
	quiet(p, c)
	db := todos(state)
	src := p.Obj("task")
	if src == nil {
		return nil, &TodoError{"import.task without a task"}
	}
	task := withDefaults(CloneObj(src))
	id := task.Int("id")
	if findTask(db.Arr("todos"), id) != nil || state.Obj("meta").Obj("deleted").Has(fmt.Sprint(id)) {
		// An older session numbered it as this history numbered something else
		// meanwhile: it takes the next number, and says so.
		next := db.Int("nextId")
		db.Set("nextId", float64(next+1))
		task.Set("id", float64(next))
		push(task, "activity", NewObj("at", c.Ev.At, "by", c.By, "kind", "event", "text",
			fmt.Sprintf("was #%d where an older copy of Todos made it, but #%d was taken, so it is #%d", id, id, next)))
	}
	push(db, "todos", task)
	if n := task.Int("id"); n >= db.Int("nextId") {
		db.Set("nextId", float64(n+1))
	}
	return task, nil
}

// putter puts a thing in place of the one with its id, or at the end.
func putter(part, list, field, counter string) func(*Obj, *Obj, *Ctx) (any, error) {
	return func(state *Obj, p *Obj, c *Ctx) (any, error) {
		quiet(p, c)
		db := state.Obj(part)
		x := p.Obj(field)
		if x == nil {
			return nil, &TodoError{fmt.Sprintf("import without its %s", field)}
		}
		items := append([]any{}, db.Arr(list)...)
		done := false
		for i, y := range items {
			if o, ok := y.(*Obj); ok && Same(o.Get("id"), x.Get("id")) {
				items[i] = CloneObj(x)
				done = true
				break
			}
		}
		if !done {
			items = append(items, CloneObj(x))
		}
		db.Set(list, items)
		if id, ok := x.Get("id").(float64); ok {
			if have, _ := db.Get(counter).(float64); id >= have {
				db.Set(counter, id+1)
			}
		}
		return nil, nil
	}
}

func applyImportTuning(state *Obj, p *Obj, c *Ctx) (any, error) {
	quiet(p, c)
	if t := p.Obj("tuning"); t != nil {
		state.Obj("aspirations").Set("tuning", CloneObj(t))
	} else {
		state.Obj("aspirations").Delete("tuning")
	}
	return nil, nil
}

// device.name: a device says who it is, for "You · laptop" in the activity.
func applyDeviceName(state *Obj, p *Obj, c *Ctx) (any, error) {
	meta := state.Obj("meta")
	meta.Obj("names").Set(c.Device, p.Get("name"))
	if p.Str("role") == "hub" {
		meta.Set("hub", c.Device)
	}
	return nil, nil
}
