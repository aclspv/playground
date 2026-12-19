// vfx.js - fragment-shader playground on WebGL2.
//
// pipeline: aclspv (wasm worker) -> SPIR-V words -> SPIRV-Cross (wasm) ->
// GLSL ES 3.00 fragment shader -> WebGL2 program.
//
// the fragment shader contract (what aclspv emits as SPIR-V locations):
//   location 0 : vec2  uv    (0..1, y up)
//   location 1 : float time  (seconds since start)
//   location 0 : vec4  color (the fragment output)

import { toGlsl, stageInputs } from './vfxclient.js';
import { disassemble } from './spvclient.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const srcEl = $('src');
const logEl = $('log');
const canvas = $('gl');
const compileBtn = $('compile');
const playBtn = $('play');

// ── worker (aclspv compile) ─────────────────────────────────────────────────

let worker = null;
let workerReady = null;
let jobSeq = 0;
const pending = new Map();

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
		const p = pending.get(msg.id);
		if (!p) return;
		pending.delete(msg.id);
		if (msg.type === 'result') p.resolve(msg);
		else p.reject(new Error(msg.error || 'worker crashed'));
	};
	w.onerror = (e) => {
		const err = e.message || 'worker error';
		for (const [, p] of pending) p.reject(new Error(err));
		pending.clear();
	};
	return w;
}

async function ensureWorker() {
	if (!worker) makeWorker();
	await workerReady;
}

async function compileSpirv(src) {
	await ensureWorker();
	const id = ++jobSeq;
	const promise = new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject });
	});
	worker.postMessage({
		type: 'compile', id, src,
		argv: '-I\n/playground/aclspv-inc',
		flags: 1, // ACLSPV_CTX_FLAG0_SYMBOL
		verSpvMajor: 1,
		verSpvMinor: 3,
		mdlAddr: 0,
		mdlMem: 1,
	});
	try {
		return await promise;
	} catch (e) {
		try { worker.terminate(); } catch (_) {}
		worker = null;
		throw e;
	}
}

// ── WebGL2 ──────────────────────────────────────────────────────────────────

// GLSL ES 3.00 matches fragment inputs to vertex outputs by NAME, not
// location. SPIRV-Cross names the fragment inputs `_<id>`, so we build the
// vertex shader to declare `out <type> <name>` for each stage input we know
// how to feed:
//   location 0 = uv (vec2, 0..1)
//   location 1 = time (float, seconds)
//   location 2 = mouse (vec2, 0..1, same space as uv)
//   location 3 = mouse_down (float, 1 while a button is held)
//   location 4 = key (flat int, keyCode of the key held, 0 if none)
// the type is read from the fragment's `[flat] in <type> <name>;` decl.
function inputInfo(glsl, name) {
	for (const line of glsl.split('\n')) {
		const m = line.match(/^\s*(flat\s+)?in\s+([A-Za-z0-9_]+)\s+([A-Za-z0-9_]+)\s*;/);
		if (m && m[3] === name) return { type: m[2], flat: !!m[1] };
	}
	return null;
}

function buildVert(inputs, glsl) {
	const outs = [];
	const body = [];
	for (const inp of inputs) {
		const info = inputInfo(glsl, inp.name);
		if (!info) continue;
		const { type, flat } = info;
		const q = flat ? 'flat ' : '';
		const asFloat = (expr) => type === 'vec4' ? `vec4(${expr})`
			: type === 'vec3' ? `vec3(${expr})`
			: type === 'vec2' ? (expr === 'v_uv' ? 'v_uv' : `vec2(${expr})`)
			: expr;
		if (inp.loc === 0) {
			outs.push(`${q}out ${type} ${inp.name};`);
			body.push(`${inp.name} = ${type === 'vec2' ? 'v_uv' : type === 'vec4' ? 'vec4(v_uv, 0.0, 1.0)' : 'v_uv.x'};`);
		} else if (inp.loc === 1) {
			outs.push(`${q}out ${type} ${inp.name};`);
			body.push(`${inp.name} = ${asFloat('u_time')};`);
		} else if (inp.loc === 2) {
			outs.push(`${q}out ${type} ${inp.name};`);
			body.push(`${inp.name} = ${type === 'vec2' ? 'u_mouse' : type === 'vec4' ? 'vec4(u_mouse, 0.0, 1.0)' : 'u_mouse.x'};`);
		} else if (inp.loc === 3) {
			outs.push(`${q}out ${type} ${inp.name};`);
			body.push(`${inp.name} = ${asFloat('u_down')};`);
		} else if (inp.loc === 4) {
			outs.push(`${q}out ${type} ${inp.name};`);
			body.push(`${inp.name} = ${type === 'float' ? 'float(u_key)' : 'u_key'};`);
		}
	}
	return `#version 300 es
layout(location = 0) in vec2 a_pos;
uniform float u_time;
uniform vec2 u_mouse;
uniform float u_down;
uniform int u_key;
out vec2 v_uv;
${outs.join('\n')}
void main() {
	v_uv = a_pos * 0.5 + 0.5;
	v_uv.y = 1.0 - v_uv.y;
	${body.join('\n\t')}
	gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
}

let gl = null;
let program = null;
let quadBuf = null;
let uTime = null, uMouse = null, uDown = null, uKey = null;

// input state, in the same space as the shader's `uv` (0..1, y down)
const input = { mx: 0.5, my: 0.5, down: 0, key: 0 };

function initGL() {
	gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
	if (!gl) {
		logEl.textContent = 'WebGL2 is not available in this browser';
		logEl.classList.add('show');
		return false;
	}
	// fullscreen triangle (covers clip space), uv from position
	quadBuf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
		-1, -1,  3, -1,  -1, 3,
	]), gl.STATIC_DRAW);
	return true;
}

function compileShader(type, src) {
	const sh = gl.createShader(type);
	gl.shaderSource(sh, src);
	gl.compileShader(sh);
	if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
		const log = gl.getShaderInfoLog(sh) || 'shader compile failed';
		gl.deleteShader(sh);
		throw new Error(log);
	}
	return sh;
}

function buildProgram(fragSrc, vertSrc) {
	const vs = compileShader(gl.VERTEX_SHADER, vertSrc);
	let fs;
	try {
		fs = compileShader(gl.FRAGMENT_SHADER, fragSrc);
	} catch (e) {
		gl.deleteShader(vs);
		throw e;
	}
	const prog = gl.createProgram();
	gl.attachShader(prog, vs);
	gl.attachShader(prog, fs);
	gl.linkProgram(prog);
	gl.deleteShader(vs);
	gl.deleteShader(fs);
	if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
		const log = gl.getProgramInfoLog(prog) || 'program link failed';
		gl.deleteProgram(prog);
		throw new Error(log);
	}
	return prog;
}

// ── render loop ─────────────────────────────────────────────────────────────

let startTime = 0;
let playing = true;
let rafId = 0;

function frame(now) {
	rafId = requestAnimationFrame(frame);
	if (!gl || !program) return;
	const w = canvas.width, h = canvas.height;
	if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) {
		canvas.width = canvas.clientWidth * devicePixelRatio | 0 || w;
		canvas.height = canvas.clientHeight * devicePixelRatio | 0 || h;
	}
	gl.viewport(0, 0, canvas.width, canvas.height);
	if (!startTime) startTime = now;
	gl.useProgram(program);
	const t = playing ? (now - startTime) / 1000 : lastTime;
	lastTime = t;
	if (uTime) gl.uniform1f(uTime, t);
	if (uMouse) gl.uniform2f(uMouse, input.mx, input.my);
	if (uDown) gl.uniform1f(uDown, input.down);
	if (uKey) gl.uniform1i(uKey, input.key);

	gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
	const loc = gl.getAttribLocation(program, 'a_pos');
	gl.enableVertexAttribArray(loc);
	gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
}
let lastTime = 0;

function resizeCanvas() {
	const size = +$('res').value;
	canvas.width = size;
	canvas.height = size;
	canvas.style.width = Math.min(size, 512) + 'px';
	canvas.style.height = Math.min(size, 512) + 'px';
}

// ── compile + run ───────────────────────────────────────────────────────────

let lastResult = null;
let lastGlsl = '';
let showSpv = false;

function showLog(text, info) {
	logEl.textContent = text;
	logEl.classList.toggle('show', !!text);
	logEl.classList.toggle('info', !!info);
}

async function doCompile() {
	compileBtn.disabled = true;
	setStatus('compiling…');
	showLog('');
	try {
		const res = await compileSpirv(srcEl.value);
		if (!res.ok) {
			showLog(res.log || 'compile failed');
			setStatus('compile failed', 'err');
			return;
		}
		lastResult = res;

		// SPIR-V -> GLSL ES 3.00
		const glsl = await toGlsl(res.words);
		if (glsl.startsWith('#error')) {
			showLog(glsl);
			setStatus('spirv-cross error', 'err');
			return;
		}
		lastGlsl = glsl;

		// build WebGL program
		if (!gl && !initGL()) { setStatus('no WebGL2', 'err'); return; }
		try {
			const inputs = await stageInputs(res.words);
			const vertSrc = buildVert(inputs, glsl);
			const prog = buildProgram(glsl, vertSrc);
			if (program) gl.deleteProgram(program);
			program = prog;
			uTime = gl.getUniformLocation(program, 'u_time');
			uMouse = gl.getUniformLocation(program, 'u_mouse');
			uDown = gl.getUniformLocation(program, 'u_down');
			uKey = gl.getUniformLocation(program, 'u_key');
		} catch (e) {
			showLog(String(e.message || e));
			setStatus('glsl error', 'err');
			return;
		}
		setStatus(`ok · ${res.words.length} words`, 'ok');
		showTab();
		if (!rafId) rafId = requestAnimationFrame(frame);
	} catch (e) {
		showLog(String(e && e.message || e));
		setStatus('worker crashed', 'err');
	} finally {
		compileBtn.disabled = false;
	}
}

const SAMPLE = `#include <aclspv/entrypoint.h>
#include <aclspv/execmode.h>
#include <aclspv/decor.h>
#include <aclspv/storage_class.h>
#include <aclspv/flt.h>
#include <aclspv/int.h>
#include <aclspv/vec.h>

typedef __vec(f32, 2) f32x2;
typedef __vec(f32, 3) f32x3;
typedef __vec(f32, 4) f32x4;

__execmode0("7")
_Fragment
void fs_main(
	_Location0 _Input f32x2* in_uv,
	_Location1 _Input f32* in_time,
	_Location2 _Input f32x2* in_mouse,
	_Location("3") _Input f32* in_down,
	_Location("4") _Flat _Input i32* in_key,
	_Location0 _Output f32x4* out_color
) {
	f32x2 uv = *in_uv;
	f32x2 m = *in_mouse;
	f32 t = *in_time;
	f32 down = *in_down;
	i32 key = *in_key;

	/* distance to the mouse, in uv space */
	f32 dx = uv[0] - m[0];
	f32 dy = uv[1] - m[1];
	f32 d = __builtin_sqrtf(dx * dx + dy * dy);

	/* a pulsing ring following the mouse */
	f32 ring = 1.0f - d * 4.0f + 0.5f * __builtin_sinf(t * 3.0f);
	f32 v = ring > 0.0f ? ring : 0.0f;

	f32x4 c;
	c[0] = v * (0.5f + 0.5f * __builtin_cosf(t + uv[0] * 3.0f));
	c[1] = v * (0.5f + 0.5f * __builtin_sinf(t + uv[1] * 3.0f));
	c[2] = v * (0.5f + 0.5f * __builtin_sinf(t * 0.5f)) + 0.25f * down;
	c[3] = 1.0f;
	*out_color = c;
}
`;

srcEl.value = SAMPLE;
resizeCanvas();


// ── mouse / keyboard input → shader uniforms ────────────────────────────────

function canvasUV(ev) {
	const r = canvas.getBoundingClientRect();
	// uv space matches the shader's v_uv: 0..1, y down (top-left origin)
	input.mx = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
	input.my = Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
}
canvas.style.touchAction = 'none';
canvas.addEventListener('pointermove', canvasUV);
canvas.addEventListener('pointerdown', (ev) => { canvasUV(ev); input.down = 1; canvas.setPointerCapture?.(ev.pointerId); });
window.addEventListener('pointerup', () => { input.down = 0; });
window.addEventListener('pointercancel', () => { input.down = 0; });
canvas.addEventListener('pointerleave', () => { input.down = 0; });
// typing in the editor must not feed the shader
window.addEventListener('keydown', (e) => {
	if (e.target === srcEl) return;
	input.key = e.keyCode || 0;
});
window.addEventListener('keyup', (e) => {
	if (e.target === srcEl) return;
	if ((e.keyCode || 0) === input.key) input.key = 0;
});
window.addEventListener('blur', () => { input.key = 0; input.down = 0; });

compileBtn.addEventListener('click', doCompile);
srcEl.addEventListener('keydown', (e) => {
	if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); doCompile(); }
});
playBtn.addEventListener('click', () => {
	playing = !playing;
	playBtn.textContent = playing ? 'Pause' : 'Play';
	if (playing) startTime = 0;
});
$('res').addEventListener('change', resizeCanvas);
async function showTab() {
	if (!lastResult) return;
	if (showSpv) {
		try { showLog(await disassemble(lastResult.words), true); }
		catch (e) { showLog('spirv-tools error: ' + (e.message || e)); }
	} else {
		showLog(lastGlsl || '', true);
	}
}
$('tabGlsl').addEventListener('click', () => {
	showSpv = false; $('tabGlsl').classList.add('on'); $('tabSpv').classList.remove('on');
	showTab();
});
$('tabSpv').addEventListener('click', () => {
	showSpv = true; $('tabSpv').classList.add('on'); $('tabGlsl').classList.remove('on');
	showTab();
});

ensureWorker().then(() => setStatus('ready')).catch(() => setStatus('worker failed to load', 'err'));
doCompile();
