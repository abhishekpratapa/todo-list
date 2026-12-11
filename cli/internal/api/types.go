// Package api is the client for the Todos app's /api/v1, over the local Unix
// socket or over HTTPS to another Mac. The shapes here follow docs/openapi.json.
package api

import (
	"encoding/json"
	"strconv"

	"todos/internal/query"
)

// RequiredRevision is the oldest API revision this client works with: the one
// that added the local socket and GET /info.
const RequiredRevision = 4

// ListsRevision is the API revision that added sorting (`sort`), lists of
// projects and tags, `tagMode`, due tomorrow, before: and after:, and GET /today.
const ListsRevision = 7

// PlanningRevision is the API revision that added dependencies, start dates,
// estimates, waiting and links: the fields, what is worked out from them
// (blockedBy, dependents, scheduled, ready), /tasks/{id}/dependencies, the
// filters ready, blockedByDeps, waiting, hasStart and start, the sort keys start
// and waiting, `unblocked` when a task is completed, and the waiting and held
// groups of GET /today.
const PlanningRevision = 8

type Subtask struct {
	ID    int    `json:"id"`
	Title string `json:"title"`
	Done  bool   `json:"done"`
}

type Activity struct {
	At   string `json:"at"`
	By   string `json:"by"`
	Kind string `json:"kind"` // "event" or "comment"
	Text string `json:"text"`
	Via  string `json:"via,omitempty"`
}

// Task is a task as the API sends it. In lists the activity is left out and
// Comments says how many comments there are instead.
//
// Raw keeps the object exactly as it arrived, and is what the task marshals
// back to. So `--json` output is the server's own, including fields added after
// this client was built.
type Task struct {
	ID          int        `json:"id"`
	Title       string     `json:"title"`
	Notes       string     `json:"notes"`
	Status      string     `json:"status"`
	Priority    string     `json:"priority"`
	Due         string     `json:"due"` // YYYY-MM-DD, or empty
	Project     string     `json:"project"`
	Tags        []string   `json:"tags"`
	Assignee    string     `json:"assignee"`
	Subtasks    []Subtask  `json:"subtasks"`
	Repeat      string     `json:"repeat"`
	RemindAt    string     `json:"remindAt"`
	RemindedAt  string     `json:"remindedAt"`
	Rev         int        `json:"rev"`
	CreatedBy   string     `json:"createdBy"`
	CreatedAt   string     `json:"createdAt"`
	UpdatedAt   string     `json:"updatedAt"`
	CompletedAt string     `json:"completedAt"`
	Activity    []Activity `json:"activity,omitempty"`
	Comments    int        `json:"comments,omitempty"`

	// Revision 8.
	DependsOn       []int    `json:"dependsOn"`
	StartDate       string   `json:"startDate"` // YYYY-MM-DD, or empty
	EstimateMinutes int      `json:"estimateMinutes"`
	WaitingOn       string   `json:"waitingOn"`
	WaitingSince    string   `json:"waitingSince"`
	Links           []string `json:"links"`
	// What the app works out from the whole list when it sends a task. Ready is
	// nil from an app older than revision 8.
	BlockedBy  []int `json:"blockedBy"`
	Dependents []int `json:"dependents"`
	Scheduled  bool  `json:"scheduled"`
	Ready      *bool `json:"ready"`

	// Revision 10. Was is the provisional number ("~4") a task had on this
	// device before the hub numbered it; Copies how many conflict copies it
	// has (in lists), Conflicts the copies themselves (one task).
	Was       string         `json:"was,omitempty"`
	Copies    int            `json:"copies,omitempty"`
	Conflicts []ConflictCopy `json:"conflicts,omitempty"`

	// Revision 11. The name another program gave the task to find it again
	// (unique among tasks that aren't deleted), or empty.
	Key string `json:"key,omitempty"`

	Raw json.RawMessage `json:"-"`
}

func (t *Task) UnmarshalJSON(b []byte) error {
	type plain Task
	if err := json.Unmarshal(b, (*plain)(t)); err != nil {
		return err
	}
	t.Raw = append(json.RawMessage(nil), b...)
	return nil
}

func (t Task) MarshalJSON() ([]byte, error) {
	if t.Raw != nil {
		return t.Raw, nil
	}
	type plain Task
	return json.Marshal(plain(t))
}

// Field returns one field of the task as raw JSON, or nil if it has none.
func (t *Task) Field(name string) json.RawMessage {
	var m map[string]json.RawMessage
	if json.Unmarshal(t.Raw, &m) != nil {
		return nil
	}
	return m[name]
}

// SubtasksDone counts the checked subtasks.
func (t *Task) SubtasksDone() int {
	n := 0
	for _, s := range t.Subtasks {
		if s.Done {
			n++
		}
	}
	return n
}

// AsQuery is the task as the app's rules for lists see it (see internal/query).
func (t Task) AsQuery() query.Task {
	q := query.Task{
		ID: t.ID, Title: t.Title, Notes: t.Notes, Status: t.Status, Priority: t.Priority, Assignee: t.Assignee,
		Due: t.Due, Project: t.Project, Tags: t.Tags, CreatedAt: t.CreatedAt, UpdatedAt: t.UpdatedAt, CompletedAt: t.CompletedAt,
		DependsOn: t.DependsOn, StartDate: t.StartDate, WaitingOn: t.WaitingOn, WaitingSince: t.WaitingSince, Key: t.Key,
	}
	for _, sub := range t.Subtasks {
		q.Subtasks = append(q.Subtasks, sub.Title)
	}
	return q
}

// CommentCount is the number of comments, whichever form the task came in.
func (t *Task) CommentCount() int {
	if t.Activity == nil {
		return t.Comments
	}
	n := 0
	for _, a := range t.Activity {
		if a.Kind == "comment" {
			n++
		}
	}
	return n
}

// Counts are the numbers on the dashboard's tiles. Like Task, they marshal
// back to exactly what the server sent.
type Counts struct {
	Open       int `json:"open"`
	InProgress int `json:"in_progress"`
	Blocked    int `json:"blocked"`
	Overdue    int `json:"overdue"`
	DueToday   int `json:"due_today"`
	Claude     int `json:"claude"`
	Done7d     int `json:"done_7d"`
	// Revision 8: open tasks that are ready, that depend on one that isn't done,
	// and that are waiting on something outside the list.
	Ready         int `json:"ready"`
	BlockedByDeps int `json:"blocked_by_deps"`
	Waiting       int `json:"waiting"`

	Raw json.RawMessage `json:"-"`
}

func (c *Counts) UnmarshalJSON(b []byte) error {
	type plain Counts
	if err := json.Unmarshal(b, (*plain)(c)); err != nil {
		return err
	}
	c.Raw = append(json.RawMessage(nil), b...)
	return nil
}

func (c Counts) MarshalJSON() ([]byte, error) {
	if c.Raw != nil {
		return c.Raw, nil
	}
	type plain Counts
	return json.Marshal(plain(c))
}

// TaskList is what GET /tasks answers.
type TaskList struct {
	Tasks   []Task `json:"tasks"`
	Total   int    `json:"total"`
	Summary Counts `json:"summary"`
	Version int    `json:"version"`
}

// TaskResult is what every change answers: the task as it is now. Next is the
// new occurrence when a repeating task was completed. Unblocked, when the change
// completed it, is the tasks that depended on it and now depend on nothing
// unfinished (revision 8). Parsed is how a captured line was read.
type TaskResult struct {
	Task      Task            `json:"task"`
	Next      *Task           `json:"next"`
	Unblocked []Task          `json:"unblocked,omitempty"`
	Parsed    json.RawMessage `json:"parsed,omitempty"`
}

// Parsed is how the server read a one-line entry.
type Parsed struct {
	Title  string         `json:"title"`
	Fields map[string]any `json:"fields"`
}

// Due is what GET /due answers: open tasks grouped by when they are due.
type Due struct {
	Overdue  []Task         `json:"overdue"`
	Today    []Task         `json:"today"`
	Upcoming []Task         `json:"upcoming"`
	Undated  []Task         `json:"undated"`
	Later    []Task         `json:"later"`
	Counts   map[string]int `json:"counts"`
	Date     string         `json:"date"`
}

// Today is what GET /today answers: open tasks that are ready and overdue, then
// ready and due today, each most important first; then (revision 8) what is
// waiting on something outside the list, longest first, and what is due now
// but held back for not being ready.
type Today struct {
	Overdue []Task         `json:"overdue"`
	Today   []Task         `json:"today"`
	Waiting []Task         `json:"waiting"`
	Held    []Task         `json:"held"`
	Counts  map[string]int `json:"counts"`
	Date    string         `json:"date"`
}

// Summary is what GET /summary answers. Date is today on the Mac.
type Summary struct {
	Counts Counts `json:"counts"`
	Daily  *struct {
		Title string `json:"title"`
		Body  string `json:"body"`
		Tasks []Task `json:"tasks"`
	} `json:"daily"`
	Date string `json:"date"`
}

type APIVersion struct {
	Version  int `json:"version"`
	Revision int `json:"revision"`
}

// Info is what GET /health answers, and GET /info with MinClientVersions added.
type Info struct {
	Status            string            `json:"status"`
	AppVersion        string            `json:"appVersion"`
	APIVersion        APIVersion        `json:"apiVersion"`
	MinClientVersions map[string]string `json:"minClientVersions,omitempty"`
	// Revision 10: "hub" for the Mac's app, "device" for a todosd elsewhere.
	Role   string `json:"role,omitempty"`
	Device string `json:"device,omitempty"`
}

// SyncRevision is the API revision that added sync: conflict copies, deleted
// tasks and restoring them, and on a device the sync routes.
const SyncRevision = 10

// KeyRevision is the API revision that added a task's key: set on create and
// PATCH, and GET /tasks?key= to find the task again.
const KeyRevision = 11

// Ref is how a task is named: "23", or "~4" for one this device made that the
// hub hasn't numbered yet (the API sends it as -4).
func Ref(id int) string {
	if id < 0 {
		return "~" + strconv.Itoa(-id)
	}
	return strconv.Itoa(id)
}

// ConflictCopy is a value another device set that a later edit replaced
// without knowing of it (docs/SYNC.md, section 7).
type ConflictCopy struct {
	ID     int    `json:"id"`
	Field  string `json:"field"`
	Value  string `json:"value"`
	By     string `json:"by"`
	Via    string `json:"via,omitempty"`
	Device string `json:"device,omitempty"`
	At     string `json:"at"`
}

// Deleted is a deleted task, as GET /tasks?deleted=true lists it.
type Deleted struct {
	ID        int    `json:"id"`
	Title     string `json:"title"`
	DeletedAt string `json:"deletedAt"`
	By        string `json:"by"`
	Via       string `json:"via,omitempty"`
	Where     string `json:"where,omitempty"`
	Edits     int    `json:"edits"`
}

// SyncProblem is why a device's sync stopped.
type SyncProblem struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Action  string `json:"action,omitempty"`
}

// SyncStatus is how a device's sync stands (GET /sync/status).
type SyncStatus struct {
	State              string       `json:"state"`
	Role               string       `json:"role"`
	Device             string       `json:"device"`
	Hub                string       `json:"hub"`
	LastSync           string       `json:"lastSync"`
	LastTry            string       `json:"lastTry"`
	NextTry            string       `json:"nextTry"`
	ToSend             int          `json:"toSend"`
	Conflicts          int          `json:"conflicts"`
	DeletedWhileEdited int          `json:"deletedWhileEdited"`
	Unnumbered         int          `json:"unnumbered"`
	Problem            *SyncProblem `json:"problem"`
	Line               string       `json:"line"`
	Pushed             int          `json:"pushed,omitempty"`
	Pulled             int          `json:"pulled,omitempty"`
	// The last sync that failed, and why (todosd only), kept after it works again.
	LastError   string `json:"lastError,omitempty"`
	LastErrorAt string `json:"lastErrorAt,omitempty"`
}

// Repair is what `todos sync repair` found, and did when told to.
type Repair struct {
	Problem *SyncProblem `json:"problem"`
	Plan    []string     `json:"plan"`
	Done    bool         `json:"done"`
	Backup  string       `json:"backup,omitempty"`
	Status  *SyncStatus  `json:"status,omitempty"`
}

// ClaudeSession is what a Claude session on a task is started with: run
// `claude <Args...> -- <Prompt>` in Folder.
type ClaudeSession struct {
	Prompt string   `json:"prompt"`
	Folder string   `json:"folder"` // empty when the app has none to suggest
	Args   []string `json:"args"`
	Claude string   `json:"claude"` // where the app found `claude`, or empty
}

// ListOptions are the filters and the sort GET /tasks takes. Empty fields are
// left out. Lists are separated by commas.
type ListOptions struct {
	Status   string // open (default), all, or statuses separated by commas
	Priority string
	Tag      string
	TagMode  string  // any (the default) or all of the tags; revision 7
	Project  *string // a pointer, because "" means tasks with no project
	Assignee string
	Due      string
	Query    string
	Sort     string // "due,-priority"; empty for the usual order; revision 7
	Limit    int
	Offset   int
	// Revision 8. The true-or-false ones are "true", "false" or empty.
	Start                                   string
	HasStart, Ready, BlockedByDeps, Waiting string
	// Revision 11. The task's key, matched whole.
	Key string
}
