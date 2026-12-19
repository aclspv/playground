/*
 * spvc-glue.c - SPIRV-Cross wasm glue: translate a SPIR-V word stream into
 * GLSL ES 3.00 source (for WebGL2), and report the fragment's stage inputs
 * so the page can build a vertex shader that matches them by name.
 *
 * built against the emscripten SPIRV-Cross static library; the resulting
 * wasm module is loaded by the vfx page next to the aclspv worker.
 *
 * note: GLSL ES 3.00 does NOT allow `layout(location)` on fragment inputs;
 * stage matching is by NAME. SPIRV-Cross emits `in <type> _<id>;` for a
 * fragment input (aclspv emits no OpName for variables), so the driver gets
 * the generated name from spvcglue_inputs() and declares the same `out` name
 * in its vertex shader.
 * */
#include <spirv_cross_c.h>
#include <emscripten/emscripten.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

/* translate `c_words` to GLSL ES 3.00. returns a malloc'd NUL-terminated
 * source (free with spvcglue_free), or a malloc'd "#error ..." message. */
EMSCRIPTEN_KEEPALIVE
char* spvcglue_to_glsl(const unsigned* c_words, int c_count) {
	spvc_context ctx = 0;
	spvc_parsed_ir ir = 0;
	spvc_compiler compiler = 0;
	spvc_compiler_options options = 0;
	const char* source = 0;
	const char* err = 0;
	char* out;

	if(spvc_context_create(&ctx) != SPVC_SUCCESS)
		return strdup("#error spvc_context_create failed");
	if(spvc_context_parse_spirv(ctx, (const SpvId*)c_words, (size_t)c_count, &ir) != SPVC_SUCCESS) {
		err = spvc_context_get_last_error_string(ctx);
		out = malloc(strlen("#error ") + (err ? strlen(err) : 0) + 1);
		if(out) sprintf(out, "#error %s", err ? err : "parse failed");
		spvc_context_destroy(ctx);
		return out;
	}
	if(spvc_context_create_compiler(ctx, SPVC_BACKEND_GLSL, ir,
			SPVC_CAPTURE_MODE_TAKE_OWNERSHIP, &compiler) != SPVC_SUCCESS) {
		err = spvc_context_get_last_error_string(ctx);
		out = malloc(strlen("#error ") + (err ? strlen(err) : 0) + 1);
		if(out) sprintf(out, "#error %s", err ? err : "compiler create failed");
		spvc_context_destroy(ctx);
		return out;
	}
	if(spvc_compiler_create_compiler_options(compiler, &options) == SPVC_SUCCESS) {
		spvc_compiler_options_set_uint(options, SPVC_COMPILER_OPTION_GLSL_VERSION, 300);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_ES, SPVC_TRUE);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_ES_DEFAULT_FLOAT_PRECISION_HIGHP, SPVC_TRUE);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_ES_DEFAULT_INT_PRECISION_HIGHP, SPVC_TRUE);
		spvc_compiler_install_compiler_options(compiler, options);
	}
	if(spvc_compiler_compile(compiler, &source) != SPVC_SUCCESS) {
		err = spvc_context_get_last_error_string(ctx);
		out = malloc(strlen("#error ") + (err ? strlen(err) : 0) + 1);
		if(out) sprintf(out, "#error %s", err ? err : "compile failed");
		spvc_context_destroy(ctx);
		return out;
	}
	out = strdup(source ? source : "#error empty source");
	spvc_context_destroy(ctx);
	return out;
}

/* the fragment stage inputs, as JSON:
 *   [{"id":25,"loc":0,"name":"_25"}, ...]
 * `name` is the name SPIRV-Cross generated in the GLSL (`_<id>`), which the
 * vertex shader must use for its matching `out`. returns a malloc'd string
 * (free with spvcglue_free). */
EMSCRIPTEN_KEEPALIVE
char* spvcglue_inputs(const unsigned* c_words, int c_count) {
	spvc_context ctx = 0;
	spvc_parsed_ir ir = 0;
	spvc_compiler compiler = 0;
	spvc_resources res = 0;
	const spvc_reflected_resource* list = 0;
	size_t count = 0, i;
	char* buf;
	size_t len = 0, cap = 512;

	buf = malloc(cap);
	if(!buf) return strdup("[]");
	buf[0] = 0;
	if(spvc_context_create(&ctx) != SPVC_SUCCESS) return buf;
	if(spvc_context_parse_spirv(ctx, (const SpvId*)c_words, (size_t)c_count, &ir) != SPVC_SUCCESS) {
		spvc_context_destroy(ctx);
		return buf;
	}
	if(spvc_context_create_compiler(ctx, SPVC_BACKEND_GLSL, ir,
			SPVC_CAPTURE_MODE_TAKE_OWNERSHIP, &compiler) != SPVC_SUCCESS) {
		spvc_context_destroy(ctx);
		return buf;
	}
	if(spvc_compiler_create_shader_resources(compiler, &res) != SPVC_SUCCESS) {
		spvc_context_destroy(ctx);
		return buf;
	}
	if(spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STAGE_INPUT,
				&list, &count) != SPVC_SUCCESS) count = 0;

	len += (size_t)sprintf(buf + len, "[");
	for(i = 0; i < count; ++i) {
		const char* name = list[i].name;
		char idname[32];
		unsigned loc;
		if(!name || !*name) {
			snprintf(idname, sizeof(idname), "_%u", (unsigned)list[i].id);
			name = idname;
		}
		loc = spvc_compiler_get_decoration(compiler, list[i].id, SpvDecorationLocation);
		len += (size_t)sprintf(buf + len, "%s{\"id\":%u,\"loc\":%d,\"name\":\"%s\"}",
				i ? "," : "", (unsigned)list[i].id,
				loc == (unsigned)-1 ? -1 : (int)loc, name);
	}
	len += (size_t)sprintf(buf + len, "]");
	spvc_context_destroy(ctx);
	return buf;
}

EMSCRIPTEN_KEEPALIVE
void spvcglue_free(char* p) { free(p); }
