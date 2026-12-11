// The todos command: the Todos app's list, from the terminal.
package main

import (
	_ "embed"
	"os"
	"strings"

	"todos/internal/buildinfo"
	"todos/internal/cli"
)

// VERSION is what a build that build.sh didn't stamp reports, with the commit
// Go recorded. build.sh stamps the app's version and the commit
// (internal/buildinfo), which `todos --version` prints.
//
//go:embed VERSION
var version string

func main() {
	os.Exit(cli.Main(buildinfo.String(strings.TrimSpace(version))))
}
