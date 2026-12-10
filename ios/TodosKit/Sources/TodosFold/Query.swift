// Query is the Todos app's rules for which tasks a list shows and in what order
// (src/query.js in the app). Ported from cli/internal/query/query.go, which is a
// package of its own in Go; here it is an enum holding the package's names, so
// `query.Task` is `Query.Task` (which also keeps clear of Swift's own Task). The
// app's rules, the Go and this all pass the same cases,
// test/fixtures/query-cases.json in the repository.
//
// A sort is a list of keys, each ascending or descending; as text,
// "due,-priority,created". A filter is a set of fields: values within a field
// are OR'ed, and different fields are AND'ed.
//
// Whether a task is ready depends on other tasks (the ones it depends on), so
// what needs it takes an Index of the whole list.
//
// One difference from the app: titles and project names are compared by their
// lowercase letters, not in the reader's language's alphabetical order. The two
// only part for letters outside plain ASCII, which the shared cases avoid.
//
// The regular expressions spell out Go's ASCII classes (\d is [0-9], \s is
// [\t\n\f\r ]), as NSRegularExpression's \d and \s take in all of Unicode.

import Foundation

public enum Query {
    /// A sort or filter the rules don't accept. Its message is the app's own.
    public struct Error: Swift.Error, CustomStringConvertible {
        let msg: String
        public var description: String { msg }
    }

    static func errorf(_ message: String) -> Error { Error(msg: message) }

    /// What the rules look at in a task.
    public struct Task {
        public var ID: Int
        public var Title: String, Notes: String
        public var Status: String, Priority: String, Assignee: String
        public var Due: String // YYYY-MM-DD, or empty
        public var Project: String // empty for none
        public var Tags: [String]
        public var Subtasks: [String] // their titles
        public var CreatedAt: String, UpdatedAt: String, CompletedAt: String // ISO timestamps, or empty
        public var DependsOn: [Int] // ids of the tasks it waits on
        public var StartDate: String // YYYY-MM-DD, or empty
        public var WaitingOn: String // someone or something outside the list, or empty
        public var WaitingSince: String // ISO timestamp, or empty
        public var Key: String // the name another program gave it, or empty

        public init(ID: Int = 0, Title: String = "", Notes: String = "", Status: String = "", Priority: String = "", Assignee: String = "",
                    Due: String = "", Project: String = "", Tags: [String] = [], Subtasks: [String] = [],
                    CreatedAt: String = "", UpdatedAt: String = "", CompletedAt: String = "", DependsOn: [Int] = [],
                    StartDate: String = "", WaitingOn: String = "", WaitingSince: String = "", Key: String = "") {
            self.ID = ID; self.Title = Title; self.Notes = Notes; self.Status = Status; self.Priority = Priority; self.Assignee = Assignee
            self.Due = Due; self.Project = Project; self.Tags = Tags; self.Subtasks = Subtasks
            self.CreatedAt = CreatedAt; self.UpdatedAt = UpdatedAt; self.CompletedAt = CompletedAt; self.DependsOn = DependsOn
            self.StartDate = StartDate; self.WaitingOn = WaitingOn; self.WaitingSince = WaitingSince
            self.Key = Key
        }
    }

    static let statuses = ["todo", "in_progress", "blocked", "done"]
    static let `open` = ["todo", "in_progress", "blocked"]
    static let priorities = ["high", "medium", "low"]
    static let assignees = ["me", "claude"]

    // ---------- dates ----------

    static let dateRE = MustCompile(#"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"#)

    /// AddDays is the day n days after day, both YYYY-MM-DD.
    public static func AddDays(_ day: String, _ n: Int) -> String {
        guard let d = try? GoParse("2006-01-02", day) else { return day }
        return d.AddDate(0, 0, n).Format("2006-01-02")
    }

    // ---------- readiness ----------

    // A task can depend on other tasks (DependsOn), start on a later day
    // (StartDate), and wait on something outside the list (WaitingOn). None of that
    // is a status: whether a task is ready is worked out from those fields.
    //
    // Ready: open and not marked blocked, every task it depends on is done, its
    // start date isn't after today, and it isn't waiting on anything. An id that
    // names no task (one deleted by an older copy of the app) holds nothing up.

    /// Index is the tasks of a list by id: what readiness is worked out from. Its
    /// methods (BlockedBy, IsReady) are in the extension on Dictionary below.
    public typealias Index = [Int: Task]

    /// NewIndex indexes items. view says what each item is as a task.
    public static func NewIndex<T>(_ items: [T], _ view: (T) -> Task) -> Index {
        var idx = Index(minimumCapacity: items.count)
        for item in items {
            let t = view(item)
            idx[t.ID] = t
        }
        return idx
    }

    /// IsScheduled says whether t isn't to be started before a later day.
    public static func IsScheduled(_ t: Task, _ today: String) -> Bool { t.StartDate != "" && goLess(today, t.StartDate) }

    /// Dependents is, for each task id, the ids of the tasks that depend on it,
    /// lowest first.
    public static func Dependents<T>(_ items: [T], _ view: (T) -> Task) -> [Int: [Int]] {
        var tasks = items.map(view)
        SliceStable(&tasks) { $0.ID < $1.ID }
        var out: [Int: [Int]] = [:]
        for t in tasks {
            for id in t.DependsOn {
                out[id, default: []].append(t.ID)
            }
        }
        return out
    }

    // ---------- estimates ----------

    /// An estimate is kept in minutes and read and written as "15m", "1h30m", "0.5d"
    /// or "1d4h". A day is a working day: 8 hours.
    public static let DayMinutes = 8 * 60

    static let maxEstimate = 1_000_000
    static let estimateForms = "a duration like 15m, 1h, 1h30m, 1.5h or 0.5d (a day is 8 hours)"

    static let estimatePart = MustCompile(#"^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)[\t\n\f\r ]*(days?|d|hours?|hrs?|h|minutes?|mins?|m)[\t\n\f\r ]*"#)

    /// ParseEstimate reads an estimate as minutes. Nothing at all ("", "none") is 0:
    /// no estimate.
    public static func ParseEstimate(_ text: String) throws -> Int {
        let v = ToLower(TrimSpace(text))
        if v == "" || v == "none" || v == "null" {
            return 0
        }
        var minutes = 0.0
        var rest = v
        while rest != "" {
            guard let m = estimatePart.FindStringSubmatch(rest) else {
                throw errorf("Invalid estimate \(Quote(text)). Expected \(estimateForms).")
            }
            let (n, _) = ParseFloat(m[1])
            let unit: [UInt8: Double] = [UInt8(ascii: "d"): Double(DayMinutes), UInt8(ascii: "h"): 60, UInt8(ascii: "m"): 1]
            minutes += n * (unit[m[2].utf8.first!] ?? 0)
            rest = ByteSlice(rest, ByteLen(m[0]))
        }
        // Halves away from zero, as the app's Math.round does for these (never negative).
        let whole = GoInt(floor(minutes + 0.5))
        if whole < 1 {
            throw errorf("The estimate \(Quote(text)) is less than a minute. Use \(estimateForms), or null to clear it.")
        }
        if whole > maxEstimate {
            throw errorf("The estimate \(Quote(text)) is too long.")
        }
        return whole
    }

    /// FormatEstimate writes minutes the way ParseEstimate reads them: 90 is "1h30m",
    /// 480 "1d", 720 "1d4h". 0 is "".
    public static func FormatEstimate(_ minutes: Int) -> String {
        if minutes <= 0 {
            return ""
        }
        var b = ""
        for part in [(n: minutes / DayMinutes, unit: "d"), (n: minutes % DayMinutes / 60, unit: "h"), (n: minutes % 60, unit: "m")] {
            if part.n > 0 {
                b += "\(part.n)\(part.unit)"
            }
        }
        return b
    }

    // ---------- sorting ----------

    /// Default is the order every list had before sorting could be chosen, and still
    /// has unless another is picked: in progress, blocked, to do, then done. Open
    /// tasks go by priority, then due date (undated last); done tasks by most
    /// recently finished. Ties always go to the lower id.
    public static let Default = "default"

    /// Keys are what a list can be sorted by. start is the start date, and waiting
    /// when a task started waiting, so ascending is the longest wait first.
    public static let Keys = [Default, "status", "priority", "due", "start", "waiting", "created", "updated", "completed", "title", "project", "id"]

    /// Key is one key of a sort, and which way it runs.
    public struct Key: Equatable {
        public var Name: String
        public var Desc: Bool
        public init(Name: String, Desc: Bool = false) {
            self.Name = Name
            self.Desc = Desc
        }
    }

    /// Sort is an ordered list of keys. Its methods (String, IsDefault, Compare)
    /// are in the extension on Array below.
    public typealias Sort = [Key]

    /// DefaultSort is the default order.
    public static let DefaultSort: Sort = [Key(Name: Default)]

    static let statusRank = ["in_progress": 0, "blocked": 1, "todo": 2, "done": 3]
    static let priorityRank = ["high": 0, "medium": 1, "low": 2] // so "priority" ascending is most important first

    /// ParseSort reads "due,-priority". Nothing at all is the default order. A key
    /// that isn't one of Keys is refused, naming the ones there are.
    public static func ParseSort(_ text: String) throws -> Sort {
        var out: Sort = []
        for p in Split(text, ",") {
            let part = ToLower(TrimSpace(p))
            if part == "" {
                continue
            }
            let desc = part.utf8.first == UInt8(ascii: "-")
            var name = part
            if desc {
                name = TrimSpace(ByteSlice(part, 1))
            }
            if !contains(Keys, name) {
                throw errorf("Unknown sort key \(Quote(name)). Sort by any of: \(Join(Keys, ", ")). Separate keys with commas, and put - in front of one to reverse it, as in \"due,-priority\".")
            }
            if desc && name == Default {
                throw errorf("The default order can't be reversed. Name the keys to sort by instead, as in \"-due\".")
            }
            out.append(Key(Name: name, Desc: desc))
        }
        if out.isEmpty {
            return DefaultSort
        }
        return out
    }

    /// value is what a task has for one key: a number or text, or nothing.
    struct value {
        var n: Int64 = 0
        var s: String = ""
        var ok: Bool = false
    }

    static func stamp(_ iso: String) -> value {
        guard iso != "", let t = try? GoParse(RFC3339Nano, iso) else {
            return value()
        }
        return value(n: t.UnixMilli(), ok: true)
    }

    static func valueOf(_ name: String, _ t: Task) -> value {
        switch name {
        case "status":
            let r = statusRank[t.Status]
            return value(n: Int64(r ?? 0), ok: r != nil)
        case "priority":
            let r = priorityRank[t.Priority]
            return value(n: Int64(r ?? 0), ok: r != nil)
        case "due":
            return value(s: t.Due, ok: t.Due != "")
        case "start":
            return value(s: t.StartDate, ok: t.StartDate != "")
        case "waiting":
            if t.WaitingOn == "" {
                return value()
            }
            return stamp(t.WaitingSince)
        case "created":
            return stamp(t.CreatedAt)
        case "updated":
            return stamp(t.UpdatedAt)
        case "completed":
            return stamp(t.CompletedAt)
        case "title":
            return value(s: ToLower(t.Title), ok: true)
        case "project":
            return value(s: ToLower(t.Project), ok: t.Project != "")
        default:
            return value(n: Int64(t.ID), ok: true)
        }
    }

    /// byKey compares two tasks by one key. A task with nothing to compare goes last
    /// whichever way the key runs: undated tasks stay at the bottom of "due" and of
    /// "-due" alike.
    static func byKey(_ name: String, _ desc: Bool, _ a: Task, _ b: Task) -> Int {
        let x = valueOf(name, a), y = valueOf(name, b)
        if !x.ok || !y.ok {
            return boolInt(!x.ok) - boolInt(!y.ok)
        }
        // strings.Compare: by bytes.
        var c = goLess(x.s, y.s) ? -1 : (goLess(y.s, x.s) ? 1 : 0)
        if x.n != y.n {
            c = -1
            if x.n > y.n {
                c = 1
            }
        }
        if desc {
            return -c
        }
        return c
    }

    static func byDefault(_ a: Task, _ b: Task) -> Int {
        let c = byKey("status", false, a, b)
        if c != 0 {
            return c
        }
        if a.Status == "done" {
            return byKey("completed", true, a, b)
        }
        let p = byKey("priority", false, a, b)
        if p != 0 {
            return p
        }
        return byKey("due", false, a, b)
    }

    /// Sorted is a sorted copy of items. view says what each item is as a task.
    public static func Sorted<T>(_ items: [T], _ view: (T) -> Task, _ s: Sort) -> [T] {
        var out = items
        SliceStable(&out) { s.Compare(view($0), view($1)) < 0 }
        return out
    }

    // ---------- filtering ----------

    /// DueValues are the words due takes. overdue: open, and due before today.
    /// week: today through 7 days out. A bare date is everything due on or before
    /// it; before: and after: leave that day out.
    public static let DueValues = ["overdue", "today", "tomorrow", "week", "none", "any"]

    /// StartValues are the words start takes: due's, all but overdue.
    public static let StartValues = ["today", "tomorrow", "week", "none", "any"]

    /// Filter is a filter that ParseFilter has checked. A nil list doesn't narrow
    /// anything; an empty one matches nothing. A nil true-or-false field doesn't
    /// narrow anything either. (The lists are optional here because Go tells a nil
    /// slice from an empty one.)
    public struct Filter {
        public var Status: [String]?, Priority: [String]?, Assignee: [String]?, Project: [String]?, Tag: [String]?
        public var TagMode: String = "" // "any" or "all"
        public var Due: String = "" // empty for any
        public var Start: String = "" // the start date, in due's forms; empty for any
        public var HasStart: Bool?, Ready: Bool?, BlockedByDeps: Bool?, Waiting: Bool?
        public var Words: [String] = []
        public var Key: String = "" // the task's key, exactly; empty for any

        public init(Status: [String]? = nil, Priority: [String]? = nil, Assignee: [String]? = nil, Project: [String]? = nil, Tag: [String]? = nil,
                    TagMode: String = "", Due: String = "", Start: String = "",
                    HasStart: Bool? = nil, Ready: Bool? = nil, BlockedByDeps: Bool? = nil, Waiting: Bool? = nil, Words: [String] = [], Key: String = "") {
            self.Status = Status; self.Priority = Priority; self.Assignee = Assignee; self.Project = Project; self.Tag = Tag
            self.TagMode = TagMode; self.Due = Due; self.Start = Start
            self.HasStart = HasStart; self.Ready = Ready; self.BlockedByDeps = BlockedByDeps; self.Waiting = Waiting; self.Words = Words
            self.Key = Key
        }

        /// NeedsIndex says whether the filter looks at other tasks: ready and
        /// blockedByDeps do.
        public func NeedsIndex() -> Bool { Ready != nil || BlockedByDeps != nil }

        func dueMatches(_ t: Task, _ today: String) -> Bool {
            if Due == "overdue" {
                return t.Due != "" && goLess(t.Due, today) && t.Status != "done"
            }
            return dayMatches(t.Due, Due, today)
        }

        func tagsMatch(_ t: Task) -> Bool {
            for tag in Tag ?? [] {
                let has = contains(t.Tags, tag)
                if TagMode == "all" && !has {
                    return false
                }
                if TagMode != "all" && has {
                    return true
                }
            }
            return TagMode == "all"
        }

        /// Matches says whether a task passes the filter, with today as YYYY-MM-DD. idx
        /// is the whole list, which ready and blockedByDeps need (see NeedsIndex); it
        /// stops the program without it then, as that would be a mistake in the caller.
        public func Matches(_ t: Task, _ today: String, _ idx: Index?) -> Bool {
            if NeedsIndex() && idx == nil {
                fatalError("query: Matches needs the index of the whole list to tell whether a task is ready")
            }
            let index = idx ?? [:]
            if (Status != nil && !contains(Status!, t.Status)) ||
                (Priority != nil && !contains(Priority!, t.Priority)) ||
                (Assignee != nil && !contains(Assignee!, t.Assignee)) ||
                (Project != nil && !contains(Project!, ToLower(t.Project))) ||
                (Tag != nil && !tagsMatch(t)) ||
                (Due != "" && !dueMatches(t, today)) ||
                (Start != "" && !dayMatches(t.StartDate, Start, today)) ||
                !`is`(HasStart, t.StartDate != "") ||
                !`is`(Waiting, t.WaitingOn != "") ||
                (BlockedByDeps != nil && BlockedByDeps! != (index.BlockedBy(t).count > 0)) ||
                (Ready != nil && Ready! != index.IsReady(t, today)) ||
                (Key != "" && t.Key != Key) {
                return false
            }
            if Words.count > 0 {
                let text = searchText(t)
                for w in Words {
                    if !has(text, w) {
                        return false
                    }
                }
            }
            return true
        }
    }

    /// FilterFields are the fields of a filter, as GET /api/v1/tasks names them.
    public static let FilterFields = ["status", "priority", "assignee", "project", "tag", "tagMode", "due", "start", "hasStart", "ready", "blockedByDeps", "waiting", "q", "key"]

    /// strings.CutPrefix.
    static func cutPrefix(_ s: String, _ prefix: String) -> (String, Bool) {
        guard s.utf8.starts(with: prefix.utf8) else { return (s, false) }
        return (ByteSlice(s, ByteLen(prefix)), true)
    }

    /// ParseFilter reads a filter given as text, the way GET /api/v1/tasks takes
    /// it. A field that is missing, or empty, doesn't narrow the list, except
    /// project, where "" means no project. A field that is given but names nothing
    /// (",") matches nothing, as the API's filters always have.
    public static func ParseFilter(_ fields: [String: String]) throws -> Filter {
        var f = Filter(TagMode: "any")
        func given(_ name: String) -> (String, Bool) {
            let v = fields[name]
            return (v ?? "", v != nil && v != "")
        }
        if case let (v, true) = given("status") {
            let list = try oneOf("status", v, ["open", "all"] + statuses)
            f.Status = []
            for s in statuses {
                for x in list {
                    if x == s || x == "all" || (x == "open" && contains(Query.open, s)) {
                        f.Status!.append(s)
                        break
                    }
                }
            }
        }
        if case let (v, true) = given("priority") {
            f.Priority = try oneOf("priority", v, priorities)
        }
        if case let (v, true) = given("assignee") {
            f.Assignee = try oneOf("assignee", v, assignees)
        }
        // Projects are separated by commas, and an empty one means "no project". A
        // name with a comma in it still matches as a whole, as it did when this took
        // a single name.
        if let v = fields["project"] {
            f.Project = values(v)
            if has(v, ",") {
                f.Project!.append(ToLower(TrimSpace(v)))
            }
        }
        if case let (v, true) = given("tag") {
            f.Tag = []
            for t in values(v) {
                var tag = t
                if tag.utf8.first == UInt8(ascii: "#") || tag.utf8.first == UInt8(ascii: "@") {
                    tag = ByteSlice(tag, 1)
                }
                if tag != "" {
                    f.Tag!.append(tag)
                }
            }
        }
        if case let (v, true) = given("tagMode") {
            f.TagMode = ToLower(TrimSpace(v))
            if f.TagMode != "any" && f.TagMode != "all" {
                throw errorf("Invalid tagMode \(Quote(v)). Expected any or all.")
            }
        }
        if case let (v, true) = given("due") {
            let d = ToLower(TrimSpace(v))
            var date = d
            if case let (rest, true) = cutPrefix(d, "before:") {
                date = rest
            } else if case let (rest, true) = cutPrefix(d, "after:") {
                date = rest
            }
            if !contains(DueValues, d) && !dateRE.MatchString(date) {
                throw errorf("Invalid due \(Quote(v)). Expected overdue, today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (due on or before it).")
            }
            f.Due = d
        }
        if case let (v, true) = given("start") {
            let d = ToLower(TrimSpace(v))
            var date = d
            if case let (rest, true) = cutPrefix(d, "before:") {
                date = rest
            } else if case let (rest, true) = cutPrefix(d, "after:") {
                date = rest
            }
            if !contains(StartValues, d) && !dateRE.MatchString(date) {
                throw errorf("Invalid start \(Quote(v)). Expected today, tomorrow, week, none, any, before:YYYY-MM-DD, after:YYYY-MM-DD, or a date YYYY-MM-DD (starting on or before it).")
            }
            f.Start = d
        }
        let flags: [(name: String, to: WritableKeyPath<Filter, Bool?>)] = [("hasStart", \.HasStart), ("ready", \.Ready), ("blockedByDeps", \.BlockedByDeps), ("waiting", \.Waiting)]
        for flag in flags {
            if case let (v, true) = given(flag.name) {
                switch ToLower(TrimSpace(v)) {
                case "true":
                    f[keyPath: flag.to] = true
                case "false":
                    f[keyPath: flag.to] = false
                default:
                    throw errorf("Invalid \(flag.name) \(Quote(v)). Expected true or false.")
                }
            }
        }
        if case let (v, true) = given("q") {
            f.Words = Fields(ToLower(v))
        }
        // One key, exactly: a key may hold commas, so it isn't split.
        if case let (v, true) = given("key") {
            f.Key = TrimSpace(v)
        }
        return f
    }

    /// values splits text at commas: each value trimmed and lowercased.
    static func values(_ v: String) -> [String] {
        Split(v, ",").map { ToLower(TrimSpace($0)) }
    }

    static func oneOf(_ field: String, _ v: String, _ allowed: [String]) throws -> [String] {
        var out: [String] = []
        for x in values(v) {
            if x == "" {
                continue
            }
            if !contains(allowed, x) {
                throw errorf("Invalid \(field) \(Quote(x)). Expected one of: \(Join(allowed, ", ")).")
            }
            out.append(x)
        }
        return out
    }

    /// dayMatches says whether a day (a due or start date, or empty) is one a day
    /// filter names. week is today through 7 days out; a bare date is that day or
    /// before; before: and after: leave their day out.
    static func dayMatches(_ day: String, _ d: String, _ today: String) -> Bool {
        switch d {
        case "today":
            return day == today
        case "tomorrow":
            return day == AddDays(today, 1)
        case "week":
            return day != "" && !goLess(day, today) && !goLess(AddDays(today, 7), day)
        case "none":
            return day == ""
        case "any":
            return day != ""
        default:
            break
        }
        if day == "" {
            return false
        }
        if case let (date, true) = cutPrefix(d, "before:") {
            return goLess(day, date)
        }
        if case let (date, true) = cutPrefix(d, "after:") {
            return goLess(date, day)
        }
        return !goLess(d, day)
    }

    static func searchText(_ t: Task) -> String {
        var parts = [t.Title, t.Notes, t.Project] + t.Tags
        parts += t.Subtasks
        return ToLower(Join(parts + [t.WaitingOn], "\n"))
    }

    static func `is`(_ want: Bool?, _ actual: Bool) -> Bool { want == nil || want! == actual }

    /// Select is the items that pass the filter, in the sort's order. Readiness is
    /// worked out from items: the whole list.
    public static func Select<T>(_ items: [T], _ view: (T) -> Task, _ f: Filter, _ s: Sort, _ today: String) -> [T] {
        let idx = NewIndex(items, view)
        var out: [T] = []
        for item in items {
            if f.Matches(view(item), today, idx) {
                out.append(item)
            }
        }
        return Sorted(out, view, s)
    }

    // ---------- views ----------

    /// TodaySort is the Today view's order: most important first, then oldest first.
    public static let TodaySort: Sort = [Key(Name: "priority"), Key(Name: "due")]

    /// WaitingSort is the Today view's order for what is waiting: longest wait first.
    public static let WaitingSort: Sort = [Key(Name: "waiting")]

    static let yes = true
    static let overdueNow = Filter(Status: Query.open, TagMode: "any", Due: "overdue", Ready: yes)
    static let dueNow = Filter(Status: Query.open, TagMode: "any", Due: "today", Ready: yes)
    static let waitingNow = Filter(Status: Query.open, TagMode: "any", Waiting: yes)

    /// View is the Today view: open tasks that are ready and overdue, then ready and
    /// due today, each in the view's order; then what is waiting on something
    /// outside the list, longest first. Between them, the first two are what the
    /// Mac's Dock badge and menu bar count as due now. Held is what those two leave
    /// out for not being ready, other than what is waiting: open tasks overdue or due
    /// today that are marked blocked, depend on unfinished tasks, or haven't started.
    public struct View<T> {
        public var Overdue: [T], Today: [T], Waiting: [T], Held: [T]
    }

    /// Today is the Today view, worked out from items: the whole list. s replaces
    /// the view's own order (TodaySort), except the waiting group's.
    public static func Today<T>(_ items: [T], _ view: (T) -> Task, _ today: String, _ s: Sort) -> View<T> {
        let idx = NewIndex(items, view)
        var held: [T] = []
        for item in items {
            let t = view(item)
            if t.Status != "done" && t.Due != "" && !goLess(today, t.Due) && t.WaitingOn == "" && !idx.IsReady(t, today) {
                held.append(item)
            }
        }
        return View(
            Overdue: Select(items, view, overdueNow, s, today),
            Today: Select(items, view, dueNow, s, today),
            Waiting: Select(items, view, waitingNow, WaitingSort, today),
            Held: Sorted(held, view, s)
        )
    }

    /// InToday says whether a task is in the Today view's first two groups. idx is
    /// the whole list.
    public static func InToday(_ t: Task, _ today: String, _ idx: Index?) -> Bool {
        overdueNow.Matches(t, today, idx) || dueNow.Matches(t, today, idx)
    }

    static func contains(_ list: [String], _ v: String) -> Bool {
        list.contains { $0.utf8.elementsEqual(v.utf8) }
    }

    static func boolInt(_ b: Bool) -> Int { b ? 1 : 0 }

    /// strings.Contains: by bytes, as Go compares (Swift's contains goes by whole characters).
    static func has(_ s: String, _ sub: String) -> Bool { TodosFold.Index(s, sub) >= 0 }
}

// Index's methods (Go's methods on the map type query.Index).
public extension Dictionary where Key == Int, Value == Query.Task {
    /// BlockedBy is the ids of the tasks t depends on that aren't done yet, in the
    /// order it lists them.
    func BlockedBy(_ t: Query.Task) -> [Int] {
        var out: [Int] = []
        for id in t.DependsOn {
            if let d = self[id], d.Status != "done" {
                out.append(id)
            }
        }
        return out
    }

    /// IsReady says whether t can be worked on now.
    func IsReady(_ t: Query.Task, _ today: String) -> Bool {
        t.Status != "done" && t.Status != "blocked" && BlockedBy(t).count == 0 && !Query.IsScheduled(t, today) && t.WaitingOn == ""
    }
}

// Sort's methods (Go's methods on the slice type query.Sort).
public extension Array where Element == Query.Key {
    /// String is the text form, as ParseSort reads it.
    func String() -> Swift.String {
        Join(map { $0.Desc ? "-" + $0.Name : $0.Name }, ",")
    }

    /// IsDefault says whether s is the default order.
    func IsDefault() -> Bool { count == 0 || (count == 1 && self[0].Name == Query.Default) }

    /// Compare orders two tasks: below zero when a comes first. The id breaks every
    /// remaining tie, so the same tasks come out in the same order on every client.
    func Compare(_ a: Query.Task, _ b: Query.Task) -> Int {
        for k in self {
            var c = 0
            if k.Name == Query.Default {
                c = Query.byDefault(a, b)
            } else {
                c = Query.byKey(k.Name, k.Desc, a, b)
            }
            if c != 0 {
                return c
            }
        }
        return Query.byKey("id", false, a, b)
    }
}
