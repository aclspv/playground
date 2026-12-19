/*
 * aclspv wasm playground worker
 *
 * each call compiles one annotated C source to SPIR-V with aclspv::essential.
 * the caller keeps this module in a Worker so the heavy clang front-end
 * never blocks the page.
 * */

#include <aclspv.h>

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
	int i;
	int ok = 0;
	int has_target = 0;

	memset(&out, 0, sizeof(out));
	memset(&log, 0, sizeof(log));
	memset(&ucfg, 0, sizeof(ucfg));

	/* split the flat argument string; "@path" is left verbatim for clang. */
	while(c_argv_flat && *c_argv_flat && argc < 15) {
		if(!strncmp(c_argv_flat, "-target", 7) || !strncmp(c_argv_flat, "--target", 8))
			has_target = 1;
		const char* nl = strchr(c_argv_flat, '\n');
		int n = nl ? (int)(nl - c_argv_flat) : (int)strlen(c_argv_flat);
		char* a = (char*)malloc((size_t)n + 1);
		if(!a) break;
		memcpy(a, c_argv_flat, (size_t)n);
		a[n] = 0;
		argv_buf[argc] = a;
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

	ucfg.m_flag0 = (aclspv_wrd_t)c_flag0;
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
	for(i = 0; i < argc; ++i) free(argv_buf[i]);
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
		"#include <aclspv/entrypoint.h>\n"
		"#include <aclspv/decor.h>\n"
		"#include <aclspv/storage_class.h>\n"
		"#include <aclspv/flt.h>\n"
		"#include <aclspv/vec.h>\n"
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
