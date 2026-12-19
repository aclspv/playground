// vfxclient.js - thin client for the wasm SPIRV-Cross module (spirv-cross.js).
//
// Loads the module once:
//   toGlsl(words)       -> GLSL ES 3.00 source ('#error ...' on failure)
//   stageInputs(words)  -> [{id, loc, name}] the fragment's stage inputs, with
//                          the name SPIRV-Cross generated in the GLSL (`_<id>`)
//                          — the vertex shader must use the same name for its
//                          matching `out` (GLSL ES 3.00 matches by name).

import createSpvc from './spirv-cross.js';

let modPromise = null;

async function getModule() {
	if (!modPromise) {
		modPromise = createSpvc({ print: () => {}, printErr: () => {} });
	}
	return modPromise;
}

function toStr(M, r) {
	let s = '';
	let i = r;
	while (M.HEAPU8[i]) s += String.fromCharCode(M.HEAPU8[i++]);
	return s;
}

async function call(words, fn) {
	const M = await getModule();
	const p = M._malloc(words.length * 4);
	const view = new Uint32Array(M.HEAPU8.buffer, M.HEAPU8.byteOffset + p, words.length);
	for (let i = 0; i < words.length; i++) view[i] = words[i] >>> 0;
	try {
		const r = M.ccall(fn, 'number', ['number', 'number'], [p, words.length]);
		const out = toStr(M, r);
		M.ccall('spvcglue_free', null, ['number'], [r]);
		return out;
	} finally {
		M._free(p);
	}
}

export async function toGlsl(words) {
	return call(words, 'spvcglue_to_glsl');
}

export async function stageInputs(words) {
	const raw = await call(words, 'spvcglue_inputs');
	try { return JSON.parse(raw); } catch (e) { return []; }
}
