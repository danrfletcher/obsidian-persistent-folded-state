/**
 * scripts/seed-embed-large-vault.mjs: the large-embed test vault it writes holds the old wording
 * exactly as the plugin would have stored it, and it refuses a folder that is not a test vault.
 * Everything is written under a fresh temporary folder.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { seed, seedPlan } from "../../scripts/seed-embed-large-vault.mjs";
import { buildAnchors } from "../../src/anchors";
import { sliceEmbed } from "../../src/embed-slice";
import { FoldStore } from "../../src/fold-store";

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

const script = join(__dirname, "..", "..", "scripts", "seed-embed-large-vault.mjs");
const dataOf = (root: string): string => join(root, ".obsidian", "plugins", "persistent-folded-state", "data.json");

describe("the large-embed seed", () => {
	it("every record's anchors and hash are buildAnchors' and sliceEmbed's for the old text", () => {
		const { notes, oldTexts, data } = seedPlan();
		expect(data.embeds).toHaveLength(52);
		for (const record of data.embeds) {
			const before = oldTexts.get(record.target) ?? "";
			const headings = buildAnchors(before).map((block) => block.anchor).filter((a) => a.kind === "heading");
			expect(record.folds).toEqual(headings);
			expect(record.folds).toHaveLength(record.target === "Large Source.md" ? 600 : 100);
			expect(record.contentHash).toBe(sliceEmbed(before, "")?.hash);
			// The note on disk holds the reworded text, so the plugin has to match every fold.
			expect(sliceEmbed(notes.get(record.target) ?? "", "")?.hash).not.toBe(record.contentHash);
		}
		expect(notes.get("Large Host.md")?.match(/!\[\[/g)).toHaveLength(1);
		expect(notes.get("Many Host.md")?.match(/!\[\[/g)).toHaveLength(51);
	});

	it("writes notes and a data.json the plugin's store loads in full", async () => {
		const root = folder("test-vault");
		seed(root);
		const { notes, data } = seedPlan();
		for (const [name, text] of notes) expect(readFileSync(join(root, name), "utf8")).toBe(text);
		const written: unknown = JSON.parse(readFileSync(dataOf(root), "utf8"));
		const store = new FoldStore({ loadData: async () => written, saveData: async () => undefined });
		await store.load();
		expect(store.embedRecords()).toEqual(data.embeds);
	});

	it("refuses a folder that is not a test vault, and writes nothing", () => {
		const root = folder("My Vault");
		expect(() => seed(root)).toThrow(/not a test vault/);
		const run = spawnSync(process.execPath, [script, "--vault-root", root], { encoding: "utf8" });
		expect(run.status).toBe(1);
		expect(run.stderr).toMatch(/not a test vault/);
		expect(readdirSync(root)).toEqual([]);
	});

	it("runs from the command line on a test vault", () => {
		const root = folder("test-vault");
		const run = spawnSync(process.execPath, [script, "--vault-root", root], { encoding: "utf8" });
		expect(run.status).toBe(0);
		expect(existsSync(dataOf(root))).toBe(true);
	});

	it("refuses to write through a symlink that leads out of the vault", () => {
		const root = folder("test-vault");
		const outside = join(folder("elsewhere"), "Large Host.md");
		writeFileSync(outside, "keep me");
		symlinkSync(outside, join(root, "Large Host.md"));
		expect(() => seed(root)).toThrow(/symlink/);
		expect(readFileSync(outside, "utf8")).toBe("keep me");
		expect(readdirSync(root)).toEqual(["Large Host.md"]);
	});
});
