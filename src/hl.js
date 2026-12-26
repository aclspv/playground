// hl.js - tiny self-contained syntax colouring for the playground.
//
// No dependencies. Two helpers:
//   highlightC(text)      -> HTML for annotated C (the editor language)
//   highlightGlsl(text)   -> HTML for GLSL ES 3.00 (SPIRV-Cross output)
//   highlightSpirv(text)  -> HTML for SPIR-V disassembly (SPIRV-Tools output)
//
// and the DOM helpers:
//   attachEditor(textarea, lang)  -> overlay a coloured <pre> behind a textarea
//   paintPre(pre, lang)           -> colour a <pre> in place (disassembly/GLSL)
//
// Every function returns escaped HTML with spans of class `hl-<kind>`:
//   k keyword  t type  c comment  s string  n number  p preprocessor
//   a annotation/builtin  i identifier  o opcode/id (SPIR-V)  d punct

const C_KEYWORDS = new Set(('auto break case char const continue default do double else enum extern ' +
	'float for goto if inline int long register restrict return short signed sizeof static struct ' +
	'switch typedef union unsigned void volatile while').split(' '));

const C_TYPES = new Set(('f32 f64 i32 u32 i64 u64 i16 u16 i8 u8 bf16 f16 bool f32x2 f32x3 f32x4 ' +
	'i32x2 i32x3 i32x4 u32x2 u32x3 u32x4').split(' '));

// aclspv annotations and helper macros (see essential/rsc/inc/aclspv-dev)
const C_ANNOT = /^(_[A-Z]|__[a-z])/;

const GLSL_KEYWORDS = new Set(('attribute const uniform varying buffer shared coherent volatile restrict ' +
	'readonly writeonly layout centroid flat smooth noperspective break continue do for while switch case ' +
	'default if else in out inout void struct return discard').split(' '));

const GLSL_TYPES = new Set(('void bool int uint float double vec2 vec3 vec4 ivec2 ivec3 ivec4 uvec2 uvec3 ' +
	'uvec4 bvec2 bvec3 bvec4 mat2 mat3 mat4 mat2x2 mat2x3 mat2x4 mat3x2 mat3x3 mat3x4 mat4x2 mat4x3 ' +
	'mat4x4 sampler2D sampler3D samplerCube sampler2DArray isampler2D usampler2D atomic_uint').split(' '));

const GLSL_QUALIFIERS = new Set(('precision highp mediump lowp true false').split(' '));

const SPIRV_OPS = /^(Op[A-Z][A-Za-z0-9]*)$/;

function esc(s) {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function span(kind, text) {
	return '<span class="hl-' + kind + '">' + esc(text) + '</span>';
}

function cIdent(word) {
	if (C_KEYWORDS.has(word)) return span('k', word);
	if (C_TYPES.has(word)) return span('t', word);
	if (/^__builtin_[A-Za-z0-9_]+$/.test(word) || /^__vec$|^__mat$/.test(word)) return span('a', word);
	if (C_ANNOT.test(word)) return span('a', word);
	return esc(word);
}

// one pass tokenizer for C-like languages (C and GLSL)
function highlightLike(text, identFn) {
	// comment | string/char | preprocessor line | number | identifier
	const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(^[ \t]*#[^\n]*)|(\b(?:0[xX][0-9a-fA-F]+|\d+\.\d*(?:[eE][+-]?\d+)?[fF]?|\.\d+(?:[eE][+-]?\d+)?[fF]?|\d+(?:[uUlLfF]+)?)\b)|([A-Za-z_][A-Za-z0-9_]*)/gm;
	let out = '', last = 0, m;
	while ((m = re.exec(text))) {
		out += esc(text.slice(last, m.index));
		last = re.lastIndex;
		if (m[1]) out += span('c', m[1]);
		else if (m[2]) out += span('s', m[2]);
		else if (m[3]) out += span('p', m[3]);
		else if (m[4]) out += span('n', m[4]);
		else if (m[5]) out += identFn(m[5]);
	}
	out += esc(text.slice(last));
	return out;
}

export function highlightC(text) {
	return highlightLike(text, cIdent);
}

function glslIdent(word) {
	if (GLSL_KEYWORDS.has(word)) return span('k', word);
	if (GLSL_TYPES.has(word)) return span('t', word);
	if (GLSL_QUALIFIERS.has(word)) return span('a', word);
	if (word === 'gl_Position' || word === 'gl_VertexID' || word === 'gl_InstanceID' || word === 'gl_FragCoord')
		return span('a', word);
	if (/^(texture|textureLod|texelFetch|fwidth|dFdx|dFdy|max|min|clamp|mix|step|smoothstep|length|distance|dot|cross|normalize|reflect|refract|pow|exp|log|sqrt|inversesqrt|abs|sign|floor|ceil|fract|mod|sin|cos|tan|asin|acos|atan|floatBitsToInt|intBitsToFloat|isnan|isinf)$/.test(word))
		return span('a', word);
	return esc(word);
}

export function highlightGlsl(text) {
	return highlightLike(text, glslIdent);
}

export function highlightSpirv(text) {
	// disassembly: `%id = OpName operands "string"` / `OpCapability Shader` / `; comment`
	const re = /(;[^\n]*)|("(?:\\.|[^"\\])*")|(%[A-Za-z0-9_]+)|(Op[A-Z][A-Za-z0-9]*)|(-?0[xX][0-9a-fA-F]+|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
	let out = '', last = 0, m;
	while ((m = re.exec(text))) {
		out += esc(text.slice(last, m.index));
		last = re.lastIndex;
		if (m[1]) out += span('c', m[1]);
		else if (m[2]) out += span('s', m[2]);
		else if (m[3]) out += span('o', m[3]);
		else if (m[4]) out += span('k', m[4]);
		else if (m[5]) out += span('n', m[5]);
	}
	out += esc(text.slice(last));
	return out;
}

const HIGHLIGHTERS = {
	c: highlightC,
	glsl: highlightGlsl,
	spirv: highlightSpirv,
};

// colour a <pre> element in place.
export function paintPre(el, lang) {
	const fn = HIGHLIGHTERS[lang];
	if (!fn) return;
	const text = el.textContent;
	if (el.dataset.hl === text + '\u0000' + lang) return; // unchanged
	el.dataset.hl = text + '\u0000' + lang;
	el.innerHTML = fn(text);
}

// overlay a coloured <pre> behind a <textarea>, so the textarea keeps its
// native editing (selection, undo, IME) while the text is coloured.
export function attachEditor(ta, lang) {
	const fn = HIGHLIGHTERS[lang || 'c'];
	if (!fn) return;
	const wrap = document.createElement('div');
	wrap.className = 'editor';
	ta.parentNode.insertBefore(wrap, ta);
	wrap.appendChild(ta);
	const pre = document.createElement('pre');
	pre.className = 'hl';
	pre.setAttribute('aria-hidden', 'true');
	const code = document.createElement('code');
	pre.appendChild(code);
	wrap.insertBefore(pre, ta);
	ta.classList.add('hl-input');
	ta.setAttribute('wrap', 'off');

	const update = () => { code.innerHTML = fn(ta.value) + '\n'; };
	update();
	ta.addEventListener('input', update);
	ta.addEventListener('scroll', () => {
		pre.scrollTop = ta.scrollTop;
		pre.scrollLeft = ta.scrollLeft;
	});
	// programmatic changes (`srcEl.value = ...`), e.g. loading an example
	const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
	Object.defineProperty(ta, 'value', {
		get() { return desc.get.call(this); },
		set(v) { desc.set.call(this, v); update(); pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft; },
		configurable: true,
	});
	return { wrap, pre, code, update };
}
