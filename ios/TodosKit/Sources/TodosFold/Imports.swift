// The kinds that put things exactly as a file had them (the migration, and
// what an older Claude session wrote), and the kinds about devices: ported
// from src/projection.js. Ported from cli/internal/fold/imports.go.

import Foundation

func initImports() {
    defineKind("import.meta", Kind(Apply: applyImportMeta))
    defineKind("import.task", Kind(Domains: ["todos"], Apply: applyImportTask))
    defineKind("import.habit", Kind(Domains: ["habits"], Apply: putter("habits", "habits", "habit", "nextId")))
    defineKind("import.habit-event", Kind(Domains: ["habits"], Apply: putter("habits", "events", "event", "nextEventId")))
    defineKind("import.aspiration", Kind(Domains: ["aspirations"], Apply: putter("aspirations", "aspirations", "aspiration", "nextId")))
    defineKind("import.asp-event", Kind(Domains: ["aspirations"], Apply: putter("aspirations", "events", "event", "nextEventId")))
    defineKind("import.feedback", Kind(Domains: ["aspirations"], Apply: putter("aspirations", "feedback", "entry", "nextEventId")))
    defineKind("import.tuning", Kind(Domains: ["aspirations"], Apply: applyImportTuning))
    defineKind("device.name", Kind(Apply: applyDeviceName))
    // The hub numbers what other devices made. The folder reads these ahead of
    // the events they number, so applying one changes nothing.
    defineKind("hub.number", Kind(Apply: { _, _, _ in nil }))
}

/// quiet: migration events put things back exactly and are not changes; they
/// leave each part's version as the file had it.
func quiet(_ p: Obj?, _ c: Ctx) {
    if p.Str("from") == "migration" {
        c.touched = []
    }
}

func applyImportMeta(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    for name in Domains {
        guard let given = p.Obj(name) else {
            continue
        }
        if p.Str("from") == "migration" {
            state.Set(name, CloneObj(given) as Obj)
            continue
        }
        let db = state.Obj(name)
        for k in ["nextId", "nextEventId"] {
            if let n = given.Get(k) as? Double {
                let have = db.Get(k) as? Double
                if have == nil || n > have! {
                    // JavaScript's `>` with undefined is false: only a counter that is there moves on.
                    if have != nil {
                        db.Set(k, n)
                    }
                }
            }
        }
        let z = given.Get("zone")
        if z != nil && z as? String != "" && z as? Bool != false {
            db.Set("zone", Clone(z))
        }
        c.Touch(name)
    }
    quiet(p, c)
    return nil
}

/// withDefaults fills in a task's fields that a later version added, as an
/// older version's load() did.
func withDefaults(_ t: Obj?) -> Obj? {
    let defaults: [(k: String, v: (() -> Any?)?)] = [
        ("subtasks", { [Any?]() }),
        ("repeat", nil),
        ("remindAt", nil),
        ("remindedAt", nil),
        ("rev", { 1.0 }),
        ("dependsOn", { [Any?]() }),
        ("startDate", nil),
        ("estimateMinutes", nil),
        ("waitingOn", nil),
        ("waitingSince", nil),
        ("links", { [Any?]() }),
    ]
    for d in defaults {
        if t.Get(d.k) == nil {
            var v: Any? = nil
            if let f = d.v {
                v = f()
            }
            t.Set(d.k, v)
        }
    }
    return t
}

func applyImportTask(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    quiet(p, c)
    let db = todos(state)
    guard let src = p.Obj("task") else {
        throw TodoError("import.task without a task")
    }
    let task = withDefaults(CloneObj(src) as Obj)
    let id = task.Int("id")
    if findTask(db.Arr("todos"), id) != nil || state.Obj("meta").Obj("deleted").Has(String(id)) {
        // An older session numbered it as this history numbered something else
        // meanwhile: it takes the next number, and says so.
        let next = db.Int("nextId")
        db.Set("nextId", Double(next + 1))
        task.Set("id", Double(next))
        push(task, "activity", Obj("at", c.Ev.At, "by", c.By, "kind", "event", "text",
                                   "was #\(id) where an older copy of Todos made it, but #\(id) was taken, so it is #\(next)"))
    }
    push(db, "todos", task)
    let n = task.Int("id")
    if n >= db.Int("nextId") {
        db.Set("nextId", Double(n + 1))
    }
    return task
}

/// putter puts a thing in place of the one with its id, or at the end.
func putter(_ part: String, _ list: String, _ field: String, _ counter: String) -> (Obj, Obj, Ctx) throws -> Any? {
    return { state, p, c in
        quiet(p, c)
        let db = state.Obj(part)
        guard let x = p.Obj(field) else {
            throw TodoError("import without its \(field)")
        }
        var items = db.Arr(list)
        var done = false
        for (i, y) in items.enumerated() {
            if let o = y as? Obj, Same(o.Get("id"), x.Get("id")) {
                items[i] = CloneObj(x) as Obj
                done = true
                break
            }
        }
        if !done {
            items.append(CloneObj(x) as Obj)
        }
        db.Set(list, items)
        if let id = x.Get("id") as? Double {
            let have = db.Get(counter) as? Double ?? 0
            if id >= have {
                db.Set(counter, id + 1)
            }
        }
        return nil
    }
}

func applyImportTuning(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    quiet(p, c)
    if let t = p.Obj("tuning") {
        state.Obj("aspirations").Set("tuning", CloneObj(t) as Obj)
    } else {
        state.Obj("aspirations").Delete("tuning")
    }
    return nil
}

/// device.name: a device says who it is, for "You · laptop" in the activity.
func applyDeviceName(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let meta = state.Obj("meta")
    meta.Obj("names").Set(c.Device, p.Get("name"))
    if p.Str("role") == "hub" {
        meta.Set("hub", c.Device)
    }
    return nil
}
