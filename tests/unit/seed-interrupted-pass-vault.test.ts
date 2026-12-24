/**
 * scripts/seed-interrupted-pass-vault.mjs: the folds it stores are the ones the plugin would have
 * stored, its reword leaves every one of them to be matched, and it refuses a folder that is not a
 * test vault. Everything is written under a fresh temporary folder.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bigText, runPhase, storedFolds } from "../../scripts/seed-interrupted-pass-vault.mjs";
import { anchorKey, buildAnchors, type Anchor } from "../../src/anchors";
import { hashText } from "../../src/fold-store";
import { matchAnchors } from "../../src/matcher";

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

describe("the interrupted-pass seed", () => {
	it("seed stores the anchors and hash of nine tasks in ten, reword and shift add lines on top", () => {
		const root = folder("test-vault");
		runPhase(root, "seed", 100);
		const read = () => readFileSync(join(root, "Big.md"), "utf8");
		const data = JSON.parse(readFileSync(join(root, ".obsidian", "plugins", "persistent-folded-state", "data.json"), "utf8"));
		const tasks = buildAnchors(read()).filter((block) => block.anchor.kind === "task");
		expect(data.files["Big.md"].folds).toEqual(tasks.filter((_, i) => i % 10 !== 9).map((block) => block.anchor));
		expect(data.files["Big.md"].contentHash).toBe(hashText(read()));
		expect(existsSync(join(root, "Other.md"))).toBe(true);

		runPhase(root, "reword", 100);
		expect(read()).toBe(`added from outside\n${bigText(100, true)}`);
		const before = read();
		runPhase(root, "shift");
		expect(read()).toBe(`shifted one\nshifted two\nshifted three\n${before}`);
	});

	it("after reword no stored fold names a block, and every one still matches its own task", async () => {
		const stored = storedFolds(100) as Anchor[];
		const after = buildAnchors(bigText(100, true)).map((block) => block.anchor);
		const keys = new Set(after.map(anchorKey));
		expect(stored.filter((anchor) => keys.has(anchorKey(anchor)))).toEqual([]);
		const tasks = after.filter((anchor) => anchor.kind === "task").filter((_, i) => i % 10 !== 9);
		const matches = await matchAnchors(stored, after);
		expect(matches.map((match) => (match.tier === "none" ? null : after[match.target]))).toEqual(tasks);
	});

	it.each(["seed", "reword", "shift"])("%s refuses a folder that is not a test vault", (phase) => {
		const root = folder("real-vault");
		expect(() => runPhase(root, phase)).toThrow(/not a test vault/);
		expect(readdirSync(root)).toEqual([]);
	});
});
