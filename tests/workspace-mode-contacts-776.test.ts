import { describe, it, expect } from 'vitest';
import {
	CONTACTS_TILE_KEYS,
	CONTACT_CARD_KEYS,
	CONTACT_COLUMN_KEYS,
	CONTACT_FILTER_SECTION_KEYS,
	MODE_CONFIG,
	WORKSPACE_MODES,
	contactColumnsStorageKey,
	orderByKeys
} from '../src/lib/workspace-mode';
import { FILTER_SECTIONS } from '../src/lib/contact-filter-sections';
import contactPage from '../src/routes/contacts/[id]/+page.svelte?raw';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';
import overviewSrc from '../src/lib/components/ContactsOverview.svelte?raw';
import filtersSrc from '../src/lib/components/ContactFilters.svelte?raw';
import overviewServer from '../src/lib/server/contacts-overview.ts?raw';

// #776: workspace modes 3/4 — the Contacts list and the contact page per mode.

const sorted = (xs: readonly string[]) => [...xs].sort();

describe('contact page cards (#776)', () => {
	it('the Email list is the pre-#776 order', () => {
		expect([...MODE_CONFIG.email.contactCards]).toEqual([
			'company',
			'details',
			'groups',
			'fields',
			'summary',
			'automations',
			'pipeline',
			'unsubscribed',
			'engagement',
			'scores',
			'ratings',
			'forms',
			'site',
			'activity',
			'conversations'
		]);
		expect(MODE_CONFIG.email.contactCards).toEqual(CONTACT_CARD_KEYS);
	});

	it('every mode lists every card exactly once (a permutation of the Email list)', () => {
		for (const m of WORKSPACE_MODES) {
			const cards = MODE_CONFIG[m].contactCards;
			expect(new Set(cards).size, m).toBe(cards.length);
			expect(sorted(cards), m).toEqual(sorted(CONTACT_CARD_KEYS));
		}
	});

	it('CRM and Sales follow the spec', () => {
		const strip = (xs: readonly string[]) => xs.filter((k) => k !== 'details');
		expect(strip(MODE_CONFIG.crm.contactCards)).toEqual([
			'company',
			'groups',
			'fields',
			'conversations',
			'activity',
			'pipeline',
			'engagement',
			'scores',
			'ratings',
			'forms',
			'summary',
			'automations',
			'site',
			'unsubscribed'
		]);
		expect(strip(MODE_CONFIG.sales.contactCards)).toEqual([
			'pipeline',
			'company',
			'conversations',
			'scores',
			'engagement',
			'activity',
			'site',
			'groups',
			'fields',
			'forms',
			'ratings',
			'summary',
			'automations',
			'unsubscribed'
		]);
	});

	it('the page defines a snippet per card, in the Email order, and renders each from the list', () => {
		const defs = [...contactPage.matchAll(/\{#snippet card_(\w+)\(\)\}/g)].map((x) => x[1]);
		expect(defs).toEqual([...CONTACT_CARD_KEYS]);
		expect(contactPage).toContain('{#each cardOrder as key (key)}');
		for (const k of CONTACT_CARD_KEYS) expect(contactPage, k).toContain(`key === '${k}'}{@render card_${k}()}`);
		expect(contactPage).toContain('MODE_CONFIG[mode].contactCards');
	});

	it('keeps the anchors and conditional cards', () => {
		expect(contactPage).toContain('id="pipeline"');
		expect(contactPage).toContain('{#if data.companyCard}');
		expect(contactPage).toContain('{#if data.unsubs.length > 0}');
		expect(contactPage).toContain('{#if data.activity.length > 0}');
		expect(contactPage).toContain('{#if data.ratings.length}');
	});

	it('Sales puts Add to pipeline in the header with the existing action', () => {
		expect(contactPage).toMatch(/mode === 'sales' && !pc/);
		expect(contactPage).toContain('action="?/pipelineAdd" use:enhance={pipelineEnhance} class="head-pipeline"');
		expect(contactPage).toContain('Email this person');
	});
});

describe('contacts list columns (#776)', () => {
	it('default columns per mode', () => {
		expect([...MODE_CONFIG.email.contactColumns]).toEqual(['name', 'company', 'subscribed', 'source', 'created_at']);
		expect([...MODE_CONFIG.crm.contactColumns]).toEqual(['name', 'company', 'tier', 'subscribed', 'created_at']);
		expect([...MODE_CONFIG.sales.contactColumns]).toEqual(['name', 'company', 'stage', 'score', 'tier']);
		for (const m of WORKSPACE_MODES) for (const k of MODE_CONFIG[m].contactColumns) expect(CONTACT_COLUMN_KEYS).toContain(k);
	});

	it('every column key is one the page offers', () => {
		for (const k of CONTACT_COLUMN_KEYS) expect(contactsPage, k).toContain(`{ key: '${k}', label:`);
	});

	it('storage key per mode (Email keeps the original key)', () => {
		expect(contactColumnsStorageKey('email')).toBe('contacts.columns');
		expect(contactColumnsStorageKey('crm')).toBe('contacts.columns.crm');
		expect(contactColumnsStorageKey('sales')).toBe('contacts.columns.sales');
		const keys = WORKSPACE_MODES.map(contactColumnsStorageKey);
		expect(new Set(keys).size).toBe(keys.length);
		expect(keys).not.toContain('contacts.columns.score');
		expect(contactsPage).toContain('contactColumnsStorageKey(');
	});
});

describe('contacts overview tiles (#776)', () => {
	it('the Email list is the server tile order', () => {
		const keys = [...overviewServer.matchAll(/\{ key: '(\w+)', label: '[^']*', extra:/g)].map((x) => x[1]);
		expect(['contacts', ...keys]).toEqual([...CONTACTS_TILE_KEYS]);
		expect(MODE_CONFIG.email.contactsTiles).toEqual(CONTACTS_TILE_KEYS);
	});

	it('every mode is a permutation, Contacts first', () => {
		for (const m of WORKSPACE_MODES) {
			const t = MODE_CONFIG[m].contactsTiles;
			expect(sorted(t), m).toEqual(sorted(CONTACTS_TILE_KEYS));
			expect(t[0], m).toBe('contacts');
		}
		expect(MODE_CONFIG.sales.contactsTiles.slice(1, 3)).toEqual(['in_pipeline', 'hot_no_pipeline']);
	});

	it('ordering keeps every tile, including ones a mode does not list', () => {
		const tiles = [{ key: 'contacts' }, { key: 'subscribed' }, { key: 'in_pipeline' }, { key: 'extra' }];
		const out = orderByKeys(tiles, (t) => t.key, MODE_CONFIG.sales.contactsTiles).map((t) => t.key);
		expect(out).toEqual(['contacts', 'in_pipeline', 'subscribed', 'extra']);
		expect(overviewSrc).toContain('MODE_CONFIG[parseWorkspaceMode(mode)].contactsTiles');
	});
});

describe('contacts filter sections (#776)', () => {
	it('Email equals FILTER_SECTIONS; every mode is a permutation', () => {
		expect([...MODE_CONFIG.email.contactFilterSections]).toEqual(FILTER_SECTIONS.map((s) => s.key));
		expect([...CONTACT_FILTER_SECTION_KEYS]).toEqual(FILTER_SECTIONS.map((s) => s.key));
		for (const m of WORKSPACE_MODES) expect(sorted(MODE_CONFIG[m].contactFilterSections), m).toEqual(sorted(CONTACT_FILTER_SECTION_KEYS));
		expect([...MODE_CONFIG.crm.contactFilterSections]).toEqual(['people', 'pipeline', 'engagement', 'website', 'deliverability']);
		expect([...MODE_CONFIG.sales.contactFilterSections]).toEqual(['pipeline', 'engagement', 'people', 'website', 'deliverability']);
	});

	it('the panel renders each section from the order', () => {
		for (const k of CONTACT_FILTER_SECTION_KEYS) {
			expect(filtersSrc, k).toContain(`{#snippet sec_${k}()}`);
			expect(filtersSrc, k).toContain(`{@render sec_${k}()}`);
		}
		expect(filtersSrc).toContain('{#each sectionOrder as key (key)}');
		expect(contactsPage).toContain('sectionOrder={MODE_CONFIG[mode].contactFilterSections}');
	});
});
