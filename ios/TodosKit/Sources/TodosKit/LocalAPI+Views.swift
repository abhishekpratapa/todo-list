// What LocalAPI answers about tasks, worked out from the fold the way
// src/api-v1.js and src/store.js work it out. Ported from
// cli/internal/server/views.go.

import Foundation
import TodosFold

func tasksOf(_ state: Obj?) -> [Obj] {
    let list = state.Obj("todos").Arr("todos")
    var ids: [Int: Bool] = [:]
    for x in list {
        ids[(x as? Obj).Int("id")] = true
    }
    var out: [Obj] = []
    out.reserveCapacity(list.count)
    for x in list {
        guard var t = x as? Obj else { continue }
        // A task deleted by an older copy of the app is still named by the ones
        // that depended on it. It holds nothing up, and is left out of what is shown.
        let deps = t.Arr("dependsOn")
        var dangling = false
        for d in deps where ids[GoInt((d as? Double) ?? 0)] != true {
            dangling = true
        }
        if dangling {
            t = CloneObj(t)
            var kept: [Any?] = []
            for d in deps where ids[GoInt((d as? Double) ?? 0)] == true {
                kept.append(d)
            }
            t.Set("dependsOn", kept)
        }
        out.append(t)
    }
    return out
}

func str(_ v: Any?) -> String {
    v as? String ?? ""
}

/// view is a task as the rules for lists see it.
func view(_ t: Obj) -> Query.Task {
    var q = Query.Task(
        ID: t.Int("id"), Title: str(t.Get("title")), Notes: str(t.Get("notes")),
        Status: str(t.Get("status")), Priority: str(t.Get("priority")), Assignee: str(t.Get("assignee")),
        Due: str(t.Get("due")), Project: str(t.Get("project")),
        CreatedAt: str(t.Get("createdAt")), UpdatedAt: str(t.Get("updatedAt")), CompletedAt: str(t.Get("completedAt")),
        StartDate: str(t.Get("startDate")), WaitingOn: str(t.Get("waitingOn")), WaitingSince: str(t.Get("waitingSince")),
        Key: str(t.Get("key"))
    )
    for x in t.Arr("tags") {
        q.Tags.append(str(x))
    }
    for x in t.Arr("subtasks") {
        if let s = x as? Obj {
            q.Subtasks.append(str(s.Get("title")))
        }
    }
    for x in t.Arr("dependsOn") {
        if let n = x as? Double {
            q.DependsOn.append(GoInt(n))
        }
    }
    return q
}

/// describer adds to each task what is worked out from the whole list
/// (blockedBy, dependents, scheduled, ready), and on a device what only it
/// knows: the provisional number a task had here, and its conflict copies.
struct describer {
    var idx: Query.Index
    var dependents: [Int: [Int]]
    var today: String
    var was: [Int: Int] = [:] // real number -> the provisional one this device gave it
    var copies: [Int: Int] = [:]

    init(_ state: Obj?, _ device: String, _ today: String) {
        let list = tasksOf(state)
        idx = Query.NewIndex(list, view)
        dependents = Query.Dependents(list, view)
        self.today = today
        let meta = state.Obj("meta")
        let prefix = device + ":task:"
        for k in meta.Obj("aliases").Keys() where k.hasPrefix(prefix) {
            let (n, _) = Atoi(ByteSlice(k, ByteLen(prefix), ByteLen(k)))
            was[meta.Obj("aliases").Int(k)] = n
        }
        for k in meta.Obj("conflicts").Keys() {
            let (n, _) = Atoi(k)
            copies[n] = meta.Obj("conflicts").Arr(k).count
        }
    }

    func describe(_ t: Obj) -> Obj {
        let out = CloneObj(t)
        let q = view(t)
        out.Set("blockedBy", anyInts(idx.BlockedBy(q)))
        out.Set("dependents", anyInts(dependents[q.ID] ?? []))
        out.Set("scheduled", Query.IsScheduled(q, today))
        out.Set("ready", idx.IsReady(q, today))
        // Revision 10, on a device.
        out.Set("ref", Ref(q.ID))
        if let was = was[q.ID] {
            out.Set("was", Ref(was))
        }
        if let n = copies[q.ID], n > 0 {
            out.Set("copies", Double(n))
        }
        return out
    }
}

/// anyInts is the Go's ints: a list of numbers as JSON holds them. (Renamed:
/// TodosFold has a public ints that goes the other way.)
func anyInts(_ list: [Int]) -> [Any?] {
    list.map { Double($0) }
}

/// Ref is how a task is named: "23", or "~4" for one this device made that
/// the hub hasn't numbered yet.
func Ref(_ id: Int) -> String {
    if id < 0 {
        return "~" + String(-id)
    }
    return String(id)
}

/// brief leaves out a task's activity, and says how many comments it has.
func brief(_ t: Obj) -> Obj {
    let out = Obj()
    var comments = 0
    for k in t.Keys() {
        if k == "activity" {
            for a in t.Arr("activity") {
                if let e = a as? Obj, e.Str("kind") == "comment" {
                    comments += 1
                }
            }
            continue
        }
        out.Set(k, t.Get(k))
    }
    out.Set("comments", Double(comments))
    return out
}

func briefs(_ d: describer, _ list: [Obj]) -> [Any?] {
    list.map { brief(d.describe($0)) }
}

/// summarize is the counts on the dashboard's tiles (summarize in src/store.js).
func summarize(_ list: [Obj], _ today: String, _ now: GoTime) -> Obj {
    let idx = Query.NewIndex(list, view)
    let weekAgo = ISO(now.Add(-7 * 24 * Hour).UnixMilli())
    let v = Query.Today(list, view, today, [])
    var open = 0, inProgress = 0, blocked = 0, claude = 0, done7 = 0, ready = 0, blockedByDeps = 0, waiting = 0
    for t in list {
        let q = view(t)
        if q.Status == "done" {
            if !goLess(q.CompletedAt, weekAgo) && q.CompletedAt != "" {
                done7 += 1
            }
            continue
        }
        open += 1
        switch q.Status {
        case "in_progress":
            inProgress += 1
        case "blocked":
            blocked += 1
        default:
            break
        }
        if q.Assignee == "claude" {
            claude += 1
        }
        if idx.IsReady(q, today) {
            ready += 1
        }
        if !idx.BlockedBy(q).isEmpty {
            blockedByDeps += 1
        }
        if q.WaitingOn != "" {
            waiting += 1
        }
    }
    return Obj(
        "open", Double(open), "in_progress", Double(inProgress), "blocked", Double(blocked),
        "overdue", Double(v.Overdue.count), "due_today", Double(v.Today.count), "claude", Double(claude),
        "done_7d", Double(done7), "ready", Double(ready), "blocked_by_deps", Double(blockedByDeps), "waiting", Double(waiting)
    )
}

/// dueGroups is open tasks grouped by when they are due (dueGroups in src/store.js).
func dueGroups(_ list: [Obj], _ today: String, _ week: String) -> [String: [Obj]] {
    let v = Query.Today(list, view, today, Query.DefaultSort)
    var groups: [String: [Obj]] = ["overdue": v.Overdue, "today": v.Today, "upcoming": [], "undated": [], "later": []]
    for t in Query.Sorted(list, view, Query.DefaultSort) {
        let q = view(t)
        if q.Status == "done" {
            continue
        }
        if q.Due == "" {
            groups["undated"]!.append(t)
        } else if goLess(today, q.Due) && !goLess(week, q.Due) {
            groups["upcoming"]!.append(t)
        } else if goLess(week, q.Due) {
            groups["later"]!.append(t)
        }
    }
    for name in ["upcoming", "later"] {
        var g = groups[name]!
        SliceStable(&g) { goLess(view($0).Due, view($1).Due) }
        groups[name] = g // a Swift array is a value: put it back
    }
    return groups
}

/// dailySummary is what the 9 AM summary would say: nil when nothing is due
/// today or overdue. Like the Today view, it counts only what is ready.
func dailySummary(_ list: [Obj], _ today: String) -> (title: String, body: String, tasks: [Obj]?) {
    let idx = Query.NewIndex(list, view)
    var tasks: [Obj] = []
    for t in list {
        let q = view(t)
        if q.Status != "done" && q.Due != "" && !goLess(today, q.Due) && idx.IsReady(q, today) {
            tasks.append(t)
        }
    }
    if tasks.isEmpty {
        return ("", "", nil)
    }
    var overdue = 0
    for t in tasks where goLess(view(t).Due, today) {
        overdue += 1
    }
    let dueToday = tasks.count - overdue
    var parts: [String] = []
    if dueToday > 0 {
        parts.append(String(dueToday) + " due today")
    }
    if overdue > 0 {
        parts.append(String(overdue) + " overdue")
    }
    var titles: [String] = []
    for (i, t) in tasks.enumerated() {
        if i == 4 {
            break
        }
        titles.append(str(t.Get("title")))
    }
    var body = titles.joined(separator: ", ")
    if tasks.count > 4 {
        body += ", and " + String(tasks.count - 4) + " more"
    }
    return (parts.joined(separator: " · "), body, tasks)
}
