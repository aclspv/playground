# Build the static site into out/ (incremental).
#
#   make                  build everything needed for out/
#   make clean            remove generated site (keeps /tmp spirv-* builds)
#
# Overrides (env or make vars):
#   ACLSPV_OUT ACLSPV_EMC ACLSPV_SRC ACLSPV_CLANG_HEADERS
#   ACLSPV_SPIRV_TOOLS_SRC ACLSPV_SPIRV_TOOLS_BUILD
#   ACLSPV_SPIRV_CROSS_SRC ACLSPV_SPIRV_CROSS_OBJ
#   ACLSPV_SUPPORT_FIXED ACLSPV_REBUILD=1 (force intermediate rebuild via -B)

SHELL := /bin/sh

ACLSPV_OUT ?= $(CURDIR)/out
OUT := $(ACLSPV_OUT)
ACLSPV_EMC ?= $(CURDIR)/../essential/build-emc
EMC := $(ACLSPV_EMC)
ACLSPV_SRC ?= $(CURDIR)/../essential
ESS := $(ACLSPV_SRC)
ACLSPV_CLANG_HEADERS ?= /home/ae2f/Projects/llvm/llvm-project/clang/lib/Headers
CLANG_HEADERS := $(ACLSPV_CLANG_HEADERS)

ACLSPV_SPIRV_TOOLS_SRC ?= /tmp/SPIRV-Tools
SPV_TOOLS_SRC := $(ACLSPV_SPIRV_TOOLS_SRC)
ACLSPV_SPIRV_TOOLS_BUILD ?= /tmp/spv-emc-build
SPV_TOOLS_BLD := $(ACLSPV_SPIRV_TOOLS_BUILD)

ACLSPV_SPIRV_CROSS_SRC ?= /tmp/SPIRV-Cross
SPVC_SRC := $(ACLSPV_SPIRV_CROSS_SRC)
ACLSPV_SPIRV_CROSS_OBJ ?= /tmp/spvc-emc-obj
SPVC_OBJ := $(ACLSPV_SPIRV_CROSS_OBJ)

SRC := $(CURDIR)/src
SUPPORT_FIXED := $(if $(ACLSPV_SUPPORT_FIXED),$(ACLSPV_SUPPORT_FIXED),$(OUT)/support_fixed.a)

PAGE_SRCS := index.html compile.html vfx.html app.js vfx.js hl.js lspclient.js lspui.js \
	settings.js vim.js worker-boot.js spvclient.js vfxclient.js \
	favicon.ico favicon-32.png favicon-192.png favicon-512.png apple-touch-icon.png
PAGE_OUT := $(addprefix $(OUT)/,$(PAGE_SRCS))

EXAMPLES := triangle-mono.c triangle-eyes.c logo.c
EXAMPLES_OUT := $(addprefix $(OUT)/examples/,$(EXAMPLES))

HEADERS_STAMP := $(OUT)/headers/.stamp

.PHONY: all site page headers examples license clean rebuild-intermediates worker spirv-tools spirv-cross support

all: site

site: $(OUT)/worker.js $(OUT)/spirv-tools.js $(OUT)/spirv-cross.js page headers license examples
	@echo "built $(OUT)/ (site ready)"

page: $(PAGE_OUT)

$(OUT):
	mkdir -p $(OUT)

$(OUT)/examples:
	mkdir -p $(OUT)/examples

# --- static page/assets (copied as-is) -------------------------------------
$(OUT)/%: $(SRC)/% | $(OUT)
	cp $< $@

# --- vfx examples -----------------------------------------------------------
examples: $(EXAMPLES_OUT)

$(OUT)/examples/triangle-mono.c: $(ESS)/rsc/example/vk-sdl/triangle-mono.c | $(OUT)/examples
	cp $< $@

$(OUT)/examples/triangle-eyes.c: $(ESS)/rsc/example/vk-sdl/triangle-eyes.c | $(OUT)/examples
	cp $< $@

$(OUT)/examples/logo.c: $(ESS)/rsc/example/vk/logo.c | $(OUT)/examples
	cp $< $@

# --- intermediate 1: patched libLLVMSupport.a -------------------------------
support: $(OUT)/support_fixed.a

$(OUT)/support_fixed.a: $(EMC)/Projects/llvm/llvm-project/llvm/lib/libLLVMSupport.a | $(OUT)
	set -eu; \
	tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	(cd "$$tmp" && ar x "$(EMC)/Projects/llvm/llvm-project/llvm/lib/libLLVMSupport.a"); \
	python3 -c "import sys,pathlib; p=sys.argv[1]; b=bytearray(pathlib.Path(p).read_bytes()); pat=bytes.fromhex('0041080b0800000000'); i=b.find(pat); (i>=0) or sys.exit('parallel strategy data segment not found'); b[i+5:i+9]=(1).to_bytes(4,'little'); pathlib.Path(p).write_bytes(b); print('patched Parallel.cpp.o: ThreadsRequested 0 -> 1')" "$$tmp/Parallel.cpp.o"; \
	rm -f $@; \
	(cd "$$tmp" && ar rcs $@ *.o)
	@echo "wrote $@" 
# --- intermediate 2: SPIRV-Tools wasm ---------------------------------------
spirv-tools: $(OUT)/spirv-tools.js

$(SPV_TOOLS_BLD)/source/libSPIRV-Tools.a:
	set -eu; \
	if [ ! -d "$(SPV_TOOLS_SRC)" ]; then \
		git clone --depth 1 https://github.com/KhronosGroup/SPIRV-Tools.git "$(SPV_TOOLS_SRC)"; \
	fi; \
	if [ ! -d "$(SPV_TOOLS_SRC)/external/spirv-headers/include" ]; then \
		rm -rf "$(SPV_TOOLS_SRC)/external/spirv-headers"; \
		cp -r "$(ESS)/.submod/KhronosGroup/SPIRV-Headers" "$(SPV_TOOLS_SRC)/external/spirv-headers"; \
	fi; \
	mkdir -p "$(SPV_TOOLS_BLD)"; \
	(cd "$(SPV_TOOLS_BLD)" && emcmake cmake "$(SPV_TOOLS_SRC)" \
		-DCMAKE_BUILD_TYPE=Release \
		-DSPIRV_SKIP_TESTS=ON \
		-DSPIRV_TOOLS_BUILD_STATIC=ON \
		-DSPIRV_WERROR=OFF); \
	cmake --build "$(SPV_TOOLS_BLD)" --target SPIRV-Tools-static -j $$(nproc)

$(OUT)/spirv-tools.js $(OUT)/spirv-tools.wasm: $(SRC)/spv-glue.c $(SPV_TOOLS_BLD)/source/libSPIRV-Tools.a | $(OUT)
	em++ -O2 -x c "$(SRC)/spv-glue.c" \
		-I"$(SPV_TOOLS_SRC)/include" \
		-I"$(SPV_TOOLS_SRC)/external/spirv-headers/include" \
		"$(SPV_TOOLS_BLD)/source/libSPIRV-Tools.a" \
		-sMODULARIZE=1 \
		-sEXPORT_ES6=1 \
		-sEXPORT_NAME=createSpirvTools \
		-sEXPORTED_RUNTIME_METHODS='["ccall","HEAPU8"]' \
		-sENVIRONMENT=worker,node \
		-sALLOW_MEMORY_GROWTH=1 \
		-sEXPORTED_FUNCTIONS='["_spvglue_dis","_spvglue_val","_spvglue_free","_malloc","_free"]' \
		-o "$(OUT)/spirv-tools.js"
	@echo "built $(OUT)/spirv-tools.js + spirv-tools.wasm"

# --- intermediate 3: SPIRV-Cross wasm ---------------------------------------
spirv-cross: $(OUT)/spirv-cross.js

SPVC_CXX_SRCS := spirv_cross spirv_parser spirv_cfg spirv_glsl spirv_cpp spirv_msl spirv_hlsl spirv_reflect spirv_cross_parsed_ir spirv_cross_c
SPVC_OBJS := $(addprefix $(SPVC_OBJ)/,$(addsuffix .o,$(SPVC_CXX_SRCS))) $(SPVC_OBJ)/spvc-glue.o

$(SPVC_SRC)/gitversion.h:
	set -eu; \
	if [ ! -d "$(SPVC_SRC)" ]; then \
		git clone --depth 1 https://github.com/KhronosGroup/SPIRV-Cross.git "$(SPVC_SRC)"; \
	fi; \
	sed 's/@spirv-cross-build-version@/unknown/; s/@spirv-cross-timestamp@/0/' \
		"$(SPVC_SRC)/cmake/gitversion.in.h" > "$(SPVC_SRC)/gitversion.h"

$(SPVC_OBJ)/%.o: $(SPVC_SRC)/%.cpp $(SPVC_SRC)/gitversion.h
	@mkdir -p $(SPVC_OBJ)
	em++ -O2 -std=c++11 -fexceptions -I"$(SPVC_SRC)" \
		-DSPIRV_CROSS_C_API_GLSL=1 -DSPIRV_CROSS_C_API_HLSL=1 -DSPIRV_CROSS_C_API_MSL=1 \
		-DSPIRV_CROSS_C_API_CPP=1 -DSPIRV_CROSS_C_API_REFLECT=1 \
		-c $< -o $@

$(SPVC_OBJ)/spvc-glue.o: $(SRC)/spvc-glue.c $(SPVC_SRC)/gitversion.h
	@mkdir -p $(SPVC_OBJ)
	em++ -O2 -fexceptions -x c -c "$(SRC)/spvc-glue.c" -I"$(SPVC_SRC)" -o $@

$(OUT)/spirv-cross.js $(OUT)/spirv-cross.wasm: $(SPVC_OBJS) | $(OUT)
	em++ -O2 -fexceptions $(SPVC_OBJS) \
		-sMODULARIZE=1 \
		-sEXPORT_ES6=1 \
		-sEXPORT_NAME=createSpvc \
		-sEXPORTED_RUNTIME_METHODS='["ccall","HEAPU8"]' \
		-sENVIRONMENT=worker,node \
		-sALLOW_MEMORY_GROWTH=1 \
		-sDISABLE_EXCEPTION_CATCHING=0 \
		-sEXPORTED_FUNCTIONS='["_spvcglue_to_glsl","_spvcglue_entry_glsl","_spvcglue_entries","_spvcglue_inputs","_spvcglue_outputs","_spvcglue_free","_malloc","_free"]' \
		-o "$(OUT)/spirv-cross.js"
	@echo "built $(OUT)/spirv-cross.js + spirv-cross.wasm"

# --- worker (aclspv + libclang -> wasm) -------------------------------------
worker: $(OUT)/worker.js

WORKER_DEPS := $(EMC)/libaclspv-essential.a $(EMC)/CMakeFiles/aclspv-aclmem.dir/flags.make
WORKER_DEPS += $(EMC)/CMakeFiles/aclspv-aclmem.dir/includes_C.rsp
WORKER_DEPS += $(wildcard $(EMC)/Projects/llvm/llvm-project/llvm/tools/clang/tools/libclang/CMakeFiles/libclang.dir/*.o)
WORKER_DEPS += $(wildcard $(EMC)/Projects/llvm/llvm-project/llvm/lib/libclang*.a)
WORKER_DEPS += $(wildcard $(EMC)/Projects/llvm/llvm-project/llvm/lib/libLLVM*.a)

$(OUT)/worker.js $(OUT)/worker.wasm: $(SRC)/worker.c $(OUT)/support_fixed.a $(WORKER_DEPS) | $(OUT)
	set -eu; \
	defs_file=$$(mktemp); trap 'rm -f "$$defs_file"' EXIT; \
	grep '^C_DEFINES' "$(EMC)/CMakeFiles/aclspv-aclmem.dir/flags.make" | cut -d= -f2- | sed 's/\\"/"/g' > "$$defs_file"; \
	inc_rsp='$(EMC)/CMakeFiles/aclspv-aclmem.dir/includes_C.rsp'; \
	if [ -f "$$inc_rsp" ]; then \
		inc_flags="@$$inc_rsp"; \
	else \
		inc_flags="-I$(ESS)/inc -I$(EMC)/3rdinc"; \
	fi; \
	libclang_objs=$$(ls "$(EMC)"/Projects/llvm/llvm-project/llvm/tools/clang/tools/libclang/CMakeFiles/libclang.dir/*.o); \
	emcc -O2 "$(SRC)/worker.c" \
		$$(cat "$$defs_file") \
		$$inc_flags \
		-Wl,--start-group \
			$$libclang_objs \
			"$(EMC)/Projects/llvm/llvm-project/llvm/lib"/libclang*.a \
			"$(OUT)/support_fixed.a" \
			$$(ls "$(EMC)/Projects/llvm/llvm-project/llvm/lib"/libLLVM*.a | grep -v libLLVMSupport) \
			"$(EMC)/libaclspv-essential.a" \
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
		-o "$(OUT)/worker.js"

# --- headers + manifest (mounted into wasm VFS) -----------------------------
headers: $(HEADERS_STAMP)

HEADER_DEPS := $(shell find $(ESS)/rsc/inc/aclspv-dev -type f 2>/dev/null) \
	$(shell find $(EMC)/3rdinc/spirv -type f 2>/dev/null) \
	$(shell find $(CLANG_HEADERS) -type f 2>/dev/null)

$(HEADERS_STAMP): $(HEADER_DEPS) | $(OUT)
	set -eu; \
	rm -rf "$(OUT)/headers"; \
	mkdir -p "$(OUT)/headers/aclspv-dev" "$(OUT)/headers/clang"; \
	cp -r "$(ESS)/rsc/inc/aclspv-dev/." "$(OUT)/headers/aclspv-dev/"; \
	cp -r "$(EMC)/3rdinc/spirv" "$(OUT)/headers/spirv"; \
	cp -r "$(CLANG_HEADERS)/." "$(OUT)/headers/clang/"; \
	python3 -c "import json,os,sys; root=sys.argv[1]; names=[os.path.relpath(os.path.join(dp,f),root).replace(os.sep,'/') for dp,_,fs in os.walk(root) for f in fs if os.path.relpath(os.path.join(dp,f),root)!='manifest.json']; print(json.dumps(sorted(names)))" "$(OUT)/headers" > "$(OUT)/headers/manifest.json"; \
	touch $@

# --- license ----------------------------------------------------------------
license: $(OUT)/license.html $(OUT)/LICENSE

$(OUT)/LICENSE: $(CURDIR)/LICENSE | $(OUT)
	cp $< $@

$(OUT)/license.html: $(SRC)/gen-license.sh $(ESS)/LICENSE | $(OUT)
	set -eu; \
	emcc_dir=$$(dirname "$$(command -v emcc 2>/dev/null || echo /usr/lib/emscripten/emcc)"); \
	sh "$(SRC)/gen-license.sh" "$(OUT)/license.html" \
		"playground=$(CURDIR)/LICENSE" \
		"essential=$(ESS)/LICENSE" \
		"llvm=$(CLANG_HEADERS)/../../LICENSE.TXT" \
		"spirv-tools=$(SPV_TOOLS_SRC)/LICENSE" \
		"spirv-cross=$(SPVC_SRC)/LICENSE" \
		"spirv-headers=$(ESS)/.submod/KhronosGroup/SPIRV-Headers/LICENSE" \
		"emscripten=$$emcc_dir/LICENSE"

# --- maintenance ------------------------------------------------------------
rebuild-intermediates:
	$(MAKE) -B $(OUT)/support_fixed.a $(OUT)/spirv-tools.js $(OUT)/spirv-cross.js

clean:
	rm -rf $(OUT)

# keep intermediates when possible
.SECONDARY:
