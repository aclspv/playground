#!/bin/sh
# build-spirv-tools.sh - build spirv-tools wasm (incremental, via make).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
exec make -C "$root" spirv-tools "$@"
