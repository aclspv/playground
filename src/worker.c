/*
 * aclspv wasm playground worker
 *
 * each call compiles one annotated C source to SPIR-V with aclspv::essential.
 * the caller keeps this module in a Worker so the heavy clang front-end
 * never blocks the page.
 * */

#include <aclspv.h>
#include <aclspv/diag.h>

#include <clang-c/Index.h>
#include <spirv/unified1/spirv.h>

#include <emscripten/emscripten.h>
#include <stdlib.h>
#include <string.h>

/* the worker runs single-threaded: emscripten has no pthread_create for the
 * prebuilt libclang objects. libclang parses on a "safety thread" unless
 * LIBCLANG_NOTHREADS is set, so pin it before the first clang call. */
static void s_pin_single_thread(void) {
	setenv("LIBCLANG_NOTHREADS", "1", 1);
}

/* the source is an unsaved file: libclang owns the buffer for the life of the
 * translation unit, and aclspv's compile phase keeps cursors into the unit
 * until build finishes. one name is enough, both sides dispose before use. */
static const char s_file_name[] = "/shader.c";

/* libclang locates its resource dir from the "executable" path, and on
 * emscripten the musl dladdr stub reports nothing, so it aborts with
 * "could not locate Clang resource path". the worker is linked as a static
 * module, so report the path the harness mounts its virtual root at. the
 * page creates this file in the VFS before the first compile. */
#define WORKER_SELF_PATH "/playground/worker"
int dladdr(const void* c_addr, void* rw_info) {
	struct { const char* dli_fname; void* dli_fbase; const char* dli_sname; void* dli_saddr; }* info;
	(void)c_addr;
	if(!rw_info) return 0;
	info = (void*)rw_info;
	info->dli_fname = WORKER_SELF_PATH;
	info->dli_fbase = 0;
	info->dli_sname = 0;
	info->dli_saddr = 0;
	return 1;
}

/* aclspv-essential was built with __ACLSPV_NO_MALLOC, whose default allocator
 * mmaps pages. emscripten has no usable mmap here, so the playground supplies
 * its own malloc/free pair through the usrcfg hooks.
 *
 * the playground's allocator must keep the page-granular behaviour the rest
 * of the library was written against: the default s_malloc reports the
 * PAGE-ROUNDED size as `r_sz_real`, and aclmem_calloc() grows a vector by
 * reusing that slack without copying (m_sz_real >= c_sz -> reuse). if we
 * hand back exactly the requested size, aclmem_calloc reallocates and drops
 * the existing contents, corrupting the scale/vec chains. so round up to a
 * page like the pgalloc allocator does. */
#define WORKER_ALLOC_PAGE 4096u
static void* s_ps_malloc(aclspv_wrd_t c_sz, aclspv_wrd_t* ae2f_restrict r_sz,
		void* ae2f_restrict * r_mem, void* c_usr) {
	aclspv_wrd_t rounded;
	void* p;
	(void)c_usr;
	rounded = (c_sz + WORKER_ALLOC_PAGE - 1u) & ~(WORKER_ALLOC_PAGE - 1u);
	if(rounded < c_sz) rounded = c_sz;
	p = calloc(1, (size_t)rounded);
	if(!p) { *r_sz = 0; *r_mem = 0; return 0; }
	*r_sz = rounded;
	*r_mem = p;
	return p;
}

static void s_ps_free(void* p, aclspv_wrd_t c_sz, void* c_usr) {
	(void)c_sz; (void)c_usr;
	free(p);
}

/* ── grown byte buffer for assembling the JSON answer ───────────────────── */

typedef struct {
	char*	m_base;
	int	m_len;
	int	m_cap;
} s_buf_t;

static void s_buf_write(s_buf_t* o, const char* s, int n) {
	if(n <= 0) return;
	if(o->m_len + n + 1 > o->m_cap) {
		int cap = o->m_cap ? o->m_cap * 2 : 4096;
		while(cap < o->m_len + n + 1) cap *= 2;
		{
			char* base = (char*)realloc(o->m_base, (size_t)cap);
			if(!base) return;
			o->m_base = base;
			o->m_cap = cap;
		}
	}
	memcpy(o->m_base + o->m_len, s, (size_t)n);
	o->m_len += n;
	o->m_base[o->m_len] = 0;
}

static void s_buf_puts(s_buf_t* o, const char* s) {
	s_buf_write(o, s, (int)strlen(s));
}

static void s_buf_num(s_buf_t* o, long v) {
	char buf[32];
	int i = 0, neg = 0;
	unsigned long u;

	if(v < 0) { neg = 1; u = (unsigned long)(-v); } else u = (unsigned long)v;
	if(!u) buf[i++] = '0';
	while(u) { buf[i++] = (char)('0' + (u % 10)); u /= 10; }
	if(neg) buf[i++] = '-';
	{
		int j;
		for(j = 0; j < i / 2; ++j) {
			char t = buf[j]; buf[j] = buf[i - 1 - j]; buf[i - 1 - j] = t;
		}
	}
	s_buf_write(o, buf, i);
}

/* escape `n` bytes of `s` (not NUL-terminated) as JSON string content. */
static void s_buf_escaped_n(s_buf_t* o, const char* s, int n) {
	int i;
	for(i = 0; i < n && s; ++i) {
		unsigned char c = (unsigned char)s[i];
		if(c == '"' || c == '\\') { char b[2]; b[0] = '\\'; b[1] = (char)c; s_buf_write(o, b, 2); }
		else if(c == '\n') s_buf_puts(o, "\\n");
		else if(c == '\r') s_buf_puts(o, "\\r");
		else if(c == '\t') s_buf_puts(o, "\\t");
		else if(c < 0x20) { char b[8]; b[0] = '\\'; b[1] = 'u'; b[2] = '0'; b[3] = '0';
			b[4] = (char)("0123456789abcdef"[c >> 4]);
			b[5] = (char)("0123456789abcdef"[c & 0xf]);
			s_buf_write(o, b, 6); }
		else { char b = (char)c; s_buf_write(o, &b, 1); }
	}
}

static void s_buf_escaped(s_buf_t* o, const char* s) {
	for(; s && *s; ++s) {
		if(*s == '"' || *s == '\\') { char b[2]; b[0] = '\\'; b[1] = *s; s_buf_write(o, b, 2); }
		else if(*s == '\n') { s_buf_puts(o, "\\n"); }
		else if(*s == '\r') { s_buf_puts(o, "\\r"); }
		else if(*s == '\t') { s_buf_puts(o, "\\t"); }
		else if((unsigned char)*s < 0x20) { char b[8]; b[0] = '\\'; b[1] = 'u'; b[2] = '0'; b[3] = '0';
			b[4] = (char)("0123456789abcdef"[(unsigned char)*s >> 4]);
			b[5] = (char)("0123456789abcdef"[(unsigned char)*s & 0xf]);
			s_buf_write(o, b, 6); }
		else { char b = *s; s_buf_write(o, &b, 1); }
	}
}

/* the words of the last successful compilation, copied out by JS via
 * worker_word / worker_word_count before the next call replaces them. the
 * buffer grows on demand; the cap only guards against an unbounded dump
 * (16M words = 64MB). the logo example is ~127k words. */
#define WORKER_WORD_MAX	(1 << 24)
static aclspv_wrd_t* s_words = 0;
static int s_word_cap = 0;
static int s_word_count = 0;

/* append clang's own diagnostics for `tu` to the log. used only when a parse
 * failed, so the page can show why. */
static void s_diag_dump(s_buf_t* log, CXTranslationUnit tu, int cxerr) {
	unsigned n;
	s_buf_puts(log, "clang parse error: ");
	s_buf_num(log, (long)cxerr);
	s_buf_puts(log, "\n");
	if(!tu) return;
	n = clang_getNumDiagnostics(tu);
	while(n) {
		CXDiagnostic d = clang_getDiagnostic(tu, --n);
		CXString s = clang_formatDiagnostic(d, clang_defaultDiagnosticDisplayOptions());
		const char* c = clang_getCString(s);
		if(c) { s_buf_puts(log, c); s_buf_puts(log, "\n"); }
		clang_disposeString(s);
		clang_disposeDiagnostic(d);
	}
}

/* ── compile one source ───────────────────────────────────────────────────── */

/* argv is newline-separated so the JS caller can send one plain string. each
 * entry is copied because aclspv's config takes them for the duration of the
 * call only. an entry starting with "@" is a file path relative to the
 * virtual /playground directory, which is what the browser mounts. */
static char* s_compile(const char* c_argv_flat,
		int c_flag0, int c_ver_mjr, int c_ver_mnr, int c_mdl_addr, int c_mdl_mem,
		const char* c_src, int c_src_len) {
	x_aclspv_ctx ctx;
	aclspv_usrcfg_t ucfg;
	aclspv_compile_t ret;
	s_buf_t out;
	s_buf_t log;
	char* json = 0;
	const char* argv[20];
	char* argv_buf[20];
	int argc = 0;
	int argv_buf_n = 0;
	int i;
	int ok = 0;
	int has_target = 0;
	int has_wno_implicit = 0;

	memset(&out, 0, sizeof(out));
	memset(&log, 0, sizeof(log));
	memset(&ucfg, 0, sizeof(ucfg));

	/* split the flat argument string; "@path" is left verbatim for clang. */
	while(c_argv_flat && *c_argv_flat && argc < 15) {
		if(!strncmp(c_argv_flat, "-target", 7) || !strncmp(c_argv_flat, "--target", 8))
			has_target = 1;
		if(!strncmp(c_argv_flat, "-Wno-implicit-function-declaration", 35))
			has_wno_implicit = 1;
		const char* nl = strchr(c_argv_flat, '\n');
		int n = nl ? (int)(nl - c_argv_flat) : (int)strlen(c_argv_flat);
		char* a = (char*)malloc((size_t)n + 1);
		if(!a) break;
		memcpy(a, c_argv_flat, (size_t)n);
		a[n] = 0;
		argv_buf[argv_buf_n++] = a;
		argv[argc] = a;
		++argc;
		c_argv_flat += n + (nl ? 1 : 0);
	}

	/* the wasm build's LLVM_DEFAULT_TARGET_TRIPLE is empty, so the driver
	 * fails unless a target is named explicitly. supply one when the caller
	 * (or a preset) did not. */
	if(!has_target) {
		static char target_flag[] = "-target";
		argv[argc++] = target_flag;
		argv[argc++] = "x86_64-unknown-linux-gnu";
	}
	/* clang does not know aclspv's `__builtin_*` intrinsics, so it reports
	 * them as implicit function declarations; that clang error must not abort
	 * a valid shader now that clang diagnostics kill the build. */
	if(!has_wno_implicit) {
		static char wno_implicit[] = "-Wno-implicit-function-declaration";
		argv[argc++] = wno_implicit;
	}
	/* aclspv passes source_filename = 0, so the source has to be IN the argv
	 * or libclang has nothing to parse. the example puts the source first,
	 * before the -I flags; mirror that: prepend when the caller did not. */
	{
		int has_src = 0;
		for(i = 0; i < argc; ++i) if(!strcmp(argv[i], s_file_name)) has_src = 1;
		if(!has_src) {
			for(i = argc; i > 0; --i) argv[i] = argv[i - 1];
			argv[0] = s_file_name;
			++argc;
		}
	}

	ucfg.m_flag0 = (aclspv_wrd_t)c_flag0 | ACLSPV_CTX_FLAG0_KILL_ON_DIAGNOSTICS;
	ucfg.m_ver_spv = aclspv_ver_spv((aclspv_wrd_t)c_ver_mjr, (aclspv_wrd_t)c_ver_mnr);
	ucfg.m_mdl_addr = (aclspv_wrd_t)c_mdl_addr;
	ucfg.m_mdl_mem = (aclspv_wrd_t)c_mdl_mem;
	ucfg.m_layout_default = ACLSPV_LAYOUT_MAX;
	ucfg.m_malloc = s_ps_malloc;
	ucfg.m_free = s_ps_free;

	s_word_count = 0;

	ret = aclspv_init_ctx(&ctx, &ucfg);
	if(ret != ACLSPV_COMPILE_OK) {
		s_buf_puts(&log, "init_ctx failed: ");
		s_buf_num(&log, (long)ret);
	} else {
		const CXIndex cxidx = clang_createIndex(0, 0);
		struct CXUnsavedFile uf;

		uf.Filename = s_file_name;
		uf.Contents = c_src;
		uf.Length = (unsigned long)c_src_len;

		{
			enum CXErrorCode cxerr = 0;
			ret = aclspv_ctx_build2(&ctx, &uf, 1, argv, argc, &cxerr, cxidx);
			if(ret != ACLSPV_COMPILE_OK) {
				/* a failed parse leaves the front-end diagnostics on no TU:
				 * re-run the parse once to show them in the log. */
				CXTranslationUnit tu = 0;
				enum CXErrorCode cx2 = clang_parseTranslationUnit2(cxidx, 0, argv, argc,
						&uf, 1, CXTranslationUnit_None, &tu);
				s_diag_dump(&log, tu, (int)cx2);
				if(tu) clang_disposeTranslationUnit(tu);
				s_buf_puts(&log, "cxerr: ");
				s_buf_num(&log, (long)cxerr);
				s_buf_puts(&log, "\n");
			}
		}

		if(ret == ACLSPV_COMPILE_OK) {
			aclspv_wrd_t* words = 0;
			aclspv_wrdcount_t count = 0;

			if(aclspv_dump_ctx_output(&ctx, &count, &words) == ACLSPV_COMPILE_OK) {
				if((int)count > WORKER_WORD_MAX) {
					s_buf_puts(&log, "module exceeds the worker word cap\n");
				} else {
					if((int)count > s_word_cap) {
						aclspv_wrd_t* grown = (aclspv_wrd_t*)realloc(s_words,
								sizeof(aclspv_wrd_t) * (size_t)count);
						if(grown) { s_words = grown; s_word_cap = (int)count; }
					}
					if((int)count <= s_word_cap) {
						if(count) memcpy(s_words, words, sizeof(aclspv_wrd_t) * (size_t)count);
						s_word_count = (int)count;
						ok = 1;
					} else {
						s_buf_puts(&log, "out of memory for the module words\n");
					}
				}
				free(words);
			} else {
				s_buf_puts(&log, "dump failed\n");
			}
		} else {
			s_buf_puts(&log, "compile status: ");
			s_buf_num(&log, (long)ret);
			s_buf_puts(&log, "\n");
		}
		aclspv_fini_ctx(&ctx);
	}

	/* build the JSON answer: {ok, words[], log} */
	s_buf_puts(&out, "{\"ok\":");
	s_buf_puts(&out, ok ? "true" : "false");
	s_buf_puts(&out, ",\"words\":[");
	for(i = 0; i < s_word_count; ++i) {
		if(i) s_buf_puts(&out, ",");
		s_buf_num(&out, (long)(unsigned)s_words[i]);
	}
	s_buf_puts(&out, "],\"log\":\"");
	s_buf_escaped(&out, log.m_base ? log.m_base : "");
	s_buf_puts(&out, "\"}");

	json = (char*)malloc((size_t)out.m_len + 1);
	if(json) memcpy(json, out.m_base, (size_t)out.m_len + 1);

	free(out.m_base);
	free(log.m_base);
	for(i = 0; i < argv_buf_n; ++i) free(argv_buf[i]);
	return json;
}

EMSCRIPTEN_KEEPALIVE
char* worker_compile(const char* c_src, const char* c_argv_flat,
		int c_flag0, int c_ver_mjr, int c_ver_mnr, int c_mdl_addr, int c_mdl_mem) {
	s_pin_single_thread();
	return s_compile(c_argv_flat, c_flag0, c_ver_mjr, c_ver_mnr, c_mdl_addr, c_mdl_mem,
			c_src, (int)strlen(c_src));
}

EMSCRIPTEN_KEEPALIVE
void worker_free(char* p) { free(p); }

EMSCRIPTEN_KEEPALIVE
int worker_word_count(void) { return s_word_count; }

EMSCRIPTEN_KEEPALIVE
unsigned worker_word(int i) {
	if(i < 0 || i >= s_word_count) return 0;
	return (unsigned)s_words[i];
}

/* one smoke test so the page can tell "wasm loaded" from "wasm actually
 * compiles". runs the same path the page uses. */
/* called by JS right after Module load: mounts the device headers into the
 * wasm VFS. JS writes the tree with Module.FS, then calls this to test the
 * compiler end to end. */
EMSCRIPTEN_KEEPALIVE
int worker_selftest(const char* c_inc) {
	s_pin_single_thread();
	static const char src[] =
		"#include <aclspv-dev/entrypoint.h>\n"
		"#include <aclspv-dev/decor.h>\n"
		"#include <aclspv-dev/storage_class.h>\n"
		"#include <aclspv-dev/flt.h>\n"
		"#include <aclspv-dev/vec.h>\n"
		"typedef __vec(f32, 4) f32x4;\n"
		"_Fragment\n"
		"void fs(_Location0 _Input f32x4* in0, _Location0 _Output f32x4* out0) { *out0 = *in0; }\n";
	char argv[512];
	char* json;
	int ok;

	argv[0] = 0;
	strcat(argv, "-x\nc\n-I\n");
	strcat(argv, c_inc);
	strcat(argv, "\n");
	strcat(argv, s_file_name);

	json = s_compile(argv, 0x0001 /* SYMBOL */, 1, 3, 0 /* Logical */, 1 /* GLSL450 */,
			src, (int)(sizeof(src) - 1));
	ok = json && strstr(json, "\"ok\":true") != 0;
	free(json);
	return ok;
}

/* ── LSP: one open document, clang-c backed queries ─────────────────────────
 *
 * The page keeps the editor text as one open document (`/shader.c`). Every
 * didChange re-parses the translation unit; hover / definition / completion
 * answer cursor queries against it. Positions are LSP style: 0-based line,
 * 0-based column in bytes of the line (the editor is ASCII in practice).
 *
 * Go-to-definition is restricted to the edited file: a symbol declared in an
 * included header (`aclspv-dev/flt.h`) reports `external` instead of a location,
 * because the page cannot open that file. */

static CXIndex s_lsp_idx = 0;
static CXTranslationUnit s_lsp_tu = 0;
static char* s_lsp_src = 0;
static int s_lsp_len = 0;

static const char* const s_lsp_argv[] = {
	s_file_name, "-I", "/playground/aclspv-inc", "-target", "x86_64-unknown-linux-gnu"
};
#define S_LSP_ARGC ((int)(sizeof(s_lsp_argv) / sizeof(s_lsp_argv[0])))

static void s_macros_clear(void);

static void s_lsp_close(void) {
	s_macros_clear();
	if(s_lsp_tu) { clang_disposeTranslationUnit(s_lsp_tu); s_lsp_tu = 0; }
	free(s_lsp_src); s_lsp_src = 0; s_lsp_len = 0;
}

/* parse `c_src` as the open document. returns 1 when a TU is live. */
EMSCRIPTEN_KEEPALIVE
int worker_lsp_open(const char* c_src) {
	struct CXUnsavedFile uf;
	enum CXErrorCode cxerr = CXError_InvalidArguments;
	s_pin_single_thread();
	s_lsp_close();
	if(!s_lsp_idx) s_lsp_idx = clang_createIndex(0, 0);
	if(!s_lsp_idx) return 0;
	s_lsp_len = (int)strlen(c_src);
	s_lsp_src = (char*)malloc((size_t)s_lsp_len + 1);
	if(!s_lsp_src) return 0;
	memcpy(s_lsp_src, c_src, (size_t)s_lsp_len + 1);
	uf.Filename = s_file_name;
	uf.Contents = s_lsp_src;
	uf.Length = (unsigned long)s_lsp_len;
	cxerr = clang_parseTranslationUnit2(s_lsp_idx, 0, s_lsp_argv, S_LSP_ARGC,
			&uf, 1, CXTranslationUnit_DetailedPreprocessingRecord, &s_lsp_tu);
	return s_lsp_tu != 0;
}

EMSCRIPTEN_KEEPALIVE
void worker_lsp_dispose(void) {
	s_lsp_close();
	if(s_lsp_idx) { clang_disposeIndex(s_lsp_idx); s_lsp_idx = 0; }
}

/* the cursor at (line, col), or a null cursor. */
static CXCursor s_lsp_cursor_at(int c_line, int c_col) {
	CXFile file;
	CXSourceLocation loc;
	if(!s_lsp_tu) return clang_getNullCursor();
	file = clang_getFile(s_lsp_tu, s_file_name);
	if(!file) return clang_getNullCursor();
	loc = clang_getLocation(s_lsp_tu, file, c_line + 1, c_col + 1);
	return clang_getCursor(s_lsp_tu, loc);
}

/* spelling location of `loc` when it is inside the edited file. returns 1
 * and fills 0-based line/col on success. */
static int s_lsp_main_location(CXSourceLocation c_loc, int* r_line, int* r_col) {
	CXFile f = 0;
	unsigned line = 0, col = 0, off = 0;
	if(!clang_Location_isFromMainFile(c_loc)) return 0;
	clang_getSpellingLocation(c_loc, &f, &line, &col, &off);
	if(!line) return 0;
	*r_line = (int)line - 1;
	*r_col = (int)col - 1;
	return 1;
}

/* the file name of `loc` (for an "outside this file" note). */
static void s_lsp_file_of(CXSourceLocation c_loc, char* buf, size_t cap) {
	CXFile f = 0;
	unsigned line = 0, col = 0, off = 0;
	CXString name;
	const char* s;
	buf[0] = 0;
	clang_getSpellingLocation(c_loc, &f, &line, &col, &off);
	if(!f) return;
	name = clang_getFileName(f);
	s = clang_getCString(name);
	if(s) {
		size_t n = strlen(s);
		if(n >= cap) n = cap - 1;
		memcpy(buf, s, n);
		buf[n] = 0;
	}
	clang_disposeString(name);
}

/* run one full aclspv build with a diagnostic sink attached, so both the
 * clang front-end errors (ACLSPV_CTX_FLAG0_KILL_ON_DIAGNOSTICS turns them
 * into records) and aclspv's own rejects/warnings land in one x_aclspv_diag.
 * returns the elements as JSON for the LSP publisher:
 *
 *   [{"line":0,"col":0,"endLine":0,"endCol":5,"severity":1,"class":6,
 *     "code":4,"parent":-1,"file":"/shader.c","message":"...",
 *     "fixes":[{"kind":1,"preferred":false,"edits":[{"line":0,"col":0,
 *       "endLine":0,"endCol":0,"text":"..."}]}]}]
 *
 * 0-based LSP line/col, end exclusive (acldiag keeps clang's 1-based
 * inclusive range). severity: 1 error, 2 warning, 3 info, 4 hint.
 * only elements pointing into the edited file are published. */
EMSCRIPTEN_KEEPALIVE
char* worker_lsp_check(const char* c_src) {
	x_aclspv_ctx ctx;
	x_aclspv_diag diag;
	aclspv_usrcfg_t ucfg;
	aclspv_compile_t ret;
	s_buf_t out;
	const char* argv[20];
	int argc = 0;
	int ok = 0;
	CXIndex cxidx;
	struct CXUnsavedFile uf;
	unsigned n_elm, i;
	s_pin_single_thread();
	memset(&out, 0, sizeof(out));
	memset(&ucfg, 0, sizeof(ucfg));
	s_buf_puts(&out, "[");

	argv[argc++] = s_file_name;
	argv[argc++] = "-I";
	argv[argc++] = "/playground/aclspv-inc";
	argv[argc++] = "-target";
	argv[argc++] = "x86_64-unknown-linux-gnu";

	ucfg.m_flag0 = ACLSPV_CTX_FLAG0_SYMBOL | ACLSPV_CTX_FLAG0_KILL_ON_DIAGNOSTICS;
	ucfg.m_ver_spv = aclspv_ver_spv(1, 3);
	ucfg.m_mdl_addr = 0;
	ucfg.m_mdl_mem = 1;
	ucfg.m_layout_default = ACLSPV_LAYOUT_MAX;
	ucfg.m_malloc = s_ps_malloc;
	ucfg.m_free = s_ps_free;

	if(aclspv_init_ctx(&ctx, &ucfg) != ACLSPV_COMPILE_OK) goto done;
	if(aclspv_diag_init(&diag, &ctx)) { aclspv_fini_ctx(&ctx); goto done; }
	aclspv_ctx_change_diag(&diag, &ctx);

	cxidx = clang_createIndex(0, 0);
	uf.Filename = s_file_name;
	uf.Contents = c_src;
	uf.Length = (unsigned long)strlen(c_src);
	{
		enum CXErrorCode cxerr = 0;
		ret = aclspv_ctx_build2(&ctx, &uf, 1, argv, argc, &cxerr, cxidx);
		(void)ret;
	}
	clang_disposeIndex(cxidx);

	n_elm = (unsigned)aclspv_diag_getnum_elm(&diag);
	for(i = 0; i < n_elm; ++i) {
		const aclspv_diagelm_t* elm = aclspv_diag_getelm(&diag, (aclspv_diagelm_idx_t)i);
		const aclspv_diag_path_t* path = 0;
		aclspv_diag_strview_t msg;
		aclspv_diag_strview_t pth = { 0, 0 };
		aclspv_wrd_t sev, cls, code;
		long bl, bc, el, ec;
		if(!elm) continue;
		path = aclspv_diag_getpath(&diag, elm->m_file);
		if(path) pth = aclspv_diag_getview_path(&diag, path->m_name);
		/* only the edited file: skip anything in a header */
		if(pth.m_sz && (pth.m_sz != strlen(s_file_name) || memcmp(pth.m_p, s_file_name, pth.m_sz)))
			continue;
		msg = aclspv_diag_getview_msg(&diag, elm->m_msg);
		sev = elm->m_severity;
		/* the ABORT record s_ctx_diag_push appends when m_err is raised has
		 * no message and no location; it just mirrors the error status the
		 * real records above already describe. skip it. */
		if(elm->m_class == ACLSPV_DIAG_CLASS_ABORT && msg.m_sz == 0) continue;
		cls = elm->m_class;
		code = elm->m_code;
		/* aclspv_diag_severity: INFO=1 WARN=2 ERR=3 -> LSP 3 2 1 */
		{
			long lspsev = 1;
			if(sev == ACLSPV_DIAG_SEVERITY_INFO) lspsev = 3;
			else if(sev == ACLSPV_DIAG_SEVERITY_WARN) lspsev = 2;
			if(out.m_len > 1) s_buf_puts(&out, ",");
			/* clang coordinates are 1-based; end is inclusive -> LSP exclusive */
			bl = elm->m_begin_line ? (long)elm->m_begin_line - 1 : 0;
			bc = elm->m_begin_col ? (long)elm->m_begin_col - 1 : 0;
			el = elm->m_end_line ? (long)elm->m_end_line - 1 : bl;
			ec = elm->m_end_col ? (long)elm->m_end_col : bc + 1;
			if(el == bl && ec <= bc) ec = bc + 1;
			if(el < bl) { el = bl; ec = bc + 1; }
			s_buf_puts(&out, "{\"line\":"); s_buf_num(&out, bl);
			s_buf_puts(&out, ",\"col\":"); s_buf_num(&out, bc);
			s_buf_puts(&out, ",\"endLine\":"); s_buf_num(&out, el);
			s_buf_puts(&out, ",\"endCol\":"); s_buf_num(&out, ec);
			s_buf_puts(&out, ",\"severity\":"); s_buf_num(&out, lspsev);
			s_buf_puts(&out, ",\"class\":"); s_buf_num(&out, (long)cls);
			s_buf_puts(&out, ",\"code\":"); s_buf_num(&out, (long)code);
			s_buf_puts(&out, ",\"parent\":");
			if(elm->m_parent == (aclspv_diagelm_idx_t)0xFFFFFFFFu) s_buf_num(&out, -1);
			else s_buf_num(&out, (long)elm->m_parent);
			s_buf_puts(&out, ",\"message\":\"");
			if(msg.m_p) s_buf_escaped_n(&out, msg.m_p, (int)msg.m_sz);
			s_buf_puts(&out, "\"");
			/* fixes owned by this diagnostic */
			{
				aclspv_wrd_t nf = aclspv_diag_getnum_fix(&diag), k;
				int nfix = 0;
				for(k = 0; k < nf; ++k) {
					const aclspv_diag_fix_t* fx = aclspv_diag_getfix(&diag, (aclspv_diag_fixidx_t)k);
					aclspv_wrd_t ne, j;
					if(!fx || fx->m_diag != (aclspv_diagelm_idx_t)i) continue;
					if(!nfix) s_buf_puts(&out, ",\"fixes\":[");
					else s_buf_puts(&out, ",");
					++nfix;
					s_buf_puts(&out, "{\"kind\":"); s_buf_num(&out, (long)fx->m_kind);
					s_buf_puts(&out, ",\"preferred\":"); s_buf_puts(&out, fx->m_preferred ? "true" : "false");
					s_buf_puts(&out, ",\"edits\":[");
					ne = (aclspv_wrd_t)aclspv_diag_getnum_edit(&diag, (aclspv_diag_fixidx_t)k);
					for(j = 0; j < ne; ++j) {
						const aclspv_diag_edit_t* ed = aclspv_diag_getedit(&diag, (aclspv_diag_fixidx_t)k, j);
						aclspv_diag_strview_t txt;
						if(!ed) continue;
						if(j) s_buf_puts(&out, ",");
						txt = aclspv_diag_getview_fixstr(&diag, ed->m_text);
						s_buf_puts(&out, "{\"line\":"); s_buf_num(&out, (long)(ed->m_begin_line ? ed->m_begin_line - 1 : 0));
						s_buf_puts(&out, ",\"col\":"); s_buf_num(&out, (long)(ed->m_begin_col ? ed->m_begin_col - 1 : 0));
						s_buf_puts(&out, ",\"endLine\":"); s_buf_num(&out, (long)(ed->m_end_line ? ed->m_end_line - 1 : 0));
						s_buf_puts(&out, ",\"endCol\":"); s_buf_num(&out, (long)(ed->m_end_col ? ed->m_end_col - 1 : 0));
						s_buf_puts(&out, ",\"text\":\"");
						if(txt.m_p) s_buf_escaped_n(&out, txt.m_p, (int)txt.m_sz);
						s_buf_puts(&out, "\"}");
					}
					s_buf_puts(&out, "]}");
				}
				if(nfix) s_buf_puts(&out, "]");
			}
			s_buf_puts(&out, "}");
		}
	}
	aclspv_ctx_change_diag(0, &ctx);
	aclspv_diag_fini(&diag);
	aclspv_fini_ctx(&ctx);
done:
	if(!out.m_base) return strdup("[]");
	s_buf_puts(&out, "]");
	{
		char* r = (char*)malloc((size_t)out.m_len + 1);
		if(r) memcpy(r, out.m_base, (size_t)out.m_len + 1);
		free(out.m_base);
		return r;
	}
}

/* ── preprocessor macros: definitions + expansion ────────────────────────────
 *
 * The document (hover) for an identifier that names a macro shows its
 * definition and how the preprocessor inflates it. the macro table is built
 * once per translation unit from the CXCursor_MacroDefinition cursors the
 * TU exposes (CXTranslationUnit_DetailedPreprocessingRecord). each definition
 * is kept as its body text (the extent after the name / parameter list) and
 * the expander substitutes arguments and recurses through the table. */

typedef struct {
	char* name;     /* macro name */
	char* body;     /* normalized replacement text (line continuations folded) */
	char* params;   /* parameter list inside the parens, "" for object-like */
	int fn;         /* function-like */
	char* file;     /* definition file (for the tooltip) */
	int line;       /* 1-based definition line */
} s_macro_t;

static s_macro_t* s_macros = 0;
static int s_num_macros = 0;
static int s_macros_valid = 0;

static void s_macros_clear(void) {
	int i;
	for(i = 0; i < s_num_macros; ++i) {
		free(s_macros[i].name);
		free(s_macros[i].body);
		free(s_macros[i].params);
		free(s_macros[i].file);
	}
	free(s_macros);
	s_macros = 0;
	s_num_macros = 0;
	s_macros_valid = 0;
}

static char* s_strndup(const char* p, int n) {
	char* r = (char*)malloc((size_t)n + 1);
	if(!r) return 0;
	if(n) memcpy(r, p, (size_t)n);
	r[n] = 0;
	return r;
}

static int s_is_ident_start(char c) {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}
static int s_is_ident(char c) {
	return s_is_ident_start(c) || (c >= '0' && c <= '9');
}

/* fold `\\\n`, collapse whitespace runs to one space, trim both ends. */
static char* s_norm_text(const char* p, int n) {
	char* out = (char*)malloc((size_t)n + 1);
	int len = 0, i = 0, ws = 0;
	if(!out) return 0;
	while(i < n) {
		char c = p[i];
		if(c == '\\' && i + 1 < n && (p[i + 1] == '\n' || (p[i + 1] == '\r' && i + 2 < n && p[i + 2] == '\n'))) {
			i += (p[i + 1] == '\r') ? 3 : 2;
			continue;
		}
		if(c == ' ' || c == '\t' || c == '\r' || c == '\n') {
			if(len > 0) ws = 1;
			i++;
			continue;
		}
		if(ws) { out[len++] = ' '; ws = 0; }
		out[len++] = c;
		i++;
	}
	out[len] = 0;
	return out;
}

typedef struct {
	s_macro_t* list;
	int cap;
	int n;
} s_macro_collect_t;

static enum CXChildVisitResult s_count_macro_visit(CXCursor c, CXCursor parent, CXClientData data) {
	(void)parent;
	if(clang_getCursorKind(c) == CXCursor_MacroDefinition && !clang_Cursor_isMacroBuiltin(c))
		(*(int*)data)++;
	return CXChildVisit_Continue;
}

static enum CXChildVisitResult s_collect_macro_visit(CXCursor c, CXCursor parent, CXClientData data) {
	s_macro_collect_t* col = (s_macro_collect_t*)data;
	(void)parent;
	if(clang_getCursorKind(c) != CXCursor_MacroDefinition) return CXChildVisit_Continue;
	if(clang_Cursor_isMacroBuiltin(c)) return CXChildVisit_Continue;
	if(col->n >= col->cap) return CXChildVisit_Continue;
	{
		CXString sp = clang_getCursorSpelling(c);
		const char* name = clang_getCString(sp);
		CXSourceRange ext = clang_getCursorExtent(c);
		CXSourceLocation sl = clang_getRangeStart(ext), el = clang_getRangeEnd(ext);
		CXFile f = 0, f2 = 0;
		unsigned l1 = 0, c1 = 0, o1 = 0, l2 = 0, c2 = 0, o2 = 0;
		size_t sz = 0;
		const char* fc = 0;
		char* raw = 0;
		char* norm = 0;
		char* params = 0;
		int fn = 0;
		if(!name) { clang_disposeString(sp); return CXChildVisit_Continue; }
		fn = clang_Cursor_isMacroFunctionLike(c) ? 1 : 0;
		clang_getSpellingLocation(sl, &f, &l1, &c1, &o1);
		clang_getSpellingLocation(el, &f2, &l2, &c2, &o2);
		fc = clang_getFileContents(s_lsp_tu, f, &sz);
		if(!fc || o2 <= o1 || (int)(o2 - o1) > 8192) raw = 0;
		else raw = s_strndup(fc + o1, (int)(o2 - o1));
		if(raw) {
			int rl = (int)strlen(raw);
			int i = 0;
			/* the extent starts with the name; skip it, then optional (params) and whitespace */
			while(i < rl && raw[i] != ' ' && raw[i] != '\t' && raw[i] != '\n' && raw[i] != '\r' && raw[i] != '(') i++;
			if(fn && i < rl && raw[i] == '(') {
				int d = 0, st = i + 1, k = i;
				while(k < rl) {
					if(raw[k] == '(') d++;
					else if(raw[k] == ')') { d--; if(d == 0) break; }
					k++;
				}
				params = s_strndup(raw + st, k - st);
				i = (k < rl) ? k + 1 : rl;
			} else {
				params = s_strndup("", 0);
			}
			norm = s_norm_text(raw + i, rl - i);
			free(raw);
		}
		if(norm) {
			s_macro_t* m = &col->list[col->n];
			char fnbuf[256];
			CXString fnm = clang_getFileName(f);
			const char* fns = clang_getCString(fnm);
			memset(m, 0, sizeof(*m));
			m->name = s_strndup(name, (int)strlen(name));
			m->body = norm;
			m->params = params ? params : s_strndup("", 0);
			m->fn = fn;
			fnbuf[0] = 0;
			if(fns) { strncpy(fnbuf, fns, sizeof(fnbuf) - 1); fnbuf[sizeof(fnbuf) - 1] = 0; }
			clang_disposeString(fnm);
			m->file = s_strndup(fnbuf, (int)strlen(fnbuf));
			m->line = (int)l1;
			col->n++;
		} else {
			free(params);
		}
		clang_disposeString(sp);
	}
	return CXChildVisit_Continue;
}

static void s_macros_build(void) {
	CXCursor root;
	int count = 0;
	s_macro_collect_t col;
	if(s_macros_valid || !s_lsp_tu) return;
	s_macros_valid = 1;
	root = clang_getTranslationUnitCursor(s_lsp_tu);
	clang_visitChildren(root, s_count_macro_visit, &count);
	if(count <= 0) return;
	s_macros = (s_macro_t*)calloc((size_t)count, sizeof(s_macro_t));
	if(!s_macros) return;
	col.list = s_macros; col.cap = count; col.n = 0;
	root = clang_getTranslationUnitCursor(s_lsp_tu);
	clang_visitChildren(root, s_collect_macro_visit, &col);
	s_num_macros = col.n;
}

static const s_macro_t* s_macro_find(const char* name, int n) {
	int i;
	for(i = 0; i < s_num_macros; ++i) {
		if(s_macros[i].name && (int)strlen(s_macros[i].name) == n && !memcmp(s_macros[i].name, name, (size_t)n))
			return &s_macros[i];
	}
	return 0;
}

/* expand `text` through the macro table into `out` (appended).
 * handles object-like macros and function-like invocations with arguments;
 * `stack` guards against self-referential macros; `depth` caps the chain. */
static void s_expand_text(const char* text, int len, s_buf_t* out,
		const char* const* stack, int depth) {
	int i = 0;
	if(depth > 12) { s_buf_write(out, text, len); return; }
	while(i < len) {
		char c = text[i];
		if(c == '"' || c == '\'') {
			/* string / char literal: copy verbatim */
			char q = c;
			int st = i++;
			while(i < len) {
				if(text[i] == '\\' && i + 1 < len) { i += 2; continue; }
				if(text[i] == q) { i++; break; }
				i++;
			}
			s_buf_write(out, text + st, i - st);
			continue;
		}
		if(c == '/' && i + 1 < len && (text[i + 1] == '/' || text[i + 1] == '*')) {
			if(text[i + 1] == '/') {
				int st = i;
				while(i < len && text[i] != '\n') i++;
				s_buf_write(out, text + st, i - st);
				continue;
			} else {
				int st = i;
				i += 2;
				while(i + 1 < len && !(text[i] == '*' && text[i + 1] == '/')) i++;
				if(i + 1 < len) i += 2;
				s_buf_write(out, text + st, i - st);
				continue;
			}
		}
		if(s_is_ident_start(c)) {
			int st = i;
			const s_macro_t* m;
			int in_stack = 0, k;
			while(i < len && s_is_ident(text[i])) i++;
			/* is this identifier a macro? */
			m = s_macro_find(text + st, i - st);
			if(m) {
				for(k = 0; k < depth; ++k) if(stack && stack[k] && !strcmp(stack[k], m->name)) { in_stack = 1; break; }
			}
			if(m && !in_stack) {
				if(m->fn) {
					/* function-like: only expand when followed by '(' */
					int j = i;
					while(j < len && (text[j] == ' ' || text[j] == '\t')) j++;
					if(j < len && text[j] == '(') {
						/* parse args up to the matching ')' */
						int d = 0, a = j + 1, p = j, argst[32], argen[32], nargs = 0;
						while(p < len) {
							if(text[p] == '(') d++;
							else if(text[p] == ')') { d--; if(d == 0) break; }
							else if(text[p] == ',' && d == 1) {
								if(nargs < 32) { argst[nargs] = a; argen[nargs] = p; nargs++; }
								a = p + 1;
							}
							p++;
						}
						if(p < len && text[p] == ')') {
							if(nargs < 32) { argst[nargs] = a; argen[nargs] = p; nargs++; }
							/* substitute params in body */
							{
								s_buf_t sub;
								const char* b = m->body;
								int bl = (int)strlen(b), bi = 0;
								memset(&sub, 0, sizeof(sub));
								while(bi < bl) {
									if(s_is_ident_start(b[bi])) {
										int bs = bi;
										while(bi < bl && s_is_ident(b[bi])) bi++;
										/* find param index */
										{
											int pidx = -1;
											const char* pp = m->params;
											int pn = pp ? (int)strlen(pp) : 0, pk = 0;
											/* walk params */
											while(pk < pn) {
												int ps, pe;
												while(pk < pn && (pp[pk] == ' ' || pp[pk] == '\t' || pp[pk] == ',')) pk++;
												ps = pk;
												while(pk < pn && pp[pk] != ',' && pp[pk] != ' ' && pp[pk] != '\t') pk++;
												pe = pk;
												if(pe > ps && pe - ps == bi - bs && !memcmp(pp + ps, b + bs, (size_t)(bi - bs))) {
													/* find this param's arg (paramordinal) */
													int ord = 0, q2 = 0;
													while(q2 < ps) { if(pp[q2] == ',') ord++; q2++; }
													if(ord < nargs) {
														int as = argst[ord], ae = argen[ord];
														while(as < ae && (text[as] == ' ' || text[as] == '\t' || text[as] == '\n')) as++;
														while(ae > as && (text[ae - 1] == ' ' || text[ae - 1] == '\t' || text[ae - 1] == '\n')) ae--;
														s_buf_write(&sub, text + as, ae - as);
														pidx = ord;
													}
													break;
												}
											}
											if(pidx < 0) s_buf_write(&sub, b + bs, bi - bs);
										}
									} else {
										char ch = b[bi++];
										s_buf_write(&sub, &ch, 1);
									}
								}
								{
									const char* stk[16];
									int sk;
									for(sk = 0; sk < depth && sk < 15; ++sk) stk[sk] = stack[sk];
									stk[depth] = m->name;
									s_expand_text(sub.m_base ? sub.m_base : "", sub.m_len, out, stk, depth + 1);
									free(sub.m_base);
								}
							}
							i = p + 1;
							continue;
						}
					}
				} else {
					const char* stk[16];
					int sk;
					for(sk = 0; sk < depth && sk < 15; ++sk) stk[sk] = stack[sk];
					stk[depth] = m->name;
					s_expand_text(m->body, (int)strlen(m->body), out, stk, depth + 1);
					continue;
				}
			}
			/* not a macro: emit the identifier as is */
			s_buf_write(out, text + st, i - st);
			continue;
		}
		s_buf_write(out, &c, 1);
		i++;
	}
}

/* the identifier under (line, col) in the editor text, copied into buf.
 * *r_off gets the identifier's offset in the source (the invocation args
 * after it are read from there). */
static int s_lsp_ident_at(int c_line, int c_col, char* buf, int cap, int* r_off) {
	int off = 0, line = 0, i = 0, n = 0;
	const char* v = s_lsp_src;
	if(!v) return 0;
	while(i < s_lsp_len && line < c_line) {
		if(v[i] == '\n') line++;
		i++;
	}
	off = i + c_col;
	if(off > s_lsp_len) off = s_lsp_len;
	/* if the caret is right after an identifier, use the char before it */
	if(off >= s_lsp_len || !s_is_ident(v[off])) {
		if(off > 0 && s_is_ident(v[off - 1])) off--;
		else return 0;
	}
	if(!s_is_ident(v[off])) return 0;
	while(off > 0 && s_is_ident(v[off - 1])) off--;
	n = 0;
	while(off + n < s_lsp_len && s_is_ident(v[off + n]) && n < cap - 1) { buf[n] = v[off + n]; n++; }
	buf[n] = 0;
	if(r_off) *r_off = off;
	return n > 0 && s_is_ident_start(buf[0]);
}

/* a JSON string value into `out`. */
static void s_lsp_str(s_buf_t* o, const char* k, const char* v) {
	s_buf_puts(o, ",\""); s_buf_puts(o, k); s_buf_puts(o, "\":\"");
	s_buf_escaped(o, v ? v : "");
	s_buf_puts(o, "\"");
}

/* the document for a macro at (line, col): the #define and how the
 * preprocessor inflates it (one step: the definition body expanded through
 * the macro table). returns 1 and writes JSON into `out` when it handled it. */
static int s_lsp_macro_hover(int c_line, int c_col, s_buf_t* out) {
	char ident[128];
	const s_macro_t* m;
	s_buf_t exp;
	char* deftext;
	int ioff = 0;
	if(!s_lsp_ident_at(c_line, c_col, ident, (int)sizeof(ident), &ioff)) return 0;
	s_macros_build();
	m = s_macro_find(ident, (int)strlen(ident));
	if(!m) return 0;
	memset(&exp, 0, sizeof(exp));
	{
		const char* stk[16];
		int k;
		for(k = 0; k < 16; ++k) stk[k] = 0;
		if(m->fn) {
			/* expand the invocation as written at the cursor (the call's
			 * arguments get substituted), when it is followed by '(' */
			int j = ioff + (int)strlen(ident);
			while(j < s_lsp_len && (s_lsp_src[j] == ' ' || s_lsp_src[j] == '\t')) j++;
			if(j < s_lsp_len && s_lsp_src[j] == '(') {
				int d = 0, p = j;
				while(p < s_lsp_len) {
					if(s_lsp_src[p] == '(') d++;
					else if(s_lsp_src[p] == ')') { d--; if(d == 0) break; }
					p++;
				}
				if(p < s_lsp_len) {
					s_expand_text(s_lsp_src + ioff, p + 1 - ioff, &exp, stk, 0);
				}
			}
		}
		if(!exp.m_base) s_expand_text(m->body ? m->body : "", m->body ? (int)strlen(m->body) : 0, &exp, stk, 0);
	}
	/* `#define NAME(params) body` */
	{
		s_buf_t d;
		memset(&d, 0, sizeof(d));
		s_buf_puts(&d, "#define ");
		s_buf_puts(&d, m->name);
		if(m->fn) { s_buf_puts(&d, "("); s_buf_puts(&d, m->params ? m->params : ""); s_buf_puts(&d, ")"); }
		if(m->body && *m->body) { s_buf_puts(&d, " "); s_buf_puts(&d, m->body); }
		deftext = d.m_base ? d.m_base : 0;
	}
	out->m_len = 0;
	s_buf_puts(out, "{\"ok\":true");
	s_lsp_str(out, "kind", "macro");
	s_lsp_str(out, "name", m->name);
	s_lsp_str(out, "def", deftext ? deftext : "");
	s_buf_puts(out, ",\"expanded\":\"");
	if(exp.m_base && exp.m_len) s_buf_escaped(out, exp.m_base);
	s_buf_puts(out, "\"");
	if(m->line) { s_buf_puts(out, ",\"line\":"); s_buf_num(out, (long)m->line - 1); }
	s_lsp_str(out, "file", m->file ? m->file : "");
	s_buf_puts(out, ",\"inFile\":false}");
	free(deftext);
	free(exp.m_base);
	return 1;
}

/* hover at (line, col): {"ok":true,"kind":"...","name":"...","type":"...",
 *   "line":n,"col":n,"inFile":true}  or {"ok":false}.
 * a preprocessor macro name gets the macro form (see s_lsp_macro_hover):
 *   {"ok":true,"kind":"macro","name":"...","def":"#define ...","expanded":"...",
 *    "line":n,"file":"..."} */
EMSCRIPTEN_KEEPALIVE
char* worker_lsp_hover(int c_line, int c_col) {
	s_buf_t out;
	CXCursor cur;
	CXCursor ref;
	CXCursor def;
	CXString kind, name, type;
	memset(&out, 0, sizeof(out));
	s_buf_puts(&out, "{\"ok\":false}");
	if(!s_lsp_tu) return out.m_base;
	if(s_lsp_macro_hover(c_line, c_col, &out)) return out.m_base;
	out.m_len = 0;
	s_buf_puts(&out, "{\"ok\":false}");
	cur = s_lsp_cursor_at(c_line, c_col);
	if(clang_Cursor_isNull(cur) || clang_isInvalid(clang_getCursorKind(cur)))
		return out.m_base;
	ref = clang_getCursorReferenced(cur);
	if(clang_Cursor_isNull(ref)) ref = cur;
	kind = clang_getCursorKindSpelling(clang_getCursorKind(ref));
	name = clang_getCursorSpelling(ref);
	type = clang_getTypeSpelling(clang_getCursorType(ref));
	def = clang_getCursorDefinition(ref);
	if(clang_Cursor_isNull(def)) def = ref;
	{
		CXSourceLocation dloc = clang_getCursorLocation(def);
		int line = 0, col = 0;
		out.m_len = 0;
		s_buf_puts(&out, "{\"ok\":true");
		s_lsp_str(&out, "kind", clang_getCString(kind));
		s_lsp_str(&out, "name", clang_getCString(name));
		s_lsp_str(&out, "type", clang_getCString(type));
		if(s_lsp_main_location(dloc, &line, &col)) {
			s_buf_puts(&out, ",\"line\":"); s_buf_num(&out, line);
			s_buf_puts(&out, ",\"col\":"); s_buf_num(&out, col);
			s_buf_puts(&out, ",\"inFile\":true");
		} else {
			char fn[256];
			s_lsp_file_of(dloc, fn, sizeof(fn));
			s_lsp_str(&out, "file", fn);
			s_buf_puts(&out, ",\"inFile\":false");
		}
		s_buf_puts(&out, "}");
	}
	clang_disposeString(kind);
	clang_disposeString(name);
	clang_disposeString(type);
	return out.m_base;
}

/* go-to-definition at (line, col). only a definition inside the edited file
 * yields a location:
 *   {"ok":true,"line":n,"col":n,"name":"..."}
 *   {"ok":false,"reason":"external","file":"aclspv-dev/flt.h"}  (outside this file)
 *   {"ok":false,"reason":"none"}                             (nothing to jump to)
 * `external` is the "no outer-file goto definition" case: the client just
 * shows the note instead of jumping. */
EMSCRIPTEN_KEEPALIVE
char* worker_lsp_definition(int c_line, int c_col) {
	s_buf_t out;
	CXCursor cur, ref, def;
	CXSourceLocation dloc;
	CXString name;
	int line = 0, col = 0;
	memset(&out, 0, sizeof(out));
	s_buf_puts(&out, "{\"ok\":false,\"reason\":\"none\"}");
	if(!s_lsp_tu) return out.m_base;
	cur = s_lsp_cursor_at(c_line, c_col);
	if(clang_Cursor_isNull(cur) || clang_isInvalid(clang_getCursorKind(cur)))
		return out.m_base;
	ref = clang_getCursorReferenced(cur);
	if(clang_Cursor_isNull(ref)) ref = cur;
	def = clang_getCursorDefinition(ref);
	if(clang_Cursor_isNull(def)) def = ref;
	dloc = clang_getCursorLocation(def);
	name = clang_getCursorSpelling(def);
	out.m_len = 0;
	if(s_lsp_main_location(dloc, &line, &col)) {
		s_buf_puts(&out, "{\"ok\":true");
		s_buf_puts(&out, ",\"line\":"); s_buf_num(&out, line);
		s_buf_puts(&out, ",\"col\":"); s_buf_num(&out, col);
		s_lsp_str(&out, "name", clang_getCString(name));
		s_buf_puts(&out, "}");
	} else if(clang_isDeclaration(clang_getCursorKind(def))) {
		char fn[256];
		s_lsp_file_of(dloc, fn, sizeof(fn));
		s_buf_puts(&out, "{\"ok\":false,\"reason\":\"external\"");
		s_lsp_str(&out, "file", fn);
		s_lsp_str(&out, "name", clang_getCString(name));
		s_buf_puts(&out, "}");
	}
	clang_disposeString(name);
	return out.m_base;
}

/* completion at (line, col): {"ok":true,"items":[{"label":"...","kind":"..."}, ...]} */
EMSCRIPTEN_KEEPALIVE
char* worker_lsp_completion(int c_line, int c_col) {
	s_buf_t out;
	struct CXUnsavedFile uf;
	CXCodeCompleteResults* res;
	unsigned i, n;
	memset(&out, 0, sizeof(out));
	s_buf_puts(&out, "{\"ok\":false}");
	if(!s_lsp_tu) return out.m_base;
	uf.Filename = s_file_name;
	uf.Contents = s_lsp_src;
	uf.Length = (unsigned long)s_lsp_len;
	res = clang_codeCompleteAt(s_lsp_tu, s_file_name, c_line + 1, c_col + 1,
			&uf, 1, clang_defaultCodeCompleteOptions());
	if(!res) return out.m_base;
	out.m_len = 0;
	s_buf_puts(&out, "{\"ok\":true,\"items\":[");
	n = res->NumResults;
	if(n > 300) n = 300;
	for(i = 0; i < n; ++i) {
		CXCompletionString cs = res->Results[i].CompletionString;
		CXString typed = clang_getCompletionChunkText(cs, 0);
		const char* t = clang_getCString(typed);
		if(i) s_buf_puts(&out, ",");
		s_buf_puts(&out, "{\"label\":\"");
		s_buf_escaped(&out, t ? t : "");
		s_buf_puts(&out, "\",\"kind\":");
		s_buf_num(&out, (long)clang_getCompletionChunkKind(cs, 0));
		s_buf_puts(&out, ",\"priority\":");
		s_buf_num(&out, (long)clang_getCompletionPriority(cs));
		s_buf_puts(&out, "}");
		clang_disposeString(typed);
	}
	s_buf_puts(&out, "]}");
	clang_disposeCodeCompleteResults(res);
	return out.m_base;
}

