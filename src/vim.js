// vim.js - the two opt-in conveniences for the editor. both are off by
// default: with them off the editor is a plain textarea (the old behaviour).
//
// settings.relativeNumbers
//   a gutter with the cursor line's absolute number and, for every other
//   line, its distance from the cursor line (relative-absolute display).
//
// settings.vimKeys
//   a light vim mode. turning it on enters NORMAL at once; `i`/`a` go to
//   INSERT (typing as usual), Esc returns to NORMAL where keys are commands:
//     K          show the document for the word under the cursor (LSP hover)
//     :          command line; `:w` + Enter compiles (like pressing Compile);
//                `:e <example>` / `:tabn` / `:tabp` switch examples (the
//                page's `command` handler)
//     i/a/I/A    back to INSERT (at the cursor / after it / first / last)
//     h j k l    move left / down / up / right;  0 $  line start / end
//     g g / G    first / last line
//     Esc        stay in NORMAL
//   v / V      VISUAL mode: v selects characters (inclusive), V whole lines;
//              motions (h j k l 0 $ w b gg G) extend the selection, o swaps
//              the ends, y yanks, d/x deletes, c changes (delete + INSERT),
//              > < indent / outdent lines, p pastes after the cursor (in
//              NORMAL mode), Esc back to NORMAL.
//   a mode badge shows INSERT / NORMAL / VISUAL / V-LINE.

import { getSetting, onSettings } from './settings.js';

const TAB = 4;

function expandTabs(s) {
	if (s.indexOf('\t') < 0) return s;
	let out = '';
	for (let i = 0; i < s.length; i++) {
		if (s[i] === '\t') out += ' '.repeat(TAB - (out.length % TAB));
		else out += s[i];
	}
	return out;
}

function metrics(ta) {
	const cs = getComputedStyle(ta);
	const cv = metrics.cv || (metrics.cv = document.createElement('canvas').getContext('2d'));
	cv.font = cs.fontSize + ' ' + cs.fontFamily;
	return {
		cv,
		cw: cv.measureText('0000000000').width / 10,
		lh: parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.5),
		padL: parseFloat(cs.paddingLeft) || 0,
		padT: parseFloat(cs.paddingTop) || 0,
	};
}

function lineStartOf(text, off) {
	const nl = text.lastIndexOf('\n', off - 1);
	return nl + 1;
}

function lineColAt(text, offset) {
	let line = 0;
	for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') line++;
	const start = lineStartOf(text, offset);
	return { line, col: offset - start };
}

function offsetAt(text, line, col) {
	let off = 0, ln = 0;
	while (ln < line) {
		const nl = text.indexOf('\n', off);
		if (nl < 0) return text.length;
		off = nl + 1;
		ln++;
	}
	const end = text.indexOf('\n', off);
	const maxCol = end < 0 ? text.length - off : end - off;
	return off + Math.min(Math.max(0, col), maxCol);
}

// ── attach ──────────────────────────────────────────────────────────────────
//
// editor: {wrap, pre, code, update} from hl.js attachEditor().
// opts: { compile(), docAtCaret() } - actions the vim keys trigger.
export function attachVim(editor, opts) {
	const ta = editor.wrap.querySelector('textarea');
	const wrap = editor.wrap;
	opts = opts || {};

	// ── line-number gutter ──────────────────────────────────────────────────
	const ln = document.createElement('div');
	ln.className = 'lnums';
	ln.setAttribute('aria-hidden', 'true');
	wrap.appendChild(ln);
	let lnRaf = 0;

	function renderLn() {
		if (!getSetting('relativeNumbers')) { ln.innerHTML = ''; return; }
		const m = metrics(ta);
		const cur = lineColAt(ta.value, ta.selectionStart).line;
		const total = ta.value.split('\n').length;
		const first = Math.max(0, Math.floor(ta.scrollTop / m.lh) - 1);
		const last = Math.min(total - 1, Math.ceil((ta.scrollTop + ta.clientHeight) / m.lh) + 1);
		let html = '';
		for (let l = first; l <= last; l++) {
			const label = l === cur ? String(l + 1) : String(Math.abs(l - cur));
			const y = m.padT + l * m.lh - ta.scrollTop;
			html += `<span class="${l === cur ? 'cur' : ''}" style="top:${y}px">${label}</span>`;
		}
		ln.innerHTML = html;
	}
	function queueLn() {
		if (lnRaf) return;
		lnRaf = requestAnimationFrame(() => { lnRaf = 0; renderLn(); });
	}
	function applyLn() {
		const on = !!getSetting('relativeNumbers');
		wrap.classList.toggle('has-ln', on);
		ln.style.display = on ? '' : 'none';
		queueLn();
	}

	ta.addEventListener('scroll', queueLn);
	ta.addEventListener('input', queueLn);
	ta.addEventListener('keyup', queueLn);
	ta.addEventListener('mouseup', queueLn);
	ta.addEventListener('click', queueLn);
	document.addEventListener('selectionchange', () => { if (document.activeElement === ta) queueLn(); });
	window.addEventListener('resize', queueLn);

	// ── vim keys ────────────────────────────────────────────────────────────
	const badge = document.createElement('span');
	badge.className = 'vim-badge';
	wrap.appendChild(badge);

	const cmd = document.createElement('div');
	cmd.className = 'vim-cmd';
	const cmdText = document.createElement('span');
	cmdText.className = 'vim-cmd-text';
	cmd.appendChild(cmdText);
	wrap.appendChild(cmd);

	const msg = document.createElement('div');
	msg.className = 'vim-msg';
	wrap.appendChild(msg);

	let mode = 'insert';          // 'insert' | 'normal' | 'visual'
	let vLine = false;            // VISUAL: linewise (V) when true
	let vAnchor = 0;              // VISUAL anchor offset
	let vCursor = 0;              // VISUAL cursor offset
	let cmdOpen = false;
	let cmdBuf = '';
	let msgTimer = 0;
	let pendingG = false;
	let desiredCol = null;
	let reg = '';                 // yank/delete register
	let regLine = false;          // register is linewise

	function setMode(m) {
		mode = m;
		const vim = !!getSetting('vimKeys');
		ta.readOnly = vim && mode !== 'insert';
		let label = '';
		if (vim) label = mode === 'normal' ? 'NORMAL' : mode === 'visual' ? (vLine ? 'V-LINE' : 'VISUAL') : 'INSERT';
		badge.textContent = label;
		badge.className = 'vim-badge' + (vim ? ' show ' + mode + (mode === 'visual' && vLine ? ' vline' : '') : '');
		if (!vim || mode === 'insert') closeCmd();
	}
	function applyVim() {
		const vim = !!getSetting('vimKeys');
		// activating vim keys enters NORMAL at once; turning them off is a plain textarea
		if (vim) { mode = 'normal'; vLine = false; }
		else { mode = 'insert'; vLine = false; }
		setMode(mode);
	}
	function showMsg(t) {
		msg.textContent = t;
		msg.classList.add('show');
		clearTimeout(msgTimer);
		msgTimer = setTimeout(() => msg.classList.remove('show'), 2500);
	}
	function renderCmd() { cmdText.textContent = ':' + cmdBuf; }
	function openCmd() { cmdOpen = true; cmdBuf = ''; renderCmd(); cmd.classList.add('show'); msg.classList.remove('show'); }
	function closeCmd() { cmdOpen = false; cmd.classList.remove('show'); }
	function runCmd(s) {
		const c = s.trim();
		if (opts.command) {
			const r = opts.command(c);
			if (r === true) return;
			if (typeof r === 'string') { showMsg(r); return; }
		}
		if (c === 'w' || c === 'wq') { if (opts.compile) opts.compile(); }
		else if (c !== '') showMsg('E: not a command: ' + c);
	}

	function wordPosUnderCaret() {
		const v = ta.value;
		const s = ta.selectionStart;
		const isWord = (ch) => !!ch && /[A-Za-z0-9_]/.test(ch);
		let i = s;
		if (!isWord(v[i]) && isWord(v[i - 1])) i = s - 1;
		if (!isWord(v[i])) return null;
		let a = i, b = i;
		while (a > 0 && isWord(v[a - 1])) a--;
		while (b < v.length && isWord(v[b])) b++;
		return { line: lineColAt(v, a).line, col: lineColAt(v, a).col };
	}

	function doDocument() {
		const p = wordPosUnderCaret();
		if (!p) { showMsg('no symbol under the cursor'); return; }
		if (opts.docAtCaret) opts.docAtCaret(p.line, p.col);
	}

	// ── motions (shared by NORMAL and VISUAL) ────────────────────────────────
	function reveal(off) {
		const m = metrics(ta);
		const p = lineColAt(ta.value, off);
		const y = m.padT + p.line * m.lh;
		if (y < ta.scrollTop) ta.scrollTop = Math.max(0, y - m.lh * 2);
		else if (y + m.lh > ta.scrollTop + ta.clientHeight) ta.scrollTop = y - ta.clientHeight + m.lh * 2;
		const x = m.padL + p.col * m.cw;
		if (x < ta.scrollLeft) ta.scrollLeft = Math.max(0, x - m.cw * 4);
		else if (x > ta.scrollLeft + ta.clientWidth) ta.scrollLeft = x - ta.clientWidth + m.cw * 4;
	}
	function moveTo(off, keepCol) {
		ta.setSelectionRange(off, off);
		if (!keepCol) desiredCol = null;
		reveal(off);
		queueLn();
	}
	function lineEndOf(v, off) {
		const e = v.indexOf('\n', off);
		return e < 0 ? v.length : e;
	}
	function hMotion(off) {
		const s = lineStartOf(ta.value, off);
		return Math.max(s, off - 1);
	}
	function lMotion(off) {
		const e = lineEndOf(ta.value, off);
		return Math.min(e, off + 1);
	}
	function vMotion(off, dn) {
		const v = ta.value;
		const p = lineColAt(v, off);
		const col = desiredCol === null ? p.col : desiredCol;
		desiredCol = col;
		const total = v.split('\n').length;
		const line = Math.max(0, Math.min(total - 1, p.line + dn));
		return offsetAt(v, line, col);
	}
	function nextLineStart(v, off) {
		const e = v.indexOf('\n', off);
		return e < 0 ? v.length : Math.min(v.length, e + 1);
	}
	function wMotion(off) {
		const v = ta.value;
		const isW = (c) => !!c && /[A-Za-z0-9_]/.test(c);
		let i = off;
		if (isW(v[i])) { while (i < v.length && isW(v[i])) i++; }
		while (i < v.length && !isW(v[i])) i++;
		return i;
	}
	function bMotion(off) {
		const v = ta.value;
		const isW = (c) => !!c && /[A-Za-z0-9_]/.test(c);
		let i = off;
		i = Math.max(0, i - 1);
		while (i > 0 && !isW(v[i])) i--;
		while (i > 0 && isW(v[i - 1])) i--;
		return i;
	}

	// move the cursor: in NORMAL move the caret; in VISUAL move the selection end
	function moveBy(fn, keepCol) {
		if (mode === 'visual') { vCursor = fn(vCursor); if (!keepCol) desiredCol = null; applyVisual(); return; }
		moveTo(fn(ta.selectionStart), keepCol);
	}
	function moveLines(dn) { if (mode === 'visual') { desiredCol = desiredCol === null ? lineColAt(ta.value, vCursor).col : desiredCol; vCursor = vMotion(vCursor, dn); applyVisual(); } else moveTo(vMotion(ta.selectionStart, dn), true); }

	// ── visual mode helpers ──────────────────────────────────────────────────
	function visualRange() {
		const v = ta.value;
		if (mode !== 'visual') return null;
		if (vLine) {
			const a = lineColAt(v, vAnchor).line, c = lineColAt(v, vCursor).line;
			const l0 = Math.min(a, c), l1 = Math.max(a, c);
			const s = lineStartOf(v, offsetAt(v, l0, 0));
			const e0 = lineStartOf(v, offsetAt(v, l1, 0));
			let e = v.indexOf('\n', e0);
			e = e < 0 ? v.length : e + 1;
			return { start: s, end: e, focus: c >= a ? 'forward' : 'backward' };
		}
		const s = Math.min(vAnchor, vCursor);
		let e = Math.max(vAnchor, vCursor) + 1;
		if (e > v.length) e = v.length;
		return { start: s, end: e, focus: vCursor >= vAnchor ? 'forward' : 'backward' };
	}
	function applyVisual() {
		const r = visualRange();
		if (!r) return;
		ta.setSelectionRange(r.start, r.end, r.focus);
		reveal(r.focus === 'forward' ? r.end : r.start);
		queueLn();
	}
	function startVisual(linewise) {
		if (mode === 'visual') { leaveVisual(); return; }
		vAnchor = vCursor = ta.selectionStart;
		vLine = !!linewise;
		setMode('visual');
		applyVisual();
	}
	function leaveVisual() {
		const off = vCursor;
		setMode('normal');
		moveTo(off);
	}
	function yankText(text, linewise) {
		reg = text;
		regLine = !!linewise;
		const n = text.length;
		const lines = text.split('\n').length - (linewise && text.endsWith('\n') ? 1 : 0);
		showMsg((linewise ? lines + ' line' + (lines === 1 ? '' : 's') : n + ' char' + (n === 1 ? '' : 's')) + ' yanked');
		try { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => {}); } catch (_) {}
	}
	// replace [start,end) with `text` via the textarea's own editing path so
	// undo and the `input` event work; fall back to setRangeText.
	function replaceRange(start, end, text) {
		ta.focus();
		ta.setSelectionRange(start, end);
		if (text) {
			let ok = false;
			try { ok = document.execCommand('insertText', false, text); } catch (_) {}
			if (!ok) {
				ta.setRangeText(text, start, end, 'end');
				ta.dispatchEvent(new Event('input', { bubbles: true }));
			}
		} else {
			let ok = false;
			try { ok = document.execCommand('delete'); } catch (_) {}
			if (!ok) {
				ta.setRangeText('', start, end, 'start');
				ta.dispatchEvent(new Event('input', { bubbles: true }));
			}
		}
	}
	function visualDelete() {
		const r = visualRange();
		if (!r) return null;
		const text = ta.value.slice(r.start, r.end);
		return { r, text };
	}
	function indentLines(delta) {
		const v = ta.value;
		const r = visualRange();
		if (!r) return;
		const a = lineColAt(v, r.start).line, c = lineColAt(v, r.end - (r.end > r.start && v[r.end - 1] === '\n' ? 1 : 0)).line;
		const lines = v.split('\n');
		for (let l = a; l <= c; l++) {
			if (delta > 0) lines[l] = '\t' + lines[l];
			else lines[l] = lines[l].replace(/^\t|^ {1,4}/, '');
		}
		const pos = lineColAt(v, vCursor);
		const nv = lines.join('\n');
		const base = lineStartOf(v, offsetAt(v, a, 0));
		const end = lineStartOf(v, offsetAt(v, c, 0));
		const endE = (() => { const e = v.indexOf('\n', end); return e < 0 ? v.length : e; })();
		replaceRange(base, endE, lines.slice(a, c + 1).join('\n'));
		// put the cursor at the same line/col as before (adjusted)
		const off = offsetAt(ta.value, pos.line, pos.col);
		vAnchor = lineStartOf(ta.value, offsetAt(ta.value, a, 0));
		vCursor = off;
		applyVisual();
	}
	function pasteNormal(before) {
		if (!reg) { showMsg('nothing to paste'); return; }
		const v = ta.value;
		if (regLine) {
			const p = lineColAt(v, ta.selectionStart);
			if (before) {
				const at = lineStartOf(v, ta.selectionStart);
				replaceRange(at, at, reg);
			} else {
				const e = v.indexOf('\n', lineStartOf(v, ta.selectionStart));
				const at = e < 0 ? v.length : e + 1;
				replaceRange(at, at, (e < 0 ? '\n' : '') + reg.replace(/\n$/, ''));
			}
		} else {
			const at = Math.min(v.length, ta.selectionStart + (before ? 0 : 1));
			replaceRange(at, at, reg);
		}
		moveTo(Math.min(ta.value.length, ta.selectionStart + (regLine ? lineColAt(reg.replace(/\n$/, ''), reg.length).col : reg.length)));
	}

	// ── key handling ─────────────────────────────────────────────────────────
	ta.addEventListener('keydown', (ev) => {
		const vim = !!getSetting('vimKeys');
		if (!vim) return;
		if (ev.isComposing) return;
		if (cmdOpen) {
			if (ev.key === 'Enter') { ev.preventDefault(); const b = cmdBuf; closeCmd(); runCmd(b); return; }
			if (ev.key === 'Escape') { ev.preventDefault(); closeCmd(); return; }
			if (ev.key === 'Backspace') {
				ev.preventDefault();
				cmdBuf = cmdBuf.slice(0, -1);
				if (!cmdBuf) closeCmd(); else renderCmd();
				return;
			}
			if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey) {
				ev.preventDefault(); cmdBuf += ev.key; renderCmd(); return;
			}
			return;
		}
		if (ev.key === 'Escape') {
			ev.preventDefault();
			if (mode === 'visual') leaveVisual(); else setMode('normal');
			return;
		}
		if (mode === 'insert') return; // let the textarea type as usual

		if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
		const k = ev.key;
		if (pendingG) {
			pendingG = false; ev.preventDefault();
			if (k === 'g') { if (mode === 'visual') { vCursor = 0; applyVisual(); } else { moveTo(0); desiredCol = null; } }
			return;
		}

		if (mode === 'visual') {
			switch (k) {
				case 'v': ev.preventDefault(); setMode('visual'); vLine = false; applyVisual(); return;
				case 'V': ev.preventDefault(); vLine = !vLine; setMode('visual'); applyVisual(); return;
				case 'o': ev.preventDefault(); { const t = vAnchor; vAnchor = vCursor; vCursor = t; applyVisual(); } return;
				case 'h': ev.preventDefault(); moveBy(hMotion); return;
				case 'l': ev.preventDefault(); moveBy(lMotion); return;
				case 'j': ev.preventDefault(); moveLines(1); return;
				case 'k': ev.preventDefault(); moveLines(-1); return;
				case '0': ev.preventDefault(); moveBy((o) => lineStartOf(ta.value, o)); return;
				case '$': ev.preventDefault(); moveBy((o) => { const e = lineEndOf(ta.value, o), s = lineStartOf(ta.value, o); return e > s ? e - 1 : e; }); return;
				case 'w': ev.preventDefault(); moveBy(wMotion); return;
				case 'b': ev.preventDefault(); moveBy(bMotion); return;
				case 'G': ev.preventDefault(); moveBy(() => Math.max(0, ta.value.length - 1)); return;
				case 'g': ev.preventDefault(); pendingG = true; return;
				case 'y': {
					ev.preventDefault();
					const r = visualRange();
					yankText(ta.value.slice(r.start, r.end), vLine);
					leaveVisual();
					return;
				}
				case 'd': case 'x': {
					ev.preventDefault();
					const r = visualRange();
					yankText(ta.value.slice(r.start, r.end), vLine);
					replaceRange(r.start, r.end, '');
					setMode('normal');
					moveTo(Math.min(ta.value.length, r.start));
					return;
				}
				case 'c': {
					ev.preventDefault();
					const r = visualRange();
					yankText(ta.value.slice(r.start, r.end), vLine);
					replaceRange(r.start, r.end, '');
					setMode('insert');
					moveTo(Math.min(ta.value.length, r.start));
					return;
				}
				case '>': ev.preventDefault(); indentLines(1); return;
				case '<': ev.preventDefault(); indentLines(-1); return;
				case ':': ev.preventDefault(); openCmd(); return;
				case 'K': ev.preventDefault(); doDocument(); return;
			}
			if (k.length === 1) ev.preventDefault();
			return;
		}

		// NORMAL mode
		switch (k) {
			case 'K': ev.preventDefault(); doDocument(); return;
			case ':': ev.preventDefault(); openCmd(); return;
			case 'v': ev.preventDefault(); startVisual(false); return;
			case 'V': ev.preventDefault(); startVisual(true); return;
			case 'p': ev.preventDefault(); pasteNormal(false); return;
			case 'P': ev.preventDefault(); pasteNormal(true); return;
			case 'i': ev.preventDefault(); setMode('insert'); return;
			case 'I': ev.preventDefault(); firstNonBlank(); setMode('insert'); return;
			case 'a': ev.preventDefault(); moveTo(Math.min(ta.value.length, ta.selectionStart + 1)); setMode('insert'); return;
			case 'A': ev.preventDefault(); moveTo(offsetAt(ta.value, lineColAt(ta.value, ta.selectionStart).line, 1e9)); setMode('insert'); return;
			case 'h': ev.preventDefault(); moveBy(hMotion); return;
			case 'l': ev.preventDefault(); moveBy(lMotion); return;
			case 'j': ev.preventDefault(); moveLines(1); return;
			case 'k': ev.preventDefault(); moveLines(-1); return;
			case 'w': ev.preventDefault(); moveBy(wMotion); return;
			case 'b': ev.preventDefault(); moveBy(bMotion); return;
			case '0': ev.preventDefault(); moveBy((o) => lineStartOf(ta.value, o)); return;
			case '$': ev.preventDefault(); moveBy((o) => lineEndOf(ta.value, o)); return;
			case 'G': ev.preventDefault(); moveTo(ta.value.length); desiredCol = null; return;
			case 'g': ev.preventDefault(); pendingG = true; return;
		}
		// swallow other printable keys in NORMAL mode (nothing is typed)
		if (k.length === 1) ev.preventDefault();
	});

	// leaving the editor: back to INSERT (unless :w just compiled)
	ta.addEventListener('blur', () => { if (mode === 'normal' || mode === 'visual') setMode('insert'); });

	onSettings(() => { applyVim(); applyLn(); });
	applyVim();
	applyLn();

	return {
		renderLn,
	};
}
