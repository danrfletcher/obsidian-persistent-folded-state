/**
 * The lines `FoldStore` logs when stored folds are removed outside a restore pass. Real store,
 * in-memory `loadData`/`saveData`; the sink runs every entry through the real `buildLogLine` and
 * the assertions read the parsed line, so a value the builder does not know would be lost here.
 */
import { describe, expect, it } from "vitest";
import { buildLogLine, type DiagnosticEntry } from "../../src/diagnostic-log";
import { FoldStore, STORE_VERSION } from "../../src/fold-store";
import type { EmbedFoldRecord, FileFoldRecord } from "../../src/types";

const NOW = 1_000_000_000;
const MARK = "SECRETWORD";

const anchor = (n: number) => ({ kind: "heading", indent: 0, text: `${MARK} heading ${n}`, siblingIndex: n, parentChain: [] });
const anchors = (n: number) => Array.from({ length: n }, (_, i) => anchor(i));
const dormant = (n: number) => anchors(n).map((a) => ({ ...a, dormantSince: NOW }));

const note = (folds: number, set = 0): FileFoldRecord => ({
	contentHash: "h",
	folds: anchors(folds),
	dormant: dormant(set).map((a) => ({ ...a, text: `${MARK} set aside ${a.siblingIndex}` })),
});

const embed = (host: string, folds: number, over: Partial<EmbedFoldRecord> = {}): EmbedFoldRecord => ({
	host,
	target: "Target.md",
	subpath: `${MARK}`,
	occurrence: 0,
	contentHash: "h",
	folds: anchors(folds),
	dormant: [],
	...over,
});

async function makeStore(files: Record<string, FileFoldRecord> = {}, embeds: EmbedFoldRecord[] = []) {
	const lines: string[] = [];
	const saved: unknown[] = [];
	const store = new FoldStore({
		loadData: async () => structuredClone({ version: STORE_VERSION, files, embeds }),
		saveData: async (data) => {
			saved.push(structuredClone(data));
		},
		now: () => NOW,
		diagnosticLog: (entry: DiagnosticEntry) => {
			const line = buildLogLine(entry, new Date(NOW));
			if (line !== null) lines.push(line);
		},
	});
	await store.load();
	return { store, lines, saved };
}

/** `[pass, outcome, path, foldsBefore, foldsAfter]`, after checking the fixed fields. */
function summary(lines: string[]): [string, string, string, number, number][] {
	return lines.map((raw) => {
		const line = JSON.parse(raw) as Record<string, unknown>;
		expect(line.editorLen).toBe(-1);
		expect(line.diskLen).toBe(-1);
		expect(raw).not.toContain(MARK);
		return [line.pass, line.outcome, line.path, line.foldsBefore, line.foldsAfter] as [string, string, string, number, number];
	});
}

interface Row {
	name: string;
	files?: Record<string, FileFoldRecord>;
	embeds?: EmbedFoldRecord[];
	act: (store: FoldStore) => unknown;
	expected: [string, string, string, number, number][];
}

const many = (host: string, n: number): EmbedFoldRecord[] => Array.from({ length: n }, (_, i) => embed(host, 2, { occurrence: i }));

const ROWS: Row[] = [
	{
		name: "note delete",
		files: { "A.md": note(2, 1), "B.md": note(1) },
		act: (s) => s.handleDelete("A.md"),
		expected: [["vault", "removed", "A.md", 2, 0]],
	},
	{
		name: "folder delete: one line per note that had folds",
		files: { "dir/A.md": note(2), "dir/B.md": note(3), "dir/C.md": note(0, 1), "other.md": note(1) },
		act: (s) => s.handleDelete("dir"),
		expected: [
			["vault", "removed", "dir/A.md", 2, 0],
			["vault", "removed", "dir/B.md", 3, 0],
		],
	},
	{
		name: "rename overwrite, the incoming record holding more folds",
		files: { "A.md": note(5), "B.md": note(3) },
		act: (s) => s.handleRename("A.md", "B.md"),
		expected: [["vault", "removed", "B.md", 3, 5]],
	},
	{
		name: "folder rename overwrite",
		files: { "old/A.md": note(1), "new/A.md": note(4) },
		act: (s) => s.handleRename("old", "new"),
		expected: [["vault", "removed", "new/A.md", 4, 1]],
	},
	{
		name: "rename that overwrites nothing",
		files: { "A.md": note(2) },
		act: (s) => s.handleRename("A.md", "B.md"),
		expected: [],
	},
	{
		name: "rename over a record holding only dormant folds",
		files: { "A.md": note(2), "B.md": note(0, 2) },
		act: (s) => s.handleRename("A.md", "B.md"),
		expected: [],
	},
	{
		name: "launch prune: one line per missing note that had folds",
		files: { "Gone.md": note(2), "Aside.md": note(0, 2), "Here.md": note(1) },
		act: (s) => s.pruneOrphans((path) => path === "Here.md"),
		expected: [["load-cleanup", "removed", "Gone.md", 2, 0]],
	},
	{
		name: "embed delete: counts summed per host",
		embeds: [embed("H.md", 2), embed("H.md", 3, { occurrence: 1 }), embed("H.md", 4, { target: "Kept.md" })],
		act: (s) => s.handleEmbedDelete("Target.md"),
		expected: [["embed", "removed", "H.md", 9, 4]],
	},
	{
		name: "embed delete of records holding only dormant folds",
		embeds: [embed("H.md", 0, { dormant: dormant(2) })],
		act: (s) => s.handleEmbedDelete("Target.md"),
		expected: [],
	},
	{
		name: "embed prune",
		embeds: [embed("Gone.md", 2), embed("H.md", 1)],
		act: (s) => s.pruneOrphanEmbeds((path) => path !== "Gone.md"),
		expected: [["embed", "removed", "Gone.md", 2, 0]],
	},
	{
		name: "embed rename that overwrites another record: one line under the new path",
		embeds: [embed("A.md", 3), embed("B.md", 2)],
		act: (s) => s.handleEmbedRename("A.md", "B.md"),
		expected: [["embed", "removed", "B.md", 5, 3]],
	},
	{
		name: "embed rename that overwrites nothing",
		embeds: [embed("A.md", 3)],
		act: (s) => s.handleEmbedRename("A.md", "C.md"),
		expected: [],
	},
	{
		name: "heading rename that overwrites another record",
		embeds: [embed("H.md", 3, { subpath: "Old" }), embed("H.md", 2, { subpath: "New" })],
		act: (s) => s.migrateEmbedHeading({ source: "H.md", target: "Target.md", from: "Old", to: "New" }),
		expected: [["embed", "removed", "H.md", 5, 3]],
	},
	{
		name: "E26: 267 records of one host in one call give one line",
		embeds: many("H.md", 267),
		act: (s) => s.handleEmbedDelete("Target.md"),
		expected: [["embed", "removed", "H.md", 534, 0]],
	},
	{
		name: "E26: the same removal across three hosts gives three lines",
		embeds: [...many("H1.md", 89), ...many("H2.md", 89), ...many("H3.md", 89)],
		act: (s) => s.handleEmbedDelete("Target.md"),
		expected: [
			["embed", "removed", "H1.md", 178, 0],
			["embed", "removed", "H2.md", 178, 0],
			["embed", "removed", "H3.md", 178, 0],
		],
	},
	{
		name: "forget",
		files: { "A.md": note(2) },
		act: (s) => s.forget("A.md"),
		expected: [],
	},
	{
		name: "forgetNote",
		files: { "A.md": note(2) },
		embeds: [embed("A.md", 2)],
		act: (s) => s.forgetNote("A.md"),
		expected: [],
	},
	{
		name: "forgetAll",
		files: { "A.md": note(2) },
		embeds: [embed("H.md", 2)],
		act: (s) => s.forgetAll(),
		expected: [],
	},
	{
		name: "forgetEmbed",
		embeds: [embed("H.md", 2)],
		act: (s) => s.forgetEmbed({ host: "H.md", target: "Target.md", subpath: MARK, occurrence: 0 }),
		expected: [],
	},
	{
		name: "forgetEmbedsForHost",
		embeds: [embed("H.md", 2)],
		act: (s) => s.forgetEmbedsForHost("H.md"),
		expected: [],
	},
];

describe("FoldStore logs every removal of stored folds", () => {
	it.each(ROWS)("$name", async ({ files, embeds, act, expected }) => {
		const { store, lines } = await makeStore(files, embeds);
		expect(lines).toEqual([]);
		// The action did something: a row expecting no line must not pass because nothing happened.
		expect(act(store)).not.toBe(false);
		await store.flush();
		expect(summary(lines)).toEqual(expected);
	});

	it("a clean stored file without embeds loads with no write and no line", async () => {
		const { store, lines, saved } = await makeStore({ "A.md": note(2, 1) });
		await store.flush();
		expect(lines).toEqual([]);
		expect(saved).toEqual([]);
	});

	it("dormant expiry writes no line", async () => {
		const old = { ...anchor(9), text: "expired", dormantSince: NOW - 3_600_000 };
		const { store, lines } = await makeStore({ "A.md": { ...note(1), dormant: [old] } });
		await store.flush();
		expect(store.get("A.md")?.dormant).toEqual([]);
		expect(lines).toEqual([]);
	});

	it("a sink that throws does not stop the removal", async () => {
		const store = new FoldStore({
			loadData: async () => ({ version: STORE_VERSION, files: { "A.md": note(2) } }),
			saveData: async () => {},
			diagnosticLog: () => {
				throw new Error("sink exploded");
			},
		});
		await store.load();
		expect(store.handleDelete("A.md")).toBe(true);
		expect(store.get("A.md")).toBeUndefined();
	});
});
