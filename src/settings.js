// settings.js - small persisted options for the playground pages.
//
// the defaults are the plain behaviour (a normal textarea with no extra key
// bindings and no line-number gutter); every option is opt-in:
//
//   vimKeys          Esc -> NORMAL mode: K shows the document for the word
//                    under the cursor, :w + Enter compiles; i/a/... back.
//   relativeNumbers  a gutter showing the cursor line absolutely and the
//                    other lines relative to it (relative-absolute numbers).

const STORE_KEY = 'aclspv.playground.settings';
const DEFAULTS = { vimKeys: false, relativeNumbers: false };

function load() {
	try {
		const raw = localStorage.getItem(STORE_KEY);
		if (raw) {
			const o = JSON.parse(raw);
			if (o && typeof o === 'object') return { ...DEFAULTS, ...o };
		}
	} catch (e) {}
	return { ...DEFAULTS };
}

let current = load();
const listeners = new Set();

export function getSettings() { return { ...current }; }
export function getSetting(key) { return current[key]; }

export function setSetting(key, value) {
	if (!(key in DEFAULTS)) return;
	value = !!value;
	if (current[key] === value) return;
	current = { ...current, [key]: value };
	try { localStorage.setItem(STORE_KEY, JSON.stringify(current)); } catch (e) {}
	for (const fn of listeners) fn(current);
}

export function onSettings(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

// wire the toolbar checkboxes carrying `data-setting="<key>"` and keep them in
// sync with the store.
export function wireSettingInputs(root) {
	const els = [...(root || document).querySelectorAll('input[data-setting]')];
	const sync = () => {
		for (const el of els) {
			const k = el.dataset.setting;
			if (k in current) el.checked = !!current[k];
		}
	};
	for (const el of els) {
		el.addEventListener('change', () => setSetting(el.dataset.setting, el.checked));
	}
	onSettings(sync);
	sync();
}
