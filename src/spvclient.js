// spvclient.js - thin client for the wasm SPIRV-Tools module (spirv-tools.js).
//
// Loads the module once; `disassemble(words)` returns the real SPIRV-Tools
// text and `validate(words)` returns the validator's message ('' when ok).

import createSpirvTools from './spirv-tools.js';

let modPromise = null;

async function getModule() {
	if (!modPromise) {
		modPromise = createSpirvTools({ print: () => {}, printErr: () => {} });
	}
	return modPromise;
}

function toStr(M, p) {
	let s = '';
	while (M.HEAPU8[p]) s += String.fromCharCode(M.HEAPU8[p++]);
	return s;
}

export async function disassemble(words) {
	const M = await getModule();
	const p = M._malloc(words.length * 4);
	const view = new Uint32Array(M.HEAPU8.buffer, M.HEAPU8.byteOffset + p, words.length);
	for (let i = 0; i < words.length; i++) view[i] = words[i] >>> 0;
	try {
		const r = M.ccall('spvglue_dis', 'number', ['number', 'number'], [p, words.length]);
		try {
			return toStr(M, r);
		} finally {
			M.ccall('spvglue_free', null, ['number'], [r]);
		}
	} finally {
		M._free(p);
	}
}

export async function validate(words) {
	const M = await getModule();
	const p = M._malloc(words.length * 4);
	const view = new Uint32Array(M.HEAPU8.buffer, M.HEAPU8.byteOffset + p, words.length);
	for (let i = 0; i < words.length; i++) view[i] = words[i] >>> 0;
	try {
		const r = M.ccall('spvglue_val', 'number', ['number', 'number'], [p, words.length]);
		try {
			return toStr(M, r);
		} finally {
			M.ccall('spvglue_free', null, ['number'], [r]);
		}
	} finally {
		M._free(p);
	}
}
