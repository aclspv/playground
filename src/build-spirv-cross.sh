#!/bin/sh
# build-spirv-cross.sh - build spirv-cross wasm (incremental, via make).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
exec make -C "$root" spirv-cross "$@"
