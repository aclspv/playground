/*
 * spirv-tools wasm glue: disassemble and validate a SPIR-V word stream.
 *
 * built against the emscripten SPIRV-Tools static library; the page loads
 * the resulting wasm next to the aclspv worker.
 * */
#include <spirv-tools/libspirv.h>
#include <emscripten/emscripten.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

/* returns a malloc'd text (caller frees with spvglue_free). on failure the
 * text contains the diagnostic. */
EMSCRIPTEN_KEEPALIVE
char* spvglue_dis(const unsigned* c_words, int c_count) {
	spv_context ctx = spvContextCreate(SPV_ENV_UNIVERSAL_1_6);
	spv_text text = 0;
	spv_diagnostic diag = 0;
	spv_result_t r;
	char* out;

	if(!ctx) return strdup("spirv-tools: could not create context");
	r = spvBinaryToText(ctx, (const uint32_t*)c_words, (size_t)c_count,
		SPV_BINARY_TO_TEXT_OPTION_NO_HEADER | SPV_BINARY_TO_TEXT_OPTION_INDENT,
		&text, &diag);
	if(r != SPV_SUCCESS && diag && diag->error) {
		out = strdup(diag->error);
	} else if(text && text->str) {
		out = strdup(text->str);
	} else {
		out = strdup("spirv-tools: empty disassembly");
	}
	if(text) spvTextDestroy(text);
	if(diag) spvDiagnosticDestroy(diag);
	spvContextDestroy(ctx);
	return out;
}

EMSCRIPTEN_KEEPALIVE
char* spvglue_val(const unsigned* c_words, int c_count) {
	spv_context ctx = spvContextCreate(SPV_ENV_UNIVERSAL_1_6);
	spv_const_binary_t bin = { (const uint32_t*)c_words, (size_t)c_count };
	spv_diagnostic diag = 0;
	spv_result_t r;
	char* out;

	if(!ctx) return strdup("spirv-tools: could not create context");
	r = spvValidate(ctx, &bin, &diag);
	if(r == SPV_SUCCESS) {
		out = strdup("");
	} else if(diag && diag->error) {
		out = strdup(diag->error);
	} else {
		out = strdup("spirv-tools: validation failed");
	}
	if(diag) spvDiagnosticDestroy(diag);
	spvContextDestroy(ctx);
	return out;
}

EMSCRIPTEN_KEEPALIVE
void spvglue_free(char* p) { free(p); }
