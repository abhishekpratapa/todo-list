package server

import (
	"fmt"
	"net/http"
	"strings"

	"todos/internal/fold"
	"todos/internal/store"
)

// Habits, aspirations, their settings and the feedback questions: the routes
// of src/api-v1.js, answered from this device's fold. Streaks, a round's
// checklist and the questions due are worked out when read (fold.Reader), by
// the same rules as on the Mac, so every client shows the same numbers.

var (
	habitEditable      = []string{"name", "icon", "color", "dayStart", "schedule", "paused", "archived"}
	aspirationEditable = []string{"title", "note", "bar"}
	attemptFields      = []string{"outcome", "at", "zone", "date", "place", "conditions", "tags", "note"}
)

// reader reads the state as it is now, here. Call it inside Store.Do.
func (s *Server) reader() fold.Reader {
	return fold.Reader{State: s.Store.State(), Now: s.Store.Now().UnixMilli(), Here: s.Store.Zone, Device: s.Store.Device.ID}
}

// read answers with what fn reads.
func (s *Server) read(w http.ResponseWriter, fn func(fold.Reader) (any, error)) error {
	return s.Store.Do(func() error {
		v, err := fn(s.reader())
		if err != nil {
			return err
		}
		writeJSON(w, 200, fold.Clone(v))
		return nil
	})
}

// ref is what a path names: a number (~3 for one not numbered yet), or the
// text as given, for the refusal to quote.
func ref(raw string) any {
	if n := fold.RefNumber(raw); n != nil {
		return n
	}
	return raw
}

// optionalBody is the body of a request that may come with none.
func optionalBody(r *http.Request, allowed ...string) (*fold.Obj, error) {
	if !hasBody(r) {
		return fold.NewObj(), nil
	}
	body, err := readBody(r, false)
	if err != nil {
		return nil, err
	}
	return body, only(body, allowed...)
}

func jsonBody(r *http.Request, allowed ...string) (*fold.Obj, error) {
	body, err := readBody(r, false)
	if err != nil {
		return nil, err
	}
	return body, only(body, allowed...)
}

// revOf is the revision an edit of a habit or an aspiration is based on.
func revOf(r *http.Request, fallback any, what string) (*int, error) {
	n, err := expectedRev(r, fallback)
	if a, ok := err.(*apiError); ok {
		switch a.status {
		case 428:
			return nil, refuse(428, "precondition_required", `Say which revision you are changing: send If-Match with the %s's rev (or "rev" in the body). If-Match: * overwrites regardless.`, what)
		default:
			return nil, refuse(400, "invalid", `The revision must be the %s's rev, for example If-Match: "3".`, what)
		}
	}
	return n, err
}

// optionalRev is the revision a change of stage may name (promote, revise,
// graduate, drop): it may be left out, as each checks the stage it starts from.
func optionalRev(r *http.Request, fallback any) (*int, error) {
	if _, ok := r.Header["If-Match"]; !ok && fallback == nil {
		return nil, nil
	}
	return revOf(r, fallback, "aspiration")
}

// changer is who changes a setting, and as what.
func changer(o store.Opts) string {
	if o.By == "me" {
		return "owner"
	}
	return "claude"
}

// send answers with a habit or an aspiration (name), its revision as the
// ETag, and anything else the change returned.
func send(w http.ResponseWriter, status int, name string, thing any, extra *fold.Obj) {
	t, _ := thing.(*fold.Obj)
	out := fold.NewObj(name, thing)
	for _, k := range extra.Keys() {
		out.Set(k, extra.Get(k))
	}
	if t != nil {
		w.Header().Set("ETag", fmt.Sprintf(`"%s"`, string(fold.Marshal(t.Get("rev")))))
	}
	writeJSON(w, status, fold.Clone(out))
}

// split takes name out of what a change returned: the habit or the
// aspiration, and the rest.
func split(v any, name string) (any, *fold.Obj) {
	o, _ := fold.Clone(v).(*fold.Obj)
	if o == nil {
		return nil, fold.NewObj()
	}
	thing := o.Get(name)
	o.Delete(name)
	return thing, o
}

// ---------- habits ----------

func (s *Server) habitsRoute(w http.ResponseWriter, r *http.Request, parts []string) error {
	m := r.Method
	n := len(parts)
	o, err := opts(r)
	if err != nil {
		return err
	}
	switch {
	case n == 1 && m == "GET":
		archived := r.URL.Query()["archived"]
		if len(archived) > 0 && archived[0] != "true" && archived[0] != "false" {
			return refuse(400, "invalid", "archived must be true or false.")
		}
		return s.read(w, func(rd fold.Reader) (any, error) {
			return rd.ListHabits(len(archived) > 0 && archived[0] == "true"), nil
		})
	case n == 1 && m == "POST":
		body, err := jsonBody(r, habitEditable...)
		if err != nil {
			return err
		}
		fields, err := fold.HabitFields(body)
		if err != nil {
			return err
		}
		habit, err := s.commit("habit.create", fold.NewObj("fields", fields), o)
		if err != nil {
			return err
		}
		if h, ok := habit.(*fold.Obj); ok {
			w.Header().Set("Location", "/api/v1/habits/"+habitRef(h.Get("id")))
		}
		send(w, 201, "habit", fold.Clone(habit), nil)
		return nil
	case n == 2 && parts[1] == "zone" && m == "POST":
		body, err := jsonBody(r, "zone")
		if err != nil {
			return err
		}
		zone, _ := body.Get("zone").(string)
		if !fold.IsZone(zone) {
			return &fold.TodoError{Msg: fmt.Sprintf(`Unknown time zone "%s". Use a name like America/Chicago.`, jsText(body.Get("zone")))}
		}
		v, err := s.commit("zone.set", fold.NewObj("zone", zone), store.Opts{})
		if err != nil {
			return err
		}
		writeJSON(w, 200, fold.Clone(v))
		return nil
	case n < 2:
		return refuse(405, "method_not_allowed", "%s is not supported here.", m)
	}
	id := ref(parts[1])
	switch {
	case n == 2 && m == "GET":
		return s.read(w, func(rd fold.Reader) (any, error) {
			h, err := rd.Habit(id)
			if err != nil {
				return nil, err
			}
			w.Header().Set("ETag", fmt.Sprintf(`"%s"`, string(fold.Marshal(h.Get("rev")))))
			return fold.NewObj("habit", h), nil
		})
	case n == 2 && m == "PATCH":
		body, err := jsonBody(r, append(habitEditable, "rev")...)
		if err != nil {
			return err
		}
		ifRev, err := revOf(r, body.Get("rev"), "habit")
		if err != nil {
			return err
		}
		body.Delete("rev")
		fields, err := fold.CleanHabitFields(body)
		if err != nil {
			return err
		}
		habit, err := s.commit("habit.set", fold.NewObj("habit", id, "fields", fields), store.Opts{Key: o.Key, IfRev: ifRev})
		if err != nil {
			return err
		}
		send(w, 200, "habit", fold.Clone(habit), nil)
		return nil
	case n == 2 && m == "DELETE":
		ifRev, err := revOf(r, queryValue(r, "rev"), "habit")
		if err != nil {
			return err
		}
		if _, err := s.commit("habit.delete", fold.NewObj("habit", id), store.Opts{IfRev: ifRev}); err != nil {
			return err
		}
		w.WriteHeader(204)
		return nil
	case n == 3 && parts[2] == "history" && m == "GET":
		from, to := r.URL.Query().Get("from"), r.URL.Query().Get("to")
		return s.read(w, func(rd fold.Reader) (any, error) { return rd.HabitHistory(id, from, to) })
	case n == 3 && m == "POST" && (parts[2] == "checkins" || parts[2] == "undo" || parts[2] == "skips"):
		allowed := map[string][]string{
			"checkins": {"slot", "at", "zone", "day", "source"},
			"undo":     {"checkins", "keys", "slot", "day", "skip", "at", "zone"},
			"skips":    {"day", "at", "zone", "reason"},
		}[parts[2]]
		kind := map[string]string{"checkins": "habit.checkin", "undo": "habit.undo", "skips": "habit.skip"}[parts[2]]
		body, err := optionalBody(r, allowed...)
		if err != nil {
			return err
		}
		v, err := s.commit(kind, fold.NewObj("habit", id, "input", body), o)
		if err != nil {
			return err
		}
		habit, rest := split(v, "habit")
		status := 200
		// A new check-in or skip is made (201); one already there is the same one (200).
		for _, made := range []string{"checkin", "skip"} {
			if parts[2] != "undo" && rest.Has(made) {
				if rest.Get(made) != nil {
					status = 201
				}
			}
		}
		if parts[2] == "undo" {
			rest = nil
		}
		send(w, status, "habit", habit, rest)
		return nil
	}
	return refuse(404, "not_found", "No such route: %s %s", m, r.URL.Path)
}

// habitRef is how a path names a habit: 3, or ~2 for one not numbered yet.
func habitRef(id any) string {
	n, _ := id.(float64)
	return Ref(int(n))
}

func queryValue(r *http.Request, name string) any {
	if v, ok := r.URL.Query()[name]; ok && len(v) > 0 {
		return v[0]
	}
	return nil
}

func jsText(v any) string {
	if v == nil {
		return "undefined"
	}
	if s, ok := v.(string); ok {
		return s
	}
	return string(fold.Marshal(v))
}

// ---------- aspirations ----------

func (s *Server) aspirationsRoute(w http.ResponseWriter, r *http.Request, parts []string) error {
	m := r.Method
	n := len(parts)
	o, err := opts(r)
	if err != nil {
		return err
	}
	if n >= 2 && (parts[1] == "tuning" || parts[1] == "feedback" || parts[1] == "preview") {
		return s.loopRoute(w, r, parts, o)
	}
	switch {
	case n == 1 && m == "GET":
		faded := r.URL.Query()["faded"]
		if len(faded) > 0 && faded[0] != "true" && faded[0] != "false" {
			return refuse(400, "invalid", "faded must be true or false.")
		}
		stage := queryValue(r, "stage")
		return s.read(w, func(rd fold.Reader) (any, error) {
			return rd.ListAspirations(stage, len(faded) > 0 && faded[0] == "true")
		})
	case n == 1 && m == "POST":
		body, err := readBody(r, true)
		if err != nil {
			return err
		}
		if err := only(body, "text", "id", "at", "zone"); err != nil {
			return err
		}
		text, id := body.Get("text"), body.Get("id")
		if t, ok := text.(string); id == nil && (!ok || strings.TrimSpace(t) == "") {
			return refuse(400, "invalid", `Send what you would like to do as "text".`)
		}
		if _, ok := text.(string); text != nil && !ok {
			return refuse(400, "invalid", `"text" must be a string.`)
		}
		p, err := fold.ExpressPayload(text, id, body.Get("at"), body.Get("zone"))
		if err != nil {
			return err
		}
		v, err := s.commit("asp.express", p, o)
		if err != nil {
			return err
		}
		asp, rest := split(v, "aspiration")
		status := 200
		if rest.Get("created") == true {
			status = 201
			if a, ok := asp.(*fold.Obj); ok {
				w.Header().Set("Location", "/api/v1/aspirations/"+habitRef(a.Get("id")))
			}
		}
		send(w, status, "aspiration", asp, rest)
		return nil
	case n < 2:
		return refuse(405, "method_not_allowed", "%s is not supported here.", m)
	}
	id := ref(parts[1])
	switch {
	case n == 2 && m == "GET":
		return s.read(w, func(rd fold.Reader) (any, error) {
			a, err := rd.Aspiration(id)
			if err != nil {
				return nil, err
			}
			w.Header().Set("ETag", fmt.Sprintf(`"%s"`, string(fold.Marshal(a.Get("rev")))))
			return fold.NewObj("aspiration", a), nil
		})
	case n == 2 && m == "PATCH":
		body, err := jsonBody(r, append(aspirationEditable, "rev")...)
		if err != nil {
			return err
		}
		ifRev, err := revOf(r, body.Get("rev"), "aspiration")
		if err != nil {
			return err
		}
		body.Delete("rev")
		num, _ := id.(float64)
		p, err := fold.AspirationEdit(num, body)
		if err != nil {
			return err
		}
		p.Set("aspiration", id)
		v, err := s.commit("asp.set", p, store.Opts{Key: o.Key, IfRev: ifRev})
		if err != nil {
			return err
		}
		send(w, 200, "aspiration", fold.Clone(v), nil)
		return nil
	case n == 2 && m == "DELETE":
		ifRev, err := revOf(r, queryValue(r, "rev"), "aspiration")
		if err != nil {
			return err
		}
		if _, err := s.commit("asp.delete", fold.NewObj("aspiration", id), store.Opts{By: o.By, Via: o.Via, IfRev: ifRev}); err != nil {
			return err
		}
		w.WriteHeader(204)
		return nil
	case n == 3 && m == "POST":
		return s.aspirationChange(w, r, parts[2], id, o)
	}
	return refuse(404, "not_found", "No such route: %s %s", m, r.URL.Path)
}

// aspirationChange is a change of stage, an attempt, or an undo.
func (s *Server) aspirationChange(w http.ResponseWriter, r *http.Request, what string, id any, o store.Opts) error {
	var body *fold.Obj
	var err error
	switch what {
	case "promote":
		body, err = optionalBody(r, "plan", "rev")
	case "revise":
		body, err = optionalBody(r, "plan", "why", "rev")
	case "graduate":
		body, err = optionalBody(r, "habit", "force", "rev")
	case "drop":
		body, err = optionalBody(r, "why", "rev")
	case "attempts":
		body, err = jsonBody(r, attemptFields...)
	case "undo":
		body, err = optionalBody(r, "attempts", "keys", "date", "at", "zone")
	default:
		return refuse(404, "not_found", "No such route: POST %s", r.URL.Path)
	}
	if err != nil {
		return err
	}
	p := fold.NewObj("aspiration", id)
	kind := "asp." + what
	status := 200
	switch what {
	case "promote", "revise", "graduate", "drop":
		if o.IfRev, err = optionalRev(r, body.Get("rev")); err != nil {
			return err
		}
	}
	switch what {
	case "promote":
		if plan := body.Get("plan"); plan != nil {
			p.Set("plan", plan)
		}
	case "revise":
		if plan := body.Get("plan"); plan != nil {
			p.Set("plan", plan)
		}
		if why := body.Get("why"); truthy(why) {
			p.Set("why", why)
		}
	case "graduate":
		force, given := body.Get("force"), body.Has("force")
		if _, ok := force.(bool); given && !ok {
			return refuse(400, "invalid", `"force" must be true or false.`)
		}
		habit, err := fold.GraduationInput(body.Get("habit"))
		if err != nil {
			return err
		}
		p.Set("habit", habit)
		if force == true {
			p.Set("force", true)
		}
		status = 201
	case "drop":
		if why := body.Get("why"); truthy(why) {
			p.Set("why", why)
		}
	case "attempts":
		kind = "asp.attempt"
		input, err := fold.AttemptInput(body)
		if err != nil {
			return err
		}
		p.Set("input", input)
		// Sent again with the same key, it is the attempt already logged.
		status = 201
		if o.Key != "" {
			repeat := false
			_ = s.Store.Do(func() error {
				a, err := s.reader().Aspiration(id)
				if err != nil {
					return nil
				}
				for _, at := range a.Arr("attempts") {
					if x, ok := at.(*fold.Obj); ok && x.Str("key") == o.Key {
						repeat = true
					}
				}
				return nil
			})
			if repeat {
				status = 200
			}
		}
	case "undo":
		p.Set("input", body)
	}
	v, err := s.commit(kind, p, o)
	if err != nil {
		return err
	}
	asp, rest := split(v, "aspiration")
	if what != "graduate" && what != "attempts" && what != "undo" {
		// promote, revise and drop return the aspiration itself.
		asp, rest = fold.Clone(v), nil
	}
	send(w, status, "aspiration", asp, rest)
	return nil
}

func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && x == x
	}
	return true
}

// ---------- the settings and the questions ----------

func (s *Server) loopRoute(w http.ResponseWriter, r *http.Request, parts []string, o store.Opts) error {
	m := r.Method
	path := parts[1]
	if len(parts) == 3 {
		path += "/" + parts[2]
	}
	tuned := func(out *fold.Obj) error {
		return s.Store.Do(func() error {
			out.Set("tuning", s.reader().TuningView())
			writeJSON(w, 200, fold.Clone(out))
			return nil
		})
	}
	switch {
	case path == "preview" && m == "POST":
		body, err := readBody(r, true)
		if err != nil {
			return err
		}
		if err := only(body, "text"); err != nil {
			return err
		}
		text, _ := body.Get("text").(string)
		return s.read(w, func(rd fold.Reader) (any, error) { return rd.PreviewExpress(text) })
	case path == "tuning" && m == "GET":
		return s.read(w, func(rd fold.Reader) (any, error) { return rd.TuningView(), nil })
	case path == "tuning/settings" && m == "POST":
		body, err := jsonBody(r, "key", "value", "reason")
		if err != nil {
			return err
		}
		if _, ok := body.Get("key").(string); !ok {
			return refuse(400, "invalid", `Send the setting's "key" and its new "value".`)
		}
		p, err := fold.SettingPayload(body.Get("key"), body.Get("value"), body.Get("reason"), changer(o))
		if err != nil {
			return err
		}
		v, err := s.commit("setting.set", p, o)
		if err != nil {
			return err
		}
		return tuned(fold.NewObj("change", objGet(v, "change")))
	case path == "tuning/reset" && m == "POST":
		body, err := optionalBody(r, "key")
		if err != nil {
			return err
		}
		who := store.Opts{By: o.By, Via: o.Via}
		if key := body.Get("key"); key != nil {
			name := jsText(key)
			def, err := fold.SettingDefault(name)
			if err != nil {
				return err
			}
			p, err := fold.SettingPayload(name, def, "Reset to default", changer(o))
			if err != nil {
				return err
			}
			v, err := s.commit("setting.set", p, who)
			if err != nil {
				return err
			}
			changes := []any{}
			if c := objGet(v, "change"); c != nil {
				changes = append(changes, c)
			}
			return tuned(fold.NewObj("changes", changes))
		}
		v, err := s.commit("setting.reset", fold.NewObj("source", changer(o)), who)
		if err != nil {
			return err
		}
		return tuned(fold.NewObj("changes", objGet(v, "changes")))
	case path == "tuning/undo" && m == "POST":
		body, err := jsonBody(r, "change")
		if err != nil {
			return err
		}
		n, ok := body.Get("change").(float64)
		if !ok || n != float64(int64(n)) {
			return refuse(400, "invalid", `Send the number of the change to take back as "change".`)
		}
		v, err := s.commit("setting.undo", fold.NewObj("change", n), store.Opts{By: o.By, Via: o.Via})
		if err != nil {
			return err
		}
		return tuned(fold.NewObj("change", objGet(v, "change")))
	case path == "tuning/proposals" && m == "POST":
		body, err := jsonBody(r, "proposal", "decision")
		if err != nil {
			return err
		}
		proposal, ok := body.Get("proposal").(string)
		if !ok {
			return refuse(400, "invalid", `Send the proposal's id as "proposal".`)
		}
		who := store.Opts{By: o.By, Via: o.Via}
		var v any
		switch body.Get("decision") {
		case "accept":
			source := "feedback"
			if o.By != "me" {
				source = "claude"
			}
			v, err = s.commit("feedback.accept", fold.NewObj("proposal", proposal, "source", source), who)
		case "decline":
			v, err = s.commit("feedback.decline", fold.NewObj("proposal", proposal), who)
		default:
			return refuse(400, "invalid", `"decision" must be accept or decline.`)
		}
		if err != nil {
			return err
		}
		out, _ := fold.Clone(v).(*fold.Obj)
		if out == nil {
			out = fold.NewObj()
		}
		return tuned(out)
	case path == "feedback" && m == "GET":
		return s.read(w, func(rd fold.Reader) (any, error) { return rd.QuestionsDue(), nil })
	case path == "feedback" && m == "POST":
		body, err := jsonBody(r, "question", "choice")
		if err != nil {
			return err
		}
		question, ok1 := body.Get("question").(string)
		choice, ok2 := body.Get("choice").(string)
		if !ok1 || !ok2 {
			return refuse(400, "invalid", `Send the question's id as "question" and the answer as "choice".`)
		}
		var v any
		switch choice {
		case "notnow":
			v, err = s.commit("feedback.notnow", fold.NewObj("question", question), o)
		case "stop":
			// A question's id starts with its kind: "promote:3:1".
			v, err = s.ask(strings.SplitN(question, ":", 2)[0], false, o)
		default:
			v, err = s.commit("feedback.answer", fold.NewObj("question", question, "choice", choice), o)
		}
		if err != nil {
			return err
		}
		writeJSON(w, 200, fold.Clone(v))
		return nil
	case path == "feedback/asks" && m == "POST":
		body, err := jsonBody(r, "ask", "asking")
		if err != nil {
			return err
		}
		ask, ok1 := body.Get("ask").(string)
		asking, ok2 := body.Get("asking").(bool)
		if !ok1 || !ok2 {
			return refuse(400, "invalid", `Send the kind of question as "ask" and "asking": true or false.`)
		}
		v, err := s.ask(ask, asking, o)
		if err != nil {
			return err
		}
		writeJSON(w, 200, fold.Clone(v))
		return nil
	}
	return refuse(404, "not_found", "No such route: %s %s", m, r.URL.Path)
}

// ask stops or resumes a kind of question.
func (s *Server) ask(ask string, asking bool, o store.Opts) (any, error) {
	if err := fold.CheckAsk(ask); err != nil {
		return nil, err
	}
	return s.commit("feedback.ask", fold.NewObj("ask", ask, "asking", asking), store.Opts{By: o.By, Via: o.Via})
}

func objGet(v any, key string) any {
	if o, ok := v.(*fold.Obj); ok {
		return fold.Clone(o.Get(key))
	}
	return nil
}
