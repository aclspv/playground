#!/bin/sh
#
# build-spirv-tools.sh - build the wasm SPIRV-Tools disassembler/validator
# used by the playground page.
#
# Clones KhronosGroup/SPIRV-Tools (if missing), configures it for emscripten
# with the SPIRV-Headers vendored in the aclspv submodule, and builds our
# small C glue (`spv-glue.c`) against the static core library into
# spirv-tools.js / spirv-tools.wasm next to this script.
#
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out=${ACLSPV_OUT:-"$here/../out"}
src=${ACLSPV_SPIRV_TOOLS_SRC:-/tmp/SPIRV-Tools}
bld=${ACLSPV_SPIRV_TOOLS_BUILD:-/tmp/spv-emc-build}
essential=${ACLSPV_SRC:-"$here/../../essential"}
headers="$essential/.submod/KhronosGroup/SPIRV-Headers"
mkdir -p "$out"

if [ ! -d "$src" ]; then
	git clone --depth 1 https://github.com/KhronosGroup/SPIRV-Tools.git "$src"
fi

# spirv-tools' cmake wants external/spirv-headers
if [ ! -d "$src/external/spirv-headers/include" ]; then
	rm -rf "$src/external/spirv-headers"
	cp -r "$headers" "$src/external/spirv-headers"
fi

if [ ! -f "$bld/source/libSPIRV-Tools.a" ]; then
	mkdir -p "$bld"
	(cd "$bld" && emcmake cmake "$src" \
		-DCMAKE_BUILD_TYPE=Release \
		-DSPIRV_SKIP_TESTS=ON \
		-DSPIRV_TOOLS_BUILD_STATIC=ON \
		-DSPIRV_WERROR=OFF)
	cmake --build "$bld" --target SPIRV-Tools-static -j "$(nproc)"
fi

em++ -O2 -x c "$here/spv-glue.c" \
	-I"$src/include" \
	-I"$src/external/spirv-headers/include" \
	"$bld/source/libSPIRV-Tools.a" \
	-sMODULARIZE=1 \
	-sEXPORT_ES6=1 \
	-sEXPORT_NAME=createSpirvTools \
	-sEXPORTED_RUNTIME_METHODS='["ccall","HEAPU8"]' \
	-sENVIRONMENT=worker,node \
	-sALLOW_MEMORY_GROWTH=1 \
	-sEXPORTED_FUNCTIONS='["_spvglue_dis","_spvglue_val","_spvglue_free","_malloc","_free"]' \
	-o "$out/spirv-tools.js"

echo "built $out/spirv-tools.js + spirv-tools.wasm"
