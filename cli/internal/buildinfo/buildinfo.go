// Package buildinfo is the version todos and todosd report, stamped by
// build.sh so that an installed build can be told apart (G-045):
//
//	go build -ldflags "-X todos/internal/buildinfo.version=1.12.0 -X todos/internal/buildinfo.commit=5332631" …
//
// version is the app's, from package.json; commit is `git describe --exclude='*'
// --always --dirty`. Together they read "1.12.0+5332631": the dotted numbers
// are what version checks compare, and what follows "+" is ignored by them.
package buildinfo

import (
	"runtime/debug"
	"strings"
)

// Set with -ldflags -X; empty in a plain `go build` or `go test`.
var (
	version string
	commit  string
)

// String is the version, with the commit after a "+". An unstamped build
// reports fallback, and the commit Go recorded, if it recorded one.
func String(fallback string) string {
	v := strings.TrimSpace(version)
	if v == "" {
		v = fallback
	}
	c := strings.TrimSpace(commit)
	if c == "" {
		c = vcsCommit()
	}
	if c == "" || strings.Contains(v, "+") {
		return v
	}
	return v + "+" + c
}

// vcsCommit is the commit `go build` recorded from the checkout, if any.
func vcsCommit() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return ""
	}
	var rev string
	var dirty bool
	for _, s := range info.Settings {
		switch s.Key {
		case "vcs.revision":
			rev = s.Value
		case "vcs.modified":
			dirty = s.Value == "true"
		}
	}
	if len(rev) > 7 {
		rev = rev[:7]
	}
	if rev != "" && dirty {
		rev += "-dirty"
	}
	return rev
}
