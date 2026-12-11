// todosd keeps this device's copy of the list (docs/SYNC.md, section 17):
// its own log, the fold of every device's events, and the sync with the hub.
// The todos command talks to it on a socket only this user can open.
//
//	todosd                                  as the systemd user unit runs it
//	todosd --foreground --data <dir> --socket <path>   for tests
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // the zone rules, for a machine without them

	"todos/internal/buildinfo"
	"todos/internal/hubsync"
	"todos/internal/server"
	"todos/internal/store"
)

// version is the app's version and the commit, stamped by build.sh
// (internal/buildinfo), which `todosd --version` prints.
var version = buildinfo.String("dev")

func main() {
	os.Exit(run())
}

func run() int {
	home, _ := os.UserHomeDir()
	base := filepath.Join(home, ".todos")
	data := flag.String("data", filepath.Join(base, "data"), "the folder the history is kept in")
	socket := flag.String("socket", filepath.Join(base, "todos.sock"), "the socket to answer on")
	name := flag.String("name", "", `what this device is called in the activity ("laptop"), when it is new`)
	flag.Bool("foreground", false, "log to the terminal (it always runs in the foreground; systemd keeps it)")
	showVersion := flag.Bool("version", false, "print the version and stop")
	allowLoopback := flag.Bool("allow-loopback", os.Getenv("TODOSD_ALLOW_LOOPBACK") == "1", "let plain HTTP reach this machine (tests)")
	flag.Parse()
	if *showVersion {
		fmt.Println("todosd " + version)
		return 0
	}
	if err := serve(*data, *socket, *name, *allowLoopback); err != nil {
		fmt.Fprintln(os.Stderr, "todosd: "+err.Error())
		return 1
	}
	return 0
}

func serve(data, socket, name string, allowLoopback bool) error {
	if err := os.MkdirAll(filepath.Dir(socket), 0o700); err != nil {
		return err
	}
	// One todosd per socket: a second one would answer from a second fold.
	if c, err := net.DialTimeout("unix", socket, time.Second); err == nil {
		c.Close()
		return fmt.Errorf("already running on %s", socket)
	}
	pidFile := socket + ".pid"
	if raw, err := os.ReadFile(pidFile); err == nil {
		if pid, _ := strconv.Atoi(strings.TrimSpace(string(raw))); pid > 0 && pid != os.Getpid() && alive(pid) {
			return fmt.Errorf("already running (pid %d), though its socket doesn't answer", pid)
		}
	}
	if err := os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err != nil {
		return err
	}
	defer os.Remove(pidFile)

	if name == "" {
		name = store.ShortName()
	}
	s, err := store.Open(data, name)
	if err != nil {
		return err
	}
	sync := hubsync.New(s, "this laptop")
	sync.AllowLoopback = allowLoopback
	srv := server.New(s, sync, version)
	s.OnChange = func(touched map[string]bool, own bool) {
		srv.Changed(touched)
		if own {
			sync.Poke()
		}
	}
	sync.OnSynced = srv.Synced

	os.Remove(socket) // a socket left by one that stopped without cleaning up
	ln, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	if err := os.Chmod(socket, 0o600); err != nil {
		ln.Close()
		return err
	}
	defer os.Remove(socket)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	sync.Start()
	defer sync.Stop()
	go srv.RemindEvery(ctx, time.Minute)

	h := &http.Server{Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		h.Shutdown(shut) //nolint:errcheck
	}()
	fmt.Fprintf(os.Stderr, "todosd %s: %s, device %s, on %s\n", version, data, s.Device.ID, socket)
	if err := h.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func alive(pid int) bool {
	p, err := os.FindProcess(pid)
	return err == nil && p.Signal(syscall.Signal(0)) == nil
}
