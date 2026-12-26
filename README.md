aclspv playground
=================

A static WebAssembly playground for `aclspv::essential`:

* `compile.html`; write annotated C, compile to SPIR-V, inspect the module
  (disassembly, words, validation via SPIRV-Tools)
* `vfx.html`; write an aclspv fragment shader, run it live on WebGL2
  (SPIR-V -> GLSL ES 3.00 via SPIRV-Cross)

Layout
------

    src/   hand-written sources and build scripts
      worker.c          aclspv wasm worker (compiles C -> SPIR-V words)
      spv-glue.c        SPIRV-Tools glue (disassemble / validate)
      spvc-glue.c       SPIRV-Cross glue (SPIR-V -> GLSL ES 3.00)
      worker-boot.js    Web Worker body: mounts headers, serves compile jobs
      spvclient.js      page-side client for the SPIRV-Tools wasm module
      vfxclient.js      page-side client for the SPIRV-Cross wasm module
      app.js            compile page logic (editor, compile, disassembly, validation)
      vfx.js            vfx page logic (compile -> GLSL -> WebGL2 canvas)
      hl.js             syntax colouring for the editors (annotated C) and the
                        SPIR-V disassembly / GLSL output (no dependencies)
      lspclient.js      tiny LSP-style client over the worker's message channel
      lspui.js          editor side of the LSP: diagnostics marks/bar, hover
                        tooltip, same-file go-to-definition, completion popup
      settings.js       persisted opt-in options (localStorage) + toolbar toggles
      vim.js            opt-in vim-like keys and relative-absolute line numbers
      index.html        landing page (links compile + vfx + license)
      compile.html      the compile page
      vfx.html          the vfx (shader art) page
      gen-license.sh    renders the per-project licenses page (license.html)
      gen-icon.sh       renders the logo example -> favicon assets
      smoke.mjs         headless harness: node src/smoke.mjs shader.c ...
      build.sh          build everything + assemble the static site
      build-support.sh  build support_fixed.a (patched libLLVMSupport.a)
      build-spirv-tools.sh  build spirv-tools wasm (disassembler/validator)
      build-spirv-cross.sh  build spirv-cross wasm (SPIR-V -> GLSL)

    out/   generated static site; serve this directory as-is
      index.html compile.html vfx.html license.html
      app.js vfx.js hl.js lspclient.js lspui.js settings.js vim.js worker-boot.js spvclient.js vfxclient.js
      favicon.ico favicon-32.png favicon-192.png favicon-512.png apple-touch-icon.png
      LICENSE
      worker.js worker.wasm
      spirv-tools.js spirv-tools.wasm
      spirv-cross.js spirv-cross.wasm
      support_fixed.a           build intermediate
      headers/                  aclspv-dev/spirv/clang headers + manifest.json

Build
-----

The heavy lifting comes from the emscripten build in `../essential/build-emc`
(libclang + llvm support archives already built for wasm).

    make                      # rebuilds out/ incrementally

`make` (root `Makefile`) is the real build; `src/build.sh` is a compat wrapper
that `exec`s it. It links `worker.js`/`worker.wasm`, builds `support_fixed.a`
and the SPIRV-Tools + SPIRV-Cross wasm when needed, copies the page sources
into `out/`, and rebuilds `out/headers/` + `manifest.json` — only when inputs
change.

Rebuild intermediates from scratch:

    make -B support spirv-tools spirv-cross

Env overrides: `ACLSPV_OUT`, `ACLSPV_EMC`, `ACLSPV_SRC`, `ACLSPV_CLANG_HEADERS`
(and the `SPIRV_*` src/build dirs; see the Makefile).

Serve and open
--------------

    python3 -m http.server 8080 --directory out
    # http://localhost:8080/

Testing headless
----------------

    node src/smoke.mjs                       # a few bundled rsc/ shaders
    node src/smoke.mjs ../essential/rsc/test/compile/*.c
    VER=4 node src/smoke.mjs <shader.c>      # SPIR-V minor version (default 3)

VFX page contract
-----------------

The fragment shader (`_Fragment`, `__execmode0("7")`) receives, by location:

    location 0  vec2   uv          (0..1, y down)
    location 1  float  time        (seconds since start)
    location 2  vec2   mouse       (0..1, same space as uv)
    location 3  float  mouse_down  (1 while a mouse button is held)
    location 4  flat int key       (keyCode of the key held, 0 if none)
    location 0  vec4   color       (the fragment output)

`_Location0..2` have named macros; the rest use `_Location("3")` etc., and
the integer input needs `_Flat` (`__attribute__((annotate("aclspv_flat")))`).

GLSL ES 3.00 matches fragment inputs to vertex outputs by NAME (a `layout`
qualifier on fragment inputs is not allowed in `#version 300 es`).
SPIRV-Cross names the fragment inputs `_<id>` (aclspv emits no OpName for
variables); `spvc-glue.c` also reports them (`spvcglue_inputs`) so `vfx.js`
builds a vertex-shader `out <type> <name>` with the same name; `in vec2 _25`
matches `out vec2 _25`. the vfx driver feeds locations 0..4 from uv / time /
pointer + keyboard state (see the contract above); integer inputs carry `_Flat`,
so the vertex shader emits `flat out int` for them.

VFX examples
------------

The vfx page's left sidebar lists examples:

* fragment       — the built-in fragment sample (uv / time / mouse / keys)
* triangle-mono  — `rsc/example/vk-sdl/triangle-mono.c` (vertex + fragment)
* triangle-eyes  — `rsc/example/vk-sdl/triangle-eyes.c` (instanced, push
                   constants; mouse steers the pupils)
* logo           — the aclspv logo (`rsc/example/vk/logo.c`)

Every example goes through the same runner: wasm aclspv -> SPIR-V ->
SPIRV-Cross -> GLSL ES 3.00 -> WebGL2, and editing the source then hitting
Compile & Run recompiles it. The only per-example runner config is the draw
call (`draw: { verts, instances }`): a shader with its own `_Vertex` endpoint
is a two-stage pipeline that draws its own geometry from `gl_VertexID` /
`gl_InstanceID`; a fragment-only shader gets a synthesized fullscreen
triangle. The fragment's interface inputs are renamed to the vertex outputs by
location (GLSL ES 3.00 links stages by name). Push-constant struct uniforms
are fed `[mouse.x, mouse.y, aspect, time]` in declaration order (in clip-space
NDC, y down like Vulkan).

Licenses
--------

This playground's own source (this repository) is **AGPL-3.0-or-later**; see
[`LICENSE`](./LICENSE).

`license.html` (rendered by `gen-license.sh`) lists the licenses per bundled
project: each with what it is, what the site uses it for, and its full
license text.

* `aclspv::essential` and LLVM / Clang (libclang) are Apache-2.0 WITH
  LLVM-exception
* SPIRV-Tools, SPIRV-Cross (plus MIT / Khronos Free Use notices) and
  SPIRV-Headers are Apache-2.0
* Emscripten (runtime) is MIT / University of Illinois-NCSA
* the linked-only aclspv repositories `aclspv`, `acli` and `LearnVulkan` are
  GPL-3.0-or-later

`out/LICENSE` is this repository's AGPL-3.0-or-later license.

LSP
---

The editor on both pages has an LSP-style language service, served by the
same wasm worker (`worker-boot.js`; `lspclient.js` / `lspui.js` on the page).
Messages are JSON-RPC-ish over the worker channel: `initialize`,
`textDocument/didOpen`, `textDocument/didChange`,
`textDocument/publishDiagnostics`, `textDocument/hover`,
`textDocument/definition`, `textDocument/completion`.

* **diagnostics** come from aclspv's own diagnostic context (`acldiag`): each
  change runs one aclspv build with `ACLSPV_CTX_FLAG0_KILL_ON_DIAGNOSTICS`
  and an `aclspv_diag` attached, so clang front-end errors and aclspv's own
  rejects/warnings/codes arrive as diag elements (severity, class, code,
  fixes/edits). Underlines are drawn over the editor; the bar under it shows
  the first message and jumps to it on click.
* **hover** shows the cursor kind, name, type and where it is defined; a
  preprocessor macro shows its `#define` and the expanded (inflated) text,
  with the call arguments substituted.
* **definition** is F12 or Ctrl+Click / Cmd+Click; it jumps only inside the
  edited file. A symbol declared in an included header (`aclspv-dev/flt.h`)
  reports `external` and shows `defined in <header>; outside this file, no
  jump` (no outer-file goto).
* **completion** is Ctrl+Space.

The LSP parses with the same argv as the compiler (`-I /playground/aclspv-inc`
plus the mounted clang headers), so the same headers are visible.

Settings (vim keys, relative numbers)
-------------------------------------

Two opt-in options live in the toolbar of both pages, persisted in
`localStorage`; both default to **off** (a plain textarea, the original
behaviour):

* **vim keys**: turning it on enters NORMAL at once (badge shows
  INSERT/NORMAL/VISUAL/V-LINE); `i`/`a` go to INSERT, `Esc` back to NORMAL.
  In NORMAL, `K` shows the document for the word under the cursor (the LSP
  hover info; a macro shows its `#define` and how the preprocessor inflates
  it), `:` opens a command line: `:w` + Enter compiles (like the Compile
  button), `:e <example>` / `:tabn` / `:tabp` switch examples on the vfx page.
  `h j k l`, `w b e`, `0 $`, `gg`, `G` move the cursor. Operators take a
  motion: `d`/`y`/`c`/`=` with `w b e h l 0 $ j k G gg`, doubled for the
  line (`dd`, `yy`, `cc`, `==`), plus `x X D C Y S s`; `=` re-indents by brace
  depth (`=G`, `=gg`, `=j`, ...); `p`/`P` paste the yank/delete register
  (linewise below/above, charwise after/before). `v`/`V` enter VISUAL mode
  (characters / whole lines): motions extend the selection, `o` swaps the
  ends, `y` yanks, `d`/`x` deletes, `c` changes, `>`/`<`/`=` indent, `Esc`
  returns to NORMAL. With vim keys on, the pointer
  hover is off (the document is only shown by `K`); the document tooltip
  disappears as soon as the text cursor moves.
* **rel. numbers**: a gutter that shows the cursor line's absolute line
  number and, for every other line, its distance from the cursor line
  (relative-absolute display).

Notes
-----

* a compile that traps the wasm leaves the worker unusable; the page recreates
  the worker on the next compile (and `smoke.mjs` uses a fresh instance per
  shader).
* the page must be served over HTTP (file:// breaks module workers and fetch).
* worker.wasm is built `-O2` (~47 MB) against the Release (assertions off)
  LLVM/Clang + essential build in `essential/build-emc`
  (`-DCMAKE_BUILD_TYPE=Release -DLLVM_ENABLE_ASSERTIONS=OFF`).
* the worker is linked with `-sSTACK_SIZE=1048576`: emscripten's default 64KB
  stack overflows in aclspv's recursive expression walker on large shaders
  (logo.c), which traps as `memory access out of bounds`; the output word
  buffer grows on demand.
