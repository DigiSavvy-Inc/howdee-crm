/**
 * #730: read and write wrangler.jsonc as text, so the comments survive. Pure (no node imports):
 * scripts/deploy.mjs and the public export use it, and the unit tests run it in workerd.
 *
 * `configFromTemplate` turns wrangler.example.jsonc into a ready-to-use wrangler.jsonc: default
 * names, no database id (`npm run deploy` creates the database and writes the id), no public URL
 * (the deploy fills in the Worker's workers.dev address).
 */

/** Names a new install gets. A database name already used on the account stops the deploy unless adopted (see deploy-plan.mjs). */
export const DEFAULT_NAMES = Object.freeze({
	worker: 'howdee-crm',
	database: 'howdee-crm',
	bucket: 'howdee-crm-media'
});

/** The template's stand-in public URL. */
export const TEMPLATE_PUBLIC_URL = 'https://crm.example.com';

const HEADER = [
	'\t// Written from wrangler.example.jsonc (#730). `npm run deploy` creates the D1 database and the R2',
	'\t// bucket named below when they are missing, writes the database id here, and fills in',
	'\t// PUBLIC_BASE_URL with the Worker\'s workers.dev address. Edit the names before the first deploy',
	'\t// if you want others. This file holds no secrets.'
].join('\n');

/** @param {string} s */
function quote(s) {
	return JSON.stringify(s);
}

/**
 * Remove comments and trailing commas so JSON.parse can read a JSONC file. Strings are kept as is.
 * @param {string} text
 */
export function stripJsonc(text) {
	let out = '';
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j + 1;
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
		} else if (c === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end < 0 ? text.length : end + 2;
		} else {
			out += c;
			i++;
		}
	}
	return out.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * @typedef {{
 *   name: string,
 *   database: { name: string, id: string | null },
 *   bucket: string,
 *   publicBaseUrl: string
 * }} InstallConfig
 */

/**
 * The parts of wrangler.jsonc the deploy needs: Worker name, the `DB` database, the `MEDIA` bucket
 * and the PUBLIC_BASE_URL var.
 * @param {string} text
 * @returns {InstallConfig}
 */
export function readConfig(text) {
	/** @type {any} */
	let cfg;
	try {
		cfg = JSON.parse(stripJsonc(text));
	} catch (e) {
		throw new Error(`wrangler.jsonc isn't valid JSONC: ${e instanceof Error ? e.message : e}`);
	}
	const db = (cfg.d1_databases ?? []).find((/** @type {any} */ d) => d?.binding === 'DB');
	if (!db) throw new Error('wrangler.jsonc has no D1 binding "DB"');
	if (typeof db.database_name !== 'string' || !db.database_name) throw new Error('D1 binding "DB" has no database_name');
	const media = (cfg.r2_buckets ?? []).find((/** @type {any} */ b) => b?.binding === 'MEDIA');
	if (!media || typeof media.bucket_name !== 'string' || !media.bucket_name) {
		throw new Error('wrangler.jsonc has no R2 binding "MEDIA" with a bucket_name');
	}
	if (typeof cfg.name !== 'string' || !cfg.name) throw new Error('wrangler.jsonc has no Worker "name"');
	const id = typeof db.database_id === 'string' && db.database_id.trim() ? db.database_id.trim() : null;
	return {
		name: cfg.name,
		database: { name: db.database_name, id },
		bucket: media.bucket_name,
		publicBaseUrl: typeof cfg.vars?.PUBLIC_BASE_URL === 'string' ? cfg.vars.PUBLIC_BASE_URL : ''
	};
}

/**
 * True only for a missing or empty id or the template's all-zero UUID. Anything else counts as a
 * real id: the deploy never replaces it and never creates a database in its place.
 * @param {string | null | undefined} id
 */
export function isPlaceholderDatabaseId(id) {
	const v = (id ?? '').trim();
	return v === '' || /^[0-]+$/.test(v);
}

/**
 * True when PUBLIC_BASE_URL is empty or still the template's stand-in, so the deploy may fill it in.
 * @param {string} url
 */
export function needsPublicUrl(url) {
	const u = (url ?? '').trim().replace(/\/+$/, '');
	return u === '' || u === TEMPLATE_PUBLIC_URL;
}

/**
 * The text range of the object that holds `"binding": "<binding>"`.
 * @param {string} text
 * @param {string} binding
 */
function bindingBlock(text, binding) {
	const at = text.search(new RegExp(`"binding"\\s*:\\s*${quote(binding).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
	if (at < 0) return null;
	const start = text.lastIndexOf('{', at);
	const end = text.indexOf('}', at);
	if (start < 0 || end < 0) return null;
	return { start, end };
}

/**
 * Replace the string value of `"key": "…"` inside [start, end).
 * @param {string} text
 * @param {string} key
 * @param {string} value
 * @param {{ start: number, end: number }} [range]
 */
function setString(text, key, value, range = { start: 0, end: text.length }) {
	const part = text.slice(range.start, range.end);
	const re = new RegExp(`("${key}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`);
	if (!re.test(part)) return null;
	return text.slice(0, range.start) + part.replace(re, (_, head) => `${head}${quote(value)}`) + text.slice(range.end);
}

/**
 * Write the D1 id into the `DB` binding (replacing a placeholder, or adding the key after
 * database_name).
 * @param {string} text
 * @param {string} id
 */
export function setDatabaseId(text, id) {
	const block = bindingBlock(text, 'DB');
	if (!block) throw new Error('wrangler.jsonc has no D1 binding "DB"');
	const replaced = setString(text, 'database_id', id, block);
	if (replaced !== null) return replaced;
	const part = text.slice(block.start, block.end);
	const m = part.match(/([ \t]*)"database_name"\s*:\s*"(?:[^"\\]|\\.)*"(\s*,)?/);
	if (!m || m.index === undefined) throw new Error('D1 binding "DB" has no database_name');
	const insertAt = block.start + m.index + m[0].length;
	const indent = m[1];
	const line = m[2] ? `\n${indent}"database_id": ${quote(id)},` : `,\n${indent}"database_id": ${quote(id)}`;
	return text.slice(0, insertAt) + line + text.slice(insertAt);
}

/**
 * Index of the first `ch` that is code (not inside a string or a comment), or -1.
 * @param {string} text
 * @param {string} ch
 */
function firstCodeIndex(text, ch) {
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === ch) return i;
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			i = j + 1;
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
		} else if (c === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end < 0 ? text.length : end + 2;
		} else {
			i++;
		}
	}
	return -1;
}

/**
 * The same text with every comment replaced by spaces (newlines kept), so positions still match.
 * Strings are kept as they are. #768: lets `setVar` skip commented-out vars such as
 * `// "PUBLIC_BASE_URL": ""` in the template.
 * @param {string} text
 * @returns {string}
 */
export function maskComments(text) {
	let out = '';
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j + 1;
		} else if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
			let end = 0;
			if (text[i + 1] === '/') {
				end = text.indexOf('\n', i);
				if (end < 0) end = text.length;
			} else {
				end = text.indexOf('*/', i + 2);
				end = end < 0 ? text.length : end + 2;
			}
			out += text.slice(i, end).replace(/[^\n]/g, ' ');
			i = end;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

/**
 * Index just past the string that starts at `i` (a `"`), in text whose comments are masked.
 * @param {string} masked
 * @param {number} i
 * @returns {number}
 */
function stringEnd(masked, i) {
	let j = i + 1;
	while (j < masked.length && masked[j] !== '"') j += masked[j] === '\\' ? 2 : 1;
	return Math.min(j + 1, masked.length);
}

/**
 * Index of the `}` / `]` that closes the object or array opening at `open`, by brace depth (strings
 * skipped; comments must already be masked), or -1.
 * @param {string} masked
 * @param {number} open
 * @returns {number}
 */
function closingIndex(masked, open) {
	let depth = 0;
	let i = open;
	while (i < masked.length) {
		const c = masked[i];
		if (c === '"') {
			i = stringEnd(masked, i);
			continue;
		}
		if (c === '{' || c === '[') depth++;
		else if (c === '}' || c === ']') {
			depth--;
			if (depth === 0) return i;
		}
		i++;
	}
	return -1;
}

/**
 * Index just past the JSON value that starts at `at` (string, object, array, or a bare literal
 * such as `null`, `true` or a number), in masked text.
 * @param {string} masked
 * @param {number} at
 * @returns {number}
 */
function valueEnd(masked, at) {
	const c = masked[at];
	if (c === '"') return stringEnd(masked, at);
	if (c === '{' || c === '[') {
		const close = closingIndex(masked, at);
		return close < 0 ? masked.length : close + 1;
	}
	let i = at;
	while (i < masked.length && !/[\s,}\]]/.test(masked[i])) i++;
	return i;
}

/**
 * A key at the top level of the object body [start, end) (nested objects and arrays are skipped):
 * where its value starts and ends, or null. A key written twice gives the LAST one, the one a JSON
 * parser keeps (and so what `readVar` reads). Comments must already be masked.
 * @param {string} masked
 * @param {number} start
 * @param {number} end
 * @param {string} key
 * @returns {{ keyStart: number, valueStart: number, valueEnd: number } | null}
 */
function findKey(masked, start, end, key) {
	/** @type {{ keyStart: number, valueStart: number, valueEnd: number } | null} */
	let found = null;
	let depth = 0;
	let i = start;
	while (i < end) {
		const c = masked[i];
		if (c === '"') {
			const close = stringEnd(masked, i);
			if (depth === 0) {
				let k = close;
				while (k < end && /\s/.test(masked[k])) k++;
				if (masked[k] === ':') {
					/** @type {unknown} */
					let name = null;
					try {
						name = JSON.parse(masked.slice(i, close));
					} catch {
						name = null;
					}
					let v = k + 1;
					while (v < end && /\s/.test(masked[v])) v++;
					if (name === key) found = { keyStart: i, valueStart: v, valueEnd: valueEnd(masked, v) };
				}
			}
			i = close;
			continue;
		}
		if (c === '{' || c === '[') depth++;
		else if (c === '}' || c === ']') depth--;
		i++;
	}
	return found;
}

/**
 * The top-level "vars" key in masked text (never one inside "env"), whatever its value, or null.
 * @param {string} masked the file with its comments masked (`maskComments`)
 * @returns {{ keyStart: number, valueStart: number, valueEnd: number } | null}
 */
function topLevelVars(masked) {
	const open = masked.indexOf('{');
	if (open < 0) return null;
	const close = closingIndex(masked, open);
	return findKey(masked, open + 1, close < 0 ? masked.length : close, 'vars');
}

/**
 * The range of the top-level "vars" object's body: from just after its `{` to its closing `}`;
 * null when there is none (a commented-out one, or one inside "env", doesn't count).
 * @param {string} text
 * @returns {{ start: number, end: number } | null}
 */
function varsBody(text) {
	const masked = maskComments(text);
	const found = topLevelVars(masked);
	if (!found || masked[found.valueStart] !== '{') return null;
	const end = closingIndex(masked, found.valueStart);
	if (end < 0) return null;
	return { start: found.valueStart + 1, end };
}

/**
 * The string value of a var under the top-level "vars" (never one under "env"), or null when the
 * key is absent (a commented-out line counts as absent), not a string (e.g. `null`), or the file
 * isn't valid JSONC.
 * @param {string} text
 * @param {string} key
 * @returns {string | null}
 */
export function readVar(text, key) {
	try {
		const v = JSON.parse(stripJsonc(text))?.vars?.[key];
		return typeof v === 'string' ? v : null;
	} catch {
		return null;
	}
}

/**
 * Set a string var under the top-level "vars" (a "vars" inside "env" is never touched): replace
 * its current value, whatever it is (a string, `null`, a number, an object), or add the key when
 * it's missing (and the "vars" block too, when there is none; a top-level "vars" that isn't an
 * object is replaced by one). A key written twice is edited where it is last. The block's end is found by brace
 * depth, so a nested object value doesn't end it early. Comments are never edited (#768): a
 * commented-out line for the same key stays as it is and the key is added as code. Never throws for
 * a missing key.
 * @param {string} text
 * @param {string} key
 * @param {string} value
 * @returns {string}
 */
export function setVar(text, key, value) {
	const body = varsBody(text);
	if (body) {
		const raw = text.slice(body.start, body.end);
		const maskedAll = maskComments(text);
		const masked = maskedAll.slice(body.start, body.end);
		// Any current value (a string, null, a number, a nested object) is replaced in place.
		const found = findKey(maskedAll, body.start, body.end, key);
		if (found) return `${text.slice(0, found.valueStart)}${quote(value)}${text.slice(found.valueEnd)}`;
		if (raw.trim() === '') return `${text.slice(0, body.start)} ${quote(key)}: ${quote(value)} ${text.slice(body.end)}`;
		// A comma only when other keys follow (the body has code, not just comments).
		const comma = masked.trim() === '' ? '' : ',';
		return `${text.slice(0, body.start)}\n\t\t${quote(key)}: ${quote(value)}${comma}${raw}${text.slice(body.end)}`;
	}
	// A top-level "vars" that isn't an object (null, [], a string): replace that value.
	const maskedText = maskComments(text);
	const notObject = topLevelVars(maskedText);
	if (notObject && maskedText[notObject.valueStart] !== '{') return `${text.slice(0, notObject.valueStart)}{ ${quote(key)}: ${quote(value)} }${text.slice(notObject.valueEnd)}`;
	// No "vars" at all: add it as the first top-level key (the object always has "name" after it).
	const open = firstCodeIndex(text, '{');
	if (open < 0) throw new Error('wrangler.jsonc has no top-level object');
	return `${text.slice(0, open + 1)}\n\t"vars": { ${quote(key)}: ${quote(value)} },${text.slice(open + 1)}`;
}

/**
 * The `DB` binding's database_name and database_id, read leniently (JSONC first, then the same
 * text search the deploy used before #730). Used to pick the deploy mode before any network call.
 * @param {string} text
 * @returns {{ name: string | null, id: string | null }}
 */
export function readDatabaseBinding(text) {
	try {
		const cfg = JSON.parse(stripJsonc(text));
		const db = (cfg?.d1_databases ?? []).find((/** @type {any} */ d) => d?.binding === 'DB');
		if (db) {
			return {
				name: typeof db.database_name === 'string' && db.database_name ? db.database_name : null,
				id: typeof db.database_id === 'string' && db.database_id.trim() ? db.database_id.trim() : null
			};
		}
	} catch {
		// fall through to the text search
	}
	const bindingAt = text.search(/"binding"\s*:\s*"DB"/);
	if (bindingAt < 0) return { name: null, id: null };
	const window = text.slice(Math.max(0, bindingAt - 400), bindingAt + 400);
	return {
		name: window.match(/"database_name"\s*:\s*"([^"]+)"/)?.[1] ?? null,
		id: window.match(/"database_id"\s*:\s*"([^"]+)"/)?.[1]?.trim() || null
	};
}

/**
 * A ready-to-use wrangler.jsonc from wrangler.example.jsonc.
 * @param {string} template contents of wrangler.example.jsonc
 * @param {{ worker: string, database: string, bucket: string }} [names]
 */
export function configFromTemplate(template, names = DEFAULT_NAMES) {
	let text = template.replace(/^\{\r?\n(?:[ \t]*\/\/[^\n]*\n)+/, `{\n${HEADER}\n`);
	// The Worker name is the first "name" key in the file (top level).
	text = text.replace(/("name"\s*:\s*)"(?:[^"\\]|\\.)*"/, (_, head) => `${head}${quote(names.worker)}`);
	const db = bindingBlock(text, 'DB');
	if (!db) throw new Error('template has no D1 binding "DB"');
	const withName = setString(text, 'database_name', names.database, db);
	if (withName === null) throw new Error('template D1 binding has no database_name');
	text = withName;
	// No id: the deploy creates the database and writes it.
	text = text.replace(/\n[ \t]*"database_id"\s*:\s*"(?:[^"\\]|\\.)*"\s*,?[ \t]*(?=\n)/, '');
	text = text.replace(
		/\/\/ Create with `npx wrangler d1 create <name>` and paste the name and id it prints\./,
		'// `npm run deploy` creates this database and writes its database_id here.'
	);
	const media = bindingBlock(text, 'MEDIA');
	if (!media) throw new Error('template has no R2 binding "MEDIA"');
	const withBucket = setString(text, 'bucket_name', names.bucket, media);
	if (withBucket === null) throw new Error('template R2 binding has no bucket_name');
	text = withBucket.replace(
		/Create with\s*\n([ \t]*)\/\/ `npx wrangler r2 bucket create <name>`\./,
		'`npm run deploy`\n$1// creates the bucket when it is missing.'
	);
	// #768: no vars are written here (the template has none set). `npm run deploy` adds
	// WORKER_NAME before the build and PUBLIC_BASE_URL after the first upload.
	return text;
}
