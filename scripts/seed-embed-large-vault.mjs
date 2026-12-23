#!/usr/bin/env node
/**
 * Seeds a test vault for the large-embed acceptance checks (E29). Run it with Obsidian quit:
 *
 *   node scripts/seed-embed-large-vault.mjs --vault-root <vault>
 *
 * It writes invented notes that already hold the reworded text, plus the plugin's data.json whose
 * embed records hold the old wording, so opening a host makes the plugin match every stored fold:
 *  - `Large Host.md`: one embed of `Large Source.md`, 600 folded headings;
 *  - `Many Host.md`: 51 embeds of `Many Source 01.md` to `51.md`, 100 folded headings each.
 *
 * It overwrites those notes and data.json, so it refuses any folder that is not a test vault
 * (scripts/lib/test-vault-guard.mjs).
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDataFileInVault, assertTestVaultName } from "./lib/test-vault-guard.mjs";

export const PLUGIN_ID = "persistent-folded-state";
export const LARGE_FOLDS = 600;
export const MANY_EMBEDS = 51;
export const MANY_FOLDS = 100;

/** A source note: `count` headings, each with one body line. `label` keeps the notes apart.
 * @param {number} count
 * @param {string} label
 * @param {string} wording */
export function sourceText(count, label, wording) {
	let text = "";
	for (let i = 1; i <= count; i++) text += `## Heading ${i} ${label} ${wording}\nbody line ${i}\n`;
	return text;
}

/** The plugin's content hash (`hashText`, src/fold-store.ts).
 * @param {string} text */
function hashText(text) {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/** The stored anchors of every heading of `sourceText(...)`: what `buildAnchors` gives for them
 * (tests/unit/seed-embed-large-vault.test.ts holds the two equal).
 * @param {number} count
 * @param {string} label
 * @param {string} wording */
function headingAnchors(count, label, wording) {
	return Array.from({ length: count }, (_, i) => ({
		kind: "heading",
		indent: 0,
		text: `heading ${i + 1} ${label} ${wording}`.toLowerCase(),
		siblingIndex: i,
		parentChain: [],
	}));
}

/** Everything the seed writes: the notes (name to text) and the data.json content, with the
 * old text each record was made for. */
export function seedPlan() {
	/** @type {Map<string, string>} */
	const notes = new Map();
	/** @type {Map<string, string>} */
	const oldTexts = new Map();
	const embeds = [];
	const add = (/** @type {string} */ host, /** @type {string} */ name, /** @type {string} */ label, /** @type {number} */ count) => {
		const target = `${name}.md`;
		const before = sourceText(count, label, "original wording");
		notes.set(target, sourceText(count, label, "revised wording"));
		oldTexts.set(target, before);
		embeds.push({
			host,
			target,
			subpath: "",
			occurrence: 0,
			contentHash: hashText(before.trimEnd()), // a whole-note slice drops the trailing blank lines
			folds: headingAnchors(count, label, "original wording"),
			dormant: [],
		});
	};

	add("Large Host.md", "Large Source", "large", LARGE_FOLDS);
	notes.set("Large Host.md", "Type here, above the embed.\n\n![[Large Source]]\n");

	const many = [];
	for (let i = 1; i <= MANY_EMBEDS; i++) {
		const name = `Many Source ${String(i).padStart(2, "0")}`;
		add("Many Host.md", name, `note ${i}`, MANY_FOLDS);
		many.push(`Embed ${i}\n\n![[${name}]]\n`);
	}
	notes.set("Many Host.md", many.join("\n"));

	return { notes, oldTexts, data: { version: 1, files: {}, embeds } };
}

/** Writes the plan into the test vault at `vaultRoot`. Throws, having written nothing, unless it
 * is a test vault and every file it would write stays inside it.
 * @param {string} vaultRoot */
export function seed(vaultRoot) {
	const root = resolve(vaultRoot);
	assertTestVaultName(root);
	if (!existsSync(root)) throw new Error(`${root} does not exist`);
	const dataPath = join(root, ".obsidian", "plugins", PLUGIN_ID, "data.json");
	assertDataFileInVault(root, dataPath);
	const { notes, data } = seedPlan();
	for (const path of [dataPath, ...Array.from(notes.keys(), (name) => join(root, name))]) {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} is a symlink: refusing to write through it`);
	}
	for (const [name, text] of notes) writeFileSync(join(root, name), text);
	mkdirSync(dirname(dataPath), { recursive: true });
	writeFileSync(dataPath, JSON.stringify(data, null, 2));
	return { notes: notes.size, records: data.embeds.length, dataPath };
}

function main(argv) {
	const at = argv.indexOf("--vault-root");
	const vaultRoot = at === -1 ? undefined : argv[at + 1];
	if (vaultRoot === undefined) throw new Error("usage: node scripts/seed-embed-large-vault.mjs --vault-root <vault>");
	const made = seed(vaultRoot);
	console.log(`Wrote ${made.notes} notes and ${made.records} embed records (${made.dataPath}).`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (err) {
		console.error(err instanceof Error ? err.message : err);
		process.exit(1);
	}
}
