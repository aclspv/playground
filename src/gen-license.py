#!/usr/bin/env python3
"""gen-license.py <LICENSE file> <out license.html>

Render the plain-text aclspv::essential LICENSE (Apache-2.0 WITH LLVM
exceptions) as a static HTML page in the same style as the rest of the
playground. Only essential carries this license; other aclspv repos differ
(see the org profile README).
"""
import html
import sys

def main() -> int:
    if len(sys.argv) != 3:
        print("usage: gen-license.py <LICENSE> <license.html>", file=sys.stderr)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    text = open(src, "r", encoding="utf-8").read()

    body = html.escape(text)

    page = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>aclspv playground &middot; license</title>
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
\tmain {{ max-width: 900px; margin: 0 auto; padding: 28px 20px 48px; }}
\tp.lead {{ color: var(--dim); margin: 0 0 16px; font-size: 13px; }}
\tpre.license {{ margin: 0; padding: 20px 24px; background: var(--panel);
\t\tborder: 1px solid var(--line); border-radius: 10px; overflow-x: auto;
\t\tcolor: #c3cad4; font: 12.5px/1.55 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
\t\twhite-space: pre-wrap; }}
\tfooter {{ text-align: center; color: var(--dim); font-size: 11.5px; margin-top: 24px; }}
\tfooter a {{ color: var(--dim); }}
</style>
</head>
<body>
<header>
\t<a class="home" href="./index.html">&larr;</a>
\t<h1>aclspv playground <span class="sep">&middot;</span> license</h1>
</header>
<main>
\t<p class="lead"><strong>aclspv::essential</strong> (the compiler core this playground embeds) is
\tlicensed under the Apache License 2.0 with the LLVM Exceptions. The other
\trepositories of the organisation are licensed separately: <code>aclspv</code>,
\t<code>acli</code> and <code>LearnVulkan</code> are GPL-3.0-or-later;
\t<code>SPIRV-Headers</code> is Apache-2.0.</p>
\t<pre class="license">{body}</pre>
\t<footer>
\t\t<a href="./index.html">back to the playground</a> &middot;
\t\t<a href="./LICENSE" download="LICENSE">download LICENSE</a>
\t</footer>
</main>
</body>
</html>
"""
    open(dst, "w", encoding="utf-8").write(page)
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
