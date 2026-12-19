// lspui.js - wires the LSP client to an editor (textarea + hl.js overlay):
//
//   diagnostics   wavy underlines (a marks layer over the editor) and a
//                 diagnostics bar under it (click to jump to the first one).
//                 the diagnostics are aclspv's own acldiag records.
//   hover         a tooltip at the pointer: kind, name, type, where defined.
//                 with vim keys on, the pointer hover is off: the document is
//                 shown only by `K` in NORMAL mode (vim.js docAtCaret). a
//                 macro name shows its #define and how the preprocessor
//                 inflates it. the tooltip goes away as soon as the text
//                 cursor moves.
//   definition    F12 or Ctrl+Click / Cmd+Click. jumps only inside the edited
//                 file; a symbol declared in an included header reports
//                 `external` and just shows a note (no outer-file goto).
//   completion    Ctrl+Space: a list at the caret (Up/Down, Enter/Tab, Esc).
//
// the client talks to the worker (modeled on the LSP: see lspclient.js).

import { getSetting } from './settings.js';

const TAB = 4;

function expandTabs(s) {
	if (s.indexOf('\t') < 0) return s;
	let out = '';
	for (let i = 0; i < s.length; i++) {
		if (s[i] === '\t') {
			const n = TAB - (out.length % TAB);
			out += ' '.repeat(n);
		} else out += s[i];
	}
	return out;
}

// font metrics of the textarea's content (monospace: one char width)
function metrics(ta) {
	const cs = getComputedStyle(ta);
	const cv = metrics.cv || (metrics.cv = document.createElement('canvas').getContext('2d'));
	cv.font = cs.fontSize + ' ' + cs.fontFamily;
	const cw = cv.measureText('0000000000').width / 10;
	const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.5);
	return {
		cv, cw, lh,
		padL: parseFloat(cs.paddingLeft) || 0,
		padT: parseFloat(cs.paddingTop) || 0,
	};
}

function lineColAt(text, offset) {
	let line = 0, last = 0;
	for (let i = 0; i < offset && i < text.length; i++) {
		if (text[i] === '\n') { line++; last = i + 1; }
	}
	return { line, col: offset - Math.min(last, text.length) };
}

function offsetAt(text, line, col) {
	let off = 0, ln = 0;
	while (ln < line && off < text.length) {
		const nl = text.indexOf('\n', off);
		if (nl < 0) return text.length;
		off = nl + 1;
		ln++;
	}
	return Math.min(text.length, off + Math.max(0, col));
}

function posFromMouse(ta, ev, m) {
	const r = ta.getBoundingClientRect();
	return {
		x: ev.clientX - r.left,
		y: ev.clientY - r.top,
		line: Math.max(0, Math.floor((ev.clientY - r.top + ta.scrollTop - m.padT) / m.lh)),
		col: Math.max(0, Math.floor((ev.clientX - r.left + ta.scrollLeft - m.padL) / m.cw)),
	};
}

const SEV_CLASS = { 1: 'err', 2: 'warn', 3: 'info', 4: 'hint' };

// ── attach ──────────────────────────────────────────────────────────────────

// editor: the object attachEditor() returned ({wrap, pre, code, update}).
// client: from createLspClient(). uri: the document name for the LSP.
export function attachLsp(editor, client, uri) {
	const ta = editor.wrap.querySelector('textarea');
	const wrap = editor.wrap;

	// diagnostics overlay (underlines) and bar
	const marks = document.createElement('div');
	marks.className = 'lsp-marks';
	const marksIn = document.createElement('div');
	marksIn.className = 'lsp-marks-in';
	marks.appendChild(marksIn);
	wrap.appendChild(marks);

	const bar = document.createElement('div');
	bar.className = 'lsp-diag';
	bar.title = 'diagnostics (click to jump)';
	wrap.parentNode.insertBefore(bar, wrap.nextSibling);

	// tooltip + completion popup
	const tip = document.createElement('div');
	tip.className = 'lsp-tip';
	wrap.appendChild(tip);
	const comp = document.createElement('div');
	comp.className = 'lsp-comp';
	wrap.appendChild(comp);

	let diagnostics = [];
	let hoverTimer = 0;
	let hoverReq = 0;
	let tipHideTimer = 0;
	let compItems = [];
	let compIndex = 0;
	let compPrefix = '';

	// ── selection / scrolling helpers ────────────────────────────────────────
	function syncScroll() {
		marksIn.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
	}
	ta.addEventListener('scroll', syncScroll);

	function revealPosition(line, col) {
		const m = metrics(ta);
		const y = m.padT + line * m.lh;
		if (y < ta.scrollTop) ta.scrollTop = Math.max(0, y - m.lh * 2);
		else if (y + m.lh > ta.scrollTop + ta.clientHeight)
			ta.scrollTop = y - ta.clientHeight + m.lh * 2;
		const x = m.padL + col * m.cw;
		if (x < ta.scrollLeft) ta.scrollLeft = Math.max(0, x - m.cw * 4);
		else if (x > ta.scrollLeft + ta.clientWidth) ta.scrollLeft = x - ta.clientWidth + m.cw * 4;
		syncScroll();
	}

	function selectRange(line, col, len) {
		const start = offsetAt(ta.value, line, col);
		const end = Math.min(ta.value.length, start + Math.max(0, len || 0));
		ta.focus();
		ta.setSelectionRange(start, end);
		revealPosition(line, col + (len || 0));
	}

	// ── diagnostics ──────────────────────────────────────────────────────────
	function clearDiagnostics() {
		diagnostics = [];
		marksIn.innerHTML = '';
		bar.textContent = '';
		bar.classList.remove('show');
	}

	function renderDiagnostics() {
		marksIn.innerHTML = '';
		const m = metrics(ta);
		const lines = ta.value.split('\n');
		let nErr = 0, nWarn = 0;
		for (const d of diagnostics) {
			if (d.severity === 1) nErr++;
			else if (d.severity === 2) nWarn++;
			const sl = Math.max(0, d.line), sc = Math.max(0, d.col);
			const el = Math.max(sl, d.endLine || sl);
			const ec = (el === sl && d.endCol > sc) ? d.endCol : (lines[el] ? lines[el].length : sc) + 1;
			for (let ln = sl; ln <= el && ln < lines.length; ln++) {
				const txt = expandTabs(lines[ln] || '');
				const c0 = ln === sl ? sc : 0;
				const c1 = ln === el ? ec : Math.max(txt.length, 1);
				const x = m.padL + m.cv.measureText(txt.slice(0, Math.min(c0, txt.length))).width;
				const w = Math.max(4, m.cv.measureText(txt.slice(c0, Math.max(c1, c0))).width || m.cw);
				const y = m.padT + ln * m.lh + m.lh - 3;
				const elm = document.createElement('i');
				elm.className = 'mk mk-' + (SEV_CLASS[d.severity] || 'info');
				elm.style.left = x + 'px';
				elm.style.top = y + 'px';
				elm.style.width = w + 'px';
				marksIn.appendChild(elm);
			}
		}
		syncScroll();
		if (diagnostics.length) {
			const first = diagnostics[0];
			const parts = [];
			if (nErr) parts.push(nErr + ' error' + (nErr === 1 ? '' : 's'));
			if (nWarn) parts.push(nWarn + ' warning' + (nWarn === 1 ? '' : 's'));
			if (!parts.length) parts.push(diagnostics.length + ' message' + (diagnostics.length === 1 ? '' : 's'));
			bar.textContent = parts.join(', ') + ' · ' + first.message;
			bar.classList.add('show');
			bar.classList.toggle('has-err', nErr > 0);
		} else {
			bar.textContent = '';
			bar.classList.remove('show', 'has-err');
		}
	}

	bar.addEventListener('click', () => {
		if (!diagnostics.length) return;
		const d = diagnostics[0];
		const len = (d.endLine === d.line ? d.endCol - d.col : 1) || 1;
		selectRange(d.line, d.col, len);
	});

	// ── hovers / definition ──────────────────────────────────────────────────
	function showTip(x, y, html) {
		tip.innerHTML = html;
		tip.style.left = Math.min(Math.max(0, x), wrap.clientWidth - 300) + 'px';
		tip.style.top = Math.min(y, wrap.clientHeight - 80) + 'px';
		tip.classList.add('show');
		clearTimeout(tipHideTimer);
		tipHideTimer = setTimeout(() => tip.classList.remove('show'), 4000);
	}
	function hideTip() { tip.classList.remove('show'); }

	function docHtml(r) {
		const lines = [];
		lines.push('<b>' + esc(r.kind || 'symbol') + '</b> <code>' + esc(r.name || '') + '</code>');
		if (r.kind === 'macro') {
			if (r.def) lines.push('<code>' + esc(r.def) + '</code>');
			if (r.expanded) lines.push('expands to <code>' + esc(r.expanded) + '</code>');
			if (r.file) lines.push('defined in <code>' + esc(r.file) + (r.line ? ':' + (r.line + 1) : '') + '</code>');
			return lines.join('<br>');
		}
		if (r.type) lines.push('type: <code>' + esc(r.type) + '</code>');
		if (r.inFile) lines.push('defined at line ' + (r.line + 1));
		else if (r.file) lines.push('declared in <code>' + esc(r.file) + '</code>');
		return lines.join('<br>');
	}

	function hoverFromMouse(ev) {
		clearTimeout(hoverTimer);
		// with vim keys on the document is shown only by `K` in NORMAL mode
		if (getSetting('vimKeys')) return;
		const m = metrics(ta);
		const pos = posFromMouse(ta, ev, m);
		hoverTimer = setTimeout(async () => {
			const req = ++hoverReq;
			try {
				const r = await client.request('textDocument/hover', { uri, line: pos.line, col: pos.col });
				if (req !== hoverReq || !r || !r.ok || getSetting('vimKeys')) return;
				showTip(pos.x + 12, pos.y + 16, docHtml(r));
			} catch (_) {}
		}, 160);
	}

	// the document tooltip goes away the moment the text cursor moves
	function hideOnMove() { hideTip(); }
	ta.addEventListener('input', hideOnMove);
	ta.addEventListener('mousedown', hideOnMove);
	ta.addEventListener('keydown', (ev) => { if (ev.key !== 'F12') hideTip(); }, true);
	document.addEventListener('selectionchange', () => { if (document.activeElement === ta) hideTip(); });

	// show the "document" (LSP hover) for the symbol at (line, col) - the vim
	// `K` binding; the tooltip is placed at the caret's pixel position.
	async function docAtCaret(line, col) {
		clearTimeout(hoverTimer);
		const req = ++hoverReq;
		try {
			const r = await client.request('textDocument/hover', { uri, line, col });
			if (req !== hoverReq) return;
			if (!r || !r.ok) { showTip(20, 20, 'no document for the symbol under the cursor'); return; }
			const m = metrics(ta);
			const x = m.padL + col * m.cw - ta.scrollLeft;
			const y = m.padT + (line + 1) * m.lh - ta.scrollTop;
			showTip(Math.max(0, x), y, docHtml(r));
		} catch (_) {
			showTip(20, 20, 'document lookup failed');
		}
	}

	function esc(s) {
		return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	}

	async function gotoDefinition(line, col, mouseXY) {
		clearTimeout(hoverTimer);
		hoverReq++;
		try {
			const r = await client.request('textDocument/definition', { uri, line, col });
			if (r && r.ok) {
				hideTip();
				selectRange(r.line, r.col, (r.name || '').length);
				return;
			}
			if (r && r.reason === 'external') {
				const x = mouseXY ? mouseXY.x + 12 : 20, y = mouseXY ? mouseXY.y + 16 : 20;
				showTip(x, y, 'defined in <code>' + esc(r.file || 'another file') + '</code>; outside this file, no jump');
			}
		} catch (_) {}
	}

	ta.addEventListener('mousemove', hoverFromMouse);
	ta.addEventListener('mouseleave', () => { clearTimeout(hoverTimer); hideTip(); });
	ta.addEventListener('mousedown', (ev) => {
		if (ev.ctrlKey || ev.metaKey) {
			ev.preventDefault();
			const m = metrics(ta);
			const pos = posFromMouse(ta, ev, m);
			gotoDefinition(pos.line, pos.col, { x: pos.x, y: pos.y });
		}
	});
	ta.addEventListener('keydown', (ev) => {
		if (ev.key === 'F12') {
			ev.preventDefault();
			const p = lineColAt(ta.value, ta.selectionStart);
			gotoDefinition(p.line, p.col, null);
			return;
		}
		if ((ev.ctrlKey || ev.metaKey) && ev.code === 'Space') {
			ev.preventDefault();
			openCompletion();
			return;
		}
		if (comp.classList.contains('show')) {
			if (ev.key === 'ArrowDown') { ev.preventDefault(); compIndex = Math.min(compItems.length - 1, compIndex + 1); renderComp(); }
			else if (ev.key === 'ArrowUp') { ev.preventDefault(); compIndex = Math.max(0, compIndex - 1); renderComp(); }
			else if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); acceptComp(); }
			else if (ev.key === 'Escape') { ev.preventDefault(); closeComp(); }
		}
	});

	// ── completion ───────────────────────────────────────────────────────────
	function closeComp() { comp.classList.remove('show'); compItems = []; }
	ta.addEventListener('mousedown', closeComp);

	function compTokenPrefix() {
		const a = ta.value, s = ta.selectionStart;
		let i = s;
		while (i > 0 && /[A-Za-z0-9_]/.test(a[i - 1])) i--;
		return a.slice(i, s);
	}

	async function openCompletion() {
		const p = lineColAt(ta.value, ta.selectionStart);
		try {
			const r = await client.request('textDocument/completion', { uri, line: p.line, col: p.col });
			if (!r || !r.ok || !r.items || !r.items.length) { closeComp(); return; }
			const seen = new Set();
			compItems = [];
			for (const it of r.items) {
				if (!it.label || seen.has(it.label)) continue;
				seen.add(it.label);
				compItems.push(it);
				if (compItems.length >= 80) break;
			}
			if (!compItems.length) { closeComp(); return; }
			compPrefix = compTokenPrefix();
			compIndex = 0;
			renderComp();
			const m = metrics(ta);
			comp.style.left = Math.min(p.col * m.cw + m.padL, wrap.clientWidth - 220) + 'px';
			comp.style.top = Math.min((p.line + 1) * m.lh + m.padT, wrap.clientHeight - 160) + 'px';
			comp.classList.add('show');
		} catch (_) { closeComp(); }
	}

	function renderComp() {
		comp.innerHTML = '';
		compItems.forEach((it, i) => {
			const d = document.createElement('div');
			d.className = 'ci' + (i === compIndex ? ' on' : '');
			d.textContent = it.label;
			d.addEventListener('mousedown', (ev) => { ev.preventDefault(); compIndex = i; acceptComp(); });
			comp.appendChild(d);
		});
		const on = comp.children[compIndex];
		if (on) on.scrollIntoView({ block: 'nearest' });
	}

	function acceptComp() {
		const it = compItems[compIndex];
		if (!it) { closeComp(); return; }
		const s = ta.selectionStart;
		const a = ta.value;
		let from = s;
		while (from > 0 && /[A-Za-z0-9_]/.test(a[from - 1])) from--;
		ta.setSelectionRange(from, s);
		// insertText keeps the textarea's undo stack (execCommand is deprecated
		// but is the only portable way to edit + fire `input` for undo)
		let inserted = false;
		try { inserted = document.execCommand('insertText', false, it.label); } catch (_) {}
		if (!inserted) {
			ta.value = a.slice(0, from) + it.label + a.slice(s);
			ta.setSelectionRange(from + it.label.length, from + it.label.length);
			ta.dispatchEvent(new Event('input', { bubbles: true }));
		}
		closeComp();
	}

	// ── document sync (debounced didChange) ──────────────────────────────────
	let changeTimer = 0;
	let lastText = null;
	function pushText(text, immediate) {
		if (text === lastText) return;
		lastText = text;
		clearTimeout(changeTimer);
		const doSend = () => client.notify('textDocument/didChange', { uri, text: ta.value });
		if (immediate) doSend(); else changeTimer = setTimeout(doSend, 450);
	}
	ta.addEventListener('input', () => {
		clearDiagnostics();          // stale until the server answers again
		closeComp();
		pushText(ta.value, false);
	});
	// the value setter in hl.js replaces programmatic loads (`srcEl.value = ...`)
	// without an input event; catch them with a small poll on set via defineProperty
	{
		const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
		Object.defineProperty(ta, 'value', {
			get() { return desc.get.call(this); },
			set(v) {
				desc.set.call(this, v);
				editor.update();
				editor.pre.scrollTop = ta.scrollTop;
				editor.pre.scrollLeft = ta.scrollLeft;
				clearDiagnostics();
				pushText(v, true);
			},
			configurable: true,
		});
	}

	client.onNotification((method, params) => {
		if (method === 'textDocument/publishDiagnostics' && params && params.uri === uri) {
			diagnostics = params.diagnostics || [];
			renderDiagnostics();
		}
	});

	// (re)open the document: on first attach and after the worker restarts
	return {
		open() {
			lastText = null;
			clearDiagnostics();
			client.notify('textDocument/didOpen', { uri, text: ta.value });
			lastText = ta.value;
		},
		refresh() { renderDiagnostics(); syncScroll(); },
		docAtCaret,
	};
}
