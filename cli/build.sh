#!/bin/sh
# Builds the todos command.
#
#   ./build.sh        the macOS arm64 binary the Todos app carries inside it,
#                     at dist/todos-darwin-arm64. This is what `npm run dist` runs.
#   ./build.sh all    that, plus standalone binaries for Linux (amd64 and arm64),
#                     for machines that reach the Mac over the tailnet, and
#                     todosd for them (dist/todosd-linux-*), which keeps their
#                     own copy of the list and syncs it with the Mac.
#   ./build.sh linux/arm64   just one platform (todos, and todosd on Linux):
#                     what a Linux machine runs to build its own from a clone.
#
# Every binary is stamped with the app's version (package.json) and the commit
# (git describe), so `todos --version` and `todosd --version` say which build
# is installed: "todos version 1.12.0+5332631".
#
# Every binary is static (no cgo) and needs nothing installed to run. All of
# them are cross-compiled here; only Go is needed.
set -eu
cd "$(dirname "$0")"

if ! command -v go >/dev/null 2>&1; then
  echo "Go was not found. Install it (https://go.dev/dl, or: brew install go) and run this again." >&2
  exit 1
fi

targets="darwin/arm64"
case "${1:-}" in
  "") ;;
  all) targets="darwin/arm64 linux/amd64 linux/arm64" ;;
  */*) targets=$1 ;;
  *) echo "usage: ./build.sh [all | <os>/<arch>]" >&2; exit 2 ;;
esac

version=$(sed -n 's/^  "version": "\([^"]*\)",*$/\1/p' ../package.json | head -n 1)
if [ -z "$version" ]; then
  echo "The app's version wasn't found in ../package.json." >&2
  exit 1
fi
commit=$(git describe --always --dirty --exclude='*' 2>/dev/null || true)
stamp="-s -w -X todos/internal/buildinfo.version=$version -X todos/internal/buildinfo.commit=$commit"
echo "version $version+$commit"

mkdir -p dist
for target in $targets; do
  os=${target%/*}
  arch=${target#*/}
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$stamp" -o "dist/todos-$os-$arch" .
  echo "built dist/todos-$os-$arch"
  if [ "$os" = linux ]; then
    CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$stamp" -o "dist/todosd-$os-$arch" ./cmd/todosd
    echo "built dist/todosd-$os-$arch"
  fi
done
