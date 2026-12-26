// #907: a campaign sent or scheduled from a template with no text of its own stores a placeholder as
// its body (`campaigns.body_md` is NOT NULL): "[HTML template: name]" or "[Template: name]". It is
// never content: nothing may show it in an editor or send it.
import type { ComposeBody } from './compose-body';

/** The whole text, one line, exactly as campaign-schedule.ts writes it. */
const PLACEHOLDER = /^\[(?:HTML template|Template): .*\]$/;

/** `hasBlocks`: the row has editor content, so `body_md` is that content's text. */
export const isTemplatePlaceholder = (md: string | null | undefined, hasBlocks: boolean): boolean => !hasBlocks && PLACEHOLDER.test(md ?? '');

/** The body without a placeholder (an empty one instead). */
export const withoutPlaceholder = (body: ComposeBody): ComposeBody => (isTemplatePlaceholder(body.md, !!body.blocks) ? { blocks: null, md: '' } : body);

/** The same as SQL (one line only, like the regex), for a campaign that becomes a draft again or is copied. */
export const BODY_WITHOUT_PLACEHOLDER_SQL = `CASE WHEN body_blocks IS NULL AND (substr(body_md, 1, 16) = '[HTML template: ' OR substr(body_md, 1, 11) = '[Template: ') AND substr(body_md, -1) = ']'
	AND instr(body_md, char(10)) = 0 AND instr(body_md, char(13)) = 0 AND instr(body_md, char(8232)) = 0 AND instr(body_md, char(8233)) = 0 THEN '' ELSE body_md END`;
