import { describe, expect, it } from 'vitest';
import { resendProvider, type OutboundMessage } from '../src/lib/server/mail';
import {
	RESEND_ADDRESS_REFUSED_ERROR,
	RESEND_DAILY_QUOTA_ERROR,
	RESEND_MAYBE_SENT_ERROR,
	RESEND_MONTHLY_QUOTA_ERROR,
	RESEND_PART_GAP_MS,
	RESEND_RATE_LIMIT_ERROR,
	classify429,
	refusedRecipientField,
	resendFieldRefusedError
} from '../src/lib/server/mail/resend';
import * as fx from './fixtures/resend-702';

// #764: a 429 is labelled by what it is (request rate limit, daily or monthly quota), a refused
// address says so with Resend's message, each row keeps the answer of its own call, and the calls
// of a split are paced through the `sleep` seam (nothing waits for real, no network).

type Call = { key: string; to: string[] };

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const msg = (to: string): OutboundMessage => ({
	from: 'News <news@ourco.example>',
	to,
	subject: 'Hi',
	html: '<p>Hi</p>',
	text: 'Hi',
	stream: 'broadcast'
});

// A non-ASCII local part on a reserved domain: Resend refuses it in the `to` field.
const NON_ASCII = 'josé@ourco.example';
const errorNonAscii = {
	statusCode: 422,
	name: 'validation_error',
	message: 'Invalid `to` field. The email address needs to follow the `email@example.com` format.'
};
const errorMonthlyQuota = { statusCode: 429, name: 'monthly_quota_exceeded', message: 'You have reached your monthly email sending quota.' };

/** Refuses any call holding a non-ASCII address (422); `before` may answer first. */
function fakeResend(before?: (c: Call, calls: Call[]) => Response | null) {
	const calls: Call[] = [];
	const fn = (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		const body = JSON.parse(String(init.body)) as { to: string[] }[];
		const call: Call = { key: headers.get('idempotency-key') ?? '', to: body.map((e) => e.to[0]) };
		calls.push(call);
		const early = before?.(call, calls);
		if (early) return early;
		if (call.to.some((t) => /[^\x00-\x7f]/.test(t))) return jsonRes(errorNonAscii, 422);
		return jsonRes({ data: call.to.map((t) => ({ id: `rs-${t}` })) });
	}) as typeof fetch;
	return { fn, calls };
}

function provider(fetchFn: typeof fetch) {
	const sleeps: number[] = [];
	const p = resendProvider({
		apiKey: fx.FAKE_RESEND_KEY,
		broadcast: 'broadcast',
		transactional: 'outbound',
		fetch: fetchFn,
		sleep: async (ms) => {
			sleeps.push(ms);
		}
	});
	return { p, sleeps };
}

const list = (n: number, bad: number[] = []) => Array.from({ length: n }, (_, i) => msg(bad.includes(i) ? NON_ASCII.replace('@', `${i}@`) : `r${i}@ourco.example`));

describe('classify429', () => {
	it('trusts Resend’s names, and reads the message only when the name is missing or unknown', () => {
		expect(classify429('rate_limit_exceeded', 'Too many requests. You can only make 10 requests per second.')).toBe('rate_limit');
		expect(classify429('daily_quota_exceeded', 'You have reached your daily email sending quota.')).toBe('daily_quota');
		expect(classify429('monthly_quota_exceeded', 'You have reached your monthly email sending quota.')).toBe('monthly_quota');
		expect(classify429('weekly_quota_exceeded', 'x')).toBe('quota');
		expect(classify429('http_429', 'HTTP 429')).toBe('rate_limit');
		expect(classify429('http_429', 'You have reached your daily email sending quota.')).toBe('daily_quota');
		expect(classify429('http_429', 'Too many requests per second; quota for requests')).toBe('rate_limit');
	});
});

describe('Resend 429s and refusals get their own plain errors', () => {
	it('a rate-limit 429 that never clears: retried with the same key, honouring retry-after, labelled the rate limit, not permanent', async () => {
		const f = fakeResend(() => jsonRes(fx.errorRateLimit, 429, { 'retry-after': '1' }));
		const { p, sleeps } = provider(f.fn);
		const [r] = await p.sendBatch([msg('a@ourco.example')]);
		expect(r).toMatchObject({ ok: false, permanent: false, code: 429 });
		expect(!r.ok && r.error.startsWith(RESEND_RATE_LIMIT_ERROR)).toBe(true);
		expect(!r.ok && r.error).not.toContain('quota');
		expect(!r.ok && r.error).not.toMatch(/safe to send/i);
		expect(f.calls).toHaveLength(3);
		expect(new Set(f.calls.map((c) => c.key)).size).toBe(1);
		expect(sleeps).toEqual([1000, 1000]);
	});

	it('a daily quota 429: one call, the daily quota label, not permanent; a monthly one says monthly', async () => {
		const f = fakeResend(() => jsonRes(fx.errorDailyQuota, 429));
		const [r] = await provider(f.fn).p.sendBatch([msg('a@ourco.example'), msg('b@ourco.example')]);
		expect(f.calls).toHaveLength(1);
		expect(r).toMatchObject({ ok: false, permanent: false, code: 429 });
		expect(!r.ok && r.error.startsWith(RESEND_DAILY_QUOTA_ERROR)).toBe(true);

		const g = fakeResend(() => jsonRes(errorMonthlyQuota, 429));
		const [m] = await provider(g.fn).p.sendBatch([msg('a@ourco.example')]);
		expect(!m.ok && m.error.startsWith(RESEND_MONTHLY_QUOTA_ERROR)).toBe(true);
	});

	it('a 422 for one non-ASCII address in a batch: only that row fails, permanently, as a refused address with Resend’s message', async () => {
		const f = fakeResend();
		const messages = [...list(9), msg(NON_ASCII)];
		const res = await provider(f.fn).p.sendBatch(messages);
		res.forEach((r, i) => {
			if (i === 9) {
				expect(r).toMatchObject({ ok: false, permanent: true, code: 422 });
				expect(!r.ok && r.error).toBe(`${RESEND_ADDRESS_REFUSED_ERROR} ${errorNonAscii.message}`);
			} else expect(r).toMatchObject({ ok: true, messageId: `rs-${messages[i].to}` });
		});
	});

	it('a part with a good and a bad address that hits the daily quota keeps the quota error; its siblings keep their own answers', async () => {
		// Ten messages, the bad one last: 10 → [0,5) [5,10); [5,10) → [5,8) [8,10); [8,10) answers the quota.
		const f = fakeResend((c) => (c.to.length === 2 && c.to.includes(NON_ASCII) ? jsonRes(fx.errorDailyQuota, 429) : null));
		const messages = [...list(9), msg(NON_ASCII)];
		const res = await provider(f.fn).p.sendBatch(messages);
		res.forEach((r, i) => {
			if (i >= 8) {
				expect(r).toMatchObject({ ok: false, permanent: false, code: 429 });
				expect(!r.ok && r.error.startsWith(RESEND_DAILY_QUOTA_ERROR)).toBe(true);
			} else expect(r).toMatchObject({ ok: true, messageId: `rs-${messages[i].to}` });
		});
		// The quota part is not split: no call after it holds only one of its two messages.
		expect(f.calls.filter((c) => c.to.length === 1)).toHaveLength(0);
	});
});

describe('Resend: the calls of a split are paced', () => {
	it('waits RESEND_PART_GAP_MS before every call after the first, never before the first or after the last', async () => {
		const f = fakeResend();
		const { p, sleeps } = provider(f.fn);
		await p.sendBatch(list(8, [3]));
		expect(f.calls.length).toBeGreaterThan(1);
		expect(sleeps).toEqual(Array(f.calls.length - 1).fill(RESEND_PART_GAP_MS));
	});

	it('a batch Resend accepts at once makes one call and does not wait', async () => {
		const f = fakeResend();
		const { p, sleeps } = provider(f.fn);
		await p.sendBatch(list(5));
		expect(f.calls).toHaveLength(1);
		expect(sleeps).toEqual([]);
	});

	it('after a part runs out of attempts on the rate limit, the next part waits for its retry-after', async () => {
		// 4 → [0,2) [2,4); the first half is rate-limited on every attempt.
		const f = fakeResend((c) => (c.to.length === 2 && c.to[0] === 'r0@ourco.example' ? jsonRes(fx.errorRateLimit, 429, { 'retry-after': '2' }) : null));
		const { p, sleeps } = provider(f.fn);
		const messages = [msg('r0@ourco.example'), msg('r1@ourco.example'), msg('r2@ourco.example'), msg(NON_ASCII)];
		const res = await p.sendBatch(messages);
		expect(res[0]).toMatchObject({ ok: false, permanent: false, code: 429 });
		expect(!res[0].ok && res[0].error.startsWith(RESEND_RATE_LIMIT_ERROR)).toBe(true);
		expect(res[2]).toMatchObject({ ok: true });
		expect(res[3]).toMatchObject({ ok: false, permanent: true, code: 422 });
		// whole (422) → gap → first half 429 ×3 (two retry waits) → retry-after wait → second half (422) → gap → [2] → gap → [3].
		expect(sleeps).toEqual([RESEND_PART_GAP_MS, 2000, 2000, 2000, RESEND_PART_GAP_MS, RESEND_PART_GAP_MS]);
		// The rate-limited half kept one key across its attempts.
		const half = f.calls.filter((c) => c.to[0] === 'r0@ourco.example' && c.to.length === 2);
		expect(half).toHaveLength(3);
		expect(new Set(half.map((c) => c.key)).size).toBe(1);
	});
});

const TIMEOUT = 'The operation was aborted due to timeout';

describe('Resend: after a timeout, a 429 never says "Not sent"', () => {
	it('a timeout, then a rate-limit 429 twice: the batch may have been sent; not permanent, not transport', async () => {
		const f = fakeResend((_c, calls) => {
			if (calls.length === 1) throw new Error(TIMEOUT);
			return jsonRes(fx.errorRateLimit, 429, { 'retry-after': '1' });
		});
		const { p, sleeps } = provider(f.fn);
		const [r] = await p.sendBatch([msg('a@ourco.example')]);
		expect(r).toMatchObject({ ok: false, permanent: false, error: RESEND_MAYBE_SENT_ERROR });
		expect(!r.ok && r.transport).toBeFalsy();
		expect(!r.ok && r.error).not.toMatch(/^Not sent/);
		expect(f.calls).toHaveLength(3);
		expect(new Set(f.calls.map((c) => c.key)).size).toBe(1);
		expect(sleeps).toEqual([500, 1000]);
	});

	it('a timeout, then a daily quota 429: the batch may have been sent; a later batch gets the quota error with no call', async () => {
		const f = fakeResend((_c, calls) => {
			if (calls.length === 1) throw new Error(TIMEOUT);
			return jsonRes(fx.errorDailyQuota, 429);
		});
		const { p } = provider(f.fn);
		const [r] = await p.sendBatch([msg('a@ourco.example')]);
		expect(r).toMatchObject({ ok: false, permanent: false, error: RESEND_MAYBE_SENT_ERROR });
		expect(f.calls).toHaveLength(2);
		const [later] = await p.sendBatch([msg('b@ourco.example')]);
		expect(later).toMatchObject({ ok: false, permanent: false, code: 429 });
		expect(!later.ok && later.error.startsWith(RESEND_DAILY_QUOTA_ERROR)).toBe(true);
		expect(f.calls).toHaveLength(2);
	});
});

describe('Resend: pacing carries across batches through one provider', () => {
	it('after a batch ends on the rate limit, the next batch waits for its retry-after before its first call', async () => {
		const f = fakeResend((c) => (c.to[0] === 'a@ourco.example' ? jsonRes(fx.errorRateLimit, 429, { 'retry-after': '2' }) : null));
		const { p, sleeps } = provider(f.fn);
		const [first] = await p.sendBatch([msg('a@ourco.example')]);
		expect(!first.ok && first.error.startsWith(RESEND_RATE_LIMIT_ERROR)).toBe(true);
		const [second] = await p.sendBatch([msg('b@ourco.example')]);
		expect(second).toMatchObject({ ok: true });
		// Two retry waits inside the first batch, then the carried wait before the second batch's call.
		expect(sleeps).toEqual([2000, 2000, 2000]);
		expect(f.calls).toHaveLength(4);
	});

	it('the batches of one large send are paced too', async () => {
		const f = fakeResend();
		const { p, sleeps } = provider(f.fn);
		const res = await p.sendBatch(list(150));
		expect(res.every((r) => r.ok)).toBe(true);
		expect(f.calls.map((c) => c.to.length)).toEqual([100, 50]);
		expect(sleeps).toEqual([RESEND_PART_GAP_MS]);
	});

	it('a 429 then two timeouts: the transport error carries no rate-limit wait into the next call', async () => {
		const f = fakeResend((c, calls) => {
			if (c.to[0] !== 'a@ourco.example') return null;
			if (calls.length === 1) return jsonRes(fx.errorRateLimit, 429, { 'retry-after': '2' });
			throw new Error(TIMEOUT);
		});
		const { p, sleeps } = provider(f.fn);
		const [r] = await p.sendBatch([msg('a@ourco.example')]);
		expect(r).toMatchObject({ ok: false, permanent: false, transport: true });
		expect(!r.ok && r.error).toContain('Resend request failed');
		await p.sendBatch([msg('b@ourco.example')]);
		// 429 wait, the wait after the first timeout, then only the normal gap before the next batch.
		expect(sleeps).toEqual([2000, 500, RESEND_PART_GAP_MS]);
	});
});

describe('Resend: a refused cc, bcc or reply_to names that field', () => {
	it('refusedRecipientField reads which recipient field a refusal names', () => {
		expect(refusedRecipientField(errorNonAscii.message)).toBe('to');
		expect(refusedRecipientField('Invalid `BCC` field.')).toBe('bcc');
		expect(refusedRecipientField('Invalid `cc` field.')).toBe('cc');
		expect(refusedRecipientField('The "reply_to" field is invalid.')).toBe('reply_to');
		expect(refusedRecipientField('Invalid reply-to field.')).toBe('reply_to');
		expect(refusedRecipientField('Invalid `from` field.')).toBeNull();
		expect(refusedRecipientField('Missing `to` field.')).toBeNull();
		expect(refusedRecipientField(undefined)).toBeNull();
	});

	it('one message refused for its bcc or reply_to: the row names the field, not the contact address; still permanent', async () => {
		for (const [field, message] of [
			['bcc', 'Invalid `bcc` field. The email address needs to follow the `email@example.com` format.'],
			['reply_to', 'The `reply_to` field is invalid.']
		] as const) {
			const f = fakeResend(() => jsonRes({ statusCode: 422, name: 'validation_error', message }, 422));
			const [r] = await provider(f.fn).p.sendBatch([msg('a@ourco.example')]);
			expect(f.calls).toHaveLength(1);
			expect(r).toMatchObject({ ok: false, permanent: true, code: 422 });
			expect(!r.ok && r.error).toBe(`${resendFieldRefusedError(field)} ${message}`);
			expect(!r.ok && r.error.startsWith(RESEND_ADDRESS_REFUSED_ERROR)).toBe(false);
		}
	});
});

describe('Resend: a refused shared field fails once, without a split', () => {
	it('a batch of several messages refused for bcc: exactly one call, every row carries the bcc field error, permanently', async () => {
		const message = 'Invalid `bcc` field. The email address needs to follow the `email@example.com` format.';
		const f = fakeResend(() => jsonRes({ statusCode: 422, name: 'validation_error', message }, 422));
		const { p, sleeps } = provider(f.fn);
		const res = await p.sendBatch(list(5));
		expect(f.calls).toHaveLength(1);
		expect(sleeps).toEqual([]);
		expect(res).toHaveLength(5);
		for (const r of res) {
			expect(r).toMatchObject({ ok: false, permanent: true, code: 422 });
			expect(!r.ok && r.error).toBe(`${resendFieldRefusedError('bcc')} ${message}`);
		}
	});
});

describe('Resend: a timeout marks only its own call as maybe sent', () => {
	it('in a split, a part that timed out then got a 429 may have been sent; a sibling with a plain 429 says the rate limit', async () => {
		// 4 → [0,2) [2,4). [0,2) times out once, then 429 twice; [2,4) gets a 429 on every attempt.
		const f = fakeResend((c, calls) => {
			if (c.to.length !== 2) return null;
			if (c.to[0] === 'r0@ourco.example' && calls.filter((x) => x.key === c.key).length === 1) throw new Error(TIMEOUT);
			return jsonRes(fx.errorRateLimit, 429, { 'retry-after': '1' });
		});
		const res = await provider(f.fn).p.sendBatch(list(4, [3]));
		expect(f.calls).toHaveLength(7);
		for (const i of [0, 1]) expect(res[i]).toMatchObject({ ok: false, permanent: false, error: RESEND_MAYBE_SENT_ERROR });
		for (const i of [2, 3]) {
			expect(res[i]).toMatchObject({ ok: false, permanent: false, code: 429 });
			expect(!res[i].ok && res[i].error.startsWith(RESEND_RATE_LIMIT_ERROR)).toBe(true);
		}
	});

	it('a first attempt that times out and a retry refused for a `to` address (same key): the call is split', async () => {
		const f = fakeResend((_c, calls) => {
			if (calls.length === 1) throw new Error(TIMEOUT);
			return null;
		});
		const { p, sleeps } = provider(f.fn);
		const messages = list(4, [3]);
		const res = await p.sendBatch(messages);
		// whole (timeout), whole again (422), [0,2), [2,4) (422), [2], [3] (422).
		expect(f.calls.map((c) => c.to.length)).toEqual([4, 4, 2, 2, 1, 1]);
		const key = f.calls[0].key;
		expect(f.calls[1].key).toBe(key);
		expect(f.calls.slice(2).map((c) => c.key)).toEqual([`${key}-0-2`, `${key}-2-4`, `${key}-2-3`, `${key}-3-4`]);
		res.forEach((r, i) => {
			if (i === 3) {
				expect(r).toMatchObject({ ok: false, permanent: true, code: 422 });
				expect(!r.ok && r.error).toBe(`${RESEND_ADDRESS_REFUSED_ERROR} ${errorNonAscii.message}`);
			} else expect(r).toMatchObject({ ok: true, messageId: `rs-${messages[i].to}` });
		});
		expect(sleeps).toEqual([500, RESEND_PART_GAP_MS, RESEND_PART_GAP_MS, RESEND_PART_GAP_MS, RESEND_PART_GAP_MS]);
	});
});

describe('Resend: a quota answer stops further calls', () => {
	it('a monthly quota on a send of 150: a single call, every row gets the monthly quota error, and so does a later batch', async () => {
		const f = fakeResend(() => jsonRes(errorMonthlyQuota, 429));
		const { p, sleeps } = provider(f.fn);
		const res = await p.sendBatch(list(150));
		expect(f.calls).toHaveLength(1);
		expect(res).toHaveLength(150);
		for (const r of res) {
			expect(r).toMatchObject({ ok: false, permanent: false, code: 429 });
			expect(!r.ok && r.error.startsWith(RESEND_MONTHLY_QUOTA_ERROR)).toBe(true);
		}
		const later = await p.sendBatch(list(3));
		expect(f.calls).toHaveLength(1);
		expect(later.every((r) => !r.ok && r.error.startsWith(RESEND_MONTHLY_QUOTA_ERROR))).toBe(true);
		expect(sleeps).toEqual([]);
	});

	it('a quota inside a split: the parts not sent yet get the quota error with no call; accepted rows keep their ids', async () => {
		// Ten messages, the bad one last: 10 (422) → [0,5) accepted, [5,10) (422) → [5,8) quota → [8,10) never called.
		const f = fakeResend((c) => (c.to.length === 3 && c.to[0] === 'r5@ourco.example' ? jsonRes(fx.errorDailyQuota, 429) : null));
		const messages = list(10, [9]);
		const res = await provider(f.fn).p.sendBatch(messages);
		expect(f.calls).toHaveLength(4);
		// No call after the quota: the [8,10) part was never sent.
		expect(f.calls.filter((c) => c.to.length === 2)).toHaveLength(0);
		res.forEach((r, i) => {
			if (i < 5) expect(r).toMatchObject({ ok: true, messageId: `rs-${messages[i].to}` });
			else {
				expect(r).toMatchObject({ ok: false, permanent: false, code: 429 });
				expect(!r.ok && r.error.startsWith(RESEND_DAILY_QUOTA_ERROR)).toBe(true);
			}
		});
	});
});
