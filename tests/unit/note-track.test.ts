/**
 * src/note-track.ts: which block a stored line became (`followBlock`), and the re-keying of a
 * stored record from the typed edits (`refreshKeys`). Edits are real CM6 `ChangeSet`s.
 */
import { describe, expect, it } from "vitest";
import { ChangeSet, Text } from "@codemirror/state";
import { anchorKey, buildAnchors, type AnchoredBlock } from "../../src/anchors";
import { followBlock, refreshKeys } from "../../src/note-track";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";

const doc = (text: string): Text => Text.of(text.split("\n"));

interface Edit {
	from: number;
	to?: number;
	insert?: string;
}

/** Applies `edits` one after another, each against the text the one before left. */
function type(text: string, ...edits: Edit[]): { base: Text; current: Text; changes: ChangeSet } {
	const base = doc(text);
	let current = base;
	let changes = ChangeSet.empty(base.length);
	for (const edit of edits) {
		const set = ChangeSet.of(edit, current.length);
		changes = changes.compose(set);
		current = set.apply(current);
	}
	return { base, current, changes };
}

const blockOn = (text: Text, line: number): AnchoredBlock => {
	const block = buildAnchors(text.toString()).find((b) => b.range.startLine === line);
	if (!block) throw new Error(`no block starts on line ${line}`);
	return block;
};

const PARENT = "- alpha bravo\n  - child";
const TWO = "- first\n- second\n  - child";

describe("followBlock", () => {
	it.each<[string, string, number, Edit, number | null]>([
		["a split in the middle: the half with the contents", PARENT, 1, { from: 7, insert: "\n- " }, 2],
		["Enter at the start of the line", PARENT, 1, { from: 0, insert: "\n" }, 2],
		["Enter at the end of the line: the new bullet takes the contents", PARENT, 1, { from: 13, insert: "\n- " }, 2],
		["Enter at the end of a heading line", "## Head\nbody\n- a\n  - b", 1, { from: 7, insert: "\n" }, 1],
		["a join to the line above", TWO, 2, { from: 7, to: 8 }, 1],
		["a bullet turned into a task", PARENT, 1, { from: 2, insert: "[ ] " }, 1],
		["a bullet turned into a heading", "- Title\n  body", 1, { from: 0, to: 2, insert: "## " }, 1],
		["an indent with its child", "- top\n- moved\n  - child", 2, { from: 6, insert: "  " }, 2],
		["a deleted line", TWO, 1, { from: 0, to: 8 }, null],
		["a deleted line with the newline before it", TWO, 2, { from: 7, to: 16 }, null],
	])("%s", (_name, text, line, edit, expected) => {
		const { base, current, changes } = type(text, edit);
		const became = followBlock(blockOn(base, line), base, changes, current, buildAnchors(current.toString()));
		expect(became?.range.startLine ?? null).toBe(expected);
	});

	it("an indented block's child comes along under its new indent", () => {
		const { base, current, changes } = type("- top\n- moved\n  - child", { from: 14, insert: "  " }, { from: 6, insert: "  " });
		const became = followBlock(blockOn(base, 2), base, changes, current, buildAnchors(current.toString()))!;
		expect(became.anchor.indent).toBeGreaterThan(0);
		expect(became.range.endLine).toBe(3);
	});
});

const anchorsOf = (text: string) => buildAnchors(text).map((b) => b.anchor);
const stored = (text: string, anchorText: string, nth = 0): StoredAnchor =>
	anchorsOf(text).filter((a) => a.text === anchorText)[nth] as unknown as StoredAnchor;
const record = (folds: StoredAnchor[], dormant: StoredAnchor[] = []): FileFoldRecord => ({ contentHash: "h", folds, dormant });
const run = (rec: FileFoldRecord, text: string, ...edits: Edit[]): FileFoldRecord => {
	const { base, current, changes } = type(text, ...edits);
	return refreshKeys(rec, base, changes, current);
};

const NOTE = "## Monday\n- stretch\n  - ten\n- run\n  - five";
/** "## Monday" becomes "## Fonday". */
const RENAME: Edit = { from: 3, to: 4, insert: "F" };
const RENAMED = NOTE.replace("Monday", "Fonday");

describe("refreshKeys", () => {
	it("re-keys active and dormant entries, keeping the exact dormantSince and the contentHash", () => {
		const before = record([stored(NOTE, "stretch")], [{ ...stored(NOTE, "run"), dormantSince: 12345 }]);
		expect(run(before, NOTE, RENAME)).toEqual(record([stored(RENAMED, "stretch")], [{ ...stored(RENAMED, "run"), dormantSince: 12345 }]));
	});

	it("leaves an entry that names no block in the older text field for field, and unparseable ones too", () => {
		const unknown = { ...stored(NOTE, "stretch"), text: "gone", extra: 1 };
		const junk = { nothing: true };
		const after = run(record([unknown, junk, stored(NOTE, "run")]), NOTE, RENAME);
		expect(after.folds[0]).toBe(unknown);
		expect(after.folds[1]).toBe(junk);
		expect(after.folds[2]).toEqual(stored(RENAMED, "run"));
	});

	const TWINS = "```\ncode\n```\n```\ncode\n```";

	it("drops a deleted block's entry when its old key now names another block", () => {
		const first = anchorsOf(TWINS)[0] as unknown as StoredAnchor;
		expect(run(record([first]), TWINS, { from: 0, to: 13 }).folds).toEqual([]);
	});

	it("with two identical blocks: the second follows, and both folded leave exactly one", () => {
		const [first, second] = anchorsOf(TWINS) as unknown as StoredAnchor[];
		const only = anchorsOf("```\ncode\n```")[0];
		expect(run(record([second]), TWINS, { from: 0, to: 13 }).folds).toEqual([only]);
		expect(run(record([first, second]), TWINS, { from: 0, to: 13 }).folds).toEqual([only]);
	});

	it("keeps a deleted block's entry when nothing else took its key", () => {
		const entry = stored(NOTE, "run");
		expect(run(record([entry]), NOTE, { from: NOTE.indexOf("\n- run"), to: NOTE.length }).folds).toEqual([entry]);
	});

	const LIST = "intro\n## H\n- apple\n  - pip\n- zebra\n  - stripe\n- last";
	/** "- apple" and its child, with the newline after them. */
	const CUT: Edit = { from: 11, to: 27 };

	it.each<[string, Edit[]]>([
		["another block typed where it was deleted", [CUT, { from: 11, insert: "- quokka tour\n  - map\n" }]],
		["text typed in front of the block that moved up", [CUT, { from: 11, insert: "x" }]],
		["text typed at the end of the line above the deletion", [{ from: 10, to: 26 }, { from: 10, insert: " more" }]],
		["two other blocks pasted over it", [{ ...CUT, insert: "- one\n  - a\n- two\n  - b\n" }]],
	])("never moves a deleted block's entry onto new text: %s", (_name, edits) => {
		const before = record([stored(LIST, "apple")]);
		expect(run(before, LIST, ...edits)).toBe(before);
	});

	it("counts a deletion that was undone as never made", () => {
		const before = record([anchorsOf(TWINS)[0] as unknown as StoredAnchor]);
		const { base, current, changes } = type(TWINS, { from: 0, to: 13 }, { from: 0, insert: "```\ncode\n```\n" });
		expect(refreshKeys(before, base, changes, current)).toBe(before);
	});

	it("merges entries that end on one block, the active one winning over the dormant one", () => {
		const renamed = stored(RENAMED, "stretch");
		const after = run(record([stored(NOTE, "stretch")], [{ ...renamed, dormantSince: 5 }]), NOTE, RENAME);
		expect(after).toEqual(record([renamed], []));
		const both = run(record([stored(NOTE, "stretch"), renamed]), NOTE, RENAME);
		expect(both.folds).toEqual([renamed]);
	});

	it("follows several edits joined into one change, and a second refresh changes nothing", () => {
		const { base, current, changes } = type(NOTE, RENAME, { from: 0, insert: "intro\n" }, { from: 25, insert: "!" });
		const after = refreshKeys(record([stored(NOTE, "stretch")]), base, changes, current);
		expect(after.folds).toEqual([stored(current.toString(), "stretch!")]);
		expect(anchorKey(after.folds[0] as never)).not.toBe(anchorKey(stored(NOTE, "stretch") as never));
		expect(refreshKeys(after, current, ChangeSet.empty(current.length), current)).toBe(after);
	});
});
