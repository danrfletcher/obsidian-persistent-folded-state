#!/usr/bin/env node
/**
 * Seeds a test vault for the interrupted-pass checks: a note big enough that matching it takes a
 * while, so the user can act while a restore pass is still running.
 *
 *   node scripts/seed-interrupted-pass-vault.mjs --vault-root <vault> --phase seed|reword|shift [--tasks <n>] [--words <n>]
 *
 *  - `seed` (Obsidian quit): writes `Big.md`, a small `Other.md` and the plugin's data.json, which
 *    holds folds for nine tasks in ten of `Big.md`;
 *  - `reword` (`Big.md` closed): rewords every task line of `Big.md` and adds one line at the top,
 *    so folds Obsidian restores by line number cannot pass for the plugin's;
 *  - `shift`: adds three more lines at the top of `Big.md` as it now is.
 *
 * The match takes longer with longer task lines (`--words`, a task line's length) than with more of
 * them (the matcher takes 500 stored folds). Give `seed` and `reword` the same numbers. All text is made-up words. It overwrites
 * those notes and data.json, so it refuses any folder that is not a test vault
 * (scripts/lib/test-vault-guard.mjs).
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDataFileInVault, assertTestVaultName } from "./lib/test-vault-guard.mjs";

export const PLUGIN_ID = "persistent-folded-state";
export const DEFAULT_TASKS = 500;
export const PHASES = ["seed", "reword", "shift"];
const HEADINGS = 20;
export const DEFAULT_WORDS = 200;

/** Made-up words, the same every time for the same `key`.
 * @param {number} key
 * @param {number} count */
function words(key, count) {
	let state = key >>> 0;
	const random = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return Array.from({ length: count }, () =>
		Array.from({ length: 4 + Math.floor(random() * 5) }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(random() * 26)]).join(""),
	);
}

/** `Big.md` as seeded, or with every task reworded by one word.
 * @param {number} tasks
 * @param {boolean} reworded
 * @param {number} [perTask] words in a task line */
export function bigText(tasks, reworded, perTask = DEFAULT_WORDS) {
	const perHeading = Math.ceil(tasks / HEADINGS);
	let text = "intro paragraph\n";
	for (let i = 0; i < tasks; i++) {
		if (i % perHeading === 0) text += `## ${words(1_000_000 + i, 2).join(" ")}\n`;
		const line = words(i + 1, perTask);
		if (reworded) line[i % perTask] = words(2_000_000 + i, 1)[0];
		text += `- [ ] ${line.join(" ")}\n\t- detail\n`;
	}
	return text;
}

export const OTHER_TEXT = `## chores\n${["water the plants", "sweep the porch", "oil the gate", "sort the seeds", "mend the net"]
	.map((task) => `- [ ] ${task}\n\t- detail\n`)
	.join("")}`;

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

/** The stored anchors of nine tasks in ten: what `buildAnchors` gives for them
 * (tests/unit/seed-interrupted-pass-vault.test.ts holds the two equal).
 * @param {number} tasks
 * @param {number} [perTask] */
export function storedFolds(tasks, perTask = DEFAULT_WORDS) {
	const perHeading = Math.ceil(tasks / HEADINGS);
	const folds = [];
	for (let i = 0; i < tasks; i++) {
		if (i % 10 === 9) continue;
		folds.push({
			kind: "task",
			indent: 0,
			text: words(i + 1, perTask).join(" "),
			siblingIndex: i % perHeading,
			parentChain: [{ kind: "heading", text: words(1_000_000 + i - (i % perHeading), 2).join(" ") }],
		});
	}
	return folds;
}

/** Runs one phase on the test vault at `vaultRoot`. Throws, having written nothing, unless it is a
 * test vault and every file it would write stays inside it.
 * @param {string} vaultRoot
 * @param {string} phase
 * @param {number} [tasks]
 * @param {number} [perTask] */
export function runPhase(vaultRoot, phase, tasks = DEFAULT_TASKS, perTask = DEFAULT_WORDS) {
	const root = resolve(vaultRoot);
	assertTestVaultName(root);
	if (!existsSync(root)) throw new Error(`${root} does not exist`);
	if (!PHASES.includes(phase)) throw new Error(`--phase must be one of ${PHASES.join(", ")}`);
	if (!Number.isInteger(tasks) || tasks < HEADINGS) throw new Error(`--tasks must be a whole number, ${HEADINGS} or more`);
	if (!Number.isInteger(perTask) || perTask < 1) throw new Error("--words must be a whole number, 1 or more");
	const big = join(root, "Big.md");
	const other = join(root, "Other.md");
	const dataPath = join(root, ".obsidian", "plugins", PLUGIN_ID, "data.json");
	assertDataFileInVault(root, dataPath);
	for (const path of [big, other, dataPath]) {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} is a symlink: refusing to write through it`);
	}

	if (phase === "shift") {
		writeFileSync(big, `shifted one\nshifted two\nshifted three\n${readFileSync(big, "utf8")}`);
	} else if (phase === "reword") {
		writeFileSync(big, `added from outside\n${bigText(tasks, true, perTask)}`);
	} else {
		const text = bigText(tasks, false, perTask);
		writeFileSync(big, text);
		writeFileSync(other, OTHER_TEXT);
		mkdirSync(dirname(dataPath), { recursive: true });
		const record = { contentHash: hashText(text), folds: storedFolds(tasks, perTask), dormant: [] };
		writeFileSync(dataPath, JSON.stringify({ version: 1, files: { "Big.md": record }, embeds: [] }, null, 2));
	}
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
		throw new Error("usage: node scripts/seed-interrupted-pass-vault.mjs --vault-root <vault> --phase seed|reword|shift [--tasks <n>] [--words <n>]");
	}
	const tasks = value("--tasks");
	const perTask = value("--words");
	runPhase(vaultRoot, phase, tasks === undefined ? DEFAULT_TASKS : Number(tasks), perTask === undefined ? DEFAULT_WORDS : Number(perTask));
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
