// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	/** #609: newest file in migrations/, defined at build time (vite.config.ts). */
	const __LATEST_MIGRATION__: string;

	interface Env {
		/** Worker secret. Name only — never log the value. */
	}

	/**
	 * #768: the optional vars wrangler.example.jsonc leaves commented out. A public install sets none
	 * of them, so every reader must handle a missing one (`?? ''`). The generated `Env` declares the
	 * vars a config sets as required string literals, so they are taken out of it (`AppEnv` below)
	 * and put back optional: an unguarded `.trim()` on one fails to type-check.
	 */
	type TemplateVars = {
		POSTMARK_FROM?: string;
		POSTMARK_STREAM?: string;
		POSTMARK_STREAM_TX?: string;
		PUBLIC_BASE_URL?: string;
		POSTMARK_INBOUND_ADDRESS?: string;
		INBOUND_FORWARD_TO?: string;
		REVIEW_FROM?: string;
		REVIEW_TO?: string;
		DEFAULT_LIST_NAME?: string;
		CF_ACCOUNT_ID?: string;
		WORKER_NAME?: string;
		ARCHIVE_ROUTE_HOSTS?: string;
	};

	/** The Worker env as the app sees it: the generated `Env` with the template vars optional. */
	type AppEnv = Omit<Env, keyof TemplateVars> & TemplateVars;

	namespace App {
		interface Platform {
			env: AppEnv;
			ctx: ExecutionContext;
			caches: CacheStorage;
			cf?: IncomingRequestCfProperties
		}

		// interface Error {}
		interface Locals {
			authed: boolean;
			user: import('$lib/server/users').SessionUser | null;
			/** #491: set when the request is for the newsletter archive's public host. */
			archivePublic?: { base: string } | null;
		}
		interface PageData {
			/** #270: opt a page into the wide content column (visual editor + Design panel). */
			wideLayout?: boolean;
		}
		// interface PageState {}
	}
}

export {};
