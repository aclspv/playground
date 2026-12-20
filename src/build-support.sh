#!/bin/sh
# build-support.sh - build out/support_fixed.a (incremental, via make).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
exec make -C "$root" support "$@"
