// smoke.mjs - run the wasm worker headless over shader files.
//
// usage: node smoke.mjs <shader.c> [more.c ...]
// with no args it compiles a few of the rsc/ test shaders.
//
// This mirrors what the static page does: mount the device headers + clang's
// builtin headers into the wasm VFS, call worker_compile, print the result.
// It needs the `out/` tree built by build.sh.
//
// usage: node src/smoke.mjs <shader.c> [more.c ...]

import createAclspvWorker from '../out/worker.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '..', 'out');
const essential = path.resolve(here, '..', '..', 'essential');
const headersDir = path.join(out, 'headers');

// a crashed compile traps the module and makes the instance unusable, so
// give every shader a fresh instance (what the page does on a crash too).
async function makeWorker() {
	const M = await createAclspvWorker({ print: () => {}, printErr: () => {} });
	const FS = M.FS;
	const mkdirp = (p) => {
		let cur = '';
		for (const part of p.split('/').filter(Boolean)) {
			cur += '/' + part;
			try { FS.mkdir(cur); } catch (e) {}
		}
	};
	const loadDir = (dirIn, dirVfs) => {
		for (const ent of fs.readdirSync(dirIn, { withFileTypes: true })) {
			const p = dirIn + '/' + ent.name, v = dirVfs + '/' + ent.name;
			if (ent.isDirectory()) { mkdirp(v); loadDir(p, v); }
			else FS.writeFile(v, fs.readFileSync(p));
		}
	};
	try { FS.mkdir('/playground'); } catch (e) {}
	FS.writeFile('/playground/worker', 'x');
	mkdirp('/lib/clang/24');
	loadDir(path.join(headersDir, 'clang'), '/lib/clang/24');
	mkdirp('/playground/aclspv-inc/aclspv-dev');
	mkdirp('/playground/aclspv-inc/spirv');
	loadDir(path.join(headersDir, 'aclspv-dev'), '/playground/aclspv-inc/aclspv-dev');
	loadDir(path.join(headersDir, 'spirv'), '/playground/aclspv-inc/spirv');

	const writeStr = (s) => {
		const bytes = Buffer.from(s);
		const p = M._malloc(bytes.length + 1);
		M.HEAPU8.set(bytes, p);
		M.HEAPU8[p + bytes.length] = 0;
		return p;
	};
	const readStr = (r) => {
		let s = '', i = r;
		while (M.HEAPU8[i]) s += String.fromCharCode(M.HEAPU8[i++]);
		return s;
	};
	return { M, writeStr, readStr };
}

const files = process.argv.slice(2);
if (!files.length) {
	files.push(
		path.join(essential, 'rsc/test/compile/builtin-spirv-fwidth.c'),
		path.join(essential, 'rsc/test/compile/for.1.0.c'),
		path.join(essential, 'rsc/test/compile/gl-simple.c'),
	);
}

const argv = '-I\n/playground/aclspv-inc';
let okCount = 0, badCount = 0;

for (const f of files) {
	const code = fs.readFileSync(f, 'utf8');
	const { M, writeStr, readStr } = await makeWorker();
	const pCode = writeStr(code), pArgv = writeStr(argv);
	let r = 0;
	try {
		r = M.ccall('worker_compile', 'number',
			['number','number','number','number','number','number','number'],
			[pCode, pArgv, 1, 1, +(process.env.VER||3), 0, 1]);
		const res = JSON.parse(readStr(r));
		if (res.ok) {
			okCount++;
			const outSpv = '/tmp/' + path.basename(f) + '.spv';
			const buf = Buffer.alloc(res.words.length * 4);
			res.words.forEach((w, i) => buf.writeUInt32LE(w >>> 0, i * 4));
			fs.writeFileSync(outSpv, buf);
			console.log(`OK   ${path.basename(f)} words=${res.words.length} -> ${outSpv}`);
		} else {
			badCount++;
			console.log(`FAIL ${path.basename(f)} log=${JSON.stringify(res.log).slice(0,200)}`);
		}
	} catch (e) {
		badCount++;
		console.log(`CRASH ${path.basename(f)}: ${e.message}`);
	} finally {
		if (r) M.ccall('worker_free', null, ['number'], [r]);
		M._free(pCode);
		M._free(pArgv);
	}
}
console.log(`\n${okCount} ok, ${badCount} failed/crashed`);
