// #782: dev-server stand-in for Node's `stream` module. `vite dev` pre-bundles papaparse, whose
// Node build asks for `stream` (only for `Papa.parse(Papa.NODE_STREAM_INPUT)`, which the app never
// uses); the dev runtime has no such module, so /contacts answered 500. vite.config.ts aliases
// `stream` to this file only when serving (`command === 'serve'`); the production build and the
// test pool never see it.
export class Duplex {
	constructor() {
		throw new Error('Node streams are not available in this runtime.');
	}
}

export default { Duplex };
