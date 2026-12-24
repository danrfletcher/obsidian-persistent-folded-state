#!/usr/bin/env node
/**
 * Seeds a test vault for the parent-matching checks: a practice note whose items each hold seven
 * child tasks with the same text, so only the parent tells one child from another.
 *
 *   node scripts/seed-parent-match-vault.mjs --vault-root <vault> --phase seed|rewrite
 *
 *  - `seed` (Obsidian quit): writes `Practice.md` (31 weeks, 124 items, 868 child tasks) and the
 *    plugin's data.json, which holds a fold for every item and every child;
 *  - `rewrite`: writes `Practice.md` as an agent would rewrite it: ` (done)` added to each
 *    heading, `, read twice (passed n of 3)` to each item and ` (due)` to each child.
 *
 * All text is made up. It overwrites that note and data.json, so it refuses any folder that is
 * not a test vault (scripts/lib/test-vault-guard.mjs).
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDataFileInVault, assertTestVaultName } from "./lib/test-vault-guard.mjs";

export const PLUGIN_ID = "persistent-folded-state";
export const NOTE_NAME = "Practice.md";
export const PHASES = ["seed", "rewrite"];
export const WEEKS = 31;
export const ITEMS_PER_WEEK = 4;
export const CHILDREN_PER_ITEM = 7;

/** An item's title is a verb and a thing: each pair is used once. */
const VERBS = ["sort", "mend", "oil", "count"];
const THINGS = [
	"bolts", "hinges", "ladders", "buckets", "shears", "gloves", "ropes", "nails",
	"brushes", "crates", "lamps", "hooks", "sieves", "trowels", "chisels", "clamps",
	"funnels", "mallets", "rakes", "spades", "valves", "washers", "wheels", "pulleys",
	"anchors", "baskets", "candles", "drawers", "fences", "kettles", "mirrors",
];
const CHILD = "write down what went well today";
const DETAIL = "keep it to one line";

/** @param {number} week 0-based
 * @param {number} item 0-based */
function title(week, item) {
	return `${VERBS[item]} the ${THINGS[week]}`;
}

/** `Practice.md` as seeded, or as rewritten.
 * @param {boolean} rewritten */
export function practiceText(rewritten) {
	let text = "";
	for (let week = 0; week < WEEKS; week++) {
		text += `## Week ${week + 1}${rewritten ? " (done)" : ""}\n`;
		for (let item = 0; item < ITEMS_PER_WEEK; item++) {
			const passed = ((week * ITEMS_PER_WEEK + item) % 3) + 1;
			text += `- [ ] ${title(week, item)}${rewritten ? `, read twice (passed ${passed} of 3)` : ""}\n`;
			for (let child = 0; child < CHILDREN_PER_ITEM; child++) {
				text += `\t- [ ] ${CHILD}${rewritten ? " (due)" : ""}\n\t\t- ${DETAIL}\n`;
			}
		}
	}
	return text;
}

/** The stored anchors of every item and child of the seeded note: what `buildAnchors` gives for
 * them (tests/unit/seed-parent-match-vault.test.ts holds the two equal). */
export function storedFolds() {
	const folds = [];
	for (let week = 0; week < WEEKS; week++) {
		const heading = { kind: "heading", text: `week ${week + 1}` };
		for (let item = 0; item < ITEMS_PER_WEEK; item++) {
			folds.push({ kind: "task", indent: 0, text: title(week, item), siblingIndex: item, parentChain: [heading] });
			for (let child = 0; child < CHILDREN_PER_ITEM; child++) {
				folds.push({ kind: "task", indent: 4, text: CHILD, siblingIndex: child, parentChain: [heading, { kind: "task", text: title(week, item) }] });
			}
		}
	}
	return folds;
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

/** Runs one phase on the test vault at `vaultRoot`. Throws, having written nothing, unless it is a
 * test vault and every file it would write stays inside it.
 * @param {string} vaultRoot
 * @param {string} phase */
export function runPhase(vaultRoot, phase) {
	const root = resolve(vaultRoot);
	assertTestVaultName(root);
	if (!existsSync(root)) throw new Error(`${root} does not exist`);
	if (!PHASES.includes(phase)) throw new Error(`--phase must be one of ${PHASES.join(", ")}`);
	const note = join(root, NOTE_NAME);
	const dataPath = join(root, ".obsidian", "plugins", PLUGIN_ID, "data.json");
	assertDataFileInVault(root, dataPath);
	for (const path of [note, dataPath]) {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} is a symlink: refusing to write through it`);
	}

	if (phase === "rewrite") {
		writeFileSync(note, practiceText(true));
		return;
	}
	const text = practiceText(false);
	writeFileSync(note, text);
	mkdirSync(dirname(dataPath), { recursive: true });
	const record = { contentHash: hashText(text), folds: storedFolds(), dormant: [] };
	writeFileSync(dataPath, JSON.stringify({ version: 1, files: { [NOTE_NAME]: record }, embeds: [] }, null, 2));
}

/** @param {string[]} argv */
function main(argv) {
	const value = (/** @type {string} */ name) => {
		const at = argv.indexOf(name);
		return at === -1 ? undefined : argv[at + 1];
	};
	const vaultRoot = value("--vault-root");
	const phase = value("--phase");
	if (vaultRoot === undefined || phase === undefined) {
		throw new Error("usage: node scripts/seed-parent-match-vault.mjs --vault-root <vault> --phase seed|rewrite");
	}
	runPhase(vaultRoot, phase);
	console.log(`Phase ${phase} done in ${resolve(vaultRoot)}.`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (err) {
		console.error(err instanceof Error ? err.message : err);
		process.exit(1);
	}
}
