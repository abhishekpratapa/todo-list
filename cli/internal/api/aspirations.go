package api

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
)

// AspirationsRevision is the API revision that added aspirations: wishes,
// pre-habits and the habits they became, with the settings and questions that
// tune them. Nothing else this client does needs it.
const AspirationsRevision = 9

// AspirationSchedule is how often a plan asks: every day ("daily"), on some
// days of the week ("days"), or a number of days a week ("weekly").
type AspirationSchedule struct {
	Kind   string   `json:"kind"`
	Days   []string `json:"days,omitempty"`
	Target int      `json:"target,omitempty"`
}

// AspirationBar is what graduating takes.
type AspirationBar struct {
	MinRate       float64 `json:"minRate"`
	MinAttempts   int     `json:"minAttempts"`
	Anchor        string  `json:"anchor"` // none, place, time, either, both or cue
	AnchorShare   float64 `json:"anchorShare"`
	WindowMinutes int     `json:"windowMinutes"`
	MaxWindows    int     `json:"maxWindows"`
}

// AspirationPlan is the plan of a round.
type AspirationPlan struct {
	Schedule   AspirationSchedule `json:"schedule"`
	Length     int                `json:"length"` // days
	Time       string             `json:"time"`   // "07:30", or empty
	Place      string             `json:"place"`
	Cue        string             `json:"cue"`
	Minimum    string             `json:"minimum"` // the smallest version that still counts
	Conditions []string           `json:"conditions"`
	Bar        AspirationBar      `json:"bar"`
}

// Said is how often a wish has been said: on how many different days within
// the window, of the days it takes to become a pre-habit.
type Said struct {
	Days    int      `json:"days"`
	Needed  int      `json:"needed"`
	Window  int      `json:"window"`
	Times   int      `json:"times"`
	Dates   []string `json:"dates"`
	LastDay string   `json:"lastDay"`
	Last    string   `json:"last"`
}

// Requirement is one line of the graduation checklist, worded by the app.
type Requirement struct {
	ID   string `json:"id"`
	Met  bool   `json:"met"`
	Text string `json:"text"`
}

// Check is the graduation checklist: Met when the round is complete and every
// requirement is met; MetNow when the numbers meet it so far.
type Check struct {
	Met          bool          `json:"met"`
	MetNow       bool          `json:"metNow"`
	Requirements []Requirement `json:"requirements"`
}

// Tally is done of days counted, with the rate.
type Tally struct {
	Done int     `json:"done"`
	Of   int     `json:"of"`
	Rate float64 `json:"rate"`
}

// ConditionalRate is how it went with something and without it: a condition,
// a tag, a place or a weekday, already put in a sentence by the app.
type ConditionalRate struct {
	Kind    string  `json:"kind"`
	Name    string  `json:"name"`
	With    Tally   `json:"with"`
	Without Tally   `json:"without"`
	Diff    float64 `json:"diff"`
	Text    string  `json:"text"`
}

// PlaceShare is how many successes were at a place.
type PlaceShare struct {
	Name  string  `json:"name"`
	Count int     `json:"count"`
	Share float64 `json:"share"`
}

// Places is where the successes were.
type Places struct {
	Total  int          `json:"total"`
	Placed int          `json:"placed"`
	Places []PlaceShare `json:"places"`
	Top    *PlaceShare  `json:"top"`
}

// TimeWindow is a stretch of the day most successes fell in.
type TimeWindow struct {
	Centre string  `json:"centre"`
	From   string  `json:"from"`
	Until  string  `json:"until"`
	First  string  `json:"first"`
	Last   string  `json:"last"`
	Count  int     `json:"count"`
	Share  float64 `json:"share"`
}

// Times is when the successes were.
type Times struct {
	Total   int          `json:"total"`
	Untimed int          `json:"untimed"`
	Windows []TimeWindow `json:"windows"`
	Spread  *float64     `json:"spread"` // minutes; null with too few to say
}

// Suggestion is what the app suggests for the next round. Plan is a whole plan,
// kept as it came so it can be sent back as it is.
type Suggestion struct {
	Kind string          `json:"kind"`
	Text string          `json:"text"`
	Plan json.RawMessage `json:"plan"`
}

// SuggestedHabit is the habit graduating would make, before anything is changed.
type SuggestedHabit struct {
	Name     string `json:"name"`
	Schedule struct {
		Kind   string      `json:"kind"`
		Target int         `json:"target"`
		Slots  []HabitSlot `json:"slots"`
	} `json:"schedule"`
	Note string `json:"note"`
}

// RoundDay is one day of a round: done, missed, unlogged, open, to come or not asked.
type RoundDay struct {
	Day     string `json:"day"`
	State   string `json:"state"`
	Attempt int    `json:"attempt"`
}

// Round is one round of a pre-habit, worked out by the app. The list gives the
// summary; one aspiration in full has every round with the rest filled in.
type Round struct {
	N            int            `json:"n"`
	Start        string         `json:"start"`
	End          string         `json:"end"`
	Plan         AspirationPlan `json:"plan"`
	Day          int            `json:"day"`
	Left         int            `json:"left"`
	Complete     bool           `json:"complete"`
	Outcome      string         `json:"outcome"` // graduated, revised, dropped or ended, once closed
	ClosedOn     string         `json:"closedOn"`
	Why          string         `json:"why"`
	Asked        int            `json:"asked"`
	Done         int            `json:"done"`
	Missed       int            `json:"missed"` // the unlogged days counted as missed among them
	MissedLogged int            `json:"missedLogged"`
	Unlogged     int            `json:"unlogged"`
	Total        int            `json:"total"`
	Rate         *float64       `json:"rate"`
	Met          bool           `json:"met"`
	CanMeet      bool           `json:"canMeet"`
	Calendar     string         `json:"calendar"`
	Line         string         `json:"line"`
	Check        *Check         `json:"check"`

	Suggestion     *Suggestion       `json:"suggestion"`
	SuggestedHabit *SuggestedHabit   `json:"suggestedHabit"`
	Days           []RoundDay        `json:"days"`
	Conditions     []ConditionalRate `json:"conditions"`
	Places         *Places           `json:"places"`
	Times          *Times            `json:"times"`
}

// AspirationDay is today or yesterday of a pre-habit: whether the plan asks for
// it, and what was logged ("done", "missed", or empty for nothing yet).
type AspirationDay struct {
	Day     string `json:"day"`
	Asked   bool   `json:"asked"`
	Outcome string `json:"outcome"`
	Attempt int    `json:"attempt"`
}

// Attempt is one logged attempt.
type Attempt struct {
	ID         int             `json:"id"`
	Round      int             `json:"round"`
	Outcome    string          `json:"outcome"`
	Day        string          `json:"day"`
	At         string          `json:"at"`
	Zone       string          `json:"zone"`
	Place      string          `json:"place"`
	Conditions map[string]bool `json:"conditions"`
	Tags       []string        `json:"tags"`
	Note       string          `json:"note"`
	By         string          `json:"by"`
	Via        string          `json:"via"`
	Undone     bool            `json:"undone"`
}

// Aspiration is a wish, a pre-habit, the habit it became, or one dropped. Like
// Task, it marshals back to exactly what arrived, so `--json` output is the
// server's own. Rounds and Attempts come only with one aspiration in full.
type Aspiration struct {
	ID        int             `json:"id"`
	Title     string          `json:"title"`
	Phrasings []string        `json:"phrasings"`
	Stage     string          `json:"stage"` // wish, prehabit, habit or dropped
	Note      string          `json:"note"`
	Plan      *AspirationPlan `json:"plan"`
	PlanLine  string          `json:"planLine"`
	Bar       *AspirationBar  `json:"bar"`
	HabitID   int             `json:"habitId"`
	Queued    string          `json:"queued"` // the day it began waiting its turn
	Faded     bool            `json:"faded"`
	Rev       int             `json:"rev"`
	Said      Said            `json:"said"`
	Round     *Round          `json:"round"`
	Today     *AspirationDay  `json:"today"`
	Yesterday *AspirationDay  `json:"yesterday"`
	Remind    string          `json:"remind"`
	LastPlace string          `json:"lastPlace"`
	Rounds    []Round         `json:"rounds"`
	Attempts  []Attempt       `json:"attempts"`

	Raw json.RawMessage `json:"-"`
}

func (a *Aspiration) UnmarshalJSON(b []byte) error {
	type plain Aspiration
	if err := json.Unmarshal(b, (*plain)(a)); err != nil {
		return err
	}
	a.Raw = append(json.RawMessage(nil), b...)
	return nil
}

func (a Aspiration) MarshalJSON() ([]byte, error) {
	if a.Raw != nil {
		return a.Raw, nil
	}
	type plain Aspiration
	return json.Marshal(plain(a))
}

// AspirationList is what GET /aspirations answers. Wishes and Faded count the
// wishes, whether or not they were asked for.
type AspirationList struct {
	Aspirations []Aspiration `json:"aspirations"`
	Wishes      int          `json:"wishes"`
	Faded       int          `json:"faded"`
	Zone        string       `json:"zone"`
	Version     int          `json:"version"`
}

// Expressed is what saying a wish answers: what it was counted towards, on how
// many different days it has now been said, and the result in one sentence.
type Expressed struct {
	Aspiration Aspiration `json:"aspiration"`
	Matched    bool       `json:"matched"`
	Created    bool       `json:"created"`
	Revived    bool       `json:"revived"`
	Promoted   bool       `json:"promoted"`
	Queued     bool       `json:"queued"`
	Days       int        `json:"days"`
	Message    string     `json:"message"`

	Raw json.RawMessage `json:"-"`
}

// Preview is what saying a wish would do, without saying it.
type Preview struct {
	Match *struct {
		ID    int    `json:"id"`
		Title string `json:"title"`
	} `json:"match"`
	Days     int    `json:"days"`
	Promotes bool   `json:"promotes"`
	Line     string `json:"line"`
}

// AspirationResult is what a change to an aspiration answers: the aspiration as
// it is now, and whatever else the change made. Raw is the answer as it came.
type AspirationResult struct {
	Aspiration Aspiration      `json:"aspiration"`
	Attempt    json.RawMessage `json:"attempt,omitempty"`
	Undone     []int           `json:"undone,omitempty"`
	Habit      *struct {
		ID   int    `json:"id"`
		Name string `json:"name"`
	} `json:"habit,omitempty"`
	Started []int `json:"started,omitempty"` // graduating made room: wishes waiting their turn that started

	Raw json.RawMessage `json:"-"`
}

// AttemptInput is an attempt to log. Day is "", "yesterday" or a date; At is
// when it happened (RFC 3339), empty for now.
type AttemptInput struct {
	Outcome    string
	Day        string
	At         string
	Place      string
	Conditions map[string]bool
	Tags       []string
	Note       string
}

func aspirationPath(id int, rest ...string) string {
	p := v1 + "/aspirations/" + strconv.Itoa(id)
	for _, r := range rest {
		p += r
	}
	return p
}

// Aspirations lists aspirations: by default pre-habits and the habits they
// became; stage may name others ("wish", "dropped", "all", or several with commas).
func (c *Client) Aspirations(ctx context.Context, stage string, faded bool) (*AspirationList, json.RawMessage, error) {
	r := request{method: "GET", path: v1 + "/aspirations", query: url.Values{}}
	if stage != "" {
		r.query.Set("stage", stage)
	}
	if faded {
		r.query.Set("faded", "true")
	}
	var raw json.RawMessage
	if err := c.do(ctx, r, &raw); err != nil {
		return nil, nil, err
	}
	var out AspirationList
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, nil, err
	}
	return &out, raw, nil
}

// Aspiration reads one aspiration in full: every round, worked out, and its attempts.
func (c *Client) Aspiration(ctx context.Context, id int) (*Aspiration, error) {
	var out struct {
		Aspiration Aspiration `json:"aspiration"`
	}
	if err := c.do(ctx, request{method: "GET", path: aspirationPath(id)}, &out); err != nil {
		return nil, err
	}
	return &out.Aspiration, nil
}

// Express says a wish: counted towards the aspiration with id (when not 0),
// else the one it matches, else a new wish.
func (c *Client) Express(ctx context.Context, text string, id int) (*Expressed, error) {
	body := map[string]any{}
	if text != "" {
		body["text"] = text
	}
	if id != 0 {
		body["id"] = id
	}
	var raw json.RawMessage
	if err := c.do(ctx, request{method: "POST", path: v1 + "/aspirations", body: body, key: newKey()}, &raw); err != nil {
		return nil, err
	}
	out := Expressed{Raw: raw}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// PreviewWish says what saying text would do. It changes nothing.
func (c *Client) PreviewWish(ctx context.Context, text string) (*Preview, json.RawMessage, error) {
	var raw json.RawMessage
	if err := c.do(ctx, request{method: "POST", path: v1 + "/aspirations/preview", body: map[string]any{"text": text}}, &raw); err != nil {
		return nil, nil, err
	}
	var out Preview
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, nil, err
	}
	return &out, raw, nil
}

func (c *Client) changeAspiration(ctx context.Context, r request) (*AspirationResult, error) {
	if r.key == "" {
		r.key = newKey()
	}
	var raw json.RawMessage
	if err := c.do(ctx, r, &raw); err != nil {
		return nil, err
	}
	out := AspirationResult{Raw: raw}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// LogAttempt logs a pre-habit's attempt, done or missed.
func (c *Client) LogAttempt(ctx context.Context, id int, in AttemptInput) (*AspirationResult, error) {
	body := map[string]any{"outcome": in.Outcome}
	if in.Day != "" {
		body["date"] = in.Day
	}
	if in.At != "" {
		body["at"] = in.At
	}
	if in.Place != "" {
		body["place"] = in.Place
	}
	if len(in.Conditions) > 0 {
		body["conditions"] = in.Conditions
	}
	if len(in.Tags) > 0 {
		body["tags"] = in.Tags
	}
	if in.Note != "" {
		body["note"] = in.Note
	}
	return c.changeAspiration(ctx, request{method: "POST", path: aspirationPath(id, "/attempts"), body: body})
}

// UndoAttempt takes back what was logged for a day: "" (today), "yesterday" or a date.
func (c *Client) UndoAttempt(ctx context.Context, id int, day string) (*AspirationResult, error) {
	if day == "" {
		day = "today"
	}
	return c.changeAspiration(ctx, request{method: "POST", path: aspirationPath(id, "/undo"), body: map[string]any{"date": day}})
}

// Promote makes a wish a pre-habit now, whatever its count, with plan (the
// fields to change from the default; nil for none).
func (c *Client) Promote(ctx context.Context, id int, plan any) (*AspirationResult, error) {
	body := map[string]any{}
	if plan != nil {
		body["plan"] = plan
	}
	return c.changeAspiration(ctx, request{method: "POST", path: aspirationPath(id, "/promote"), body: body})
}

// Revise closes the round under way and starts the next, today, with plan over the old one.
func (c *Client) Revise(ctx context.Context, id int, plan any, why string) (*AspirationResult, error) {
	body := map[string]any{}
	if plan != nil {
		body["plan"] = plan
	}
	if why != "" {
		body["why"] = why
	}
	return c.changeAspiration(ctx, request{method: "POST", path: aspirationPath(id, "/revise"), body: body})
}

// Graduate makes the pre-habit a habit: the suggested one, with habit's fields
// over it. Refused with "bar_not_met" while the bar isn't met, unless force.
func (c *Client) Graduate(ctx context.Context, id int, habit map[string]any, force bool) (*AspirationResult, error) {
	body := map[string]any{}
	if len(habit) > 0 {
		body["habit"] = habit
	}
	if force {
		body["force"] = true
	}
	return c.changeAspiration(ctx, request{method: "POST", path: aspirationPath(id, "/graduate"), body: body})
}

// Drop puts an aspiration away, at any stage, keeping its history.
func (c *Client) Drop(ctx context.Context, id int, why string) (*AspirationResult, error) {
	body := map[string]any{}
	if why != "" {
		body["why"] = why
	}
	return c.changeAspiration(ctx, request{method: "POST", path: aspirationPath(id, "/drop"), body: body})
}

// DeleteAspiration deletes an aspiration and its history, if it is still at rev.
func (c *Client) DeleteAspiration(ctx context.Context, id, rev int) error {
	return c.do(ctx, request{method: "DELETE", path: aspirationPath(id), rev: rev}, nil)
}

// ---------- tuning and questions ----------

// SettingChange is one change to a setting, with why.
type SettingChange struct {
	ID     int    `json:"id"`
	Key    string `json:"key"`
	From   any    `json:"from"`
	To     any    `json:"to"`
	Reason string `json:"reason"`
	Source string `json:"source"` // owner, feedback or claude
	By     string `json:"by"`
	At     string `json:"at"`
	Auto   bool   `json:"auto"`
	Undoes int    `json:"undoes"`
}

// Proposal is a change the feedback loop proposes, with its evidence in a sentence.
type Proposal struct {
	ID       string `json:"id"`
	Key      string `json:"key"`
	From     any    `json:"from"`
	To       any    `json:"to"`
	Change   string `json:"change"`
	Evidence string `json:"evidence"`
	Apply    string `json:"apply"`
	Keep     string `json:"keep"`
}

// Setting is one tunable parameter, as the app shows it.
type Setting struct {
	Key          string          `json:"key"`
	Label        string          `json:"label"`
	Kind         string          `json:"kind"` // int, number, choice or bool
	Value        any             `json:"value"`
	Default      any             `json:"default"`
	IsDefault    bool            `json:"isDefault"`
	Shown        string          `json:"shown"`
	ShownDefault string          `json:"shownDefault"`
	Min          any             `json:"min"`
	Max          any             `json:"max"`
	Step         any             `json:"step"`
	Unit         string          `json:"unit"`
	Choices      []string        `json:"choices"`
	What         string          `json:"what"`
	Tune         string          `json:"tune"`    // feedback, learned or hand
	Applies      string          `json:"applies"` // round, promotion or now
	History      []SettingChange `json:"history"`
	Proposal     *Proposal       `json:"proposal"`
}

// Choice is one answer to a question.
type Choice struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// Question is one of the feedback loop's one-line questions.
type Question struct {
	ID         string   `json:"id"`
	Ask        string   `json:"ask"`
	Text       string   `json:"text"`
	Param      string   `json:"param"`
	Aspiration int      `json:"aspiration"`
	Title      string   `json:"title"`
	Choices    []Choice `json:"choices"`
}

// AskKind is a kind of question, which can be stopped and resumed.
type AskKind struct {
	Ask     string `json:"ask"`
	What    string `json:"what"`
	Param   string `json:"param"`
	Stopped bool   `json:"stopped"`
}

// Questions is the questions to show now, and how asking stands.
type Questions struct {
	Due        []Question `json:"due"`
	Waiting    int        `json:"waiting"`
	ShownToday int        `json:"shownToday"`
	PerDay     int        `json:"perDay"`
	Paused     bool       `json:"paused"`
	Stopped    []string   `json:"stopped"`
	Kinds      []AskKind  `json:"kinds"`
}

// Tuning is the settings, what is proposed, and the history of changes.
type Tuning struct {
	Settings  []Setting       `json:"settings"`
	Proposals []Proposal      `json:"proposals"`
	Questions Questions       `json:"questions"`
	Notices   []SettingChange `json:"notices"`
	History   []SettingChange `json:"history"`
	Today     string          `json:"today"`
}

// Setting finds a setting by its key.
func (t *Tuning) Setting(key string) *Setting {
	for i := range t.Settings {
		if t.Settings[i].Key == key {
			return &t.Settings[i]
		}
	}
	return nil
}

func (c *Client) tuningCall(ctx context.Context, r request) (*Tuning, json.RawMessage, error) {
	var raw json.RawMessage
	if err := c.do(ctx, r, &raw); err != nil {
		return nil, nil, err
	}
	var out Tuning
	if r.method == "GET" {
		err := json.Unmarshal(raw, &out)
		return &out, raw, err
	}
	var wrapped struct {
		Tuning Tuning `json:"tuning"`
	}
	err := json.Unmarshal(raw, &wrapped)
	return &wrapped.Tuning, raw, err
}

// Tuning reads the settings, the proposals, the questions and the history.
func (c *Client) Tuning(ctx context.Context) (*Tuning, json.RawMessage, error) {
	return c.tuningCall(ctx, request{method: "GET", path: v1 + "/aspirations/tuning"})
}

// SetParam changes a setting, with why.
func (c *Client) SetParam(ctx context.Context, key string, value any, reason string) (*Tuning, json.RawMessage, error) {
	body := map[string]any{"key": key, "value": value}
	if reason != "" {
		body["reason"] = reason
	}
	return c.tuningCall(ctx, request{method: "POST", path: v1 + "/aspirations/tuning/settings", body: body, key: newKey()})
}

// ResetParam puts a setting back to its default; every setting, with key "".
func (c *Client) ResetParam(ctx context.Context, key string) (*Tuning, json.RawMessage, error) {
	body := map[string]any{}
	if key != "" {
		body["key"] = key
	}
	return c.tuningCall(ctx, request{method: "POST", path: v1 + "/aspirations/tuning/reset", body: body})
}

// UndoChange takes back a change to a setting, by its number in the history.
func (c *Client) UndoChange(ctx context.Context, change int) (*Tuning, json.RawMessage, error) {
	return c.tuningCall(ctx, request{method: "POST", path: v1 + "/aspirations/tuning/undo", body: map[string]any{"change": change}})
}

// DecideProposal accepts or declines a proposal ("accept" or "decline").
func (c *Client) DecideProposal(ctx context.Context, id, decision string) (*Tuning, json.RawMessage, error) {
	return c.tuningCall(ctx, request{method: "POST", path: v1 + "/aspirations/tuning/proposals", body: map[string]any{"proposal": id, "decision": decision}})
}

// Feedback reads the questions due now.
func (c *Client) Feedback(ctx context.Context) (*Questions, json.RawMessage, error) {
	var raw json.RawMessage
	if err := c.do(ctx, request{method: "GET", path: v1 + "/aspirations/feedback"}, &raw); err != nil {
		return nil, nil, err
	}
	var out Questions
	err := json.Unmarshal(raw, &out)
	return &out, raw, err
}

// Answer answers a question: one of its choices, "notnow" or "stop".
func (c *Client) Answer(ctx context.Context, question, choice string) (json.RawMessage, error) {
	var raw json.RawMessage
	err := c.do(ctx, request{method: "POST", path: v1 + "/aspirations/feedback", body: map[string]any{"question": question, "choice": choice}, key: newKey()}, &raw)
	return raw, err
}

// Asking stops or resumes a kind of question.
func (c *Client) Asking(ctx context.Context, ask string, asking bool) (json.RawMessage, error) {
	var raw json.RawMessage
	err := c.do(ctx, request{method: "POST", path: v1 + "/aspirations/feedback/asks", body: map[string]any{"ask": ask, "asking": asking}}, &raw)
	return raw, err
}
