/*
 * spvc-glue.c - SPIRV-Cross wasm glue: translate a SPIR-V word stream into
 * GLSL ES 3.00 source (for WebGL2), report its entry points and the
 * fragment's stage inputs, so the page can build a matching vertex shader
 * when the shader has no vertex stage of its own.
 *
 * built against the emscripten SPIRV-Cross static library; the resulting
 * wasm module is loaded by the vfx page next to the aclspv worker.
 *
 * notes:
 *  - GLSL ES 3.00 does NOT allow `layout(location)` on fragment inputs;
 *    stage matching is by NAME. SPIRV-Cross emits `in <type> _<id>;` for a
 *    fragment input (aclspv emits no OpName for variables), so the driver
 *    gets the generated name from spvcglue_inputs() and declares the same
 *    `out` name in its vertex shader.
 *  - `support_nonzero_base_instance` is turned off: it would emit
 *    `#extension GL_ARB_shader_draw_parameters` which WebGL2 cannot enable;
 *    with it off SPIRV-Cross uses plain `gl_InstanceID` (ES 3.00 builtin).
 *  - a module may carry several entry points (e.g. vs_main + fs_main);
 *    spvcglue_entry_glsl() selects one by name.
 * */
#include <spirv_cross_c.h>
#include <emscripten/emscripten.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

/* build a GLSL compiler over `c_words`, selecting `c_entry` when non-NULL.
 * on failure `*r_source` is an "#error ..." string. */
static int s_compile_to_glsl(const unsigned* c_words, int c_count,
		const char* c_entry, char** r_source) {
	spvc_context ctx = 0;
	spvc_parsed_ir ir = 0;
	spvc_compiler compiler = 0;
	spvc_compiler_options options = 0;
	const spvc_entry_point* eps = 0;
	size_t neps = 0, i;
	const char* source = 0;
	const char* err = 0;
	SpvExecutionModel model = SpvExecutionModelMax;
	int ok = 0;

	*r_source = 0;
	if(spvc_context_create(&ctx) != SPVC_SUCCESS)
		return 0;
	if(spvc_context_parse_spirv(ctx, (const SpvId*)c_words, (size_t)c_count, &ir) != SPVC_SUCCESS)
		goto done;
	if(spvc_context_create_compiler(ctx, SPVC_BACKEND_GLSL, ir,
			SPVC_CAPTURE_MODE_TAKE_OWNERSHIP, &compiler) != SPVC_SUCCESS)
		goto done;

	if(spvc_compiler_create_compiler_options(compiler, &options) == SPVC_SUCCESS) {
		spvc_compiler_options_set_uint(options, SPVC_COMPILER_OPTION_GLSL_VERSION, 300);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_ES, SPVC_TRUE);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_ES_DEFAULT_FLOAT_PRECISION_HIGHP, SPVC_TRUE);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_ES_DEFAULT_INT_PRECISION_HIGHP, SPVC_TRUE);
		spvc_compiler_options_set_bool(options, SPVC_COMPILER_OPTION_GLSL_SUPPORT_NONZERO_BASE_INSTANCE, SPVC_FALSE);
		spvc_compiler_install_compiler_options(compiler, options);
	}

	if(c_entry && *c_entry) {
		if(spvc_compiler_get_entry_points(compiler, &eps, &neps) == SPVC_SUCCESS) {
			for(i = 0; i < neps; ++i) {
				if(strcmp(eps[i].name, c_entry) == 0) {
					model = eps[i].execution_model;
					break;
				}
			}
		}
		if(model == SpvExecutionModelMax) {
			char msg[256];
			snprintf(msg, sizeof(msg), "#error no entry point named %s", c_entry);
			*r_source = strdup(msg);
			goto done;
		}
		if(spvc_compiler_set_entry_point(compiler, c_entry, model) != SPVC_SUCCESS)
			goto done;
	}

	if(spvc_compiler_compile(compiler, &source) != SPVC_SUCCESS)
		goto done;
	*r_source = strdup(source ? source : "#error empty source");
	ok = *r_source != 0;
done:
	if(!ok) {
		err = spvc_context_get_last_error_string(ctx);
		if(err) {
			char* out = malloc(strlen("#error ") + strlen(err) + 1);
			if(out) sprintf(out, "#error %s", err);
			*r_source = out;
		}
	}
	spvc_context_destroy(ctx);
	return ok;
}

/* translate `c_words` to GLSL ES 3.00 (default entry point). returns a
 * malloc'd NUL-terminated source (free with spvcglue_free), or a malloc'd
 * "#error ..." message. */
EMSCRIPTEN_KEEPALIVE
char* spvcglue_to_glsl(const unsigned* c_words, int c_count) {
	char* out = 0;
	if(!s_compile_to_glsl(c_words, c_count, 0, &out) && !out)
		return strdup("#error compile failed");
	return out;
}

/* translate `c_words` to GLSL ES 3.00 for the entry point `c_entry`
 * (e.g. "vs_main", "fs_main"). */
EMSCRIPTEN_KEEPALIVE
char* spvcglue_entry_glsl(const unsigned* c_words, int c_count, const char* c_entry) {
	char* out = 0;
	if(!s_compile_to_glsl(c_words, c_count, c_entry, &out) && !out)
		return strdup("#error compile failed");
	return out;
}

/* the module's entry points as JSON: [{"name":"vs_main","model":0}, ...] */
EMSCRIPTEN_KEEPALIVE
char* spvcglue_entries(const unsigned* c_words, int c_count) {
	spvc_context ctx = 0;
	spvc_parsed_ir ir = 0;
	spvc_compiler compiler = 0;
	const spvc_entry_point* eps = 0;
	size_t neps = 0, i;
	char* buf = malloc(1024);
	size_t len = 0, cap = 1024;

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
	if(spvc_compiler_get_entry_points(compiler, &eps, &neps) != SPVC_SUCCESS) neps = 0;

	len += (size_t)sprintf(buf + len, "[");
	for(i = 0; i < neps; ++i) {
		size_t need = strlen(eps[i].name) * 2 + 64;
		if(len + need > cap) {
			cap = (len + need) * 2;
			buf = realloc(buf, cap);
			if(!buf) break;
		}
		len += (size_t)sprintf(buf + len, "%s{\"name\":\"%s\",\"model\":%d}",
				i ? "," : "", eps[i].name, (int)eps[i].execution_model);
	}
	len += (size_t)sprintf(buf + len, "]");
	spvc_context_destroy(ctx);
	return buf;
}

/* a stage's interface list, as JSON:
 *   [{"id":25,"loc":0,"name":"_25"}, ...]
 * kind: 0 = STAGE_INPUT, 1 = STAGE_OUTPUT.
 * `name` is the name SPIRV-Cross generated in the GLSL (`_<id>`). */
static char* s_stage(const unsigned* c_words, int c_count, int kind) {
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
	{
		/* reflection must be tied to the stage's entry point; pick it by
		 * execution model (kind 0 -> Fragment, 1 -> Vertex). */
		const spvc_entry_point* eps = 0;
		size_t neps = 0, k;
		SpvExecutionModel want = kind ? SpvExecutionModelVertex : SpvExecutionModelFragment;
		if(spvc_compiler_get_entry_points(compiler, &eps, &neps) == SPVC_SUCCESS) {
			for(k = 0; k < neps; ++k) {
				if(eps[k].execution_model == want) {
					spvc_compiler_set_entry_point(compiler, eps[k].name, want);
					break;
				}
			}
		}
	}
	if(spvc_compiler_create_shader_resources(compiler, &res) != SPVC_SUCCESS) {
		spvc_context_destroy(ctx);
		return buf;
	}
	if(spvc_resources_get_resource_list_for_type(res,
				kind ? SPVC_RESOURCE_TYPE_STAGE_OUTPUT : SPVC_RESOURCE_TYPE_STAGE_INPUT,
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
char* spvcglue_inputs(const unsigned* c_words, int c_count) {
	return s_stage(c_words, c_count, 0);
}

EMSCRIPTEN_KEEPALIVE
char* spvcglue_outputs(const unsigned* c_words, int c_count) {
	return s_stage(c_words, c_count, 1);
}

EMSCRIPTEN_KEEPALIVE
void spvcglue_free(char* p) { free(p); }
