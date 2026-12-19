#!/bin/sh
#
# build.sh - build the whole static site into out/.
#
# One command rebuilds everything the page needs:
#
#   src/build.sh            (or: cd src && ./build.sh)
#
# It orchestrates the other two build scripts when their output is missing
# (so a fresh checkout / clean out/ works):
#   - build-support.sh      -> out/support_fixed.a (patched libLLVMSupport.a)
#   - build-spirv-tools.sh  -> out/spirv-tools.{js,wasm}
#   - build-spirv-cross.sh  -> out/spirv-cross.{js,wasm}
# and then links the aclspv worker (`worker.c` + libclang + essential) into
# out/worker.{js,wasm}, copies the page sources into out/, and rebuilds
# out/headers/ + manifest.json.
#
# Force a full rebuild of the intermediates:
#   ACLSPV_REBUILD=1 ./build.sh
#
# Layout:
#   src/   hand-written sources (this script's directory): worker.c,
#          spv-glue.c, spvc-glue.c, index.html/compile.html/vfx.html,
#          app.js/vfx.js, worker-boot.js, spvclient.js/vfxclient.js,
#          smoke.mjs, build*.sh
#   out/   generated static site, served as-is by any static HTTP server:
#            index.html compile.html vfx.html             (copied from src)
#            app.js vfx.js worker-boot.js spvclient.js vfxclient.js
#            worker.js worker.wasm         (aclspv::essential + libclang)
#            spirv-tools.js .wasm          (SPIRV-Tools disassembler/validator)
#            spirv-cross.js .wasm          (SPIRV-Cross SPIR-V -> GLSL for vfx)
#            support_fixed.a               (patched libLLVMSupport.a)
#            headers/                      (device + clang headers + manifest)
#
# The heavy lifting is done by the emscripten build that already lives in
# `../essential/build-emc` (libclang + the llvm support archives, all built
# for wasm). This script links the worker against them into one static module.
#
# Environment overrides:
#   ACLSPV_EMC   path to essential/build-emc (default <playground>/essential/build-emc)
#   ACLSPV_SRC   path to essential (default <playground>/essential)
#   ACLSPV_OUT   site output dir (default <playground>/out)
#   ACLSPV_REBUILD=1  rebuild support_fixed.a / spirv-tools even if present
#
set -eu

src=$(cd "$(dirname "$0")" && pwd)
out=${ACLSPV_OUT:-"$src/../out"}
emc=${ACLSPV_EMC:-"$src/../../essential/build-emc"}
ess=${ACLSPV_SRC:-"$src/../../essential"}
rebuild=${ACLSPV_REBUILD:-0}

export ACLSPV_OUT="$out" ACLSPV_EMC="$emc" ACLSPV_SRC="$ess"

mkdir -p "$out"

# intermediate 1: patched libLLVMSupport.a (pins llvm's thread pool off)
if [ "$rebuild" = 1 ] || [ ! -f "$out/support_fixed.a" ]; then
	sh "$src/build-support.sh"
fi

# intermediate 2: SPIRV-Tools wasm (disassembly + validation)
if [ "$rebuild" = 1 ] || [ ! -f "$out/spirv-tools.js" ] || [ ! -f "$out/spirv-tools.wasm" ]; then
	sh "$src/build-spirv-tools.sh"
fi

# intermediate 3: SPIRV-Cross wasm (SPIR-V -> GLSL for the vfx page)
if [ "$rebuild" = 1 ] || [ ! -f "$out/spirv-cross.js" ] || [ ! -f "$out/spirv-cross.wasm" ]; then
	sh "$src/build-spirv-cross.sh"
fi

llvm_lib="$emc/Projects/llvm/llvm-project/llvm/lib"
clang_headers="${ACLSPV_CLANG_HEADERS:-/home/ae2f/Projects/llvm/llvm-project/clang/lib/Headers}"

# the feature defines the essential library was built with. the public
# headers branch on them (e.g. `enum ACLSPV_ID_` gains the narrow-float ids),
# so the worker MUST see the same set or the x_aclspv_ctx layout disagrees
# with the one the prebuilt archive was compiled for.
defs_file=$(mktemp)
trap 'rm -f "$defs_file"' EXIT
grep '^C_DEFINES' "$emc/CMakeFiles/aclspv-aclmem.dir/flags.make" \
	| cut -d= -f2- | sed 's/\\"/"/g' > "$defs_file"

# the prebuilt libclang is a shared library; link its own objects, which is
# what the CMake target packs into libclang.so.
libclang_objs=$(ls "$emc"/Projects/llvm/llvm-project/llvm/tools/clang/tools/libclang/CMakeFiles/libclang.dir/*.o)

# llvm's parallel thread pool calls pthread_create without a way to stop
# before construction; the patched archive pins `llvm::parallel::strategy` to
# one thread. `support_fixed.a` is built from libLLVMSupport.a with a single
# word patched (ThreadsRequested: 0 -> 1) so the pool never spawns a worker
# thread. built above by build-support.sh.
support_fixed=${ACLSPV_SUPPORT_FIXED:-"$out/support_fixed.a"}

inc=(
	-I"$ess/inc"
	-I"$ess/.submod/ae2f/Core/inc"
	-I"$emc/Projects/ae2f/Core/inc"
	-I"$ess/.submod/ae2f/Pat/inc"
	-I"$emc/3rdinc"
)

# shellcheck disable=SC2086
emcc -O2 "$src/worker.c" \
	$(cat "$defs_file") \
	"${inc[@]}" \
	-Wl,--start-group \
		$libclang_objs \
		"$llvm_lib"/libclang*.a \
		"$support_fixed" \
		$(ls "$llvm_lib"/libLLVM*.a | grep -v libLLVMSupport) \
		"$emc/libaclspv-essential.a" \
	-Wl,--end-group \
	-sMODULARIZE=1 \
	-sEXPORT_ES6=1 \
	-sEXPORT_NAME=createAclspvWorker \
	-sEXPORTED_RUNTIME_METHODS='["ccall","cwrap","FS","HEAPU8"]' \
	-sENVIRONMENT=worker,node \
	-sALLOW_MEMORY_GROWTH=1 \
	-sSTACK_SIZE=1048576 \
	-sFORCE_FILESYSTEM=1 \
	-sDEFAULT_TO_CXX=1 \
	-sEXPORTED_FUNCTIONS='["_worker_compile","_worker_free","_worker_word_count","_worker_word","_worker_selftest","_worker_lsp_open","_worker_lsp_dispose","_worker_lsp_check","_worker_lsp_hover","_worker_lsp_definition","_worker_lsp_completion","_malloc","_free"]' \
	-o "$out/worker.js"

# (`-sSTACK_SIZE=1MB`: emscripten's default 64KB stack overflows inside
# aclspv's recursive C expression walker on large shaders such as logo.c,
# which traps as "memory access out of bounds")

# the static page (copied as-is into the site root)
cp "$src/index.html" "$src/compile.html" "$src/vfx.html" \
   "$src/app.js" "$src/vfx.js" \
   "$src/worker-boot.js" "$src/spvclient.js" "$src/vfxclient.js" "$src/hl.js" \
   "$src/lspclient.js" "$src/lspui.js" "$src/settings.js" "$src/vim.js" \
   "$src/favicon.ico" "$src/favicon-32.png" "$src/favicon-192.png" \
   "$src/favicon-512.png" "$src/apple-touch-icon.png" \
   "$out/"

# licenses: copy the essential LICENSE and render the per-project licenses
# page; each bundled project's text is taken from its local checkout/install
# when present (gen-license.py falls back to a link otherwise).
cp "$ess/LICENSE" "$out/LICENSE"
llvm_license="$clang_headers/../../LICENSE.TXT"
spv_tools_license="${ACLSPV_SPIRV_TOOLS_SRC:-/tmp/SPIRV-Tools}/LICENSE"
spv_cross_license="${ACLSPV_SPIRV_CROSS_SRC:-/tmp/SPIRV-Cross}/LICENSE"
spv_headers_license="$ess/.submod/KhronosGroup/SPIRV-Headers/LICENSE"
emcc_dir=$(dirname "$(command -v emcc 2>/dev/null || echo /usr/lib/emscripten/emcc)")
emcc_license="$emcc_dir/LICENSE"
python3 "$src/gen-license.py" "$out/license.html" \
	"essential=$ess/LICENSE" \
	"llvm=$llvm_license" \
	"spirv-tools=$spv_tools_license" \
	"spirv-cross=$spv_cross_license" \
	"spirv-headers=$spv_headers_license" \
	"emscripten=$emcc_license"

# vfx examples: the aclspv example shader sources
rm -rf "$out/examples"
mkdir -p "$out/examples"
cp "$ess/rsc/example/vk-sdl/triangle-mono.c" "$out/examples/"
cp "$ess/rsc/example/vk-sdl/triangle-eyes.c" "$out/examples/"
cp "$ess/rsc/example/vk/logo.c" "$out/examples/"

# mount tree the page loads into the wasm VFS:
#   out/headers/aclspv/  device headers     -> /playground/aclspv-inc
#   out/headers/spirv/   SPIR-V enumerants  -> /playground/aclspv-inc
#   out/headers/clang/   clang builtins     -> /lib/clang/24
rm -rf "$out/headers"
mkdir -p "$out/headers/aclspv" "$out/headers/clang"
cp -r "$ess/rsc/inc/aclspv/." "$out/headers/aclspv/"
cp -r "$emc/3rdinc/spirv" "$out/headers/spirv"
cp -r "$clang_headers/." "$out/headers/clang/"

# file list for worker-boot.js to fetch
python3 - "$out/headers" > "$out/headers/manifest.json" <<'EOF'
import json, os, sys
root = sys.argv[1]
names = []
for dirpath, _, files in os.walk(root):
    for f in files:
        p = os.path.relpath(os.path.join(dirpath, f), root)
        if p != 'manifest.json':
            names.append(p.replace(os.sep, '/'))
print(json.dumps(sorted(names)))
EOF

echo "built $out/worker.js + worker.wasm + headers/ + page"
