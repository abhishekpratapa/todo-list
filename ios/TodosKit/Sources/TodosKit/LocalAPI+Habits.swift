// Habits, aspirations, their settings and the feedback questions: the routes
// of src/api-v1.js, answered from this device's fold. Streaks, a round's
// checklist and the questions due are worked out when read (Reader), by the
// same rules as on the Mac, so every client shows the same numbers. Ported from
// cli/internal/server/habits.go.

import Foundation
import TodosFold

let habitEditable = ["name", "icon", "color", "dayStart", "schedule", "paused", "archived"]
let aspirationEditable = ["title", "note", "bar"]
let attemptFields = ["outcome", "at", "zone", "date", "place", "conditions", "tags", "note"]

/// ref is what a path names: a number (~3 for one not numbered yet), or the
/// text as given, for the refusal to quote. -3 names ~3 too (Swift only:
/// HubClient puts a habit's or an aspiration's Int id in its paths).
func ref(_ raw: String) -> Any? {
    if let n = RefNumber(raw) {
        return n
    }
    let (n, ok) = Atoi(raw)
    if ok && n < 0 && raw.hasPrefix("-") {
        return Double(n)
    }
    return raw
}

/// optionalBody is the body of a request that may come with none.
func optionalBody(_ r: Req, _ allowed: String...) throws -> Obj {
    if !hasBody(r) {
        return Obj()
    }
    let body = try readBody(r, false)
    try only(body, allowed)
    return body
}

func jsonBody(_ r: Req, _ allowed: [String]) throws -> Obj {
    let body = try readBody(r, false)
    try only(body, allowed)
    return body
}

func jsonBody(_ r: Req, _ allowed: String...) throws -> Obj {
    try jsonBody(r, allowed)
}

/// revOf is the revision an edit of a habit or an aspiration is based on.
func revOf(_ r: Req, _ fallback: Any?, _ what: String) throws -> Int? {
    do {
        return try expectedRev(r, fallback)
    } catch let a as apiError {
        switch a.status {
        case 428:
            throw refuse(428, "precondition_required", #"Say which revision you are changing: send If-Match with the "# + what + #"'s rev (or "rev" in the body). If-Match: * overwrites regardless."#)
        default:
            throw refuse(400, "invalid", #"The revision must be the "# + what + #"'s rev, for example If-Match: "3"."#)
        }
    }
}

/// optionalRev is the revision a change of stage may name (promote, revise,
/// graduate, drop): it may be left out, as each checks the stage it starts from.
func optionalRev(_ r: Req, _ fallback: Any?) throws -> Int? {
    if r.header("If-Match") == nil && fallback == nil {
        return nil
    }
    return try revOf(r, fallback, "aspiration")
}

/// changer is who changes a setting, and as what.
func changer(_ o: Opts) -> String {
    o.By == "me" ? "owner" : "claude"
}

/// send answers with a habit or an aspiration (name), its revision as the
/// ETag, and anything else the change returned.
func send(_ w: Writer, _ status: Int, _ name: String, _ thing: Any?, _ extra: Obj?) {
    let t = thing as? Obj
    let out = Obj(name, thing)
    for k in extra.Keys() {
        out.Set(k, extra.Get(k))
    }
    if let t {
        w.header("Etag", "\"\(MarshalString(t.Get("rev")))\"")
    }
    w.writeJSON(status, Clone(out))
}

/// split takes name out of what a change returned: the habit or the
/// aspiration, and the rest.
func split(_ v: Any?, _ name: String) -> (Any?, Obj) {
    guard let o = Clone(v) as? Obj else {
        return (nil, Obj())
    }
    let thing = o.Get(name)
    o.Delete(name)
    return (thing, o)
}

/// habitRef is how a path names a habit: 3, or ~2 for one not numbered yet.
func habitRef(_ id: Any?) -> String {
    Ref(GoInt((id as? Double) ?? 0))
}

func queryValue(_ r: Req, _ name: String) -> Any? {
    if let v = r.query[name], !v.isEmpty {
        return v[0]
    }
    return nil
}

func jsText(_ v: Any?) -> String {
    guard let v else {
        return "undefined"
    }
    if let s = v as? String {
        return s
    }
    return MarshalString(v)
}

func truthy(_ v: Any?) -> Bool {
    switch v {
    case nil:
        return false
    case let x as Bool:
        return x
    case let x as String:
        return x != ""
    case let x as Double:
        return x != 0 && x == x
    default:
        return true
    }
}

func objGet(_ v: Any?, _ key: String) -> Any? {
    if let o = v as? Obj {
        return Clone(o.Get(key))
    }
    return nil
}

extension LocalAPI {
    /// reader reads the state as it is now, here. Call it inside Store.Do.
    func reader() -> Reader {
        Reader(State: store.State(), Now: store.Now().UnixMilli(), Here: store.Zone, Device: store.Device.ID)
    }

    /// read answers with what fn reads.
    func read(_ w: Writer, _ fn: (Reader) throws -> Any?) throws {
        try store.Do {
            let v = try fn(reader())
            w.writeJSON(200, Clone(v))
        }
    }

    // ---------- habits ----------

    func habitsRoute(_ w: Writer, _ r: Req, _ parts: [String]) async throws {
        let m = r.method
        let n = parts.count
        let o = try opts(r)
        if n == 1 && m == "GET" {
            let archived = r.query["archived"] ?? []
            if !archived.isEmpty && archived[0] != "true" && archived[0] != "false" {
                throw refuse(400, "invalid", "archived must be true or false.")
            }
            return try read(w) { rd in rd.ListHabits(!archived.isEmpty && archived[0] == "true") }
        }
        if n == 1 && m == "POST" {
            let body = try jsonBody(r, habitEditable)
            let fields = try HabitFields(body)
            let habit = try await commit("habit.create", Obj("fields", fields), o)
            if let h = habit as? Obj {
                w.header("Location", "/api/v1/habits/" + habitRef(h.Get("id")))
            }
            send(w, 201, "habit", Clone(habit), nil)
            return
        }
        if n == 2 && parts[1] == "zone" && m == "POST" {
            let body = try jsonBody(r, "zone")
            let zone = body.Get("zone") as? String ?? ""
            if !IsZone(zone) {
                throw TodoError(Msg: "Unknown time zone \"\(jsText(body.Get("zone")))\". Use a name like America/Chicago.")
            }
            let v = try await commit("zone.set", Obj("zone", zone), Opts())
            w.writeJSON(200, Clone(v))
            return
        }
        if n < 2 {
            throw refuse(405, "method_not_allowed", "\(m) is not supported here.")
        }
        let id = ref(parts[1])
        if n == 2 && m == "GET" {
            return try read(w) { rd in
                let h = try rd.Habit(id)
                w.header("Etag", "\"\(MarshalString(h.Get("rev")))\"")
                return Obj("habit", h)
            }
        }
        if n == 2 && m == "PATCH" {
            let body = try jsonBody(r, habitEditable + ["rev"])
            let ifRev = try revOf(r, body.Get("rev"), "habit")
            body.Delete("rev")
            let fields = try CleanHabitFields(body)
            let habit = try await commit("habit.set", Obj("habit", id, "fields", fields), Opts(Key: o.Key, IfRev: ifRev))
            send(w, 200, "habit", Clone(habit), nil)
            return
        }
        if n == 2 && m == "DELETE" {
            let ifRev = try revOf(r, queryValue(r, "rev"), "habit")
            _ = try await commit("habit.delete", Obj("habit", id), Opts(IfRev: ifRev))
            w.writeHeader(204)
            return
        }
        if n == 3 && parts[2] == "history" && m == "GET" {
            let from = r.query.Get("from"), to = r.query.Get("to")
            return try read(w) { rd in try rd.HabitHistory(id, from, to) }
        }
        if n == 3 && m == "POST" && (parts[2] == "checkins" || parts[2] == "undo" || parts[2] == "skips") {
            let body: Obj
            let kind: String
            switch parts[2] {
            case "checkins":
                body = try optionalBody(r, "slot", "at", "zone", "day", "source")
                kind = "habit.checkin"
            case "undo":
                body = try optionalBody(r, "checkins", "keys", "slot", "day", "skip", "at", "zone")
                kind = "habit.undo"
            default:
                body = try optionalBody(r, "day", "at", "zone", "reason")
                kind = "habit.skip"
            }
            let v = try await commit(kind, Obj("habit", id, "input", body), o)
            let (habit, rest0) = split(v, "habit")
            var rest: Obj? = rest0
            var status = 200
            // A new check-in or skip is made (201); one already there is the same one (200).
            for made in ["checkin", "skip"] where parts[2] != "undo" && rest.Has(made) {
                if rest.Get(made) != nil {
                    status = 201
                }
            }
            if parts[2] == "undo" {
                rest = nil
            }
            send(w, status, "habit", habit, rest)
            return
        }
        throw refuse(404, "not_found", "No such route: \(m) \(r.path)")
    }

    // ---------- aspirations ----------

    func aspirationsRoute(_ w: Writer, _ r: Req, _ parts: [String]) async throws {
        let m = r.method
        let n = parts.count
        let o = try opts(r)
        if n >= 2 && (parts[1] == "tuning" || parts[1] == "feedback" || parts[1] == "preview") {
            return try await loopRoute(w, r, parts, o)
        }
        if n == 1 && m == "GET" {
            let faded = r.query["faded"] ?? []
            if !faded.isEmpty && faded[0] != "true" && faded[0] != "false" {
                throw refuse(400, "invalid", "faded must be true or false.")
            }
            let stage = queryValue(r, "stage")
            return try read(w) { rd in try rd.ListAspirations(stage, !faded.isEmpty && faded[0] == "true") }
        }
        if n == 1 && m == "POST" {
            let body = try readBody(r, true)
            try only(body, "text", "id", "at", "zone")
            let text = body.Get("text"), id = body.Get("id")
            if id == nil && TrimSpace(text as? String ?? "") == "" {
                throw refuse(400, "invalid", #"Send what you would like to do as "text"."#)
            }
            if text != nil && !(text is String) {
                throw refuse(400, "invalid", #""text" must be a string."#)
            }
            let p = try ExpressPayload(text, id, body.Get("at"), body.Get("zone"))
            let v = try await commit("asp.express", p, o)
            let (asp, rest) = split(v, "aspiration")
            var status = 200
            if rest.Get("created") as? Bool == true {
                status = 201
                if let a = asp as? Obj {
                    w.header("Location", "/api/v1/aspirations/" + habitRef(a.Get("id")))
                }
            }
            send(w, status, "aspiration", asp, rest)
            return
        }
        if n < 2 {
            throw refuse(405, "method_not_allowed", "\(m) is not supported here.")
        }
        let id = ref(parts[1])
        if n == 2 && m == "GET" {
            return try read(w) { rd in
                let a = try rd.Aspiration(id)
                w.header("Etag", "\"\(MarshalString(a.Get("rev")))\"")
                return Obj("aspiration", a)
            }
        }
        if n == 2 && m == "PATCH" {
            let body = try jsonBody(r, aspirationEditable + ["rev"])
            let ifRev = try revOf(r, body.Get("rev"), "aspiration")
            body.Delete("rev")
            let num = id as? Double ?? 0
            let p = try AspirationEdit(num, body)
            p.Set("aspiration", id)
            let v = try await commit("asp.set", p, Opts(Key: o.Key, IfRev: ifRev))
            send(w, 200, "aspiration", Clone(v), nil)
            return
        }
        if n == 2 && m == "DELETE" {
            let ifRev = try revOf(r, queryValue(r, "rev"), "aspiration")
            _ = try await commit("asp.delete", Obj("aspiration", id), Opts(By: o.By, Via: o.Via, IfRev: ifRev))
            w.writeHeader(204)
            return
        }
        if n == 3 && m == "POST" {
            return try await aspirationChange(w, r, parts[2], id, o)
        }
        throw refuse(404, "not_found", "No such route: \(m) \(r.path)")
    }

    /// aspirationChange is a change of stage, an attempt, or an undo.
    func aspirationChange(_ w: Writer, _ r: Req, _ what: String, _ id: Any?, _ o: Opts) async throws {
        var o = o
        let body: Obj
        switch what {
        case "promote":
            body = try optionalBody(r, "plan", "rev")
        case "revise":
            body = try optionalBody(r, "plan", "why", "rev")
        case "graduate":
            body = try optionalBody(r, "habit", "force", "rev")
        case "drop":
            body = try optionalBody(r, "why", "rev")
        case "attempts":
            body = try jsonBody(r, attemptFields)
        case "undo":
            body = try optionalBody(r, "attempts", "keys", "date", "at", "zone")
        default:
            throw refuse(404, "not_found", "No such route: POST \(r.path)")
        }
        let p = Obj("aspiration", id)
        var kind = "asp." + what
        var status = 200
        switch what {
        case "promote", "revise", "graduate", "drop":
            o.IfRev = try optionalRev(r, body.Get("rev"))
        default:
            break
        }
        switch what {
        case "promote":
            if let plan = body.Get("plan") {
                p.Set("plan", plan)
            }
        case "revise":
            if let plan = body.Get("plan") {
                p.Set("plan", plan)
            }
            let why = body.Get("why")
            if truthy(why) {
                p.Set("why", why)
            }
        case "graduate":
            let force = body.Get("force"), given = body.Has("force")
            if given && !(force is Bool) {
                throw refuse(400, "invalid", #""force" must be true or false."#)
            }
            let habit = try GraduationInput(body.Get("habit"))
            p.Set("habit", habit)
            if force as? Bool == true {
                p.Set("force", true)
            }
            status = 201
        case "drop":
            let why = body.Get("why")
            if truthy(why) {
                p.Set("why", why)
            }
        case "attempts":
            kind = "asp.attempt"
            let input = try AttemptInput(body)
            p.Set("input", input)
            // Sent again with the same key, it is the attempt already logged.
            status = 201
            if o.Key != "" {
                let key = o.Key
                let repeated: Bool = store.Do {
                    guard let a = try? reader().Aspiration(id) else {
                        return false
                    }
                    var repeated = false
                    for at in a.Arr("attempts") {
                        if let x = at as? Obj, x.Str("key") == key {
                            repeated = true
                        }
                    }
                    return repeated
                }
                if repeated {
                    status = 200
                }
            }
        case "undo":
            p.Set("input", body)
        default:
            break
        }
        let v = try await commit(kind, p, o)
        var (asp, rest): (Any?, Obj?) = split(v, "aspiration")
        if what != "graduate" && what != "attempts" && what != "undo" {
            // promote, revise and drop return the aspiration itself.
            (asp, rest) = (Clone(v), nil)
        }
        send(w, status, "aspiration", asp, rest)
    }

    // ---------- the settings and the questions ----------

    func loopRoute(_ w: Writer, _ r: Req, _ parts: [String], _ o: Opts) async throws {
        let m = r.method
        var path = parts[1]
        if parts.count == 3 {
            path += "/" + parts[2]
        }
        func tuned(_ out: Obj) {
            store.Do {
                out.Set("tuning", reader().TuningView())
                w.writeJSON(200, Clone(out))
            }
        }
        switch (path, m) {
        case ("preview", "POST"):
            let body = try readBody(r, true)
            try only(body, "text")
            let text = body.Get("text") as? String ?? ""
            return try read(w) { rd in try rd.PreviewExpress(text) }
        case ("tuning", "GET"):
            return try read(w) { rd in rd.TuningView() }
        case ("tuning/settings", "POST"):
            let body = try jsonBody(r, "key", "value", "reason")
            if !(body.Get("key") is String) {
                throw refuse(400, "invalid", #"Send the setting's "key" and its new "value"."#)
            }
            let p = try SettingPayload(body.Get("key"), body.Get("value"), body.Get("reason"), changer(o))
            let v = try await commit("setting.set", p, o)
            return tuned(Obj("change", objGet(v, "change")))
        case ("tuning/reset", "POST"):
            let body = try optionalBody(r, "key")
            let who = Opts(By: o.By, Via: o.Via)
            if let key = body.Get("key") {
                let name = jsText(key)
                let def = try SettingDefault(name)
                let p = try SettingPayload(name, def, "Reset to default", changer(o))
                let v = try await commit("setting.set", p, who)
                var changes: [Any?] = []
                if let c = objGet(v, "change") {
                    changes.append(c)
                }
                return tuned(Obj("changes", changes))
            }
            let v = try await commit("setting.reset", Obj("source", changer(o)), who)
            return tuned(Obj("changes", objGet(v, "changes")))
        case ("tuning/undo", "POST"):
            let body = try jsonBody(r, "change")
            // Go's n != float64(int64(n)): a whole number int64 holds.
            guard let n = body.Get("change") as? Double, n == n.rounded(.towardZero), abs(n) < 9.2e18 else {
                throw refuse(400, "invalid", #"Send the number of the change to take back as "change"."#)
            }
            let v = try await commit("setting.undo", Obj("change", n), Opts(By: o.By, Via: o.Via))
            return tuned(Obj("change", objGet(v, "change")))
        case ("tuning/proposals", "POST"):
            let body = try jsonBody(r, "proposal", "decision")
            guard let proposal = body.Get("proposal") as? String else {
                throw refuse(400, "invalid", #"Send the proposal's id as "proposal"."#)
            }
            let who = Opts(By: o.By, Via: o.Via)
            let v: Any?
            switch body.Get("decision") as? String {
            case "accept":
                let source = o.By != "me" ? "claude" : "feedback"
                v = try await commit("feedback.accept", Obj("proposal", proposal, "source", source), who)
            case "decline":
                v = try await commit("feedback.decline", Obj("proposal", proposal), who)
            default:
                throw refuse(400, "invalid", #""decision" must be accept or decline."#)
            }
            return tuned(Clone(v) as? Obj ?? Obj())
        case ("feedback", "GET"):
            return try read(w) { rd in rd.QuestionsDue() }
        case ("feedback", "POST"):
            let body = try jsonBody(r, "question", "choice")
            guard let question = body.Get("question") as? String, let choice = body.Get("choice") as? String else {
                throw refuse(400, "invalid", #"Send the question's id as "question" and the answer as "choice"."#)
            }
            let v: Any?
            switch choice {
            case "notnow":
                v = try await commit("feedback.notnow", Obj("question", question), o)
            case "stop":
                // A question's id starts with its kind: "promote:3:1".
                v = try await ask(String(question.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)[0]), false, o)
            default:
                v = try await commit("feedback.answer", Obj("question", question, "choice", choice), o)
            }
            w.writeJSON(200, Clone(v))
            return
        case ("feedback/asks", "POST"):
            let body = try jsonBody(r, "ask", "asking")
            guard let ask = body.Get("ask") as? String, let asking = body.Get("asking") as? Bool else {
                throw refuse(400, "invalid", #"Send the kind of question as "ask" and "asking": true or false."#)
            }
            let v = try await self.ask(ask, asking, o)
            w.writeJSON(200, Clone(v))
            return
        default:
            break
        }
        throw refuse(404, "not_found", "No such route: \(m) \(r.path)")
    }

    /// ask stops or resumes a kind of question.
    func ask(_ ask: String, _ asking: Bool, _ o: Opts) async throws -> Any? {
        try CheckAsk(ask)
        return try await commit("feedback.ask", Obj("ask", ask, "asking", asking), Opts(By: o.By, Via: o.Via))
    }
}
