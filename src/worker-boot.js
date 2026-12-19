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
	try {
		const r = M.ccall('worker_compile', 'number',
			['number','number','number','number','number','number','number'],
			[srcPtr, argvPtr, job.flags | 1, job.verSpvMajor, job.verSpvMinor,
			 job.mdlAddr, job.mdlMem]);
		const res = JSON.parse(readStr(M, r));
		M.ccall('worker_free', null, ['number'], [r]);
		return res;
	} finally {
		M._free(srcPtr);
		M._free(argvPtr);
	}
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
	}
};
self.postMessage({ type: 'ready' });
