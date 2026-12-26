// Plain names of stored contact sources (#871), shared by the attribution reports and the page that
// groups their rows (#892).

export const UNKNOWN_SOURCE_LABEL = 'Unknown';

/** Plain names for the stored sources the app itself writes; any other source is shown as stored. */
const SOURCE_NAMES: Record<string, string> = {
	form: 'Form',
	import: 'Import',
	csv: 'Import',
	api: 'API',
	manual: 'Added by hand',
	luma: 'Event (Luma)',
	assistant: 'Added by the assistant'
};

/** The plain name of a stored source ('' = Unknown). Matched exactly, like New contacts by source. */
export function sourceName(source: string): string {
	if (source === '') return UNKNOWN_SOURCE_LABEL;
	return Object.hasOwn(SOURCE_NAMES, source) ? SOURCE_NAMES[source]! : source;
}
