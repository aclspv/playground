#!/bin/sh
#
# gen-license.sh <out license.html> [key=path ...]
#
# Render the licenses page. Each bundled/linked project keeps its own license;
# the page lists them project by project and embeds the full text when the
# local checkout/install provides it (key=path args). A missing text falls
# back to an upstream link.
#
# Project licenses (per the aclspv org profile README and upstream projects):
#   this playground     AGPL-3.0-or-later (this repository)
#   aclspv::essential   Apache-2.0 WITH LLVM-exception
#   LLVM / Clang        Apache-2.0 WITH LLVM-exception
#   SPIRV-Tools         Apache-2.0
#   SPIRV-Cross         Apache-2.0 (plus MIT / Khronos Free Use notices)
#   SPIRV-Headers       Apache-2.0
#   Emscripten          MIT / University of Illinois-NCSA
#   aclspv, acli,
#   LearnVulkan         GPL-3.0-or-later (linked only, not bundled)
#
set -eu

if [ $# -lt 1 ]; then
	echo "usage: gen-license.sh <license.html> [key=path ...]" >&2
	exit 2
fi

dst=$1
shift

# resolve a key=path argument to a path (empty if absent)
path_for() {
	want=$1
	for a in "$@"; do :; done
	for a in $ARGS; do
		case "$a" in
			"$want="*) echo "${a#*=}"; return 0 ;;
		esac
	done
	echo ""
}

# store args for lookup (space-safe enough: paths here have no spaces)
ARGS="$*"

esc() {
	# HTML-escape stdin
	sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

esc_str() {
	printf '%s' "$1" | esc
}

emit_pre() {
	file=$1
	if [ -f "$file" ]; then
		printf '<pre class="license">'
		esc < "$file"
		printf '</pre>\n'
		return 0
	fi
	return 1
}

# project table: key|name|what|used|license|url|bundled
# (kept in shell, no python)
PROJECTS='playground|aclspv playground (this site)|this static WebAssembly playground (the source in this repository)|the page, worker glue and build scripts you are reading|AGPL-3.0-or-later|https://github.com/aclspv/essential|bundled
essential|aclspv::essential|the compiler core: annotated C-family source to SPIR-V|the wasm worker (<code>worker.wasm</code>, compiled with libclang) and the vfx examples|Apache-2.0 WITH LLVM-exception|https://github.com/aclspv/essential|bundled
llvm|LLVM / Clang (libclang)|the C front-end, LLVM libraries and clang builtin headers|linked into the wasm worker (<code>worker.wasm</code>) and the mounted headers|Apache-2.0 WITH LLVM-exception|https://github.com/llvm/llvm-project/blob/main/LICENSE.TXT|bundled
spirv-tools|SPIRV-Tools|the SPIR-V assembler, disassembler and validator|the <code>spirv-tools.wasm</code> module (disassemble / validate on the compile page)|Apache-2.0|https://github.com/KhronosGroup/SPIRV-Tools/blob/main/LICENSE|bundled
spirv-cross|SPIRV-Cross|SPIR-V to GLSL/HLSL/MSL translator|the <code>spirv-cross.wasm</code> module (SPIR-V to GLSL ES 3.00 on the vfx page)|Apache-2.0|https://github.com/KhronosGroup/SPIRV-Cross/blob/main/LICENSE|bundled
spirv-headers|SPIRV-Headers|SPIR-V headers and enumerants|the SPIR-V headers used by the worker and SPIRV-Tools|Apache-2.0|https://github.com/KhronosGroup/SPIRV-Headers/blob/main/LICENSE|bundled
emscripten|Emscripten|the LLVM-to-WebAssembly toolchain and its runtime (musl, libc++)|the JavaScript loaders and runtime of the three wasm modules|MIT / University of Illinois-NCSA|https://github.com/emscripten-core/emscripten/blob/main/LICENSE|bundled
aclspv|aclspv|the main project repository|linked from this site; not bundled|GPL-3.0-or-later|https://github.com/aclspv/aclspv/blob/master/LICENSE|linked
acli|acli|global features for the command-line tools|linked from this site; not bundled|GPL-3.0-or-later|https://github.com/aclspv/acli/blob/master/LICENSE|linked
learnvulkan|LearnVulkan|a study project walking through the Vulkan API from the ground up|linked from this site; not bundled|GPL-3.0-or-later|https://github.com/aclspv/LearnVulkan/blob/master/LICENSE|linked'

rows_tmp=$(mktemp)
sections_tmp=$(mktemp)
trap 'rm -f "$rows_tmp" "$sections_tmp"' EXIT

printf '%s\n' "$PROJECTS" | while IFS='|' read -r key name what used lic url bundled; do
	[ -n "$key" ] || continue
	lic_e=$(esc_str "$lic")
	name_e=$(esc_str "$name")
	url_e=$(esc_str "$url")

	printf '\t\t<tr><td><a href="#%s">%s</a></td><td>%s</td><td>%s</td><td class="lic">%s</td></tr>\n' \
		"$key" "$name_e" "$what" "$used" "$lic_e" >> "$rows_tmp"

	{
		printf '<section class="proj" id="%s">\n' "$key"
		printf '\t<h2>%s <span class="tag">%s</span></h2>\n' "$name_e" "$lic_e"
		printf '\t<p>%s. Used for: %s. <a href="%s" target="_blank" rel="noopener">upstream &rarr;</a></p>\n' "$what" "$used" "$url_e"
		printf '\t<details><summary>license text</summary>\n'

		body=0
		p=$(path_for "$key")
		if [ -n "$p" ] && emit_pre "$p"; then
			body=1
		fi
		if [ "$key" = "spirv-cross" ] && [ -n "$p" ]; then
			base=$(dirname "$p")
			for extra in "LICENSES/MIT.txt|MIT" "LICENSES/LicenseRef-KhronosFreeUse.txt|Khronos Free Use" "LICENSES/CC-BY-4.0.txt|CC-BY-4.0"; do
				rel=${extra%%|*}
				label=${extra#*|}
				if [ -f "$base/$rel" ]; then
					printf '<h3>%s</h3>' "$(esc_str "$label")"
					emit_pre "$base/$rel" || true
					body=1
				fi
			done
		fi
		if [ "$body" -eq 0 ]; then
			printf '<p class="dim">The full text is available at <a href="%s" target="_blank" rel="noopener">%s</a>.</p>\n' "$url_e" "$url_e"
		fi

		printf '\t</details>\n</section>\n'
	} >> "$sections_tmp"
done

{
cat <<'HEAD'
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>aclspv &middot; licenses</title>
<link rel="icon" href="./favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="./favicon-32.png" sizes="32x32">
<link rel="icon" type="image/png" href="./favicon-192.png" sizes="192x192">
<link rel="apple-touch-icon" href="./apple-touch-icon.png">
<style>
	:root {
		--bg: #14161a; --panel: #1c1f24; --line: #2a2f37; --text: #d7dce3;
		--dim: #8b94a1; --accent: #7aa2f7;
	}
	* { box-sizing: border-box; }
	html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text);
		font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
	header { display: flex; align-items: center; gap: 12px; padding: 10px 14px;
		border-bottom: 1px solid var(--line); background: var(--panel);
		position: sticky; top: 0; }
	header h1 { font-size: 15px; margin: 0; font-weight: 600; letter-spacing: .2px; }
	header .home { color: var(--dim); text-decoration: none; font-size: 16px; }
	header .home:hover { color: var(--accent); }
	header h1 .sep { color: var(--dim); font-weight: 400; }
	main { max-width: 960px; margin: 0 auto; padding: 28px 20px 48px; }
	a { color: var(--accent); }
	p.lead { color: var(--dim); margin: 0 0 18px; font-size: 13px; }
	table.projects { width: 100%; border-collapse: collapse; margin: 0 0 28px;
		font-size: 12.5px; }
	table.projects th { text-align: left; color: var(--dim); font-weight: 600;
		border-bottom: 1px solid var(--line); padding: 6px 10px 6px 0; }
	table.projects td { border-bottom: 1px solid var(--line); padding: 6px 10px 6px 0;
		vertical-align: top; }
	table.projects td.lic { white-space: nowrap; color: var(--text); }
	section.proj { margin-top: 26px; }
	section.proj h2 { font-size: 15px; margin: 0 0 4px; font-weight: 600; }
	section.proj h3 { font-size: 13px; margin: 16px 0 4px; font-weight: 600; color: var(--dim); }
	section.proj p { margin: 0 0 8px; color: var(--dim); font-size: 12.5px; }
	.tag { font-size: 11px; font-weight: 500; color: var(--accent); border: 1px solid var(--line);
		border-radius: 999px; padding: 1px 8px; margin-left: 6px; vertical-align: middle; }
	details { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
	details summary { cursor: pointer; padding: 8px 12px; color: var(--dim); font-size: 12.5px; }
	pre.license { margin: 0; padding: 16px 18px; border-top: 1px solid var(--line);
		overflow-x: auto; color: #c3cad4;
		font: 12px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
		white-space: pre-wrap; }
	p.dim { color: var(--dim); padding: 12px 16px; margin: 0; font-size: 12.5px; }
	footer { text-align: center; color: var(--dim); font-size: 11.5px; margin-top: 28px; }
	footer a { color: var(--dim); }
</style>
</head>
<body>
<header>
	<a class="home" href="./index.html">&larr;</a>
	<h1>aclspv <span class="sep">&middot;</span> licenses</h1>
</header>
<main>
	<p class="lead">This playground is a static page that bundles several open-source
	projects. Each project keeps its own license; they are listed below, with the
	full license text of the bundled ones.</p>

	<table class="projects">
		<tr><th>project</th><th>what it is</th><th>used for</th><th>license</th></tr>
HEAD
	cat "$rows_tmp"
	printf '\t</table>\n\n'
	cat "$sections_tmp"
cat <<'TAIL'

	<footer>
		<a href="./index.html">back to the playground</a> &middot;
	</footer>
</main>
</body>
</html>
TAIL
} > "$dst"
