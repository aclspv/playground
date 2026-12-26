// vfxclient.js - thin client for the wasm SPIRV-Cross module (spirv-cross.js).
//
// Loads the module once:
//   toGlsl(words)             -> GLSL ES 3.00 for the default entry point
//   entryGlsl(words, name)    -> GLSL ES 3.00 for the named entry point
//   entries(words)            -> [{name, model}] the module's entry points
//   stageInputs(words)        -> [{id, loc, name}] fragment stage inputs
//   stageOutputs(words)       -> [{id, loc, name}] vertex stage outputs
//
// GLSL ES 3.00 matches fragment inputs to vertex outputs by NAME; `name` is
// what SPIRV-Cross generated in the GLSL (`_<id>`).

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

async function callStr(words, fn, str) {
	const M = await getModule();
	const p = M._malloc(words.length * 4);
	const view = new Uint32Array(M.HEAPU8.buffer, M.HEAPU8.byteOffset + p, words.length);
	for (let i = 0; i < words.length; i++) view[i] = words[i] >>> 0;
	try {
		const r = M.ccall(fn, 'number', ['number', 'number', 'string'],
			[p, words.length, str]);
		try {
			return toStr(M, r);
		} finally {
			M.ccall('spvcglue_free', null, ['number'], [r]);
		}
	} finally {
		M._free(p);
	}
}

export async function toGlsl(words) {
	return callStr(words, 'spvcglue_to_glsl', '');
}

export async function entryGlsl(words, name) {
	return callStr(words, 'spvcglue_entry_glsl', name);
}

async function jsonCall(words, fn) {
	const raw = await callStr(words, fn, '');
	try { return JSON.parse(raw); } catch (e) { return []; }
}

export async function entries(words) {
	return jsonCall(words, 'spvcglue_entries');
}

export async function stageInputs(words) {
	return jsonCall(words, 'spvcglue_inputs');
}

export async function stageOutputs(words) {
	return jsonCall(words, 'spvcglue_outputs');
}
