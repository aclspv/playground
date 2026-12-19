// lspclient.js - tiny Language Server Protocol style client for the playground.
//
// The "server" is the same wasm worker that compiles shaders (worker-boot.js):
// JSON-RPC-ish messages ride on the worker's postMessage channel:
//   page -> worker : { type:'lsp', id?, method, params }
//   worker -> page : { type:'lsp-result', id, result }
//                    { type:'lsp-error', id, error }
//                    { type:'lsp-notify', method, params }
//
// the server side lives in worker-boot.js; diagnostics are acldiag records
// (aclspv's own diagnostic context), hover/definition/completion are clang-c
// cursor queries over the parsed document. definition never leaves the edited
// file: an out-of-file symbol answers `{ok:false, reason:'external', file}`.

export function createLspClient(sendLsp) {
	let seq = 0;
	const pending = new Map();
	const notifHandlers = [];

	return {
		// route one worker message; true when it was an lsp message
		handleMessage(data) {
			if (!data || typeof data.type !== 'string' || !data.type.startsWith('lsp-')) return false;
			if (data.type === 'lsp-result' || data.type === 'lsp-error') {
				const p = pending.get(data.id);
				if (!p) return true;
				pending.delete(data.id);
				if (data.type === 'lsp-error') p.reject(new Error(data.error || 'lsp error'));
				else p.resolve(data.result);
				return true;
			}
			if (data.type === 'lsp-notify') {
				for (const fn of notifHandlers) fn(data.method, data.params);
				return true;
			}
			return true;
		},
		request(method, params) {
			const id = ++seq;
			return new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject });
				sendLsp({ type: 'lsp', id, method, params });
			});
		},
		notify(method, params) {
			sendLsp({ type: 'lsp', method, params });
		},
		onNotification(fn) { notifHandlers.push(fn); },
		// reject everything in flight (the worker was recreated)
		reset() {
			for (const [, p] of pending) p.reject(new Error('worker restarted'));
			pending.clear();
		},
	};
}
