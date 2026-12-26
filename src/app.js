// app.js - drives the wasm worker for the static playground.
//
// A compile that traps the wasm module leaves the worker instance dead, so
// the page creates a fresh worker when that happens (and shows the trap).

import { disassemble, validate } from './spvclient.js';
import { attachEditor, paintPre } from './hl.js';
import { createLspClient } from './lspclient.js';
import { attachLsp } from './lspui.js';
import { wireSettingInputs } from './settings.js';
import { attachVim } from './vim.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const srcEl = $('src');
const outEl = $('out');
const logEl = $('log');
const compileBtn = $('compile');

let worker = null;
let workerReady = null;
let jobSeq = 0;
let pending = new Map();
let showWords = false;
let lastResult = null;
let lspEditor = null;

// LSP client: rides the same worker as the compiler
const lsp = createLspClient((m) => { if (worker) worker.postMessage(m); });

function setStatus(text, cls) {
	statusEl.textContent = text;
	statusEl.className = cls || '';
}

function makeWorker() {
	const w = new Worker(new URL('./worker-boot.js', import.meta.url), { type: 'module' });
	worker = w;
	workerReady = new Promise((resolve) => {
		const onReady = (ev) => {
			if (ev.data && ev.data.type === 'ready') {
				w.removeEventListener('message', onReady);
				resolve();
			}
		};
		w.addEventListener('message', onReady);
	});
	w.onmessage = (ev) => {
		const msg = ev.data;
		if (!msg || msg.type === 'ready') return;
		if (lsp.handleMessage(msg)) return;
		const p = pending.get(msg.id);
		if (!p) return;
		pending.delete(msg.id);
		if (msg.type === 'result') p.resolve(msg);
		else p.reject(new Error(msg.error || 'worker crashed'));
	};
	w.onerror = (e) => {
		// a module-level error: fail every pending request and rebuild lazily
		const err = e.message || 'worker error';
		lsp.reset();
		for (const [, p] of pending) p.reject(new Error(err));
		pending.clear();
	};
	return w;
}

async function ensureWorker() {
	const fresh = !worker;
	if (fresh) makeWorker();
	await workerReady;
	// a fresh worker has no LSP document: re-open it (after a crash/restart)
	if (fresh && lspEditor) lspEditor.open();
}

async function compile(src, opts) {
	await ensureWorker();
	const id = ++jobSeq;
	const promise = new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject });
	});
	worker.postMessage({
		type: 'compile', id, src,
		argv: '-I\n/playground/aclspv-inc',
		flags: opts.flags,
		verSpvMajor: opts.major,
		verSpvMinor: opts.minor,
		mdlAddr: opts.mdlAddr,
		mdlMem: opts.mdlMem,
	});
	try {
		return await promise;
	} catch (e) {
		// a trap kills this instance: throw it away so the next compile starts
		// from a fresh one
		try { worker.terminate(); } catch (_) {}
		worker = null;
		throw e;
	}
}

function renderBytes(words) {
	const lines = [];
	for (let i = 0; i < words.length; i += 8) {
		lines.push(words.slice(i, i + 8).map(w => (w >>> 0).toString(16).padStart(8, '0')).join(' '));
	}
	return lines.join('\n');
}

// put text into the output <pre>, coloured when it is SPIR-V
function showOut(text, lang) {
	outEl.dataset.hl = '';
	outEl.textContent = text;
	if (lang) paintPre(outEl, lang);
}

async function renderResult(res) {
	lastResult = res;
	if (!res.ok) {
		showOut('(no module)');
		logEl.textContent = res.log || 'compile failed';
		logEl.classList.add('show');
		setStatus('check log', 'err');
		return;
	}
	logEl.classList.remove('show');
	if (showWords) {
		showOut(renderBytes(res.words));
	} else {
		try {
			showOut(await disassemble(res.words), 'spirv');
		} catch (e) {
			showOut('(spirv-tools error: ' + e.message + ')');
		}
	}
	try {
		const err = await validate(res.words);
		if (err) {
			logEl.textContent = 'spirv-val: ' + err;
			logEl.classList.add('show');
			setStatus(`ok · ${res.words.length} words · invalid`, 'err');
		} else {
			setStatus(`ok · ${res.words.length} words · valid`, 'ok');
		}
	} catch (e) {
		setStatus(`ok · ${res.words.length} words`, 'ok');
	}
}

async function doCompile() {
	const [major, minor] = $('ver').value.split('.').map(Number);
	compileBtn.disabled = true;
	setStatus('compiling…');
	try {
		const res = await compile(srcEl.value, {
			flags: 1, // ACLSPV_CTX_FLAG0_SYMBOL
			major, minor,
			mdlAddr: +$('mdlAddr').value,
			mdlMem: +$('mdlMem').value,
		});
		await renderResult(res);
	} catch (e) {
		showOut('(worker crashed)');
		logEl.textContent = String(e && e.message || e);
		logEl.classList.add('show');
		setStatus('worker crashed', 'err');
	} finally {
		compileBtn.disabled = false;
	}
}

const SAMPLE = `#include <aclspv-dev/entrypoint.h>
#include <aclspv-dev/execmode.h>
#include <aclspv-dev/decor.h>
#include <aclspv-dev/storage_class.h>
#include <aclspv-dev/flt.h>
#include <aclspv-dev/vec.h>

typedef __vec(f32, 4) f32x4;

__execmode0("7")
_Fragment
void fs_main(
	_Location0 _Input f32x4* in_col,
	_Location0 _Output f32x4* out_col
) {
	*out_col = *in_col;
}
`;

srcEl.value = SAMPLE;
wireSettingInputs();
const editor = attachEditor(srcEl, 'c');
lspEditor = attachLsp(editor, lsp, 'shader.c');
attachVim(editor, {
	compile: () => doCompile(),
	docAtCaret: (line, col) => lspEditor.docAtCaret(line, col),
	command: (c) => (/^(?:e|edit|tabn|tabp|tabnext|tabprevious)\b/.test(c)
		? 'E: no examples on this page; see vfx.html' : false),
});
compileBtn.addEventListener('click', doCompile);
srcEl.addEventListener('keydown', (e) => {
	if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); doCompile(); }
});
$('tabDis').addEventListener('click', () => { showWords = false; $('tabDis').classList.add('on'); $('tabBytes').classList.remove('on'); if (lastResult) renderResult(lastResult); });
$('tabBytes').addEventListener('click', () => { showWords = true; $('tabBytes').classList.add('on'); $('tabDis').classList.remove('on'); if (lastResult) renderResult(lastResult); });

// warm up the worker on load, start the LSP session, then compile the sample
ensureWorker()
	.then(() => lsp.request('initialize', {}))
	.then(() => setStatus('ready'))
	.catch(() => setStatus('worker failed to load', 'err'));
doCompile();
