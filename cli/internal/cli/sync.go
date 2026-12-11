package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"todos/internal/api"
	"todos/internal/queue"
)

// Sync, as a device sees it (docs/SYNC.md): this laptop keeps its own copy
// of the list in todosd, and trades changes with the Mac, which numbers them.
// And what sync brings with it everywhere: conflict copies, and deleted
// tasks that can be restored.

func (a *App) syncCommands() []*cobra.Command {
	return []*cobra.Command{a.syncCmd(), a.copiesCmd(), a.deletedCmd(), a.restoreCmd()}
}

// device connects, and refuses unless the profile reaches a todosd on this
// machine: the sync commands are about this device's own copy.
func (a *App) device(ctx context.Context) (*Session, error) {
	s, err := a.connect(ctx)
	if err != nil {
		return nil, err
	}
	if s.Info.Role != "device" {
		where := fmt.Sprintf("the %q profile reaches the Mac itself, which every device syncs with", s.Profile.Name)
		if s.Profile.Local {
			where = "this is the Mac, which every device syncs with: see Todos → Sync in the app"
		}
		return nil, &profileError{"sync is set up on each device's own todosd, and " + where}
	}
	return s, nil
}

// syncLine prints the status line, and what is worth knowing beyond it.
func (a *App) syncLine(st *api.SyncStatus) error {
	if a.json {
		return a.p().Value(st)
	}
	fmt.Fprintln(a.Out, st.Line)
	return nil
}

func (a *App) syncCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "sync",
		Short: "Sync this laptop's list with the Mac now",
		Long: "Sync this laptop's copy of the list with the Mac now. todosd also syncs by\n" +
			"itself every five minutes, and a second after each change; while the Mac\n" +
			"can't be reached it tries again after 30 seconds, then less and less often, up\n" +
			"to every 30 minutes, asking the Mac's /health every 30 seconds meanwhile and\n" +
			"syncing as soon as it answers. Changes made meanwhile are kept here and sent when it\n" +
			"can. Tasks made here are numbered ~1, ~2, … until the Mac numbers them.\n\n" +
			"With --json, the status: {\"state\", \"hub\", \"lastSync\", \"toSend\", \"conflicts\",\n" +
			"\"problem\", \"line\", …} (docs/SYNC.md, section 15).",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.device(cmd.Context())
			if err != nil {
				return err
			}
			st, err := s.Client.SyncNow(cmd.Context())
			if err != nil {
				return err
			}
			if err := a.syncLine(st); err != nil {
				return err
			}
			if st.State == "off" && !a.json {
				a.p().Note("sync isn't set up: todos sync setup <the Mac's address>")
			}
			return nil
		},
	}
	cmd.AddCommand(a.syncSetupCmd(), a.syncStatusCmd(), a.syncRepairCmd(), a.syncOffCmd())
	return cmd
}

func (a *App) syncStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show how sync stands",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.device(cmd.Context())
			if err != nil {
				return err
			}
			st, err := s.Client.SyncStatus(cmd.Context())
			if err != nil {
				return err
			}
			if a.json {
				return a.p().Value(st)
			}
			fmt.Fprintln(a.Out, st.Line)
			show := func(label, value string) {
				if value != "" {
					fmt.Fprintf(a.Out, "%-12s%s\n", label, value)
				}
			}
			show("device", st.Device)
			show("Mac", st.Hub)
			if st.LastSync != "" {
				show("synced", a.p().When(st.LastSync))
			}
			if st.State == "offline" && st.NextTry != "" {
				show("next try", a.p().When(st.NextTry))
			}
			if st.ToSend > 0 {
				show("to send", strconv.Itoa(st.ToSend)+" changes")
			}
			if st.Unnumbered > 0 {
				show("unnumbered", fmt.Sprintf("%d (the Mac numbers them at the next sync)", st.Unnumbered))
			}
			if st.LastError != "" {
				when := ""
				if st.LastErrorAt != "" {
					when = a.p().When(st.LastErrorAt) + ": "
				}
				show("last error", when+st.LastError)
			}
			if st.Conflicts > 0 {
				fmt.Fprintln(a.Out, "See the conflict copies with `todos copies`.")
			}
			return nil
		},
	}
}

func (a *App) syncSetupCmd() *cobra.Command {
	var tokenStdin bool
	cmd := &cobra.Command{
		Use:   "setup <address>",
		Short: "Sync this laptop with the Mac at an address",
		Long: "Sync this laptop with Todos on the Mac, over your tailnet. The address is the\n" +
			"one in Todos → Remote Access. The token is asked for here without being shown,\n" +
			"never taken as an argument; pipe it in with --token-stdin in a script. The\n" +
			"access token is traded for one of this laptop's own, kept in todosd's\n" +
			"sync/token, which only you can read.\n\n" +
			"The first sync takes the Mac's whole list. Changes saved for a profile with the\n" +
			"same address while the Mac couldn't be reached (`todos queue`) are then made\n" +
			"here, and sync to the Mac from here.",
		Example: "todos sync setup https://my-mac.my-tailnet.ts.net\npass show todos | todos sync setup https://my-mac.my-tailnet.ts.net --token-stdin",
		Args:    exactly(1, "which Mac? Give its address, as shown in Todos → Remote Access"),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			// todosd checks the address: HTTPS, or plain HTTP to a tailnet address.
			address := hubAddress(args[0])
			var token string
			var err error
			switch {
			case tokenStdin:
				b, err := io.ReadAll(io.LimitReader(a.In, 64*1024))
				if err != nil {
					return err
				}
				token = strings.TrimSpace(string(b))
			case a.interactive():
				if token, err = a.prompter().Secret("Access token", "On the Mac: Todos → Remote Access → Copy Access Token"); err != nil {
					return err
				}
			default:
				return usagef("the access token is needed: pipe it in with --token-stdin")
			}
			if _, linkToken, ok := pairingLink(token); ok {
				token = linkToken
			}
			if token == "" {
				return usagef("the access token is empty")
			}
			s, err := a.device(ctx)
			if err != nil {
				return err
			}
			st, err := s.Client.SyncSetup(ctx, address, token)
			if err != nil {
				var refused *api.Error
				if errors.As(err, &refused) && refused.Code == "token_refused" {
					return &exitError{ExitAuth, errors.New(refused.Message)}
				}
				return err
			}
			replayed, left := a.replayQueue(ctx, s, address)
			if a.json {
				return a.p().Value(map[string]any{"status": st, "replayed": replayed, "left": left})
			}
			fmt.Fprintf(a.Out, "This laptop now syncs with %s.\n", address)
			fmt.Fprintln(a.Out, st.Line)
			if replayed > 0 {
				fmt.Fprintf(a.Out, "Made %s saved while the Mac couldn't be reached; they sync from here.\n", count(replayed, "change"))
			}
			if left > 0 {
				fmt.Fprintf(a.Out, "%s couldn't be made here: see `todos queue`.\n", count(left, "saved change"))
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&tokenStdin, "token-stdin", false, "read the access token from standard input")
	return cmd
}

// replayQueue makes, in this device's own service, the changes saved for a
// remote profile that reaches the same Mac. From now on they go to the Mac
// with everything else made here.
func (a *App) replayQueue(ctx context.Context, s *Session, address string) (made, left int) {
	cfg, _, err := a.resolve()
	if err != nil {
		return 0, 0
	}
	for _, name := range cfg.Names() {
		p := cfg.Profiles[name]
		if hubAddress(p.URL) != address {
			continue
		}
		q := a.queueFor(name)
		unlock, err := q.Lock(ctx, "send", 10*time.Second)
		if err != nil {
			continue
		}
		items, _ := q.List()
		for _, it := range items {
			if !it.Waiting() {
				continue
			}
			ch, err := it.Change()
			if err == nil {
				_, err = s.Client.Send(ctx, ch)
			}
			var refused *api.Error
			switch {
			case err == nil:
				_ = q.Sent(ctx, it)
				made++
			case errors.As(err, &refused):
				_ = q.Refuse(ctx, it, queue.Refusal{Status: refused.Status, Code: refused.Code, Message: refused.Error(), At: time.Now()})
				left++
			default:
				left++
			}
		}
		unlock()
	}
	return made, left
}

// hubAddress is an address as todosd keeps it: with its scheme, without a
// trailing slash.
func hubAddress(raw string) string {
	address := strings.TrimRight(strings.TrimSpace(raw), "/")
	if !strings.Contains(address, "://") {
		address = "https://" + address
	}
	return address
}

func (a *App) syncRepairCmd() *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "repair",
		Short: "Say what stopped sync, and put it right",
		Long: "When sync has stopped, say why and what repair would do; with --yes, do it.\n" +
			"Repair backs up this laptop's history first, in todosd's data folder under\n" +
			"backups/. It handles a laptop restored from a backup (the Mac has more of its\n" +
			"own changes than it does), a copied laptop (it becomes a device of its own),\n" +
			"a log that differs from the Mac's (the Mac's is taken), and a clock that ran\n" +
			"ahead (its changes are stamped again).",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.device(cmd.Context())
			if err != nil {
				return err
			}
			if !yes && a.interactive() {
				plan, err := s.Client.SyncRepair(cmd.Context(), false)
				if err != nil {
					return err
				}
				if plan.Problem == nil {
					return a.repairDone(plan)
				}
				a.repairPlan(plan)
				ok, err := a.prompter().Confirm("Repair now?")
				if err != nil || !ok {
					return err
				}
				yes = true
			}
			res, err := s.Client.SyncRepair(cmd.Context(), yes)
			if err != nil {
				return err
			}
			if a.json {
				return a.p().Value(res)
			}
			if res.Problem == nil || res.Done {
				return a.repairDone(res)
			}
			a.repairPlan(res)
			fmt.Fprintln(a.Out, "Run `todos sync repair --yes` to do it.")
			return nil
		},
	}
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "repair without asking")
	return cmd
}

func (a *App) repairPlan(r *api.Repair) {
	fmt.Fprintf(a.Out, "%s.\n", strings.TrimSuffix(r.Problem.Message, "."))
	for _, step := range r.Plan {
		fmt.Fprintf(a.Out, "  • %s\n", step)
	}
}

func (a *App) repairDone(r *api.Repair) error {
	if a.json {
		return a.p().Value(r)
	}
	switch {
	case r.Problem == nil:
		fmt.Fprintln(a.Out, "Nothing to repair.")
	default:
		fmt.Fprintln(a.Out, "Repaired.")
		if r.Backup != "" {
			fmt.Fprintf(a.Out, "The history before it is in %s.\n", a.tildify(r.Backup))
		}
	}
	if r.Status != nil {
		fmt.Fprintln(a.Out, r.Status.Line)
	}
	return nil
}

func (a *App) syncOffCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "off",
		Short: "Stop syncing (the list here stays)",
		Long: "Stop syncing with the Mac and forget this laptop's token. The list here stays,\n" +
			"and so does its history; `todos sync setup` takes up where it left off.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.device(cmd.Context())
			if err != nil {
				return err
			}
			st, err := s.Client.SyncOff(cmd.Context())
			if err != nil {
				return err
			}
			return a.syncLine(st)
		},
	}
}

// ---------- conflict copies ----------

func (a *App) copiesCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "copies [task [show <n> | keep <n> | keep current | drop <n>]]",
		Short: "List and settle conflict copies",
		Long: "When two devices change a task's title or notes without knowing of each other,\n" +
			"the later change wins and the value it replaced is kept as a conflict copy.\n\n" +
			"  todos copies                the tasks that have copies\n" +
			"  todos copies 19             a task's copies\n" +
			"  todos copies 19 show 2      one copy in full\n" +
			"  todos copies 19 keep 2      make copy 2 the value, and drop that field's copies\n" +
			"  todos copies 19 keep current  keep the values and drop the copies\n" +
			"  todos copies 19 drop 2      drop copy 2",
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) == 2 || len(args) > 3 {
				return usagef("usage: %s", cmd.UseLine())
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			s, err := a.connect(ctx)
			if err != nil {
				return err
			}
			if s.Info.APIVersion.Revision < api.SyncRevision {
				return tooOld(s, "conflict copies")
			}
			if len(args) == 0 {
				return a.listCopies(ctx, s)
			}
			id, err := a.taskID(ctx, s, args[0])
			if err != nil {
				return err
			}
			t, err := s.Client.Get(ctx, id)
			if err != nil {
				return err
			}
			if len(args) == 1 {
				return a.showCopies(t)
			}
			verb, which := args[1], args[2]
			if verb == "keep" && which == "current" {
				fields := map[string]bool{}
				for _, c := range t.Conflicts {
					fields[c.Field] = true
				}
				if len(fields) == 0 {
					return &notFoundError{fmt.Sprintf("#%s has no conflict copies", api.Ref(t.ID))}
				}
				var res *api.TaskResult
				for _, field := range []string{"title", "notes"} {
					if fields[field] {
						if res, err = s.Client.KeepCurrent(ctx, t.ID, field); err != nil {
							return err
						}
					}
				}
				return a.settled(res, "Kept the current values of")
			}
			n, err := strconv.Atoi(which)
			if err != nil {
				return usagef("which copy? Give its number (see `todos copies %s`)", args[0])
			}
			var copy *api.ConflictCopy
			for i := range t.Conflicts {
				if t.Conflicts[i].ID == n {
					copy = &t.Conflicts[i]
				}
			}
			if copy == nil {
				return &notFoundError{fmt.Sprintf("#%s has no conflict copy %d", api.Ref(t.ID), n)}
			}
			switch verb {
			case "show":
				if a.json {
					return a.p().Value(copy)
				}
				fmt.Fprintf(a.Out, "%s %d of #%s, %s\n%s\n", copy.Field, copy.ID, api.Ref(t.ID), a.copyFrom(*copy), copy.Value)
				return nil
			case "keep", "drop":
				res, err := s.Client.SettleCopy(ctx, t.ID, n, verb == "keep")
				if err != nil {
					return err
				}
				if verb == "keep" {
					return a.settled(res, fmt.Sprintf("Kept copy %d of", n))
				}
				return a.settled(res, fmt.Sprintf("Dropped copy %d of", n))
			}
			return usagef("show, keep or drop, not %q", verb)
		},
	}
}

func (a *App) copyFrom(c api.ConflictCopy) string {
	where := c.Device
	if c.Via != "" {
		where = c.Via
	}
	if where == "" {
		where = "another device"
	}
	return fmt.Sprintf("from %s, %s", where, a.p().When(c.At))
}

func (a *App) listCopies(ctx context.Context, s *Session) error {
	list, err := s.Client.ListAll(ctx, api.ListOptions{Status: "all"})
	if err != nil {
		return err
	}
	var with []api.Task
	for _, t := range list.Tasks {
		if t.Copies > 0 {
			with = append(with, t)
		}
	}
	if a.json {
		if with == nil {
			with = []api.Task{}
		}
		return a.p().Value(with)
	}
	if len(with) == 0 {
		fmt.Fprintln(a.Out, "No task has a conflict copy.")
		return nil
	}
	for _, t := range with {
		fmt.Fprintf(a.Out, "#%-5s %-40s %s\n", api.Ref(t.ID), oneLineTitle(t.Title), copies(t.Copies))
	}
	return nil
}

func (a *App) showCopies(t *api.Task) error {
	if a.json {
		list := t.Conflicts
		if list == nil {
			list = []api.ConflictCopy{}
		}
		return a.p().Value(list)
	}
	if len(t.Conflicts) == 0 {
		fmt.Fprintf(a.Out, "#%s has no conflict copies.\n", api.Ref(t.ID))
		return nil
	}
	fmt.Fprintf(a.Out, "#%s %s\n", api.Ref(t.ID), oneLineTitle(t.Title))
	for _, c := range t.Conflicts {
		value := oneLineTitle(c.Value)
		if r := []rune(value); len(r) > 60 {
			value = string(r[:59]) + "…"
		}
		fmt.Fprintf(a.Out, "  %d  %-5s %q  %s\n", c.ID, c.Field, value, a.copyFrom(c))
	}
	fmt.Fprintf(a.Out, "Settle with: todos copies %s keep <n> | keep current | drop <n>\n", api.Ref(t.ID))
	return nil
}

func (a *App) settled(res *api.TaskResult, verb string) error {
	if res == nil {
		return nil
	}
	if a.json {
		return a.p().Value(res.Task)
	}
	left := len(res.Task.Conflicts)
	fmt.Fprintf(a.Out, "%s #%s %s (%s left).\n", verb, api.Ref(res.Task.ID), oneLineTitle(res.Task.Title), copies(left))
	return nil
}

func tooOld(s *Session, feature string) error {
	return &api.VersionError{AppTooOld: true, Feature: feature, Have: strconv.Itoa(s.Info.APIVersion.Revision), Need: strconv.Itoa(api.SyncRevision)}
}

func copies(n int) string {
	if n == 1 {
		return "1 copy"
	}
	return strconv.Itoa(n) + " copies"
}

func oneLineTitle(s string) string { return strings.Join(strings.Fields(s), " ") }

// ---------- deleted tasks ----------

func (a *App) deletedCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "deleted",
		Short: "List deleted tasks, newest first",
		Long: "List the deleted tasks, newest first, to restore one with `todos restore`.\n" +
			"A task deleted on one device while it was being changed on another says how many\n" +
			"changes were made to it after; restoring it brings them back too.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			s, err := a.connect(cmd.Context())
			if err != nil {
				return err
			}
			if s.Info.APIVersion.Revision < api.SyncRevision {
				return tooOld(s, "deleted tasks")
			}
			list, err := s.Client.Deleted(cmd.Context())
			if err != nil {
				return err
			}
			if a.json {
				if list == nil {
					list = []api.Deleted{}
				}
				return a.p().Value(list)
			}
			if len(list) == 0 {
				fmt.Fprintln(a.Out, "Nothing has been deleted.")
				return nil
			}
			for _, d := range list {
				line := fmt.Sprintf("#%-5s %-40s deleted %s", api.Ref(d.ID), oneLineTitle(d.Title), a.p().When(d.DeletedAt))
				if d.Via != "" {
					line += " · " + d.Via
				}
				if d.Edits > 0 {
					line += fmt.Sprintf(" · %s made elsewhere after", count(d.Edits, "change"))
				}
				fmt.Fprintln(a.Out, line)
			}
			return nil
		},
	}
}

func (a *App) restoreCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "restore <task>",
		Short: "Bring back a deleted task",
		Long:  "Bring back a deleted task with its number, by the number `todos deleted` shows.",
		Args:  exactly(1, "which task? Give its number from `todos deleted`"),
		RunE: func(cmd *cobra.Command, args []string) error {
			s, err := a.connect(cmd.Context())
			if err != nil {
				return err
			}
			ref := strings.TrimPrefix(strings.TrimSpace(args[0]), "#")
			var id int
			if m := provRE.FindStringSubmatch(ref); m != nil {
				n, _ := strconv.Atoi(m[1])
				id = -n
			} else if id, err = strconv.Atoi(ref); err != nil {
				return usagef("give the deleted task's number, as `todos deleted` shows it")
			}
			res, err := s.Client.Restore(cmd.Context(), id)
			if err != nil {
				return err
			}
			a.p().Changed("Restored", &res.Task)
			return nil
		},
	}
}
