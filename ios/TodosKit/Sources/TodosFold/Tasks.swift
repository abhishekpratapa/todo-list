// The rules for tasks: each kind of event that changes them, ported from
// src/store.js. Each runs live, when the change is asked for, and again
// whenever the history is folded, and must reach the same answer each time.
// Ported from cli/internal/fold/tasks.go.

import Foundation

/// TodoError is a change the rules refuse (400).
public struct TodoError: Error, CustomStringConvertible {
    public var Msg: String
    public init(_ Msg: String) { self.Msg = Msg }
    public init(Msg: String) { self.Msg = Msg }
    public var description: String { Msg }
}

/// NotFoundError names something that isn't there (404).
public struct NotFoundError: Error, CustomStringConvertible {
    public var Msg: String
    public init(_ Msg: String) { self.Msg = Msg }
    public init(Msg: String) { self.Msg = Msg }
    public var description: String { Msg }
}

/// ConflictError is a change based on a revision that is no longer the task's (409).
/// Msg, when given, says what changed (a habit, an aspiration).
public struct ConflictError: Error, CustomStringConvertible {
    public var Task: Obj?
    public var Msg: String
    public init(Task: Obj? = nil, Msg: String = "") {
        self.Task = Task
        self.Msg = Msg
    }

    public var description: String {
        if Msg != "" {
            return Msg
        }
        return "This todo was changed by someone else since you loaded it"
    }
}

let statusLabels = ["todo": "To do", "in_progress": "In progress", "blocked": "Blocked", "done": "Done"]

func todos(_ state: Obj?) -> Obj? { state.Obj("todos") }

func taskList(_ state: Obj?) -> [Any?] { todos(state).Arr("todos") }

func findTask(_ list: [Any?], _ n: Int) -> Obj? {
    for x in list {
        if let t = x as? Obj, t.Int("id") == n {
            return t
        }
    }
    return nil
}

/// numberOf reads "12", "#12", "~4" or a number; ok is false for anything else.
func numberOf(_ v: Any?) -> (Int, Bool) {
    switch v {
    case let v as Double:
        return intOf(v)
    case let v as Int:
        return (v, true)
    case let v as String:
        var s = TrimPrefix(TrimSpace(v), "#")
        let neg = s.hasPrefix("~")
        s = TrimPrefix(s, "~")
        let (n, ok) = Atoi(s)
        if !ok {
            return (0, false)
        }
        if neg {
            return (-n, true)
        }
        return (n, true)
    default:
        return (0, false)
    }
}

func findIn(_ state: Obj?, _ id: Any?, _ c: Ctx) throws -> Obj? {
    let (n, ok) = numberOf(id)
    if ok {
        if let t = findTask(taskList(state), c.Ref("task", n)) {
            return t
        }
    }
    throw NotFoundError("No todo with id #\(idText(id))")
}

func idText(_ id: Any?) -> String {
    if let f = id as? Double {
        return formatNumber(f)
    }
    return Sprint(id)
}

func checkRev(_ todo: Obj?, _ ifRev: Int?) throws {
    if let ifRev, ifRev != todo.Int("rev") {
        throw ConflictError(Task: todo)
    }
}

/// entry is an activity entry.
func entry(_ at: String, _ by: String, _ kind: String, _ text: String, _ via: String, _ key: String) -> Obj? {
    let e = Obj("at", at, "by", by, "kind", kind, "text", text)
    if via != "" {
        e.Set("via", via)
    }
    if key != "" {
        e.Set("key", key)
    }
    return e
}

func push(_ o: Obj?, _ field: String, _ items: Any?...) {
    o.Set(field, o.Arr(field) + items)
}

/// alreadyDone says whether a change with this idempotency key was made to the task.
func alreadyDone(_ todo: Obj?, _ key: String) -> Bool {
    if key == "" {
        return false
    }
    for a in todo.Arr("activity") {
        if let e = a as? Obj, e.Str("key") == key {
            return true
        }
    }
    return false
}

func setByKey(_ n: Int, _ field: String) -> String { String(n) + "." + field }

func noteSetter(_ meta: Obj?, _ n: Int, _ field: String, _ c: Ctx) {
    let s = Obj("uid", c.UID, "by", c.By)
    if c.Via != "" {
        s.Set("via", c.Via)
    }
    s.Set("at", c.Ev.At)
    meta.Obj("setBy").Set(setByKey(n, field), s)
}

func deviceName(_ state: Obj?, _ device: String) -> String {
    let n = state.Obj("meta").Obj("names").Str(device)
    if n != "" {
        return n
    }
    return device
}

/// findOrKeep finds a task. One that was deleted is kept, to be restored, with
/// the changes that came after it from devices that didn't know: folding such a
/// change keeps it there.
func findOrKeep(_ state: Obj?, _ id: Any?, _ c: Ctx) throws -> Obj? {
    var (n, ok) = numberOf(id)
    if ok {
        n = c.Ref("task", n)
        if let t = findTask(taskList(state), n) {
            return t
        }
        let gone = state.Obj("meta").Obj("deleted").Obj(String(n))
        if gone != nil && !c.Live {
            // Kept with the numbers the hub gave it, to be applied again as it was.
            let ev = CloneObj(c.Ev.M)
            if let num = c.Num, !c.Ev.P.Has("num") {
                ev.Obj("p").Set("num", CloneObj(num) as Obj)
            }
            push(gone, "after", ev)
            var where_ = ""
            let w = gone.Str("where")
            if w != "" {
                where_ = " on " + w
            }
            throw NotFoundError("Changed on \(deviceName(state, c.Device)) after #\(n) was deleted\(where_).")
        }
    }
    throw NotFoundError("No todo with id #\(idText(id))")
}

// ---------- dependencies ----------

typealias taskIndex = [Int: Obj]

func indexOf(_ list: [Any?]) -> taskIndex {
    var idx = taskIndex()
    for x in list {
        if let t = x as? Obj {
            idx[t.Int("id")] = t
        }
    }
    return idx
}

/// chain is the chain of dependencies from task `from` to task `to`, or nil.
func chain(_ idx: taskIndex, _ from: Int, _ to: Int) -> [Int]? {
    var seen: [Int: Bool] = [:]
    func walk(_ id: Int) -> [Int]? {
        if id == to {
            return [id]
        }
        if seen[id] ?? false {
            return nil
        }
        seen[id] = true
        if let t = idx[id] {
            for next in ints(t.Get("dependsOn")) {
                if let rest = walk(next) {
                    return [id] + rest
                }
            }
        }
        return nil
    }
    return walk(from)
}

func hashes(_ ids: [Int]) -> String {
    Join(ids.map { "#" + String($0) }, " → ")
}

/// checkDependencies checks that todo can depend on each of ids: each is a todo,
/// not this one, and none already depends on this one, which would be a loop.
func checkDependencies(_ state: Obj?, _ todo: Obj?, _ ids: [Int]) throws {
    let idx = indexOf(taskList(state))
    let me = todo.Int("id")
    for id in ids {
        if id == me {
            throw TodoError("#\(me) can't depend on itself.")
        }
        if idx[id] == nil {
            throw TodoError("Can't depend on #\(id): there is no todo #\(id).")
        }
        if let loop = chain(idx, id, me) {
            throw TodoError("Can't make #\(me) depend on #\(id): #\(id) already depends on #\(me) (\(hashes(loop))), so that would be a loop.")
        }
    }
}

/// checkKey checks that no other task (done or not) has key: a key names one
/// task. Only where the change is made (live): two devices that each gave a key
/// offline both keep it, and a list filtered by the key shows both.
func checkKey(_ state: Obj?, _ todo: Obj?, _ key: Any?) throws {
    guard let k = key as? String, k != "" else {
        return
    }
    for x in taskList(state) {
        if let t = x as? Obj, t !== todo, t.Get("key") as? String == k {
            throw TodoError("#\(t.Int("id")) \"\(jsString(t.Get("title")))\" already has the key \"\(k)\". A key names one task.")
        }
    }
}

/// dependenciesThatFit is, while folding, the ids that still fit; each that
/// doesn't (its todo was deleted elsewhere, or two devices made a loop) is left
/// out with a note saying why.
func dependenciesThatFit(_ state: Obj?, _ todo: Obj?, _ ids: [Int], _ notes: inout [String]) -> [Int] {
    var out: [Int] = []
    for id in ids {
        do {
            try checkDependencies(state, todo, [id])
        } catch {
            var msg = errorText(error)
            if msg.hasPrefix("Can't") {
                let i = Index(msg, ": ")
                if i >= 0 {
                    msg = ByteSlice(msg, i + 2)
                }
            }
            notes.append("#\(todo.Int("id")) depends on #\(id) not added: \(msg)")
            continue
        }
        out.append(id)
    }
    return out
}

func named(_ state: Obj?, _ id: Int) -> String {
    if let t = findTask(taskList(state), id) {
        return "#\(id) \(Quote(t.Str("title")))"
    }
    return "#" + String(id)
}

/// quoted writes a title in double quotes, as JavaScript's template strings do
/// (no escaping).
func quotedTitle(_ s: String) -> String { "\"" + s + "\"" }

func describeDependencies(_ state: Obj?, _ from: [Int], _ to: [Int]) -> [String] {
    var added: [String] = [], removed: [String] = []
    for id in to {
        if !containsInt(from, id) {
            added.append(namedPlain(state, id))
        }
    }
    for id in from {
        if !containsInt(to, id) {
            removed.append(namedPlain(state, id))
        }
    }
    var out: [String] = []
    if added.count > 0 {
        out.append("now depends on " + Join(added, ", "))
    }
    if removed.count > 0 {
        out.append("no longer depends on " + Join(removed, ", "))
    }
    return out
}

func namedPlain(_ state: Obj?, _ id: Int) -> String {
    if let t = findTask(taskList(state), id) {
        return "#" + String(id) + " " + quotedTitle(t.Str("title"))
    }
    return "#" + String(id)
}

// ---------- describing a change ----------

func stringOrNull(_ v: Any?) -> (String, Bool) {
    if let s = v as? String {
        return (s, true)
    }
    return ("", false)
}

func describeChange(_ key: String, _ from: Any?, _ to: Any?, _ loc: TimeZone) -> String {
    switch key {
    case "status":
        let f = from as? String ?? ""
        let t = to as? String ?? ""
        return "moved \(jsUndefined(statusLabels[f] ?? "", f)) → \(jsUndefined(statusLabels[t] ?? "", t))"
    case "notes":
        return "edited notes"
    case "title":
        return "renamed to \(quotedTitle(jsString(to)))"
    case "tags":
        var list = strs(to)
        if list.isEmpty {
            return "cleared tags"
        }
        for i in list.indices {
            list[i] = "@" + list[i]
        }
        return "set tags " + Join(list, " ")
    case "assignee":
        if to as? String == "me" {
            return "assigned to you"
        }
        return "assigned to Claude"
    case "repeat":
        let (s, ok) = stringOrNull(to)
        if ok && s != "" {
            return "set to repeat " + jsUndefined(RepeatLabels[s] ?? "", s)
        }
        return "stopped repeating"
    case "remindAt":
        let (s, ok) = stringOrNull(to)
        if ok && s != "" {
            return "set a reminder for " + LocalStamp(s, loc)
        }
        return "cleared the reminder"
    case "startDate":
        let (s, ok) = stringOrNull(to)
        if ok && s != "" {
            return "set the start date to " + s
        }
        return "cleared the start date"
    case "key":
        let (s, ok) = stringOrNull(to)
        if ok && s != "" {
            return "set the key to " + s
        }
        return "cleared the key"
    case "estimateMinutes":
        let (n, ok) = intOf(to)
        if ok && n != 0 {
            return "set the estimate to " + Query.FormatEstimate(n)
        }
        return "cleared the estimate"
    case "waitingOn":
        let t = to as? String ?? ""
        let f = from as? String ?? ""
        if t == "" {
            return "stopped waiting on " + jsString(from)
        } else if f != "" {
            return "now waiting on " + t
        }
        return "waiting on " + t
    case "links":
        let fl = strs(from), tl = strs(to)
        var added: [String] = [], removed: [String] = []
        for l in tl {
            if !containsStr(fl, l) {
                added.append(l)
            }
        }
        for l in fl {
            if !containsStr(tl, l) {
                removed.append(l)
            }
        }
        if added.isEmpty && removed.isEmpty {
            return "reordered links"
        }
        var parts: [String] = []
        if added.count > 0 {
            parts.append("added link" + plural(added.count) + " " + Join(added, ", "))
        }
        if removed.count > 0 {
            parts.append("removed link" + plural(removed.count) + " " + Join(removed, ", "))
        }
        return Join(parts, " · ")
    default:
        break
    }
    if to == nil {
        return "cleared " + key
    }
    return "set \(key) to \(jsString(to))"
}

func plural(_ n: Int) -> String {
    if n > 1 {
        return "s"
    }
    return ""
}

/// jsString is a value as JavaScript's template strings write it.
func jsString(_ v: Any?) -> String {
    switch v {
    case nil:
        return "null"
    case let v as String:
        return v
    case let v as Double:
        return formatNumber(v)
    case let v as Bool:
        return v ? "true" : "false"
    case let v as [Any?]:
        return Join(v.map { $0 == nil ? "" : jsString($0) }, ",")
    case is Obj:
        return "[object Object]"
    default:
        return Sprint(v)
    }
}

func jsUndefined(_ label: String, _: String) -> String {
    if label == "" {
        return "undefined"
    }
    return label
}

func strs(_ v: Any?) -> [String] {
    let list = v as? [Any?] ?? []
    var out: [String] = []
    out.reserveCapacity(list.count)
    for x in list {
        if let s = x as? String {
            out.append(s)
        }
    }
    return out
}

/// Whether list holds s, compared by bytes as Go compares strings.
func containsStr(_ list: [String], _ s: String) -> Bool {
    for x in list {
        if x.utf8.elementsEqual(s.utf8) {
            return true
        }
    }
    return false
}

// ---------- task.create ----------

func initTasks() {
    defineKind("task.create", Kind(Domains: ["todos"], Apply: applyCreate))
    defineKind("task.set", Kind(Domains: ["todos"], Apply: applySet))
    defineKind("task.reminded", Kind(Domains: ["todos"], Apply: applyReminded))
    defineKind("task.delete", Kind(Domains: ["todos"], Apply: applyDelete))
    defineKind("task.restore", Kind(Domains: ["todos"], Apply: applyRestore))
    defineKind("task.settle", Kind(Domains: ["todos"], Apply: applySettle))
}

func applyCreate(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let db = todos(state)
    if c.Key != "" {
        for x in db.Arr("todos") {
            if let t = x as? Obj, alreadyDone(t, c.Key) {
                return Unchanged(value: t)
            }
        }
    }
    let fields = CloneObj(p.Obj("fields") ?? Obj())
    // A device names a task it made offline by its provisional number until the hub numbers it.
    if fields.Has("dependsOn") {
        var deps = ints(fields.Get("dependsOn"))
        for i in deps.indices {
            deps[i] = c.Ref("task", deps[i])
        }
        fields.Set("dependsOn", intList(deps))
    }
    let ts = c.At
    let next = db.Int("nextId")
    db.Set("nextId", Double(next + 1))
    var subs: [Any?] = []
    for (i, title) in p.Arr("subtasks").enumerated() {
        subs.append(Obj("id", Double(i + 1), "title", title, "done", false))
    }
    let todo = Obj(
        "id", Double(next),
        "title", fields.Get("title"),
        "notes", "",
        "status", "todo",
        "priority", "medium",
        "due", nil,
        "project", nil,
        "tags", [Any?](),
        "assignee", "me",
        "subtasks", subs,
        "repeat", nil,
        "remindAt", nil,
        "remindedAt", nil,
        "dependsOn", [Any?](),
        "startDate", nil,
        "estimateMinutes", nil,
        "waitingOn", nil,
        "waitingSince", nil,
        "links", [Any?](),
        "rev", 1.0,
        "createdBy", c.By,
        "createdAt", ts,
        "updatedAt", ts,
        "completedAt", nil,
        "activity", [entry(ts, c.By, "event", "created this task", c.Via, c.Key)] as [Any?]
    )
    if !fields.Has("title") {
        todo.Delete("title")
    }
    for k in fields.Keys() {
        todo.Set(k, fields.Get(k))
    }
    if todo.Str("status") == "done" {
        todo.Set("completedAt", ts)
    }
    if let w = todo.Get("waitingOn") as? String, w != "" {
        todo.Set("waitingSince", ts)
    }
    if c.Live {
        try checkDependencies(state, todo, ints(todo.Get("dependsOn")))
        try checkDates(todo)
        try checkKey(state, todo, todo.Get("key"))
    } else {
        var notes: [String] = []
        todo.Set("dependsOn", intList(dependenciesThatFit(state, todo, ints(todo.Get("dependsOn")), &notes)))
        if notes.count > 0 {
            push(todo, "activity", entry(ts, c.By, "event", Join(notes, " · "), c.Via, ""))
        }
    }
    let comment = p.Str("comment")
    if comment != "" {
        push(todo, "activity", entry(ts, c.By, "comment", comment, c.Via, c.Key))
    }
    push(db, "todos", todo)
    for f in ["title", "notes"] {
        if fields.Has(f) {
            noteSetter(state.Obj("meta"), todo.Int("id"), f, c)
        }
    }
    return todo
}

func checkDates(_ todo: Obj?) throws {
    let start = todo.Get("startDate") as? String ?? ""
    let due = todo.Get("due") as? String ?? ""
    if start != "" && due != "" && goLess(due, start) {
        throw TodoError("The start date (\(start)) is after the due date (\(due)). A todo can't start after it is due: change one of them.")
    }
}

// ---------- task.set ----------

/// SetResult is what a change to a task returns.
public final class SetResult {
    public var Todo: Obj?
    public var Next: Obj?
    public var Unblocked: [Obj] = []

    public init(Todo: Obj? = nil, Next: Obj? = nil, Unblocked: [Obj] = []) {
        self.Todo = Todo
        self.Next = Next
        self.Unblocked = Unblocked
    }
}

/// dependenciesAfter is the dependencies a change leaves a todo with: dependsOn
/// replaces the list, then add and remove add to it and take from it.
func dependenciesAfter(_ todo: Obj?, _ fields: Obj?, _ ops: Obj?) throws -> [Int] {
    var ids = ints(todo.Get("dependsOn"))
    if fields.Has("dependsOn") {
        ids = ints(fields.Get("dependsOn"))
    }
    if ops.Has("add") {
        for id in ints(ops.Get("add")) {
            if !containsInt(ids, id) {
                ids.append(id)
            }
        }
    }
    if ops.Has("remove") {
        let remove = ints(ops.Get("remove"))
        for id in remove {
            if !containsInt(ids, id) {
                throw TodoError("#\(todo.Int("id")) doesn't depend on #\(id), so there is nothing to remove.")
            }
        }
        var kept: [Int] = []
        for id in ids {
            if !containsInt(remove, id) {
                kept.append(id)
            }
        }
        ids = kept
    }
    return ids
}

func applySet(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let todo = try findOrKeep(state, p.Get("task"), c)
    if alreadyDone(todo, c.Key) {
        return Unchanged(value: SetResult(Todo: todo))
    }
    try checkRev(todo, c.IfRev)
    if p.Bool("files") {
        return applyFromFile(state, todo, p, c)
    }
    let ts = c.At
    var changes: [String] = []
    let pfields = p.Obj("fields") ?? Obj()
    let fields = CloneObj(pfields)
    fields.Delete("dependsOn")
    let becameDone = fields.Get("status") as? String == "done" && todo.Get("status") as? String != "done"
    let id = todo.Int("id")

    // Dependencies are kept per pair: what this change added and took away, as its
    // writer saw the list, so that another device's additions meanwhile stay.
    if c.Live && (pfields.Has("dependsOn") || p.Has("ops")) {
        let ops = p.Obj("ops")
        let list = try dependenciesAfter(todo, pfields, ops)
        let have = ints(todo.Get("dependsOn"))
        var add: [Int] = [], remove: [Int] = []
        for d in list {
            if !containsInt(have, d) {
                add.append(d)
            }
        }
        for d in have {
            if !containsInt(list, d) {
                remove.append(d)
            }
        }
        try checkDependencies(state, todo, add)
        p.Set("deps", Obj("add", intList(add), "remove", intList(remove), "list", intList(list)))
    }
    var notes: [String] = []
    if let deps = p.Obj("deps") {
        // By the numbers they have now: a task the writer made offline was named provisionally.
        let r: ([Int]) -> [Int] = { list in list.map { c.Ref("task", $0) } }
        let add = r(ints(deps.Get("add"))), remove = r(ints(deps.Get("remove"))), want = r(ints(deps.Get("list")))
        var list: [Int] = []
        for d in ints(todo.Get("dependsOn")) {
            if !containsInt(remove, d) {
                list.append(d)
            }
        }
        var adding: [Int] = []
        for d in add {
            if !containsInt(list, d) {
                adding.append(d)
            }
        }
        if c.Live {
            list += adding
        } else {
            list += dependenciesThatFit(state, todo, adding, &notes)
        }
        if sameSet(list, want) {
            list = want
        }
        changes += describeDependencies(state, ints(todo.Get("dependsOn")), list)
        todo.Set("dependsOn", intList(list))
    }

    // Each field takes the value of the change that set it last. A title or notes
    // set by a device that didn't know of the last change keeps the value it
    // replaces as a conflict copy.
    let meta = state.Obj("meta")
    if c.Live {
        for f in ["title", "notes"] {
            if fields.Has(f) {
                var uid: Any? = nil
                if let s = meta.Obj("setBy").Obj(setByKey(id, f)) {
                    uid = s.Get("uid")
                }
                p.ObjAt("base").Set(f, uid)
            }
        }
    }
    if c.Live && fields.Has("key") && !(todo.Has("key") && Same(todo.Get("key"), fields.Get("key"))) {
        try checkKey(state, todo, fields.Get("key"))
    }
    for field in fields.Keys() {
        let value = fields.Get(field)
        // A field the task doesn't have yet (a key) isn't the same as null, as in JavaScript.
        if todo.Has(field) && Same(todo.Get(field), value) {
            continue
        }
        if field == "title" || field == "notes" {
            keepCopy(state, todo, field, p.Obj("base").Get(field), c)
        }
        // A reminder's time is written in the activity as a local time: the writer's.
        changes.append(describeChange(field, todo.Get(field), value, c.Zone))
        if field == "status" {
            if value as? String == "done" {
                todo.Set("completedAt", ts)
            } else {
                todo.Set("completedAt", nil)
            }
        }
        if field == "remindAt" {
            todo.Set("remindedAt", nil)
        }
        if field == "waitingOn" {
            let v = value as? String ?? ""
            let was = todo.Get("waitingOn") as? String ?? ""
            if !(v != "" && was != "") { // a new wait starts now; rewording one doesn't
                if v != "" {
                    todo.Set("waitingSince", ts)
                } else {
                    todo.Set("waitingSince", nil)
                }
            }
        }
        todo.Set(field, Clone(value))
    }
    for f in ["title", "notes"] {
        if fields.Has(f) {
            noteSetter(meta, id, f, c)
        }
    }
    if c.Live {
        try checkDates(todo)
    } else {
        crossedDates(state, todo, fields, &changes, c)
    }
    try applySubtaskOps(todo, p.Obj("subs"), &changes, c.Live)
    var next: Obj? = nil
    if becameDone && todo.Get("repeat") != nil {
        next = try spawnNext(state, todo, ts, c)
        changes.append("next occurrence is #\(next.Int("id")), due \(next.Str("due"))")
    }
    changes += notes
    if changes.count > 0 {
        push(todo, "activity", entry(ts, c.By, "event", Join(changes, " · "), c.Via, c.Key))
    }
    let comment = p.Str("comment")
    if comment != "" {
        push(todo, "activity", entry(ts, c.By, "comment", comment, c.Via, c.Key))
    }
    if changes.count > 0 || comment != "" {
        todo.Set("updatedAt", ts)
        todo.Set("rev", Double(todo.Int("rev") + 1))
    }
    let res = SetResult(Todo: todo, Next: next)
    if becameDone && c.Live {
        let list = taskList(state)
        let idx = indexOf(list)
        for x in list {
            let t = x as! Obj
            if t.Str("status") != "done" && containsInt(ints(t.Get("dependsOn")), id) && blockedBy(t, idx).count == 0 {
                res.Unblocked.append(t)
            }
        }
    }
    return res
}

func sameSet(_ a: [Int], _ b: [Int]) -> Bool {
    if a.count != b.count {
        return false
    }
    return a.sorted() == b.sorted()
}

func blockedBy(_ t: Obj?, _ idx: taskIndex) -> [Int] {
    var out: [Int] = []
    for id in ints(t.Get("dependsOn")) {
        if let d = idx[id], d.Str("status") != "done" {
            out.append(id)
        }
    }
    return out
}

/// crossedDates: a start date after the due date, from two devices that each
/// moved one. The later change stands and the other date is cleared, so no
/// device is left with a todo the API would refuse.
func crossedDates(_ state: Obj?, _ todo: Obj?, _ fields: Obj?, _ changes: inout [String], _ c: Ctx) {
    let start = todo.Get("startDate") as? String ?? ""
    let due = todo.Get("due") as? String ?? ""
    if !(start != "" && due != "" && goLess(due, start)) {
        return
    }
    let where_ = deviceName(state, c.Device)
    if fields.Has("startDate") && !fields.Has("due") {
        changes.append("due date \(due) cleared: it was before the start date set on \(where_)")
        todo.Set("due", nil)
    } else {
        changes.append("start date \(start) cleared: it was after the due date set on \(where_)")
        todo.Set("startDate", nil)
    }
}

/// keepCopy keeps the value a change replaces when the change didn't know of
/// it: its writer based it on another change to the same field.
func keepCopy(_ state: Obj?, _ todo: Obj?, _ field: String, _ base: Any?, _ c: Ctx) {
    let meta = state.Obj("meta")
    let id = todo.Int("id")
    let setter = meta.Obj("setBy").Obj(setByKey(id, field))
    var setterUID: Any? = nil
    if let setter {
        setterUID = setter.Get("uid")
    }
    if Same(setterUID, base) {
        return
    }
    let key = String(id)
    let copies = meta.Obj("conflicts").Arr(key)
    var most = 0
    for x in copies {
        let cp = x as! Obj
        if cp.Str("field") == field && Same(cp.Get("value"), todo.Get(field)) {
            return
        }
        most = max(most, cp.Int("id"))
    }
    let cp = Obj("id", Double(most + 1), "field", field, "value", Clone(todo.Get(field)))
    if let setter, setter.Has("by") {
        cp.Set("by", setter.Get("by"))
    } else {
        cp.Set("by", nil)
    }
    if let setter, setter.Str("via") != "" {
        cp.Set("via", setter.Get("via"))
    }
    let uid = setter.Str("uid")
    if uid != "" {
        // Go panics here when the uid has no colon; every uid is device:sequence.
        cp.Set("device", ByteSlice(uid, 0, LastIndex(uid, ":")))
    } else {
        cp.Set("device", nil)
    }
    if let setter, setter.Has("at") {
        cp.Set("at", setter.Get("at"))
    } else {
        cp.Set("at", nil)
    }
    if let setter, setter.Has("uid") {
        cp.Set("uid", setter.Get("uid"))
    } else {
        cp.Set("uid", nil)
    }
    meta.Obj("conflicts").Set(key, copies + [cp])
}

/// applyFromFile is a change an older copy of the app wrote to todos.json
/// directly: its fields as it left them, its subtasks, the dependencies it
/// added and took away, and the activity it wrote, word for word.
func applyFromFile(_ state: Obj?, _ todo: Obj?, _ p: Obj?, _ c: Ctx) -> SetResult {
    let fields = p.Obj("fields")
    var notes: [String] = []
    for field in fields.Keys() {
        if field == "title" || field == "notes" {
            keepCopy(state, todo, field, p.Obj("base").Get(field), c)
            noteSetter(state.Obj("meta"), todo.Int("id"), field, c)
        }
        todo.Set(field, Clone(fields.Get(field)))
    }
    if p.Has("subtasks") {
        todo.Set("subtasks", Clone(p.Get("subtasks")))
    }
    if let deps = p.Obj("deps") {
        let remove = ints(deps.Get("remove"))
        var kept: [Int] = []
        for d in ints(todo.Get("dependsOn")) {
            if !containsInt(remove, d) {
                kept.append(d)
            }
        }
        var adding: [Int] = []
        for d in ints(deps.Get("add")) {
            if !containsInt(kept, d) {
                adding.append(d)
            }
        }
        todo.Set("dependsOn", intList(kept + dependenciesThatFit(state, todo, adding, &notes)))
    }
    for e in p.Arr("entries") {
        push(todo, "activity", Clone(e))
    }
    if notes.count > 0 {
        push(todo, "activity", entry(c.At, c.By, "event", Join(notes, " · "), c.Via, ""))
    }
    todo.Set("updatedAt", c.At)
    todo.Set("rev", Double(todo.Int("rev") + 1))
    return SetResult(Todo: todo)
}

/// applySubtaskOps applies the subtask edits of a change. While folding, an
/// edit to a subtask another device removed is left out.
func applySubtaskOps(_ todo: Obj?, _ ops: Obj?, _ changes: inout [String], _ live: Bool) throws {
    guard let ops else {
        return
    }
    func quoted(_ list: [Obj]) -> String {
        Join(list.map { quotedTitle(jsString($0.Get("title"))) }, ", ")
    }
    func subs() -> [Obj] {
        todo.Arr("subtasks").compactMap { $0 as? Obj }
    }
    func pick(_ v: Any?) throws -> [Obj] {
        let list = v as? [Any?] ?? [v]
        var out: [Obj] = []
        for id in list {
            let (n, _) = numberOf(id)
            var found: Obj? = nil
            for s in subs() {
                if s.Int("id") == n {
                    found = s
                    break
                }
            }
            if found == nil && live {
                throw TodoError("Todo #\(todo.Int("id")) has no subtask \(jsString(id))")
            }
            if let found {
                out.append(found)
            }
        }
        return out
    }

    if ops.Has("add_subtasks") {
        var next = 0
        for s in subs() {
            next = max(next, s.Int("id"))
        }
        next += 1
        var added: [Obj] = []
        for title in ops.Arr("add_subtasks") {
            added.append(Obj("id", Double(next), "title", title, "done", false))
            next += 1
        }
        for s in added {
            push(todo, "subtasks", s)
        }
        if added.count > 0 {
            changes.append("added subtask" + plural(added.count) + " " + quoted(added))
        }
    }
    if let r = ops.Obj("rename_subtask") {
        let hit = try pick(r.Get("id"))
        let title = r.Get("title")
        if hit.count > 0 && !Same(title, hit[0].Get("title")) {
            changes.append("renamed subtask \(quotedTitle(jsString(hit[0].Get("title")))) to \(quotedTitle(jsString(title)))")
            hit[0].Set("title", title)
        }
    }
    for op in [(key: "check_subtasks", done: true, verb: "checked off"), (key: "uncheck_subtasks", done: false, verb: "unchecked")] {
        if !ops.Has(op.key) || ops.Get(op.key) == nil {
            continue
        }
        let picked = try pick(ops.Get(op.key))
        var hit: [Obj] = []
        for s in picked {
            if s.Bool("done") != op.done {
                hit.append(s)
            }
        }
        for s in hit {
            s.Set("done", op.done)
        }
        if hit.count > 0 {
            changes.append(op.verb + " " + quoted(hit))
        }
    }
    if ops.Has("remove_subtasks") && ops.Get("remove_subtasks") != nil {
        let gone = try pick(ops.Get("remove_subtasks"))
        var kept: [Any?] = []
        for s in subs() {
            var removed = false
            for g in gone {
                if g === s {
                    removed = true
                }
            }
            if !removed {
                kept.append(s)
            }
        }
        todo.Set("subtasks", kept)
        if gone.count > 0 {
            changes.append("removed subtask" + plural(gone.count) + " " + quoted(gone))
        }
    }
}

/// spawnNext makes the next occurrence of a repeating todo that was just
/// completed. The completed one stops repeating; the copy carries the repeat
/// forward with a fresh checklist, and its reminder and start date move as far
/// as its due date did. Its dates are the writer's local ones.
func spawnNext(_ state: Obj?, _ todo: Obj?, _ ts: String, _ c: Ctx) throws -> Obj? {
    let db = todos(state)
    let today = Today(c.NowMs, c.Zone)
    let due0 = todo.Get("due") as? String ?? ""
    let repeat_ = todo.Get("repeat") as? String ?? ""
    let due = try NextDue(due0, repeat_, today)
    var from = due0
    if from == "" {
        from = today
    }
    let days = daysBetween(from, due)
    var remindAt: Any? = nil
    if let r = todo.Get("remindAt") as? String, r != "" {
        if let t = try? GoParse(RFC3339Nano, r) {
            let shifted = t.In(c.Zone).AddDate(0, 0, days)
            if shifted.UnixMilli() > c.AtMs {
                remindAt = ISO(shifted.UnixMilli())
            }
        }
    }
    let next = CloneObj(todo)
    let id = db.Int("nextId")
    db.Set("nextId", Double(id + 1))
    next.Set("id", Double(id))
    next.Set("status", "todo")
    next.Set("due", due)
    var subs: [Any?] = []
    for x in todo.Arr("subtasks") {
        let s = CloneObj(x as! Obj)
        s.Set("done", false)
        subs.append(s)
    }
    next.Set("subtasks", subs)
    next.Set("remindAt", remindAt)
    next.Set("remindedAt", nil)
    next.Set("dependsOn", [Any?]())
    if let s = todo.Get("startDate") as? String, s != "" {
        next.Set("startDate", addDays(s, days))
    } else {
        next.Set("startDate", nil)
    }
    next.Set("waitingOn", nil)
    next.Set("waitingSince", nil)
    next.Set("rev", 1.0)
    next.Set("createdAt", ts)
    next.Set("updatedAt", ts)
    next.Set("completedAt", nil)
    next.Set("activity", [entry(ts, c.By, "event", "created this task (repeats \(RepeatLabels[repeat_] ?? ""), follows #\(todo.Int("id")))", c.Via, "")] as [Any?])
    // A key names one task: the one completed keeps it.
    next.Delete("key")
    push(db, "todos", next)
    let meta = state.Obj("meta")
    meta.Obj("nextOf").Set(String(todo.Int("id")), Double(id))
    for f in ["title", "notes"] {
        if let s = meta.Obj("setBy").Obj(setByKey(todo.Int("id"), f)) {
            meta.Obj("setBy").Set(setByKey(id, f), s)
        }
    }
    todo.Set("repeat", nil)
    return next
}

// ---------- reminders, deletes, restores, conflict copies ----------

func applyReminded(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    for x in p.Arr("tasks") {
        guard let r = x as? Obj else {
            continue
        }
        let (n, _) = numberOf(r.Get("task"))
        if let t = findTask(taskList(state), c.Ref("task", n)), Same(t.Get("remindAt"), r.Get("remindAt")) {
            t.Set("remindedAt", c.At)
        }
    }
    return nil
}

func applyDelete(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let db = todos(state)
    let todo = try findIn(state, p.Get("task"), c)
    try checkRev(todo, c.IfRev)
    var left: [Any?] = []
    for x in db.Arr("todos") {
        if (x as? Obj) !== todo {
            left.append(x)
        }
    }
    db.Set("todos", left)
    let ts = c.At
    let id = todo.Int("id")
    let gone = Obj("task", CloneObj(todo), "at", ts, "by", c.By)
    if c.Via != "" {
        gone.Set("via", c.Via)
    }
    gone.Set("uid", c.UID)
    if let n = state.Obj("meta").Obj("names").Get(c.Device) {
        gone.Set("where", n)
    } else {
        gone.Set("where", nil)
    }
    gone.Set("after", [Any?]())
    state.Obj("meta").Obj("deleted").Set(String(id), gone)
    for x in left {
        let t = x as! Obj
        let deps = ints(t.Get("dependsOn"))
        if !containsInt(deps, id) {
            continue
        }
        var kept: [Int] = []
        for d in deps {
            if d != id {
                kept.append(d)
            }
        }
        t.Set("dependsOn", intList(kept))
        push(t, "activity", entry(ts, c.By, "event", "no longer depends on #\(id) \(quotedTitle(todo.Str("title"))), which was deleted", c.Via, ""))
        t.Set("updatedAt", ts)
        t.Set("rev", Double(t.Int("rev") + 1))
    }
    return todo
}

func applyRestore(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let db = todos(state)
    let (raw, _) = numberOf(p.Get("task"))
    let n = c.Ref("task", raw)
    let key = String(n)
    guard let gone = state.Obj("meta").Obj("deleted").Obj(key) else {
        throw NotFoundError("No deleted todo #\(jsString(p.Get("task")))")
    }
    if findTask(db.Arr("todos"), n) != nil {
        throw TodoError("#\(n) is not deleted.")
    }
    state.Obj("meta").Obj("deleted").Delete(key)
    let todo = gone.Obj("task")
    let ts = c.At
    push(todo, "activity", entry(ts, c.By, "event", "restored this task", c.Via, c.Key))
    todo.Set("rev", Double(todo.Int("rev") + 1))
    todo.Set("updatedAt", ts)
    let list = db.Arr("todos")
    var i = list.count
    for (j, x) in list.enumerated() {
        if (x as! Obj).Int("id") > n {
            i = j
            break
        }
    }
    var out = Array(list[..<i])
    out.append(todo)
    out += list[i...]
    db.Set("todos", out)
    for x in gone.Arr("after") {
        guard let ev = try? EventFrom(x as! Obj) else {
            continue
        }
        _ = ApplyEvent(state, ev, false, nil, nil)
    }
    return findTask(db.Arr("todos"), n)
}

func applySettle(_ state: Obj, _ p: Obj, _ c: Ctx) throws -> Any? {
    let todo = try findOrKeep(state, p.Get("task"), c)
    let meta = state.Obj("meta")
    let key = String(todo.Int("id"))
    let copies = meta.Obj("conflicts").Arr(key)
    var left = copies
    let keep = p.Get("keep")
    var field = "" // the field it settles, when it keeps a value
    let without = { (f: String) -> [Any?] in copies.filter { ($0 as! Obj).Str("field") != f } }
    if p.Has("keep") && keep as? String != "current" {
        let (want, _) = numberOf(keep)
        var copy: Obj? = nil
        for x in copies {
            if (x as! Obj).Int("id") == want {
                copy = (x as! Obj)
                break
            }
        }
        // Folding, a copy another device's settle already took is no reason to
        // refuse: the value this settle chose is in it (below).
        if copy == nil && (c.Live || !p.Has("value")) {
            throw NotFoundError("#\(todo.Int("id")) has no conflict copy \(jsString(keep)).")
        }
        field = copy?.Str("field") ?? p.Str("field")
        left = without(field)
        if let copy, !Same(todo.Get(field), copy.Get("value")) {
            var from = "another device"
            let d = copy.Str("device")
            if d != "" {
                from = deviceName(state, d)
            }
            push(todo, "activity", entry(c.At, c.By, "event", "\(describeChange(field, todo.Get(field), copy.Get("value"), c.Zone)) (kept the copy from \(from))", c.Via, c.Key))
            todo.Set(field, Clone(copy.Get("value")))
            noteSetter(meta, todo.Int("id"), field, c)
            todo.Set("rev", Double(todo.Int("rev") + 1))
            todo.Set("updatedAt", c.At)
        }
    } else if keep as? String == "current" {
        field = p.Str("field")
        if field == "" {
            throw TodoError("Say which field's copies to settle: \"title\" or \"notes\".")
        }
        left = without(field)
    }
    if p.Has("drop") {
        let drop = ints(p.Get("drop"))
        var kept: [Any?] = []
        for x in left {
            if !containsInt(drop, (x as! Obj).Int("id")) {
                kept.append(x)
            }
        }
        left = kept
    }
    if left.count == copies.count && !p.Has("keep") {
        return Unchanged(value: Clone(copiesOrEmpty(copies)))
    }
    if left.count > 0 {
        meta.Obj("conflicts").Set(key, left)
    } else {
        meta.Obj("conflicts").Delete(key)
    }
    if field != "" && c.Live {
        // What it settled on, so that the later of two settles wins (docs/SYNC.md §6).
        p.Set("field", field)
        p.Set("value", Clone(todo.Get(field)))
    } else if field != "" && p.Has("value") && !Same(todo.Get(field), p.Get("value")) {
        // The field changed meanwhile on another device, earlier in the order (it
        // settled the same copies differently, or edited the field): this settle is
        // the later change and wins, and the value it replaces is kept as a copy.
        keepCopy(state, todo, field, c.UID, c)
        push(todo, "activity", entry(c.At, c.By, "event", "\(describeChange(field, todo.Get(field), p.Get("value"), c.Zone)) (settled on \(deviceName(state, c.Device)))", c.Via, c.Key))
        todo.Set(field, Clone(p.Get("value")))
        noteSetter(meta, todo.Int("id"), field, c)
        todo.Set("rev", Double(todo.Int("rev") + 1))
        todo.Set("updatedAt", c.At)
    }
    return copiesOrEmpty(meta.Obj("conflicts").Arr(key))
}

/// A list that Go may hold as nil, as JSON: always a list. (A Swift list is never nil.)
func copiesOrEmpty(_ list: [Any?]) -> [Any?] {
    list
}
