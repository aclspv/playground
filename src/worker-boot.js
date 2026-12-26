/*
 * worker-boot.js - the Web Worker body for the aclspv playground.
 *
 * Runs inside a `new Worker('worker-boot.js', { type: 'module' })`.
 *  - imports the emscripten loader (createAclspvWorker)
 *  - mounts the device headers (headers/) and clang's builtin headers into the
 *    wasm VFS, plus the /proc/self/exe marker libclang uses to find its
 *    resource dir
 *  - serves compile requests: { type:'compile', src, argv, flags... } ->
 *    { type:'result', ok, words, log }
 *
 * The page re-creates this worker if a compile traps the wasm module.
 */

import createAclspvWorker from './worker.js';

let modulePromise = null;
let MEM = null;

async function loadHeaders() {
	const base = new URL('./headers/', import.meta.url);
	const files = await (await fetch(new URL('manifest.json', base))).json();
	const out = new Map();
	for (const name of files) {
		const buf = await (await fetch(new URL(name, base))).arrayBuffer();
		out.set(name, new Uint8Array(buf));
	}
	return out;
}

function mkdirp(FS, p) {
	let cur = '';
	for (const part of p.split('/').filter(Boolean)) {
		cur += '/' + part;
		try { FS.mkdir(cur); } catch (e) {}
	}
}

async function ensureModule() {
	if (modulePromise) return modulePromise;
	modulePromise = (async () => {
		const M = await createAclspvWorker({
			print: () => {},
			printErr: () => {},
		});
		const FS = M.FS;
		// libclang locates its resource dir from the "executable" path.
		mkdirp(FS, '/playground');
		FS.writeFile('/playground/worker', 'x');
		const headers = await loadHeaders();
		for (const [name, bytes] of headers) {
			// device headers -> the include path; clang builtins -> the
			// resource dir libclang derives from /playground/worker
			const path = name.startsWith('clang/')
				? '/lib/clang/24/' + name.slice('clang/'.length)
				: '/playground/aclspv-inc/' + name;
			mkdirp(FS, path.slice(0, path.lastIndexOf('/')));
			FS.writeFile(path, bytes);
		}
		MEM = M;
		return M;
	})();
	return modulePromise;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function writeStr(M, s) {
	const bytes = enc.encode(s);
	const p = M._malloc(bytes.length + 1);
	M.HEAPU8.set(bytes, p);
	M.HEAPU8[p + bytes.length] = 0;
	return p;
}

function readStr(M, r) {
	let n = 0;
	while (M.HEAPU8[r + n]) n++;
	return dec.decode(M.HEAPU8.subarray(r, r + n));
}

async function compile(job) {
	const M = await ensureModule();
	const srcPtr = writeStr(M, job.src);
	const argvPtr = writeStr(M, job.argv);
	let r = 0;
	try {
		r = M.ccall('worker_compile', 'number',
			['number','number','number','number','number','number','number'],
			[srcPtr, argvPtr, job.flags | 1, job.verSpvMajor, job.verSpvMinor,
			 job.mdlAddr, job.mdlMem]);
		return JSON.parse(readStr(M, r));
	} finally {
		if (r) M.ccall('worker_free', null, ['number'], [r]);
		M._free(srcPtr);
		M._free(argvPtr);
	}
}

// ── LSP side ────────────────────────────────────────────────────────────────
//
// the same worker doubles as a tiny language server for the editor:
//   page -> worker: { type:'lsp', id?, method, params }   (id = request)
//   worker -> page: { type:'lsp-result', id, result }
//                   { type:'lsp-error', id, error }
//                   { type:'lsp-notify', method, params }  (no id)
//
// diagnostics come from aclspv's own diagnostic context (acldiag): the LSP
// `check` runs one aclspv build with the context attached, so both the clang
// front-end errors and aclspv's rejects/warnings are published as diagnostic
// elements (with class/code/fixes). hover / definition / completion are
// clang-c cursor queries against the parsed translation unit; definition is
// restricted to the edited file (no outer-file goto).

function callStr(M, fn, ...args) {
	const r = M.ccall(fn, 'number', args.map(() => 'number'), args);
	try {
		return readStr(M, r);
	} finally {
		M.ccall('worker_free', null, ['number'], [r]);
	}
}

function callStr1(M, fn, str) {
	const p = writeStr(M, str);
	const r = M.ccall(fn, 'number', ['number'], [p]);
	M._free(p);
	try {
		return readStr(M, r);
	} finally {
		M.ccall('worker_free', null, ['number'], [r]);
	}
}

const lspDocs = new Map(); // uri -> text

async function lspHandle(msg) {
	const M = await ensureModule();
	const { method, params } = msg;
	const uri = params && params.uri;

	if (method === 'initialize') {
		return {
			capabilities: {
				textDocumentSync: 2,
				hoverProvider: true,
				definitionProvider: true,
				completionProvider: { triggerCharacters: ['.', '>', '_'] },
			},
		};
	}
	if (method === 'shutdown') {
		M.ccall('worker_lsp_dispose', null, [], []);
		lspDocs.clear();
		return null;
	}
	if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
		const text = params.text;
		lspDocs.set(uri, text);
		const srcPtr = writeStr(M, text);
		M.ccall('worker_lsp_open', 'number', ['number'], [srcPtr]);
		M._free(srcPtr);
		// diagnostics: aclspv's own diag context (acldiag)
		let diagnostics = [];
		try { diagnostics = JSON.parse(callStr1(M, 'worker_lsp_check', text)); } catch (e) { diagnostics = []; }
		self.postMessage({ type: 'lsp-notify', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } });
		return null;
	}
	if (method === 'textDocument/hover') {
		const r = callStr(M, 'worker_lsp_hover', params.line, params.col);
		return JSON.parse(r);
	}
	if (method === 'textDocument/definition') {
		return JSON.parse(callStr(M, 'worker_lsp_definition', params.line, params.col));
	}
	if (method === 'textDocument/completion') {
		return JSON.parse(callStr(M, 'worker_lsp_completion', params.line, params.col));
	}
	throw new Error('unknown LSP method: ' + method);
}

self.onmessage = async (ev) => {
	const msg = ev.data;
	if (msg.type === 'compile') {
		try {
			const res = await compile(msg);
			self.postMessage({ type: 'result', id: msg.id, ...res });
		} catch (e) {
			self.postMessage({ type: 'crash', id: msg.id, error: String(e && e.message || e) });
		}
	} else if (msg.type === 'lsp') {
		try {
			const result = await lspHandle(msg);
			if (msg.id !== undefined) self.postMessage({ type: 'lsp-result', id: msg.id, result });
		} catch (e) {
			if (msg.id !== undefined) self.postMessage({ type: 'lsp-error', id: msg.id, error: String(e && e.message || e) });
		}
	}
};
self.postMessage({ type: 'ready' });
