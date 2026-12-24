/**
 * scripts/seed-parent-match-vault.mjs: the folds it stores are the ones the plugin would have
 * stored, its rewrite leaves none of them naming a block, and it refuses a folder that is not a
 * test vault. Everything is written under a fresh temporary folder.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { practiceText, runPhase } from "../../scripts/seed-parent-match-vault.mjs";
import { anchorKey, buildAnchors, parseAnchor } from "../../src/anchors";
import { hashText } from "../../src/fold-store";

const made: string[] = [];
function folder(name: string): string {
	const base = mkdtempSync(join(tmpdir(), "pfs-seed-"));
	made.push(base);
	const root = join(base, name);
	mkdirSync(root);
	return root;
}

afterEach(() => {
	for (const base of made.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe("the parent-match seed", () => {
	it("data.json holds 992 folds whose keys all name a block, and the note's hash", () => {
		const root = folder("test-vault");
		runPhase(root, "seed");
		const text = readFileSync(join(root, "Practice.md"), "utf8");
		const data = JSON.parse(readFileSync(join(root, ".obsidian", "plugins", "persistent-folded-state", "data.json"), "utf8"));
		const record = data.files["Practice.md"];
		const blocks = new Map(buildAnchors(text).map((block) => [anchorKey(block.anchor), block]));
		const named = (record.folds as unknown[]).map((raw) => blocks.get(anchorKey(parseAnchor(raw)!)));

		expect(record.folds).toHaveLength(992);
		expect(new Set(named).size).toBe(992);
		// Every one of those blocks can fold, and the anchors are the plugin's own.
		expect(named.every((block) => block !== undefined && block.range.endLine > block.range.startLine)).toBe(true);
		expect(record.folds).toEqual(named.map((block) => block!.anchor));
		expect(record.contentHash).toBe(hashText(text));
	});

	it("rewrite changes every heading, item and child", () => {
		const root = folder("test-vault");
		runPhase(root, "seed");
		runPhase(root, "rewrite");
		const after = readFileSync(join(root, "Practice.md"), "utf8");
		expect(after).toBe(practiceText(true));
		expect(after.match(/^## Week \d+ \(done\)$/gm)).toHaveLength(31);
		expect(after.match(/^- \[ \] .*, read twice \(passed [123] of 3\)$/gm)).toHaveLength(124);
		expect(after.match(/^\t- \[ \] .* \(due\)$/gm)).toHaveLength(868);
	});

	it.each(["seed", "rewrite"])("%s refuses a folder that is not a test vault", (phase) => {
		const root = folder("real-vault");
		expect(() => runPhase(root, phase)).toThrow(/not a test vault/);
		expect(readdirSync(root)).toEqual([]);
	});
});
