#!/bin/sh
# build.sh - build the static site into out/ (incremental, via make).
# Kept for compatibility; the real build is the root Makefile.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
exec make -C "$root" "$@"
