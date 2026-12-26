// #887: how many D1 queries one automation tick may use.
//
// Cloudflare stops a Worker invocation that passes its D1 query limit: every later query throws. A
// tick that ran out half way through an email step could not save that the email went out, and the
// contact would be stopped as "may have been sent" for no reason. So the tick counts its queries and
// stops taking contacts while it still has room to finish the one it is on; the rest stay due and
// run at the next heartbeat.
//
// Documented limit: 10,000 queries per invocation on Workers Paid (configurable), 1,000 on Workers
// Free. A `batch()` counts as one query, whatever it holds.
//   https://developers.cloudflare.com/d1/platform/limits/

/** Queries one automation tick may use: under the Free limit (1,000), with room for the other jobs
 *  of the same heartbeat. */
export const TICK_QUERY_BUDGET = 900;
/** Room kept to finish the contact being worked on (an email step uses about 15 to 19). */
export const PASS_QUERY_RESERVE = 40;
/** Room due steps leave for the re-checked waits' own share. */
export const POLL_QUERY_RESERVE = 100;

export type CountedDb = { db: D1Database; used: () => number };

/** `db`, counting every query it runs (`run` / `first` / `all` / `raw`, and one per `batch`). */
export function countQueries(target: D1Database): CountedDb {
	let n = 0;
	const real = new WeakMap<object, D1PreparedStatement>();
	const runs = new Set<PropertyKey>(['run', 'first', 'all', 'raw']);
	const bound = (t: object, p: PropertyKey): unknown => {
		const v = Reflect.get(t, p, t);
		return typeof v === 'function' ? v.bind(t) : v;
	};
	const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
		const proxy = new Proxy(stmt, {
			get(t, p) {
				if (p === 'bind') return (...args: unknown[]) => wrap(t.bind(...args));
				if (!runs.has(p)) return bound(t, p);
				const fn = bound(t, p) as (...args: unknown[]) => unknown;
				return (...args: unknown[]) => {
					n++;
					return fn(...args);
				};
			}
		});
		real.set(proxy, stmt);
		return proxy;
	};
	const db = new Proxy(target, {
		get(t, p) {
			if (p === 'prepare') return (sql: string) => wrap(t.prepare(sql));
			if (p === 'batch')
				return (stmts: D1PreparedStatement[]) => {
					n++;
					return t.batch(stmts.map((s) => real.get(s) ?? s));
				};
			return bound(t, p);
		}
	});
	return { db, used: () => n };
}
