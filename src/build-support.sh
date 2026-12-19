#!/bin/sh
#
# build-support.sh - produce support_fixed.a from the emscripten build's
# libLLVMSupport.a with `llvm::parallel::strategy.ThreadsRequested` pinned
# to 1.
#
# Why: LLVM's `parallel` thread pool builds a `ThreadPoolExecutor` the first
# time `llvm::parallel::getThreadCount()` / `parallelFor()` is reached, and
# its constructor spawns a `std::thread` unconditionally. Under emscripten
# there is no `pthread_create` for the prebuilt objects, so libclang aborts
# with "pthread_create failed". `TaskGroup`/`parallelFor` short-circuit
# when `strategy.ThreadsRequested == 1`, so pinning that word in the archive
# avoids ever constructing the pool.
#
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out=${ACLSPV_OUT:-"$here/../out"}
emc=${ACLSPV_EMC:-"$here/../../essential/build-emc"}
mkdir -p "$out"

lib="$emc/Projects/llvm/llvm-project/llvm/lib/libLLVMSupport.a"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# extract the whole archive, then patch the one member in place.
(cd "$tmp" && ar x "$lib")

# Parallel.cpp.o is a wasm relocatable. The strategy global is initialised
# by a data segment: `00 41 08 0b 08 <8 bytes>` (active segment at address 8,
# 8 bytes: ThreadsRequested=0, UseHyperThreads=1, ...). Patch its first
# word from 0 to 1.
python3 - "$tmp/Parallel.cpp.o" <<'EOF'
import sys
p = sys.argv[1]
d = bytearray(open(p, 'rb').read())
pat = bytes.fromhex('0041080b0800000000')
i = d.find(pat)
if i < 0:
    sys.exit("parallel strategy data segment not found")
d[i + 5:i + 9] = (1).to_bytes(4, 'little')
open(p, 'wb').write(d)
print("patched Parallel.cpp.o: ThreadsRequested 0 -> 1")
EOF

# rebuild the archive from the patched members.
rm -f "$out/support_fixed.a"
(cd "$tmp" && ar rcs "$out/support_fixed.a" *.o)

echo "wrote $out/support_fixed.a"
