#!/usr/bin/env python3
"""gen-license.py <out license.html> [key=path ...]

Render the licenses page. The playground bundles several projects, and each
of them keeps its own license, so the page lists them project by project:

  1. every project with what it is, how this site uses it and its license
  2. the full license text of each bundled project, in a collapsible block

The license texts are gathered at build time from the local checkouts /
installations (the <key>=<path> arguments); a project whose text is not
available is still listed, with a link to its license instead.

Project licenses (per the aclspv org profile README and the upstream
projects):

  aclspv::essential   Apache-2.0 WITH LLVM-exception
  LLVM / Clang        Apache-2.0 WITH LLVM-exception
  SPIRV-Tools         Apache-2.0
  SPIRV-Cross         Apache-2.0 (plus MIT / Khronos Free Use files)
  SPIRV-Headers       Apache-2.0
  Emscripten          MIT / University of Illinois-NCSA
  aclspv, acli,
  LearnVulkan         GPL-3.0-or-later (linked only, not bundled)
"""
import html
import sys

# key: (name, what it is, how this playground uses it, license, url, bundled)
PROJECTS = [
    (
        "essential", "aclspv::essential",
        "the compiler core: annotated C-family source to SPIR-V",
        "the wasm worker (<code>worker.wasm</code>, compiled with libclang) and "
        "the vfx examples",
        "Apache-2.0 WITH LLVM-exception",
        "https://github.com/aclspv/essential", True,
    ),
    (
        "llvm", "LLVM / Clang (libclang)",
        "the C front-end, LLVM libraries and clang builtin headers",
        "linked into the wasm worker (<code>worker.wasm</code>) and the mounted headers",
        "Apache-2.0 WITH LLVM-exception",
        "https://github.com/llvm/llvm-project/blob/main/LICENSE.TXT", True,
    ),
    (
        "spirv-tools", "SPIRV-Tools",
        "the SPIR-V assembler, disassembler and validator",
        "the <code>spirv-tools.wasm</code> module (disassemble / validate on the compile page)",
        "Apache-2.0",
        "https://github.com/KhronosGroup/SPIRV-Tools/blob/main/LICENSE", True,
    ),
    (
        "spirv-cross", "SPIRV-Cross",
        "SPIR-V to GLSL/HLSL/MSL translator",
        "the <code>spirv-cross.wasm</code> module (SPIR-V to GLSL ES 3.00 on the vfx page)",
        "Apache-2.0",
        "https://github.com/KhronosGroup/SPIRV-Cross/blob/main/LICENSE", True,
    ),
    (
        "spirv-headers", "SPIRV-Headers",
        "SPIR-V headers and enumerants",
        "the SPIR-V headers used by the worker and SPIRV-Tools",
        "Apache-2.0",
        "https://github.com/KhronosGroup/SPIRV-Headers/blob/main/LICENSE", True,
    ),
    (
        "emscripten", "Emscripten",
        "the LLVM-to-WebAssembly toolchain and its runtime (musl, libc++)",
        "the JavaScript loaders and runtime of the three wasm modules",
        "MIT / University of Illinois-NCSA",
        "https://github.com/emscripten-core/emscripten/blob/main/LICENSE", True,
    ),
    (
        "aclspv", "aclspv",
        "the main project repository",
        "linked from this site; not bundled",
        "GPL-3.0-or-later",
        "https://github.com/aclspv/aclspv/blob/master/LICENSE", False,
    ),
    (
        "acli", "acli",
        "global features for the command-line tools",
        "linked from this site; not bundled",
        "GPL-3.0-or-later",
        "https://github.com/aclspv/acli/blob/master/LICENSE", False,
    ),
    (
        "learnvulkan", "LearnVulkan",
        "a study project walking through the Vulkan API from the ground up",
        "linked from this site; not bundled",
        "GPL-3.0-or-later",
        "https://github.com/aclspv/LearnVulkan/blob/master/LICENSE", False,
    ),
]

# SPIRV-Cross ships extra notices for the third-party files it carries
SPIRV_CROSS_EXTRA = [
    ("LICENSES/MIT.txt", "MIT"),
    ("LICENSES/LicenseRef-KhronosFreeUse.txt", "Khronos Free Use"),
    ("LICENSES/CC-BY-4.0.txt", "CC-BY-4.0"),
]


def esc(text: str) -> str:
    return html.escape(text, quote=False)


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print("usage: gen-license.py <license.html> [key=path ...]", file=sys.stderr)
        return 2
    dst = args[0]
    texts = {}
    for a in args[1:]:
        if "=" not in a:
            continue
        k, v = a.split("=", 1)
        texts[k] = v

    def read(path):
        try:
            return open(path, "r", encoding="utf-8", errors="replace").read()
        except OSError:
            return None

    rows = []
    sections = []
    for key, name, what, used, lic, url, bundled in PROJECTS:
        tag = "bundled" if bundled else "linked"
        rows.append(
            f'<tr><td><a href="#{key}">{html.escape(name)}</a></td>'
            f"<td>{what}</td><td>{used}</td>"
            f'<td class="lic">{html.escape(lic)}</td></tr>'
        )

        body = ""
        path = texts.get(key)
        if path:
            text = read(path)
            if text:
                body += f'<pre class="license">{esc(text)}</pre>'
        if key == "spirv-cross" and path:
            import os
            base = os.path.dirname(path)
            for rel, label in SPIRV_CROSS_EXTRA:
                t = read(os.path.join(base, rel))
                if t:
                    body += f'<h3>{html.escape(label)}</h3><pre class="license">{esc(t)}</pre>'
        if not body:
            body = (f'<p class="dim">The full text is available at '
                    f'<a href="{url}" target="_blank" rel="noopener">{url}</a>.</p>')

        sections.append(
            f'<section class="proj" id="{key}">\n'
            f'\t<h2>{html.escape(name)} <span class="tag">{esc(lic)}</span></h2>\n'
            f'\t<p>{what}. Used for: {used}. '
            f'<a href="{url}" target="_blank" rel="noopener">upstream &rarr;</a></p>\n'
            f'\t<details><summary>license text</summary>\n{body}\n\t</details>\n'
            f"</section>"
        )

    page = f"""<!doctype html>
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
\t:root {{
\t\t--bg: #14161a; --panel: #1c1f24; --line: #2a2f37; --text: #d7dce3;
\t\t--dim: #8b94a1; --accent: #7aa2f7;
\t}}
\t* {{ box-sizing: border-box; }}
\thtml, body {{ margin: 0; min-height: 100%; background: var(--bg); color: var(--text);
\t\tfont: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }}
\theader {{ display: flex; align-items: center; gap: 12px; padding: 10px 14px;
\t\tborder-bottom: 1px solid var(--line); background: var(--panel);
\t\tposition: sticky; top: 0; }}
\theader h1 {{ font-size: 15px; margin: 0; font-weight: 600; letter-spacing: .2px; }}
\theader .home {{ color: var(--dim); text-decoration: none; font-size: 16px; }}
\theader .home:hover {{ color: var(--accent); }}
\theader h1 .sep {{ color: var(--dim); font-weight: 400; }}
\tmain {{ max-width: 960px; margin: 0 auto; padding: 28px 20px 48px; }}
\ta {{ color: var(--accent); }}
\tp.lead {{ color: var(--dim); margin: 0 0 18px; font-size: 13px; }}
\ttable.projects {{ width: 100%; border-collapse: collapse; margin: 0 0 28px;
\t\tfont-size: 12.5px; }}
\ttable.projects th {{ text-align: left; color: var(--dim); font-weight: 600;
\t\tborder-bottom: 1px solid var(--line); padding: 6px 10px 6px 0; }}
\ttable.projects td {{ border-bottom: 1px solid var(--line); padding: 6px 10px 6px 0;
\t\tvertical-align: top; }}
\ttable.projects td.lic {{ white-space: nowrap; color: var(--text); }}
\tsection.proj {{ margin-top: 26px; }}
\tsection.proj h2 {{ font-size: 15px; margin: 0 0 4px; font-weight: 600; }}
\tsection.proj h3 {{ font-size: 13px; margin: 16px 0 4px; font-weight: 600; color: var(--dim); }}
\tsection.proj p {{ margin: 0 0 8px; color: var(--dim); font-size: 12.5px; }}
\t.tag {{ font-size: 11px; font-weight: 500; color: var(--accent); border: 1px solid var(--line);
\t\tborder-radius: 999px; padding: 1px 8px; margin-left: 6px; vertical-align: middle; }}
\tdetails {{ border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }}
\tdetails summary {{ cursor: pointer; padding: 8px 12px; color: var(--dim); font-size: 12.5px; }}
\tpre.license {{ margin: 0; padding: 16px 18px; border-top: 1px solid var(--line);
\t\toverflow-x: auto; color: #c3cad4;
\t\tfont: 12px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
\t\twhite-space: pre-wrap; }}
\tp.dim {{ color: var(--dim); padding: 12px 16px; margin: 0; font-size: 12.5px; }}
\tfooter {{ text-align: center; color: var(--dim); font-size: 11.5px; margin-top: 28px; }}
\tfooter a {{ color: var(--dim); }}
</style>
</head>
<body>
<header>
\t<a class="home" href="./index.html">&larr;</a>
\t<h1>aclspv <span class="sep">&middot;</span> licenses</h1>
</header>
<main>
\t<p class="lead">This playground is a static page that bundles several open-source
\tprojects. Each project keeps its own license; they are listed below, with the
\tfull license text of the bundled ones.</p>

\t<table class="projects">
\t\t<tr><th>project</th><th>what it is</th><th>used for</th><th>license</th></tr>
\t\t{chr(10).join(chr(9) * 2 + r for r in rows)}
\t</table>

\t{chr(10).join(sections)}

\t<footer>
\t\t<a href="./index.html">back to the playground</a> &middot;
\t</footer>
</main>
</body>
</html>
"""
    open(dst, "w", encoding="utf-8").write(page)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
