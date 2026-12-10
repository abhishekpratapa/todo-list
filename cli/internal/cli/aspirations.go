package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"todos/internal/api"
	"todos/internal/prehabit"
)

// Aspirations: wishes ("I'd like to type faster"), which are said and kept out
// of sight; pre-habits, the trials a wish becomes once said on enough
// different days; and the habits they graduate into. The rules and every
// number are the app's (src/aspirations.js and src/trials.js); this only asks
// and shows.

// aspirations opens a session for an aspiration command, and refuses if the
// app on the other side is older than aspirations.
func (a *App) aspirations(ctx context.Context) (*Session, error) {
	s, err := a.connect(ctx)
	if err != nil {
		return nil, err
	}
	if s.Info.APIVersion.Revision < api.AspirationsRevision {
		return nil, &api.VersionError{AppTooOld: true, Feature: "wishes and pre-habits", Have: strconv.Itoa(s.Info.APIVersion.Revision), Need: strconv.Itoa(api.AspirationsRevision)}
	}
	return s, nil
}

// everything lists every aspiration, faded wishes and dropped ones too, for
// finding one by name.
func (a *App) everything(ctx context.Context, s *Session) (*api.AspirationList, error) {
	list, _, err := s.Client.Aspirations(ctx, "all", true)
	a.matcher = func(ref string) int {
		if preview, _, err := s.Client.PreviewWish(ctx, ref); err == nil && preview.Match != nil {
			return preview.Match.ID
		}
		return 0
	}
	return list, err
}

// pickAspiration turns what the user typed into one aspiration. A number (3 or
// #3) is the id. Anything else is matched against titles and the ways each was
// said, as habits are, preferring the stages given. Several matches are offered
// as a choice on a terminal, and are an error (listing them) anywhere else.
func (a *App) pickAspiration(list []api.Aspiration, ref, what string, prefer ...string) (*api.Aspiration, error) {
	ref = strings.TrimSpace(ref)
	if m := numberRE.FindStringSubmatch(ref); m != nil {
		id := numberOf(m)
		for i := range list {
			if list[i].ID == id {
				return &list[i], nil
			}
		}
		return nil, &notFoundError{fmt.Sprintf("there is no %s #%s", what, num(id))}
	}
	if ref == "" {
		return nil, usagef("which %s? Give its number or some words from it", what)
	}
	found := prehabit.Find(list, ref, prefer...)
	if len(found) == 0 && a.matcher != nil {
		// No title has those words: the app's own matching, which saying the wish
		// would use, knows "typing" and "type" are one word.
		if id := a.matcher(ref); id != 0 {
			for i := range list {
				if list[i].ID == id {
					found = append(found, list[i])
				}
			}
		}
	}
	switch len(found) {
	case 0:
		return nil, &notFoundError{fmt.Sprintf("no %s matches %q", what, ref)}
	case 1:
		return &found[0], nil
	}
	label := func(x api.Aspiration) string {
		return fmt.Sprintf("#%s  %s  (%s)", num(x.ID), x.Title, prehabit.StageName(x.Stage))
	}
	if !a.interactive() {
		lines := make([]string, len(found))
		for i, x := range found {
			lines[i] = "  " + label(x)
		}
		return nil, usagef("%q matches %d; use a number:\n%s", ref, len(found), strings.Join(lines, "\n"))
	}
	options := make([]string, len(found))
	for i, x := range found {
		options[i] = label(x)
	}
	choice, err := a.prompter().Choose(fmt.Sprintf("Which did you mean by %q?", ref), options)
	if err != nil {
		return nil, err
	}
	return &found[choice], nil
}

// aspirationArgs completes arguments with pre-habits' titles.
func (a *App) aspirationArgs(cmd *cobra.Command, _ []string, _ string) ([]string, cobra.ShellCompDirective) {
	return a.completeStage(cmd, "prehabit")
}

// wishArgs completes arguments with wishes' titles.
func (a *App) wishArgs(cmd *cobra.Command, _ []string, _ string) ([]string, cobra.ShellCompDirective) {
	return a.completeStage(cmd, "wish")
}

func (a *App) completeStage(cmd *cobra.Command, stage string) ([]string, cobra.ShellCompDirective) {
	ctx, cancel := context.WithTimeout(cmd.Context(), 2*time.Second)
	defer cancel()
	var out []string
	if s, err := a.connect(ctx, connectOptions{noStart: true}); err == nil && s.Info.APIVersion.Revision >= api.AspirationsRevision {
		if list, _, err := s.Client.Aspirations(ctx, stage, false); err == nil {
			for _, x := range prehabit.Order(list.Aspirations) {
				out = append(out, fmt.Sprintf("%s\t%s", num(x.ID), x.Title))
			}
		}
	}
	return out, cobra.ShellCompDirectiveNoFileComp | cobra.ShellCompDirectiveKeepOrder
}

// changed prints the result of a change to an aspiration: the app's answer with
// --json, else a line.
func (a *App) changed(res *api.AspirationResult, verb, what string, happened bool) error {
	p := a.p()
	if a.json {
		return p.Value(res.Raw)
	}
	p.AspirationChanged(verb, &res.Aspiration, what, happened)
	return nil
}

// stale reports a change refused because the aspiration changed since it was read.
func stale(err error) error {
	if api.IsStatus(err, 409) || api.IsStatus(err, 428) {
		return &exitError{ExitConflict, errors.New("it changed while this was being done, so nothing was changed: look at it again and retry")}
	}
	return err
}

// ---------- todos wish ----------

func (a *App) wishCmd() *cobra.Command {
	var as string
	var dry, faded bool
	cmd := &cobra.Command{
		Use:   "wish [text]",
		Short: "Say a wish, or list them",
		Long: "A wish is something you would like to do regularly, written down and kept out\n" +
			"of sight: nothing shows it day to day. Saying it again on another day counts,\n" +
			"and once it has been said on enough different days (3 within 60, unless the\n" +
			"settings say otherwise) it becomes a pre-habit: a trial of a fixed length.\n\n" +
			"With text, says the wish. The app matches it against the wishes and pre-habits\n" +
			"already there (\"type faster\" and \"typing faster\" are one wish) and answers in\n" +
			"a sentence; --as names the one it is, when the matching would not see it.\n" +
			"Without text, lists the wishes: how often and on which days each was said.\n\n" +
			"For a pipe, a wish is one line of tab-separated fields: id, wish (or waiting,\n" +
			"faded), days said of days needed (2/3), the last day said, and its title.\n" +
			"With --json the output is the API's own.",
		Example: "todos wish \"add a typing habit\"\ntodos wish \"type faster\" --as 3\ntodos wish -n \"learn the guitar\"\ntodos wish",
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			text := strings.TrimSpace(strings.Join(args, " "))
			if text == "" && (as != "" || dry) {
				return usagef("say the wish: todos wish \"type faster\"")
			}
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			p := a.p()
			if text == "" {
				list, raw, err := s.Client.Aspirations(ctx, "wish", faded)
				if err != nil {
					return err
				}
				if a.json {
					return p.Value(raw)
				}
				p.Wishes(list.Aspirations, map[bool]int{true: 0, false: list.Faded}[faded])
				return nil
			}
			if dry {
				preview, raw, err := s.Client.PreviewWish(ctx, text)
				if err != nil {
					return err
				}
				if a.json {
					return p.Value(raw)
				}
				fmt.Fprintln(p.W, preview.Line)
				return nil
			}
			id := 0
			if as != "" {
				list, err := a.everything(ctx, s)
				if err != nil {
					return err
				}
				x, err := a.pickAspiration(list.Aspirations, as, "wish", "wish", "prehabit")
				if err != nil {
					return err
				}
				id = x.ID
			}
			res, err := s.Client.Express(ctx, text, id)
			if err != nil {
				return err
			}
			if a.json {
				return p.Value(res.Raw)
			}
			p.Said(res)
			return nil
		},
	}
	f := cmd.Flags()
	f.StringVar(&as, "as", "", "count it towards this `wish` (a number or words from it)")
	f.BoolVarP(&dry, "dry-run", "n", false, "say what saying it would do, and change nothing")
	f.BoolVar(&faded, "faded", false, "list faded wishes too: those not said again in a while")
	return cmd
}

// ---------- todos prehabit ----------

func (a *App) prehabitCommand() *cobra.Command {
	cmd := a.prehabitLsCmd()
	cmd.Use = "prehabit"
	cmd.Aliases = []string{"prehabits", "pre-habit"}
	cmd.Short = "Trials on the way from a wish to a habit: pre-habits"
	cmd.Long = "A pre-habit is a wish on trial: tried a fixed number of times in a fixed period\n" +
		"(every day for 14 days, unless the settings say otherwise), each day logged as\n" +
		"done or missed, with where and how it went. The app works out the rate, what\n" +
		"made a difference and how consistent the time and place were. When a round\n" +
		"meets its bar, graduating makes it a habit; when it misses, revise the plan and\n" +
		"try another round, or drop it.\n\n" +
		"On its own, `todos prehabit` lists them as `todos prehabit ls` does. Wishes are\n" +
		"said and listed with `todos wish`."
	cmd.Example = "todos prehabit\ntodos prehabit done typing --place stanford --if \"slept well\"\ntodos prehabit missed typing --tag tired\ntodos prehabit show typing"
	cmd.Args = func(cmd *cobra.Command, args []string) error {
		if len(args) > 0 {
			return usagef("unknown command %q (see `todos prehabit --help`)", args[0])
		}
		return nil
	}
	cmd.AddCommand(a.prehabitLsCmd(), a.prehabitShowCmd(), a.attemptCmd("done"), a.attemptCmd("missed"), a.prehabitUndoCmd(),
		a.prehabitStartCmd(), a.prehabitReviseCmd(), a.prehabitGraduateCmd(), a.prehabitDropCmd(), a.prehabitRmCmd(),
		a.tuningCommand(), a.feedbackCmd())
	return cmd
}

func (a *App) prehabitLsCmd() *cobra.Command {
	var all bool
	cmd := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List pre-habits: the round, the rate and today",
		Long: "List pre-habits in the order of the day: those to log today first.\n\n" +
			"For a pipe, each is one line of tab-separated fields: id, where today stands\n" +
			"(due, done, missed, off when the plan doesn't ask for today, ended when the\n" +
			"round has run out), the round and its day (r1 6/14), the rate so far (70%, or -)\n" +
			"and its title. --all adds the habits they became, the dropped ones and the\n" +
			"wishes. With --json the output is the API's own.",
		Example: "todos prehabit ls\ntodos prehabit ls --json | jq -r '.aspirations[] | select(.today.asked and .today.outcome == null) | .title'",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.aspirations(cmd.Context())
			if err != nil {
				return err
			}
			stage := ""
			if all {
				stage = "all"
			}
			list, raw, err := s.Client.Aspirations(cmd.Context(), stage, false)
			if err != nil {
				return err
			}
			p := a.p()
			if a.json {
				return p.Value(raw)
			}
			p.Aspirations(list.Aspirations)
			if p.Styled {
				// A question waiting is mentioned, quietly, and never asked here.
				if q, _, err := s.Client.Feedback(cmd.Context()); err == nil && len(q.Due) > 0 && !q.Paused {
					p.Hint("A question about these is waiting: todos prehabit feedback")
				}
			}
			return nil
		},
	}
	cmd.Flags().BoolVarP(&all, "all", "a", false, "list the habits they became, the dropped ones and the wishes too")
	return cmd
}

func (a *App) prehabitShowCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "show <aspiration>",
		Short: "Show a pre-habit in full: the round, the checklist, what made a difference",
		Long: "Show one aspiration in full, with the same numbers as the panel in the app:\n" +
			"the plan, the round day by day, the graduation checklist, the rates with and\n" +
			"without each condition, tag, place and weekday, where and when it was done (a\n" +
			"strip of the day in half hours, the successes as dots and the time windows\n" +
			"shaded), the suggestion for the next round, and earlier rounds.\n\n" +
			"Works for wishes and graduated habits too. With --json: {\"aspiration\": {...}}.",
		Example:           "todos prehabit show typing\ntodos prehabit show 3 --json | jq '.aspiration.rounds[-1].check'",
		Args:              exactly(1, "which pre-habit?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			x, err := a.pickAspiration(list.Aspirations, args[0], "pre-habit", "prehabit")
			if err != nil {
				return err
			}
			full, err := s.Client.Aspiration(ctx, x.ID)
			if err != nil {
				return err
			}
			p := a.p()
			if a.json {
				return p.Value(map[string]any{"aspiration": full})
			}
			p.AspirationDetail(full)
			return nil
		},
	}
}

var clockRE = regexp.MustCompile(`^([01]?\d|2[0-3]):([0-5]\d)$`)

// dayStart is when an aspiration's day begins, as for habits: something done at
// 01:00 belongs to the evening before. It is fixed in the app (RULES.dayStart).
const dayStart = 3 * 60

// attemptAt turns a time of day the user gave into the moment it happened, in
// the zone the app takes "today" to be, on the day the attempt is for. A time
// before the day starts belongs to the night after that day.
func attemptAt(clock, day, zone string, now time.Time) (string, error) {
	m := clockRE.FindStringSubmatch(clock)
	if m == nil {
		return "", usagef("--at takes a time of day, like 08:45 or 21:30")
	}
	loc, err := time.LoadLocation(zone)
	if err != nil || zone == "" {
		loc = time.Local
	}
	d, err := time.ParseInLocation("2006-01-02", day, loc)
	if err != nil {
		return "", usagef("couldn't work out the day: %v", err)
	}
	h, _ := strconv.Atoi(m[1])
	mins, _ := strconv.Atoi(m[2])
	if h*60+mins < dayStart {
		d = d.AddDate(0, 0, 1)
	}
	at := time.Date(d.Year(), d.Month(), d.Day(), h, mins, 0, 0, loc)
	if at.After(now) {
		return "", usagef("%s hasn't come yet", clock)
	}
	return at.Format(time.RFC3339), nil
}

func (a *App) attemptCmd(outcome string) *cobra.Command {
	var place, note, at string
	var ifs, ifNots, tags []string
	var yesterday bool
	short, long := "Log a pre-habit as done today", "Log that you did it today (or yesterday)"
	if outcome == "missed" {
		short, long = "Log a pre-habit as missed today", "Log that you didn't do it today (or yesterday)"
	}
	cmd := &cobra.Command{
		Use:   outcome + " <pre-habit>...",
		Short: short,
		Long: long + ", with where, when and how it went. A\n" +
			"pre-habit is named by its number or by words from its title.\n\n" +
			"--if and --if-not note the conditions the plan tracks (or any others): the app\n" +
			"then works out the rate with each and without it. Tags are counted the same\n" +
			"way; for a miss, a tag says what got in the way. --at is when it happened, if\n" +
			"not now. Each day counts once: logging it again replaces what was logged.\n" +
			"Yesterday can be logged until today ends, and nothing further back.\n\n" +
			"With --json: {\"aspiration\": {...}, \"attempt\": {...}}.",
		Example:           "todos prehabit " + outcome + " typing\ntodos prehabit " + outcome + " typing --place stanford --if \"slept well\" --tag coffee\ntodos prehabit " + outcome + " typing --yesterday --at 21:30",
		Args:              atLeast(1, "which pre-habit?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			conditions := map[string]bool{}
			for _, c := range ifs {
				conditions[strings.TrimSpace(c)] = true
			}
			for _, c := range ifNots {
				conditions[strings.TrimSpace(c)] = false
			}
			for _, ref := range args {
				x, err := a.pickAspiration(list.Aspirations, ref, "pre-habit", "prehabit")
				if err != nil {
					return err
				}
				if x.Stage != "prehabit" {
					return usagef("“%s” is a %s, not a pre-habit: there is nothing to log", x.Title, prehabit.StageName(x.Stage))
				}
				in := api.AttemptInput{Outcome: outcome, Place: place, Conditions: conditions, Tags: tags, Note: note}
				day := x.Today
				if yesterday {
					in.Day, day = "yesterday", x.Yesterday
				}
				if at != "" && day != nil {
					if in.At, err = attemptAt(at, day.Day, list.Zone, time.Now()); err != nil {
						return err
					}
					// The app reads "yesterday" from `at`, so name the day itself.
					if yesterday {
						in.Day = day.Day
					}
				}
				res, err := s.Client.LogAttempt(ctx, x.ID, in)
				if err != nil {
					return err
				}
				what := ""
				if yesterday {
					what = "yesterday"
				}
				verb := "Done"
				if outcome == "missed" {
					verb = "Missed"
				}
				if len(args) > 1 && a.json {
					if err := a.p().Line(res.Raw); err != nil {
						return err
					}
					continue
				}
				if err := a.changed(res, verb, what, true); err != nil {
					return err
				}
			}
			return nil
		},
	}
	f := cmd.Flags()
	f.StringVar(&place, "place", "", "where, by `name`: home, stanford…")
	f.StringArrayVar(&ifs, "if", nil, "a `condition` that held: \"slept well\" (give it again for more)")
	f.StringArrayVar(&ifNots, "if-not", nil, "a `condition` that didn't hold")
	f.StringArrayVar(&tags, "tag", nil, "a `tag`, counted like a condition: coffee, tired… (give it again for more)")
	f.StringVarP(&note, "message", "m", "", "a note, kept with the attempt")
	f.StringVar(&note, "note", "", "a note, kept with the attempt (as -m)")
	f.StringVar(&at, "at", "", "when it happened, if not now: a `time` of day, 08:45")
	f.BoolVar(&yesterday, "yesterday", false, "log it for yesterday, which is possible until today ends")
	return cmd
}

func (a *App) prehabitUndoCmd() *cobra.Command {
	var yesterday bool
	cmd := &cobra.Command{
		Use:   "undo <pre-habit>...",
		Short: "Take back what was logged today",
		Long: "Take back a pre-habit's attempts for today (or yesterday), done or missed.\n\n" +
			"With --json, one document however many are named: {\"aspiration\": {...},\n" +
			"\"undone\": [ids]}, with the aspiration as the last undo left it and every\n" +
			"attempt taken back.",
		Example:           "todos prehabit undo typing\ntodos prehabit undo typing --yesterday",
		Args:              atLeast(1, "which pre-habit?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			// With --json, one document for the lot: the aspiration as the last undo
			// left it, and every attempt taken back, so a pipe reads it in one go.
			var last json.RawMessage
			undone := []int{}
			for _, ref := range args {
				x, err := a.pickAspiration(list.Aspirations, ref, "pre-habit", "prehabit")
				if err != nil {
					return err
				}
				res, err := s.Client.UndoAttempt(ctx, x.ID, dayOf(yesterday))
				if err != nil {
					return err
				}
				if a.json {
					var doc struct {
						Aspiration json.RawMessage `json:"aspiration"`
					}
					if err := json.Unmarshal(res.Raw, &doc); err != nil {
						return err
					}
					last = doc.Aspiration
					undone = append(undone, res.Undone...)
					continue
				}
				what := "today"
				if yesterday {
					what = "yesterday"
				}
				if len(res.Undone) == 0 {
					err = a.changed(res, "Nothing to take back for", what, false)
				} else {
					err = a.changed(res, "Took back", what, true)
				}
				if err != nil {
					return err
				}
			}
			if a.json {
				return a.p().Value(map[string]any{"aspiration": last, "undone": undone})
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&yesterday, "yesterday", false, "take back yesterday's")
	return cmd
}

// planFlags are a plan's fields as flags, for start and revise. Only the
// flags given are sent: the rest of the plan stays as it was (or the default).
type planFlags struct {
	daily                           bool
	days, time, place, cue, minimum string
	anchor, rate                    string
	perWeek, length, weeks, minDays int
	track                           []string
}

func (pf *planFlags) add(cmd *cobra.Command) {
	f := cmd.Flags()
	f.BoolVar(&pf.daily, "daily", false, "ask for it every day")
	f.StringVar(&pf.days, "days", "", "ask for it on these `days` of the week only: mon,wed,fri")
	f.IntVar(&pf.perWeek, "per-week", 0, "ask for it `n` days a week, any days")
	f.IntVar(&pf.length, "length", 0, "how many `days` a round runs")
	f.IntVar(&pf.weeks, "weeks", 0, "how many `weeks` a round runs (instead of --length)")
	f.StringVar(&pf.time, "time", "", "the `time` it is meant to be done at, 07:30 (\"\" for none)")
	f.StringVar(&pf.place, "place", "", "the `place` it is meant to be done at (\"\" for none)")
	f.StringVar(&pf.cue, "cue", "", "something that already happens, to do it after: \"after coffee\" (\"\" for none)")
	f.StringVar(&pf.minimum, "minimum", "", "the smallest version that still counts: \"2 minutes of typing\"")
	f.StringArrayVar(&pf.track, "track", nil, "a `condition` to note on each attempt: \"slept well\" (give it again for more; replaces the list; \"\" clears it)")
	f.StringVar(&pf.rate, "rate", "", "the bar: the `rate` graduating takes, as a percent (80 or 80%) or a fraction from 0 to 1 (0.8)")
	f.IntVar(&pf.minDays, "min-days", 0, "the bar: the fewest `days` counted before graduating")
	f.StringVar(&pf.anchor, "anchor", "", "the bar: an anchor graduating needs: none, place, time, either, both or cue")
}

// plan is the fields given, as the API takes them over a base plan (nil for none).
func (pf *planFlags) plan(cmd *cobra.Command, base map[string]any) (map[string]any, error) {
	f := cmd.Flags()
	plan := map[string]any{}
	for k, v := range base {
		plan[k] = v
	}
	given := 0
	for _, name := range []string{"daily", "days", "per-week"} {
		if f.Changed(name) {
			given++
		}
	}
	if given > 1 {
		return nil, usagef("give one of --daily, --days and --per-week")
	}
	switch {
	case f.Changed("daily"):
		plan["schedule"] = "daily"
	case f.Changed("days"):
		days := strings.FieldsFunc(strings.ToLower(pf.days), func(r rune) bool { return r == ',' || r == ' ' })
		plan["schedule"] = map[string]any{"kind": "days", "days": days}
	case f.Changed("per-week"):
		plan["schedule"] = map[string]any{"kind": "weekly", "target": pf.perWeek}
	}
	if f.Changed("length") && f.Changed("weeks") {
		return nil, usagef("give --length or --weeks, not both")
	}
	if f.Changed("length") {
		plan["length"] = pf.length
		delete(plan, "weeks")
	}
	if f.Changed("weeks") {
		plan["weeks"] = pf.weeks
		delete(plan, "length")
	}
	text := func(name, field, value string) {
		if !f.Changed(name) {
			return
		}
		if strings.TrimSpace(value) == "" {
			plan[field] = nil
		} else {
			plan[field] = value
		}
	}
	text("time", "time", pf.time)
	text("place", "place", pf.place)
	text("cue", "cue", pf.cue)
	text("minimum", "minimum", pf.minimum)
	if f.Changed("track") {
		names := []string{}
		for _, t := range pf.track {
			if strings.TrimSpace(t) != "" {
				names = append(names, t)
			}
		}
		plan["conditions"] = names
	}
	bar := map[string]any{}
	if b, ok := plan["bar"].(map[string]any); ok {
		bar = b
	}
	if f.Changed("rate") {
		rate, err := parseShare(pf.rate)
		if err != nil {
			return nil, usagef("--rate: %v", err)
		}
		bar["minRate"] = rate
	}
	if f.Changed("min-days") {
		bar["minAttempts"] = pf.minDays
	}
	if f.Changed("anchor") {
		bar["anchor"] = strings.ToLower(strings.TrimSpace(pf.anchor))
	}
	if len(bar) > 0 {
		plan["bar"] = bar
	}
	if len(plan) == 0 {
		return nil, nil
	}
	return plan, nil
}

// shareHelp says what a share may be written as, for errors and help.
const shareHelp = "a percent (80 or 80%) or a fraction from 0 to 1 (0.8; 1 is 100%)"

// parseShare reads a share. A number from 0 to 1 is a fraction: 0.8 is 80% and
// 1 is 100%. A number above 1, or one ending in %, is a percent: 80 and 80%
// are 80%, and so is 80.5 (80.5%). A bare number between 1 and 2 with a decimal
// part (1.5) is refused: it reads as a fraction that went wrong as easily as a
// percent, so 1.5% must say the %.
func parseShare(s string) (float64, error) {
	s = strings.TrimSpace(s)
	num := strings.TrimSpace(strings.TrimSuffix(s, "%"))
	pct := num != s
	n, err := strconv.ParseFloat(num, 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
		return 0, fmt.Errorf("%q is not a share: give %s", s, shareHelp)
	}
	if n < 0 {
		return 0, fmt.Errorf("%q is below 0%%: give %s", s, shareHelp)
	}
	if !pct && n > 1 {
		if n < 2 && n != math.Trunc(n) {
			return 0, fmt.Errorf("%q could be meant either way: a fraction is from 0 to 1 (0.8 is 80%%), and for %s%% write %s%%", s, num, num)
		}
		pct = true
	}
	if pct {
		n /= 100
	}
	if n > 1 {
		return 0, fmt.Errorf("%q is over 100%%: give %s", s, shareHelp)
	}
	return n, nil
}

func (a *App) prehabitStartCmd() *cobra.Command {
	var pf planFlags
	cmd := &cobra.Command{
		Use:   "start <wish>",
		Short: "Make a wish a pre-habit now",
		Long: "Make a wish a pre-habit now, however often it has been said: round 1 starts\n" +
			"today, with the default plan and anything the flags change. A dropped one can\n" +
			"be started again the same way.\n\n" +
			"With --json: {\"aspiration\": {...}}.",
		Example:           "todos prehabit start typing\ntodos prehabit start guitar --per-week 4 --weeks 3 --minimum \"one song\"",
		Args:              exactly(1, "which wish?"),
		ValidArgsFunction: a.wishArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			plan, err := pf.plan(cmd, nil)
			if err != nil {
				return err
			}
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			x, err := a.pickAspiration(list.Aspirations, args[0], "wish", "wish", "dropped")
			if err != nil {
				return err
			}
			var body any
			if plan != nil {
				body = plan
			}
			res, err := s.Client.Promote(ctx, x.ID, body)
			if err != nil {
				return stale(err)
			}
			return a.changed(res, "Started", res.Aspiration.PlanLine, true)
		},
	}
	pf.add(cmd)
	return cmd
}

func (a *App) prehabitReviseCmd() *cobra.Command {
	var pf planFlags
	var why string
	var suggested bool
	cmd := &cobra.Command{
		Use:   "revise <pre-habit>",
		Short: "Close the round and start the next with a new plan",
		Long: "Revise a pre-habit: close the round under way and start the next one today,\n" +
			"with the plan changed as the flags say. Another time, another place, smaller,\n" +
			"fewer days. The old rounds and their attempts are kept.\n\n" +
			"--suggested starts from the app's suggestion (see `todos prehabit show`), and\n" +
			"the flags change it further. A suggestion is never applied by itself.\n\n" +
			"With --json: {\"aspiration\": {...}}.",
		Example:           "todos prehabit revise typing --suggested\ntodos prehabit revise typing --time 08:30 --minimum \"2 minutes\" -m \"mornings work better\"",
		Args:              exactly(1, "which pre-habit?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			x, err := a.pickAspiration(list.Aspirations, args[0], "pre-habit", "prehabit")
			if err != nil {
				return err
			}
			var base map[string]any
			if suggested {
				if x.Round == nil || x.Round.Suggestion == nil || len(x.Round.Suggestion.Plan) == 0 {
					return usagef("the app has no suggestion for “%s” yet", x.Title)
				}
				if err := json.Unmarshal(x.Round.Suggestion.Plan, &base); err != nil {
					return err
				}
				if why == "" {
					why = x.Round.Suggestion.Text
				}
			}
			plan, err := pf.plan(cmd, base)
			if err != nil {
				return err
			}
			if plan == nil {
				return usagef("say what changes (see `todos prehabit revise --help`), or start from the suggestion with --suggested")
			}
			res, err := s.Client.Revise(ctx, x.ID, plan, why)
			if err != nil {
				return stale(err)
			}
			return a.changed(res, "Revised", res.Aspiration.PlanLine, true)
		},
	}
	pf.add(cmd)
	cmd.Flags().StringVarP(&why, "message", "m", "", "why, kept with the round")
	cmd.Flags().BoolVar(&suggested, "suggested", false, "start from the app's suggestion")
	return cmd
}

func (a *App) prehabitGraduateCmd() *cobra.Command {
	var name, icon, color string
	var force, yes bool
	cmd := &cobra.Command{
		Use:   "graduate <pre-habit>",
		Short: "Make a pre-habit a habit",
		Long: "Graduate a pre-habit whose round met its bar: a habit is made from it, with\n" +
			"times of day (and reminders) taken from the times that worked, or a number of\n" +
			"days a week when no time stood out. The flags change the name, icon or color;\n" +
			"the rest can be changed on the iPhone or the Mac afterwards.\n\n" +
			"On a terminal it shows the habit it would make and asks first (--yes doesn't\n" +
			"ask). While the bar isn't met the app refuses, saying what isn't; on a terminal\n" +
			"you are asked whether to graduate anyway, and --force does so without asking.\n\n" +
			"With --json: {\"aspiration\": {...}, \"habit\": {...}}.",
		Example:           "todos prehabit graduate typing\ntodos prehabit graduate typing --name \"Typing practice\" --icon ⌨️ --yes",
		Args:              exactly(1, "which pre-habit?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			x, err := a.pickAspiration(list.Aspirations, args[0], "pre-habit", "prehabit")
			if err != nil {
				return err
			}
			if x.Stage != "prehabit" {
				return usagef("“%s” is a %s, not a pre-habit", x.Title, prehabit.StageName(x.Stage))
			}
			habit := map[string]any{}
			for k, v := range map[string]string{"name": name, "icon": icon, "color": color} {
				if v != "" {
					habit[k] = v
				}
			}
			if a.interactive() && (!yes || !force) {
				full, err := s.Client.Aspiration(ctx, x.ID)
				if err != nil {
					return err
				}
				if len(full.Rounds) == 0 {
					return usagef("“%s” has no round to graduate from", x.Title)
				}
				r := &full.Rounds[len(full.Rounds)-1]
				if r.Check != nil && !r.Check.Met && !force {
					fmt.Fprintf(a.Err, "“%s” hasn't met its bar:\n", x.Title)
					for _, q := range r.Check.Requirements {
						if !q.Met {
							fmt.Fprintln(a.Err, "  [ ] "+q.Text)
						}
					}
					ok, err := a.prompter().Confirm("Graduate it anyway?")
					if err != nil {
						return err
					}
					if !ok {
						fmt.Fprintln(a.Err, "Not graduated.")
						return &exitError{ExitInterrupted, errors.New("not graduated")}
					}
					force = true
				}
				if !yes && r.SuggestedHabit != nil {
					suggested := *r.SuggestedHabit
					if name != "" {
						suggested.Name = name
					}
					ok, err := a.prompter().Confirm("Make the habit " + prehabit.HabitText(&suggested) + "?")
					if err != nil {
						return err
					}
					if !ok {
						fmt.Fprintln(a.Err, "Not graduated.")
						return &exitError{ExitInterrupted, errors.New("not graduated")}
					}
				}
			}
			res, err := s.Client.Graduate(ctx, x.ID, habit, force)
			var refused *api.Error
			if errors.As(err, &refused) && refused.Code == "bar_not_met" {
				return fmt.Errorf("%w Pass --force to graduate it anyway", err)
			}
			if err != nil {
				return stale(err)
			}
			what := ""
			if res.Habit != nil {
				what = fmt.Sprintf("now habit #%s “%s”", num(res.Habit.ID), res.Habit.Name)
			}
			if err := a.changed(res, "Graduated", what, true); err != nil {
				return err
			}
			for _, id := range res.Started {
				a.p().Hint(fmt.Sprintf("That made room: #%d, which was waiting its turn, is a pre-habit now (todos prehabit show %d).", id, id))
			}
			return nil
		},
	}
	f := cmd.Flags()
	f.StringVar(&name, "name", "", "the habit's `name`, if not the pre-habit's title")
	f.StringVar(&icon, "icon", "", "the habit's icon, an `emoji`")
	f.StringVar(&color, "color", "", "the habit's `color`: blue, green, indigo…")
	f.BoolVar(&force, "force", false, "graduate even though the bar isn't met")
	f.BoolVarP(&yes, "yes", "y", false, "don't ask first")
	return cmd
}

func (a *App) prehabitDropCmd() *cobra.Command {
	var why string
	var yes bool
	cmd := &cobra.Command{
		Use:   "drop <aspiration>",
		Short: "Put a wish or a pre-habit away",
		Long: "Drop an aspiration at any stage: a wish, a pre-habit (its round closes), or a\n" +
			"graduated one (the habit stays as it is). Its history is kept, and saying the\n" +
			"wish again brings it back as a wish. On a terminal, dropping a pre-habit asks\n" +
			"first (--yes doesn't).\n\n" +
			"With --json: {\"aspiration\": {...}}.",
		Example:           "todos prehabit drop typing -m \"not now\"",
		Args:              exactly(1, "which one?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			x, err := a.pickAspiration(list.Aspirations, args[0], "wish or pre-habit", "prehabit", "wish")
			if err != nil {
				return err
			}
			if x.Stage == "prehabit" && !yes && a.interactive() {
				ok, err := a.prompter().Confirm(fmt.Sprintf("Drop the pre-habit #%s “%s”? Its rounds are kept.", num(x.ID), x.Title))
				if err != nil {
					return err
				}
				if !ok {
					fmt.Fprintln(a.Err, "Not dropped.")
					return &exitError{ExitInterrupted, errors.New("not dropped")}
				}
			}
			res, err := s.Client.Drop(ctx, x.ID, why)
			if err != nil {
				return stale(err)
			}
			return a.changed(res, "Dropped", "", x.Stage != "dropped")
		},
	}
	cmd.Flags().StringVarP(&why, "message", "m", "", "why, kept with it")
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "don't ask first")
	return cmd
}

func (a *App) prehabitRmCmd() *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:     "rm <aspiration>",
		Aliases: []string{"delete"},
		Short:   "Delete a wish or pre-habit and all its history",
		Long: "Delete an aspiration at any stage, with everything it recorded: the times it\n" +
			"was said, its rounds and attempts. A habit it became is left as it is. This\n" +
			"asks first; with --yes it doesn't, and without a terminal to ask on, --yes is\n" +
			"required. To put one away and keep its history, drop it instead.\n\n" +
			"With --json: {\"deleted\": {\"id\": n, \"title\": \"...\"}}.",
		Example:           "todos prehabit rm 7",
		Args:              exactly(1, "which one?"),
		ValidArgsFunction: a.aspirationArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			if !yes && !a.interactive() {
				return usagef("deleting needs a yes: pass --yes to delete without being asked")
			}
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			list, err := a.everything(ctx, s)
			if err != nil {
				return err
			}
			x, err := a.pickAspiration(list.Aspirations, args[0], "wish or pre-habit")
			if err != nil {
				return err
			}
			if !yes {
				ok, err := a.prompter().Confirm(fmt.Sprintf("Delete the %s #%s “%s” and all its history?", prehabit.StageName(x.Stage), num(x.ID), x.Title))
				if err != nil {
					return err
				}
				if !ok {
					fmt.Fprintln(a.Err, "Not deleted.")
					return &exitError{ExitInterrupted, errors.New("not deleted")}
				}
			}
			// Based on it as it was shown: if it changed since, it is not deleted.
			if err := s.Client.DeleteAspiration(ctx, x.ID, x.Rev); err != nil {
				return stale(err)
			}
			p := a.p()
			switch {
			case a.json:
				return p.Value(map[string]any{"deleted": map[string]any{"id": x.ID, "title": x.Title}})
			case p.Styled:
				fmt.Fprintf(p.W, "Deleted #%s %s\n", num(x.ID), x.Title)
			default:
				fmt.Fprintln(p.W, num(x.ID))
			}
			return nil
		},
	}
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "delete without asking")
	return cmd
}

// ---------- tuning and questions ----------

func (a *App) tuningCommand() *cobra.Command {
	var all bool
	cmd := &cobra.Command{
		Use:   "tuning",
		Short: "The settings behind wishes and pre-habits, and what feedback proposes",
		Long: "Every rule wishes and pre-habits follow is a setting: how many days a wish is\n" +
			"said on before it is tested, how long a round runs, the bar, and so on. Each\n" +
			"has a default, bounds and a history of changes with why. Answers to the app's\n" +
			"questions, together with what actually happened, become proposals: a change\n" +
			"of one step, with its evidence. Nothing changes until you accept it.\n\n" +
			"A change applies to rounds and promotions from then on, never to a round\n" +
			"already running.\n\n" +
			"For a pipe, a setting a line: key, value, default, how it is tuned (feedback,\n" +
			"learned or hand) and the value proposed, or -. With --json the output is the\n" +
			"API's own.",
		Example: "todos prehabit tuning\ntodos prehabit tuning set round.length 21 -m \"two weeks is too short for me\"\ntodos prehabit tuning accept round.length:up",
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 {
				return usagef("unknown command %q (see `todos prehabit tuning --help`)", args[0])
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.aspirations(cmd.Context())
			if err != nil {
				return err
			}
			t, raw, err := s.Client.Tuning(cmd.Context())
			if err != nil {
				return err
			}
			if a.json {
				return a.p().Value(raw)
			}
			a.p().Tuning(t, all)
			return nil
		},
	}
	cmd.Flags().BoolVarP(&all, "all", "a", false, "say what each setting controls, and list every change")
	cmd.AddCommand(a.tuningSetCmd(), a.tuningResetCmd(), a.tuningUndoCmd(), a.proposalCmd("accept"), a.proposalCmd("decline"), a.tuningAskCmd())
	return cmd
}

// tuned prints the result of a change to the settings: the API's answer with
// --json, else a line.
func (a *App) tuned(raw json.RawMessage, line string) error {
	if a.json {
		return a.p().Value(raw)
	}
	fmt.Fprintln(a.p().W, line)
	return nil
}

// settingValue reads what the user typed as a value of the setting's kind.
func settingValue(s *api.Setting, text string) (any, error) {
	text = strings.TrimSpace(text)
	switch s.Kind {
	case "bool":
		switch strings.ToLower(text) {
		case "true", "on", "yes":
			return true, nil
		case "false", "off", "no":
			return false, nil
		}
		return nil, usagef("%s is on or off (true or false)", s.Key)
	case "choice":
		return strings.ToLower(text), nil
	case "int":
		n, err := strconv.Atoi(text)
		if err != nil {
			return nil, usagef("%s is a whole number", s.Key)
		}
		return n, nil
	}
	if strings.HasSuffix(text, "%") || s.Unit == "share" || strings.HasPrefix(s.Unit, "share") {
		n, err := parseShare(text)
		if err != nil {
			return nil, usagef("%s: %v", s.Key, err)
		}
		return n, nil
	}
	n, err := strconv.ParseFloat(text, 64)
	if err != nil {
		return nil, usagef("%s is a number", s.Key)
	}
	return n, nil
}

func (a *App) tuningSetCmd() *cobra.Command {
	var reason string
	cmd := &cobra.Command{
		Use:   "set <key> <value>",
		Short: "Change a setting",
		Long: "Change a setting, with why (-m). The keys are listed by `todos prehabit tuning`.\n" +
			"Shares take a percent (75 or 75%) or a fraction from 0 to 1 (0.75; 1 is\n" +
			"100%); on/off settings take on or off.\n\n" +
			"With --json: {\"change\": {...}, \"tuning\": {...}}.",
		Example: "todos prehabit tuning set round.length 21 -m \"two weeks is too short\"\ntodos prehabit tuning set bar.minRate 75%\ntodos prehabit tuning set questions.paused on",
		Args:    exactly(2, "which setting, and its value?"),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			t, _, err := s.Client.Tuning(ctx)
			if err != nil {
				return err
			}
			setting := t.Setting(args[0])
			if setting == nil {
				keys := make([]string, len(t.Settings))
				for i, x := range t.Settings {
					keys[i] = x.Key
				}
				return &notFoundError{fmt.Sprintf("there is no setting %q. The settings: %s", args[0], strings.Join(keys, ", "))}
			}
			value, err := settingValue(setting, args[1])
			if err != nil {
				return err
			}
			after, raw, err := s.Client.SetParam(ctx, setting.Key, value, reason)
			if err != nil {
				return err
			}
			now := after.Setting(setting.Key)
			if now == nil || fmt.Sprint(now.Value) == fmt.Sprint(setting.Value) {
				return a.tuned(raw, fmt.Sprintf("%s is already %s.", setting.Key, setting.Shown))
			}
			return a.tuned(raw, fmt.Sprintf("%s: %s → %s.", setting.Key, setting.Shown, now.Shown))
		},
	}
	cmd.Flags().StringVarP(&reason, "message", "m", "", "why, kept in the setting's history")
	return cmd
}

func (a *App) tuningResetCmd() *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "reset [key]",
		Short: "Put a setting back to its default, or every setting",
		Long: "Put a setting back to its default. Without a key every setting goes back,\n" +
			"after asking (--yes doesn't ask, and is needed without a terminal).\n\n" +
			"With --json: {\"changes\": [...], \"tuning\": {...}}.",
		Example: "todos prehabit tuning reset round.length\ntodos prehabit tuning reset --yes",
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) > 1 {
				return usagef("reset one setting, or every one with no key")
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			key := ""
			if len(args) == 1 {
				key = args[0]
			}
			if key == "" && !yes {
				if !a.interactive() {
					return usagef("resetting every setting needs a yes: pass --yes")
				}
				ok, err := a.prompter().Confirm("Put every setting back to its default?")
				if err != nil {
					return err
				}
				if !ok {
					fmt.Fprintln(a.Err, "Nothing reset.")
					return &exitError{ExitInterrupted, errors.New("nothing reset")}
				}
			}
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			_, raw, err := s.Client.ResetParam(ctx, key)
			if err != nil {
				return err
			}
			var res struct {
				Changes []api.SettingChange `json:"changes"`
			}
			_ = json.Unmarshal(raw, &res)
			switch {
			case len(res.Changes) == 0 && key != "":
				return a.tuned(raw, key+" is already at its default.")
			case len(res.Changes) == 0:
				return a.tuned(raw, "Every setting is already at its default.")
			case key != "":
				c := res.Changes[0]
				return a.tuned(raw, fmt.Sprintf("%s: back to its default, %v (was %v).", c.Key, c.To, c.From))
			}
			return a.tuned(raw, fmt.Sprintf("%d settings back to their defaults.", len(res.Changes)))
		},
	}
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "reset every setting without asking")
	return cmd
}

func (a *App) tuningUndoCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "undo <change>",
		Short: "Take back a change to a setting",
		Long: "Take back a change to a setting, by its number in the history (`todos prehabit\n" +
			"tuning --all` lists them). The setting goes back to what it was before, and\n" +
			"that is itself a change in the history.\n\n" +
			"With --json: {\"change\": {...}, \"tuning\": {...}}.",
		Example: "todos prehabit tuning undo 4",
		Args:    exactly(1, "which change? Give its number"),
		RunE: func(cmd *cobra.Command, args []string) error {
			n, err := strconv.Atoi(strings.TrimPrefix(args[0], "#"))
			if err != nil {
				return usagef("give the change's number, from `todos prehabit tuning --all`")
			}
			s, err := a.aspirations(cmd.Context())
			if err != nil {
				return err
			}
			_, raw, err := s.Client.UndoChange(cmd.Context(), n)
			if err != nil {
				return err
			}
			var res struct {
				Change api.SettingChange `json:"change"`
			}
			_ = json.Unmarshal(raw, &res)
			return a.tuned(raw, fmt.Sprintf("Took back change %d: %s is %v again.", n, res.Change.Key, res.Change.To))
		},
	}
}

func (a *App) proposalCmd(decision string) *cobra.Command {
	short, long := "Apply a proposed change", "Apply a change the feedback loop proposes"
	if decision == "decline" {
		short, long = "Keep a setting as it is, declining a proposal", "Decline a proposal: the setting stays as it is, and the same change is not\nproposed again for two weeks"
	}
	return &cobra.Command{
		Use:     decision + " <proposal>",
		Short:   short,
		Long:    long + ". Proposals, with their evidence and ids, are listed by\n`todos prehabit tuning`.\n\nWith --json: the API's answer, with the settings as they now are.",
		Example: "todos prehabit tuning " + decision + " round.length:up",
		Args:    exactly(1, "which proposal? Give its id, from `todos prehabit tuning`"),
		RunE: func(cmd *cobra.Command, args []string) error {
			s, err := a.aspirations(cmd.Context())
			if err != nil {
				return err
			}
			t, raw, err := s.Client.DecideProposal(cmd.Context(), args[0], decision)
			if err != nil {
				return err
			}
			if decision == "decline" {
				return a.tuned(raw, "Kept as it is. It won't be proposed again for two weeks.")
			}
			key := strings.SplitN(args[0], ":", 2)[0]
			if setting := t.Setting(key); setting != nil {
				return a.tuned(raw, fmt.Sprintf("Applied: %s is now %s.", key, setting.Shown))
			}
			return a.tuned(raw, "Applied.")
		},
	}
}

func (a *App) tuningAskCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "ask <question> on|off",
		Short: "Stop asking a kind of question, or ask it again",
		Long: "Stop asking one kind of question, or start again. The kinds are listed under\n" +
			"Questions in `todos prehabit tuning`. To pause them all, set questions.paused.\n\n" +
			"With --json: {\"stopped\": [...]}.",
		Example: "todos prehabit tuning ask half off\ntodos prehabit tuning ask half on",
		Args:    exactly(2, "which kind of question, and on or off?"),
		RunE: func(cmd *cobra.Command, args []string) error {
			var asking bool
			switch strings.ToLower(args[1]) {
			case "on", "yes", "true":
				asking = true
			case "off", "no", "false":
			default:
				return usagef("say on or off")
			}
			s, err := a.aspirations(cmd.Context())
			if err != nil {
				return err
			}
			raw, err := s.Client.Asking(cmd.Context(), args[0], asking)
			if err != nil {
				return err
			}
			if asking {
				return a.tuned(raw, fmt.Sprintf("Asking %q questions again.", args[0]))
			}
			return a.tuned(raw, fmt.Sprintf("Stopped asking %q questions. `todos prehabit tuning ask %s on` asks them again.", args[0], args[0]))
		},
	}
}

// pickChoice reads an answer to a question: a choice's id, its number, the
// start of its label, or "notnow" or "stop".
func pickChoice(q *api.Question, typed string) (string, error) {
	t := strings.ToLower(strings.TrimSpace(typed))
	switch strings.ReplaceAll(t, " ", "") {
	case "notnow", "later", "dismiss":
		return "notnow", nil
	case "stop", "stopasking", "stopaskingthis":
		return "stop", nil
	}
	if q == nil {
		return t, nil
	}
	if n, err := strconv.Atoi(t); err == nil && n >= 1 && n <= len(q.Choices) {
		return q.Choices[n-1].ID, nil
	}
	var found []string
	for _, c := range q.Choices {
		if c.ID == t {
			return c.ID, nil
		}
		if t != "" && strings.HasPrefix(strings.ToLower(c.Label), t) {
			found = append(found, c.ID)
		}
	}
	if len(found) == 1 {
		return found[0], nil
	}
	ids := make([]string, len(q.Choices))
	for i, c := range q.Choices {
		ids[i] = c.ID
	}
	return "", usagef("answer one of: %s, notnow or stop", strings.Join(ids, ", "))
}

func (a *App) feedbackCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "feedback [question] [answer]",
		Short: "Answer the app's question about how pre-habits are going",
		Long: "The app asks the odd one-line question (at most one a day, unless the settings\n" +
			"say otherwise): whether a wish was the right one to start, whether a round was\n" +
			"the right length, whether yesterday was done or just not logged. Answers, with\n" +
			"what actually happened, tune the settings (see `todos prehabit tuning`).\n\n" +
			"Without arguments, on a terminal, it asks the question waiting, if there is\n" +
			"one; elsewhere it lists them, one a line: id and text. With a question's id and\n" +
			"an answer (its id, its number, or the start of its words), it answers. \"notnow\"\n" +
			"puts it off (twice, and it waits a week) and \"stop\" stops asking that kind.\n\n" +
			"With --json: the API's own.",
		Example: "todos prehabit feedback\ntodos prehabit feedback length:3:1 right\ntodos prehabit feedback empty:3:2025-11-28 notnow",
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) == 1 || len(args) > 2 {
				return usagef("give a question's id and the answer, or nothing (usage: %s)", cmd.UseLine())
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.aspirations(ctx)
			if err != nil {
				return err
			}
			due, raw, err := s.Client.Feedback(ctx)
			if err != nil {
				return err
			}
			p := a.p()
			var q *api.Question
			var choice string
			if len(args) == 2 {
				for i := range due.Due {
					if due.Due[i].ID == args[0] {
						q = &due.Due[i]
					}
				}
				if choice, err = pickChoice(q, args[1]); err != nil {
					return err
				}
				return a.answer(ctx, s, args[0], choice, q)
			}
			if !a.interactive() || len(due.Due) == 0 {
				if a.json {
					return p.Value(raw)
				}
				p.Questions(due)
				return nil
			}
			q = &due.Due[0]
			options := make([]string, 0, len(q.Choices)+2)
			for _, c := range q.Choices {
				options = append(options, c.Label)
			}
			options = append(options, "Not now", "Stop asking this")
			n, err := a.prompter().Choose(q.Text, options)
			if err != nil {
				return err
			}
			switch {
			case n < len(q.Choices):
				choice = q.Choices[n].ID
			case n == len(q.Choices):
				choice = "notnow"
			default:
				choice = "stop"
			}
			return a.answer(ctx, s, q.ID, choice, q)
		},
	}
	return cmd
}

// answer sends an answer and says what it did: noted, and anything it changed
// (a wish split in two, a day logged, a setting changed automatically).
func (a *App) answer(ctx context.Context, s *Session, question, choice string, q *api.Question) error {
	raw, err := s.Client.Answer(ctx, question, choice)
	if err != nil {
		return err
	}
	if a.json {
		return a.p().Value(raw)
	}
	w := a.p().W
	switch choice {
	case "notnow":
		fmt.Fprintln(w, "Not now: it will come back another day.")
		return nil
	case "stop":
		ask := strings.SplitN(question, ":", 2)[0]
		fmt.Fprintf(w, "Stopped asking this. `todos prehabit tuning ask %s on` asks it again.\n", ask)
		return nil
	}
	var res struct {
		Effect *struct {
			Split   *api.Aspiration `json:"split"`
			Attempt *api.Attempt    `json:"attempt"`
		} `json:"effect"`
		Applied []api.SettingChange `json:"applied"`
	}
	_ = json.Unmarshal(raw, &res)
	label := choice
	if q != nil {
		for _, c := range q.Choices {
			if c.ID == choice {
				label = c.Label
			}
		}
	}
	fmt.Fprintf(w, "Noted: “%s”.\n", label)
	if e := res.Effect; e != nil {
		if e.Split != nil {
			fmt.Fprintf(w, "Split: “%s” is a wish of its own now (#%s).\n", e.Split.Title, num(e.Split.ID))
		}
		if e.Attempt != nil {
			fmt.Fprintf(w, "Logged %s as %s.\n", e.Attempt.Day, e.Attempt.Outcome)
		}
	}
	for _, c := range res.Applied {
		fmt.Fprintf(w, "Changed %s: %v → %v, automatically. `todos prehabit tuning undo %d` takes it back.\n", c.Key, c.From, c.To, c.ID)
	}
	return nil
}
