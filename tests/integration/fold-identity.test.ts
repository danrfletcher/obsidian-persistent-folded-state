/**
 * A fold's identity is its full place in the note (`anchorKey`): blocks with the same text,
 * indent and position under different parents, or under parents that themselves read the same,
 * each keep their own stored fold. Real CM6 `EditorView`s, a real `FoldStore` over an in-memory
 * `data.json`, the real editor watcher (recording and settled restore) and the real open restore.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, unfoldEffect } from "@codemirror/language";
import { editorInfoField } from "../mocks/obsidian";
import { anchorKey, buildAnchors, parseAnchor, type Anchor } from "../../src/anchors";
import { createEditorWatcher } from "../../src/editor-watcher";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { FoldStore, hashText } from "../../src/fold-store";
import { liveFoldedLineRanges } from "../../src/live-folds";
import * as matcherModule from "../../src/matcher";
import { restoreOnOpen } from "../../src/open-restore";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";

const PATH = "Practice.md";
const FIXTURE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "practice-levels-150.md"), "utf8");
const APPENDED = "\nA line added by another program.\n";

interface Saved {
	version: number;
	files: Record<string, FileFoldRecord>;
}

/** One device's `data.json`, kept across "relaunches": each `open()` is a fresh store over it. */
function makeDisk(initial: Saved | null = null) {
	let saved: Saved | null = initial;
	const open = async (): Promise<FoldStore> => {
		const store = new FoldStore({
			loadData: async () => structuredClone(saved),
			saveData: async (data) => {
				saved = structuredClone(data) as Saved;
			},
		});
		await store.load();
		return store;
	};
	return { open, saved: () => saved };
}

function makeView(store: FoldStore, text: string): EditorView {
	const state = EditorState.create({
		doc: text,
		extensions: [codeFolding(), createEditorWatcher({ store, window }), editorInfoField.init(() => ({ file: { path: PATH, extension: "md" } }))],
	});
	return new EditorView({ state, parent: document.body });
}

/** A pane whose only job is the open pass: no editor watcher. */
function plainView(text: string): EditorView {
	return new EditorView({ state: EditorState.create({ doc: text, extensions: [codeFolding()] }), parent: document.body });
}

async function openNote(store: FoldStore, text: string): Promise<EditorView> {
	const view = plainView(text);
	const done = restoreOnOpen(view, PATH, text, { store, window, guardDelaysMs: [] });
	await vi.advanceTimersByTimeAsync(5_000);
	await done;
	return view;
}

/** The line of every foldable item reading `text`, in document order. */
function linesOf(doc: string, text: string): number[] {
	return buildAnchors(doc)
		.filter((b) => b.anchor.text === text.toLowerCase())
		.map((b) => b.range.startLine);
}

/** The first lines of the 150 fixture items, level by level. */
function itemLines(doc: string): number[] {
	return buildAnchors(doc)
		.filter((b) => b.anchor.kind === "list" && b.anchor.indent === 0)
		.map((b) => b.range.startLine);
}

function rangeAt(view: EditorView, line: number): { from: number; to: number } {
	return { from: view.state.doc.line(line).to, to: view.state.doc.line(line + 1).to };
}

const fold = (view: EditorView, line: number): void => view.dispatch({ effects: foldEffect.of(rangeAt(view, line)) });
const unfold = (view: EditorView, line: number): void => view.dispatch({ effects: unfoldEffect.of(rangeAt(view, line)) });

const foldedLines = (view: EditorView): number[] => liveFoldedLineRanges(view.state).map((r) => r.startLine);

function anchorsIn(list: readonly StoredAnchor[]): Anchor[] {
	return list.map((raw) => parseAnchor(raw) as Anchor);
}

const keys = (list: readonly StoredAnchor[]): string[] => anchorsIn(list).map(anchorKey);

/** Another program rewrites the open note: the whole text is replaced, so no live fold survives. */
async function rewriteFromOutside(view: EditorView, text: string): Promise<void> {
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: Transaction.userEvent.of("set") });
	await vi.advanceTimersByTimeAsync(5_000);
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.replaceChildren();
});

/** All 150 items folded one transaction at a time, then saved. */
async function foldAll() {
	const disk = makeDisk();
	const store = await disk.open();
	const view = makeView(store, FIXTURE);
	await vi.advanceTimersByTimeAsync(1_000);
	const lines = itemLines(FIXTURE);
	for (const line of lines) fold(view, line);
	await store.flush();
	return { disk, store, view, lines };
}

describe("golden path: 150 items, 30 of them sharing a text with another level's", () => {
	const level2Item10 = linesOf(FIXTURE, "Checkpoint 1")[1];

	it("GP1: folding them one at a time saves 150 entries with 150 distinct keys", async () => {
		const { disk, lines } = await foldAll();
		expect(lines).toHaveLength(150);
		const folds = disk.saved()!.files[PATH].folds;
		expect(folds).toHaveLength(150);
		expect(new Set(keys(folds)).size).toBe(150);
		// The fixture does hold blocks that the four parts alone cannot tell apart.
		expect(new Set(anchorsIn(folds).map((a) => JSON.stringify([a.kind, a.indent, a.siblingIndex, a.text]))).size).toBe(140);
	});

	it("GP2: unfolding item 10 of Level 2 removes only that entry", async () => {
		const { store, view } = await foldAll();
		unfold(view, level2Item10);
		const folds = anchorsIn(store.get(PATH)!.folds);
		expect(folds).toHaveLength(149);
		expect(folds.filter((a) => a.text === "checkpoint 1").map((a) => a.parentChain[0].text)).toEqual(["level 1", "level 3"]);
	});

	it("GP3: a line appended from outside with the note open leaves 149 folds showing and nothing dormant", async () => {
		const { store, view, lines } = await foldAll();
		unfold(view, level2Item10);
		await rewriteFromOutside(view, FIXTURE + APPENDED);
		expect(foldedLines(view)).toEqual(lines.filter((l) => l !== level2Item10));
		expect(store.get(PATH)!.folds).toHaveLength(149);
		expect(store.get(PATH)!.dormant).toEqual([]);
		expect(store.get(PATH)!.contentHash).toBe(hashText(FIXTURE + APPENDED));
	});

	it("GP3: the same append with the note closed, then opened", async () => {
		const { disk, store, view, lines } = await foldAll();
		unfold(view, level2Item10);
		await store.flush();
		view.destroy();

		const reopened = await disk.open();
		const after = await openNote(reopened, FIXTURE + APPENDED);
		expect(foldedLines(after)).toEqual(lines.filter((l) => l !== level2Item10));
		expect(reopened.get(PATH)!.folds).toHaveLength(149);
		expect(reopened.get(PATH)!.dormant).toEqual([]);
	});
});

const day = (name: string): string[] => [`## ${name}`, "- stretch", "  - ten minutes"];
const TWO_PARENTS = [...day("Monday"), ...day("Tuesday")].join("\n");
const REPEATED_PARENTS = [...day("Monday"), ...day("Monday")].join("\n");

describe.each([
	["E1: different parents", TWO_PARENTS],
	["E2: parents that read the same", REPEATED_PARENTS],
])("%s", (_label, text) => {
	const [first, second] = linesOf(text, "stretch");

	async function foldBoth() {
		const disk = makeDisk();
		const store = await disk.open();
		const view = makeView(store, text);
		await vi.advanceTimersByTimeAsync(1_000);
		fold(view, first);
		fold(view, second);
		return { disk, store, view };
	}

	it("stores two entries, and an outside append keeps both", async () => {
		const { store, view } = await foldBoth();
		expect(new Set(keys(store.get(PATH)!.folds)).size).toBe(2);
		await rewriteFromOutside(view, text + APPENDED);
		expect(foldedLines(view)).toEqual([first, second]);
		expect(store.get(PATH)!.folds).toHaveLength(2);
		expect(store.get(PATH)!.dormant).toEqual([]);
	});

	it.each([
		["second", second, first],
		["first", first, second],
	])("unfolding the %s keeps the other across an outside edit and a reopen", async (_which, gone, kept) => {
		const { disk, store, view } = await foldBoth();
		unfold(view, gone);
		expect(store.get(PATH)!.folds).toHaveLength(1);
		await rewriteFromOutside(view, text + APPENDED);
		expect(foldedLines(view)).toEqual([kept]);
		await store.flush();
		view.destroy();

		const reopened = await disk.open();
		const after = await openNote(reopened, text + APPENDED);
		expect(foldedLines(after)).toEqual([kept]);
		expect(reopened.get(PATH)!.folds).toHaveLength(1);
		expect(reopened.get(PATH)!.dormant).toEqual([]);
	});
});

it("E2: under a repeated parent the two entries differ only in order", async () => {
	const disk = makeDisk();
	const store = await disk.open();
	const view = makeView(store, REPEATED_PARENTS);
	await vi.advanceTimersByTimeAsync(1_000);
	for (const line of linesOf(REPEATED_PARENTS, "stretch")) fold(view, line);
	const [a, b] = anchorsIn(store.get(PATH)!.folds);
	expect(b).toEqual({ ...a, order: 1 });
	expect("order" in a).toBe(false);
});

/** A 0.2.2 record's key: no parent chain, so same-text blocks overwrite one another. */
function oldFolds(text: string): Anchor[] {
	const items = buildAnchors(text).filter((b) => b.anchor.kind === "list" && b.anchor.indent === 0);
	const byOldKey = new Map(items.map((b) => [JSON.stringify([b.anchor.kind, b.anchor.indent, b.anchor.siblingIndex, b.anchor.text]), b.anchor]));
	return [...byOldKey.values()];
}

function diskHolding(text: string, folds: Anchor[]) {
	return makeDisk({ version: 1, files: { [PATH]: { contentHash: hashText(text), folds: folds as unknown as StoredAnchor[], dormant: [] } } });
}

describe("E10: stored identities that no longer name a block, under an unchanged hash", () => {
	it("an old parent chain: the block folds and its new chain is stored; the next open applies it directly", async () => {
		const text = [...day("Monday")].join("\n");
		const [current] = buildAnchors(text).filter((b) => b.anchor.text === "stretch");
		const stale = { ...current.anchor, parentChain: [{ kind: "heading" as const, text: "someday" }] };
		const disk = diskHolding(text, [stale]);
		const match = vi.spyOn(matcherModule, "matchAnchors");

		const store = await disk.open();
		const view = await openNote(store, text);
		expect(foldedLines(view)).toEqual([current.range.startLine]);
		expect(store.get(PATH)!.folds).toEqual([current.anchor]);
		expect(match).toHaveBeenCalled();

		await store.flush();
		view.destroy();
		match.mockClear();
		const next = await disk.open();
		const set = vi.spyOn(next, "set");
		const again = await openNote(next, text);
		expect(foldedLines(again)).toEqual([current.range.startLine]);
		expect(match).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();
	});

	it("one stale entry among 150 current ones: the current ones all stay folded and none goes dormant", async () => {
		const current = buildAnchors(FIXTURE)
			.filter((b) => b.anchor.kind === "list" && b.anchor.indent === 0)
			.map((b) => b.anchor);
		const stale: Anchor = { ...current[0], text: "an item that is no longer there", siblingIndex: 60 };
		const disk = diskHolding(FIXTURE, [...current.slice(0, 75), stale, ...current.slice(75)]);

		const store = await disk.open();
		const view = await openNote(store, FIXTURE);
		expect(foldedLines(view)).toEqual(itemLines(FIXTURE));
		expect(keys(store.get(PATH)!.folds)).toEqual(current.map(anchorKey));
		expect(keys(store.get(PATH)!.dormant)).toEqual([anchorKey(stale)]);
	});
});

it("F3: a 0.2.2 record holding 140 of the 150 folds still holds 140, and the other ten stay open", async () => {
	const folds = oldFolds(FIXTURE);
	expect(folds).toHaveLength(140);
	const disk = diskHolding(FIXTURE, folds);

	const store = await disk.open();
	const set = vi.spyOn(store, "set");
	const view = await openNote(store, FIXTURE);
	expect(foldedLines(view)).toHaveLength(140);
	expect(itemLines(FIXTURE).filter((l) => !foldedLines(view).includes(l))).toHaveLength(10);
	expect(store.get(PATH)!.folds).toHaveLength(140);
	expect(set).not.toHaveBeenCalled();
});

it.each([
	["a reopen", false],
	["an outside append", true],
])("puts folds made bottom-up back after %s", async (_label, open) => {
	const disk = makeDisk();
	const store = await disk.open();
	const view = makeView(store, TWO_PARENTS);
	await vi.advanceTimersByTimeAsync(1_000);
	const lines = linesOf(TWO_PARENTS, "stretch");
	for (const line of [...lines].reverse()) fold(view, line);

	if (open) {
		await rewriteFromOutside(view, TWO_PARENTS + APPENDED);
		expect(foldedLines(view)).toEqual(lines);
	} else {
		await store.flush();
		view.destroy();
		expect(foldedLines(await openNote(await disk.open(), TWO_PARENTS))).toEqual(lines);
	}
});

it("folding a block takes only its own copy out of dormant", async () => {
	const [monday, tuesday] = buildAnchors(TWO_PARENTS).filter((b) => b.anchor.text === "stretch");
	const since = Date.now() - 1_000;
	const dormant = [monday, tuesday].map((b) => ({ ...b.anchor, dormantSince: since }) as unknown as StoredAnchor);
	const disk = makeDisk({ version: 1, files: { [PATH]: { contentHash: hashText(TWO_PARENTS), folds: [], dormant } } });
	const store = await disk.open();
	const view = makeView(store, TWO_PARENTS);

	fold(view, monday.range.startLine);

	expect(keys(store.get(PATH)!.folds)).toEqual([anchorKey(monday.anchor)]);
	expect(store.get(PATH)!.dormant).toEqual([dormant[1]]);
});

it("first-open grace recheck: two same-text blocks folded late are both added, once each", async () => {
	const disk = makeDisk();
	const store = await disk.open();
	const view = makeView(store, REPEATED_PARENTS);
	await vi.advanceTimersByTimeAsync(10);
	// Folds that arrive without being recorded, so only the recheck can add them.
	for (const line of linesOf(REPEATED_PARENTS, "stretch")) {
		view.dispatch({ effects: foldEffect.of(rangeAt(view, line)), annotations: OWN_FOLD_ANNOTATION.of(true) });
	}
	expect(store.get(PATH)?.folds ?? []).toEqual([]);

	await vi.advanceTimersByTimeAsync(1_000);

	const folds = anchorsIn(store.get(PATH)!.folds);
	expect(folds.map((a) => a.order ?? 0)).toEqual([0, 1]);
	expect(new Set(folds.map(anchorKey)).size).toBe(2);
});
