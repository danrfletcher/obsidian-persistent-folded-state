/**
 * PR-11.B1 (E24, GP9): blocks Obsidian opens to show a find match, a search result or a link's
 * target. The real plugin (its `file-open` handler, editor watcher, store and diagnostic log) over
 * the mock app, with highlights sent as Obsidian sends them (tests/highlight-rig.ts).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { foldEffect, foldedRanges, unfoldEffect } from "@codemirror/language";
import { StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { hashText } from "../../src/fold-store";
import { addHighlights, blockLink, headingLink, matchOf, removeHighlights, type Match } from "../highlight-rig";
import { BIG as NOTE, fold, foldedTexts, lineOf, makePluginRig, OTHER, rangeOf, record, type, type PluginRigOptions } from "../interrupted-rig";
import * as twoPanes from "../two-pane-rig";

const TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "highlight-unfold", "practice-target.md"), "utf8");
/** Folded and stored: two items, the block-link item, and a heading inside a folded heading. */
const FOLDED = ["Tool shed", "Compost", "Paths", "Winter jobs", "Pruning rota", "Apple tree"];
const ALL = [...FOLDED].sort();
const lower = (names: readonly string[]) => names.map((name) => name.toLowerCase()).sort();
const without = (...names: string[]) => ALL.filter((name) => !names.includes(name));
/** An older text of the note: the same blocks, one line fewer. */
const OLDER = TEXT.replace("Read before the clocks go back.\n", "");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const routes: [string, (view: EditorView) => Match, string, string[]][] = [
	["find in note", (view) => matchOf(view, "oil the"), "obsidian-search-match-highlight", ["Tool shed"]],
	["a search result", (view) => matchOf(view, "cover it"), "obsidian-search-match-highlight", ["Compost"]],
	["a link to a block", (view) => blockLink(view, "^sharpen-hoe"), "is-flashing", ["Tool shed"]],
	["a link to a heading", (view) => headingLink(view, "Pruning rota"), "is-flashing", ["Winter jobs", "Pruning rota", "Apple tree"]],
];
const blockRoute = (view: EditorView) => addHighlights(view, [blockLink(view, "^sharpen-hoe")]);

async function setup(options: PluginRigOptions & { stored?: string } = {}) {
	const { stored = TEXT, ...rest } = options;
	const rig = await makePluginRig({ files: { [NOTE]: record(stored, lower(FOLDED)) }, held: false, ...rest });
	const view = rig.makePane(NOTE, TEXT);
	return { ...rig, view };
}

async function opened(options: Parameters<typeof setup>[0] = {}) {
	const rig = await setup(options);
	await rig.fileOpen(rig.view);
	expect(foldedTexts(rig.view)).toEqual(ALL);
	return rig;
}

type Rig = Awaited<ReturnType<typeof setup>>;
const snapshot = (rig: Rig) => {
	const { folds, dormant, contentHash } = rig.plugin.store.get(NOTE)!;
	return structuredClone({ folds, dormant, contentHash });
};
const recorded = async (rig: Rig) => (await rig.logged()).filter((line) => line.startsWith("recorded"));

/** Puts a stale fold on screen without telling the plugin, so only a guard check would remove it. */
const plant = (view: EditorView) => view.dispatch({ effects: foldEffect.of(rangeOf(view, "Orders")), annotations: OWN_FOLD_ANNOTATION.of(true) });
/** Obsidian's restore with no new editor state: unfold all, then fold stale ranges, in one task. */
function nativeRestore(view: EditorView): void {
	unfoldAll(view);
	view.dispatch({ effects: foldEffect.of(rangeOf(view, "Orders")) });
}
function unfoldAll(view: EditorView): void {
	const effects: StateEffect<unknown>[] = [];
	foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => void effects.push(unfoldEffect.of({ from, to })));
	view.dispatch({ effects });
}
/** The user's arrow or hotkey unfold of a folded block. */
const open = (view: EditorView, name: string) => view.dispatch({ effects: unfoldEffect.of(rangeOf(view, name)) });
const cursorIn = (view: EditorView, text: string) => view.dispatch({ selection: { anchor: view.state.doc.line(lineOf(view, text)).to } });

describe("a highlight's unfold is not the user's (E24)", () => {
	it.each(routes)("%s opens the block and changes nothing stored or logged", async (_name, match, className, gone) => {
		const rig = await opened();
		const before = snapshot(rig);
		const log = await rig.logged();
		addHighlights(rig.view, [match(rig.view)], className);
		await advance(1000);
		removeHighlights(rig.view);
		await advance(1000);
		expect(foldedTexts(rig.view)).toEqual(without(...gone));
		expect(snapshot(rig)).toEqual(before);
		expect(await rig.logged()).toEqual(log);
	});

	describe.each([
		["unchanged", TEXT],
		["changed", OLDER],
	])("a link that opens the note, content hash %s", (_name, stored) => {
		it.each([true, false])("leaves the target open through the open pass and every check (native folds: %s)", async (native) => {
			// Obsidian restores its folds with the new state, then highlights, then `file-open`.
			const rig = await setup({ stored, guardDelaysMs: [50, 200, 5000] });
			if (native) rig.view.dispatch({ effects: FOLDED.map((name) => foldEffect.of(rangeOf(rig.view, name))) });
			const before = snapshot(rig);
			blockRoute(rig.view);
			await rig.fileOpen(rig.view);
			await advance(20_000);
			expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
			expect(snapshot(rig).folds).toHaveLength(before.folds.length);
			expect(snapshot(rig).dormant).toEqual([]);
			expect(snapshot(rig).contentHash).toBe(hashText(TEXT));
			expect(await recorded(rig)).toEqual([]);
		});
	});

	it("GP9: another note and then this one again folds the item", async () => {
		const rig = await setup();
		blockRoute(rig.view);
		await rig.fileOpen(rig.view);
		rig.switchTo(rig.view, OTHER, "- other\n\t- note");
		await rig.fileOpen(rig.view);
		rig.switchTo(rig.view, NOTE, TEXT);
		await rig.fileOpen(rig.view);
		expect(foldedTexts(rig.view)).toEqual(ALL);
	});

	it.each([true, false])("does not end the guard: a later stale fold is still undone (unfold carried: %s)", async (folded) => {
		const rig = await setup({ stored: OLDER, guardDelaysMs: [5000] });
		if (folded) await rig.fileOpen(rig.view);
		blockRoute(rig.view);
		if (!folded) await rig.fileOpen(rig.view);
		plant(rig.view);
		await advance(6000);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
	});

	it("stale folds Obsidian restores after it are undone, and the target stays open", async () => {
		const rig = await setup({ stored: OLDER, guardDelaysMs: [50, 5000] });
		await rig.fileOpen(rig.view);
		blockRoute(rig.view);
		await advance(10);
		nativeRestore(rig.view);
		await advance(6000);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
		expect(rig.stored()).toEqual(lower(ALL));
	});

	it("a mark of an unknown shape leaves the unfold the user's: recorded, and the guard ends", async () => {
		const rig = await setup({ stored: OLDER, guardDelaysMs: [5000] });
		await rig.fileOpen(rig.view);
		const unknown = StateEffect.define<unknown>();
		const range = rangeOf(rig.view, "Tool shed");
		rig.view.dispatch({ effects: [unfoldEffect.of(range), unknown.of([{ from: range.from, to: range.to }])] });
		plant(rig.view);
		await advance(6000);
		expect(rig.stored()).toEqual(lower(without("Tool shed")));
		expect(foldedTexts(rig.view)).toEqual([...without("Tool shed"), "Orders"].sort());
		expect(await recorded(rig)).toEqual(["recorded unfolded"]);
	});
});

describe("edge and failure cases", () => {
	it("E24: a line added while closed, no folds restored: the others are folded, the target left open", async () => {
		const rig = await setup({ stored: TEXT.replace("# Allotment notes\n", "") });
		blockRoute(rig.view);
		await rig.fileOpen(rig.view);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
		expect(rig.stored()).toEqual(lower(ALL));
	});

	it.each([true, false])("a highlight while the open pass is matching is not the user's action (unfold carried: %s)", async (native) => {
		const rig = await setup({ stored: OLDER, held: true });
		if (native) rig.view.dispatch({ effects: foldEffect.of(rangeOf(rig.view, "Tool shed")) });
		await rig.fileOpen(rig.view);
		blockRoute(rig.view);
		await rig.gate.release();
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
		expect(rig.stored()).toEqual(lower(ALL));
		expect(await recorded(rig)).toEqual([]);
	});

	it.each([
		["unchanged", TEXT],
		["changed", OLDER],
	])("a listed block with the cursor in it does not wait to be folded (hash %s)", async (_name, stored) => {
		const rig = await setup({ stored });
		cursorIn(rig.view, "sharpen the hoe ^sharpen-hoe");
		blockRoute(rig.view);
		await rig.fileOpen(rig.view);
		cursorIn(rig.view, "Orders");
		await advance(1000);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
	});

	it.each([
		["unchanged", TEXT],
		["changed", OLDER],
	])("the open pass run again on the same pane leaves the target open (hash first %s)", async (_name, stored) => {
		const rig = await setup({ stored });
		blockRoute(rig.view);
		await rig.fileOpen(rig.view);
		await rig.fileOpen(rig.makePane(OTHER, "- other\n\t- note"));
		await rig.fileOpen(rig.view);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
	});

	it("a rebuilt plugin instance on the same pane and note keeps the list", async () => {
		const rig = await opened();
		blockRoute(rig.view);
		// Obsidian rebuilds the plugin's view instance on the same note: the list is kept outside it.
		rig.switchTo(rig.view, NOTE, TEXT);
		await rig.fileOpen(rig.view);
		expect(foldedTexts(rig.view)).not.toContain("Tool shed");
	});

	it("a guard check that sees the target missing beside a new stale fold undoes the stale fold only", async () => {
		const rig = await setup({ stored: OLDER, guardDelaysMs: [50, 5000] });
		await rig.fileOpen(rig.view);
		blockRoute(rig.view);
		plant(rig.view);
		await advance(6000);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
		expect(rig.stored()).toEqual(lower(ALL));
	});

	it("a link to a heading opens every folded block in the section: all stay open and stored", async () => {
		const rig = await setup({ stored: OLDER });
		addHighlights(rig.view, [headingLink(rig.view, "Winter jobs")]);
		await rig.fileOpen(rig.view);
		await advance(20_000);
		expect(foldedTexts(rig.view)).toEqual(without("Winter jobs", "Pruning rota", "Apple tree"));
		expect(rig.stored()).toEqual(lower(ALL));
	});

	it("a highlight in the same task as Obsidian's unfold-all and folds leaves their judgement unchanged", async () => {
		const rig = await setup({ stored: OLDER, guardDelaysMs: [50, 5000] });
		await rig.fileOpen(rig.view);
		nativeRestore(rig.view);
		blockRoute(rig.view);
		await advance(6000);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
		expect(rig.stored()).toEqual(lower(ALL));
	});

	it.each([
		["folds it again", "Orders", ALL],
		["leaves it for the cursor", "sharpen the hoe ^sharpen-hoe", without("Tool shed")],
	])("an outside change afterwards runs the ordinary settled pass, which %s", async (_name, cursor, expected) => {
		const rig = await opened();
		blockRoute(rig.view);
		cursorIn(rig.view, cursor);
		await rig.outsideWrite(rig.view, `${TEXT}\nanother line\n`);
		expect(foldedTexts(rig.view)).toEqual(expected);
	});

	it("typed edits move the list", async () => {
		const rig = await opened();
		blockRoute(rig.view);
		type(rig.view, 1, "typed above\n\n");
		await rig.fileOpen(rig.view);
		expect(foldedTexts(rig.view)).not.toContain("Tool shed");
	});

	it("a block the user folds again leaves the list", async () => {
		const rig = await opened();
		blockRoute(rig.view);
		fold(rig.view, "Tool shed");
		await advance(10);
		rig.view.dispatch({ effects: unfoldEffect.of(rangeOf(rig.view, "Tool shed")), annotations: OWN_FOLD_ANNOTATION.of(true) });
		await rig.fileOpen(rig.view);
		expect(foldedTexts(rig.view)).toEqual(ALL);
	});

	it("a second pane on the note keeps its own folds and list", async () => {
		const rig = await opened();
		const second = rig.makePane(NOTE, TEXT);
		await rig.fileOpen(second);
		blockRoute(rig.view);
		await rig.fileOpen(second);
		expect(foldedTexts(second)).toEqual(ALL);
		expect(foldedTexts(rig.view)).toEqual(without("Tool shed"));
	});

	it("showing the stored folds after a pane copy leaves a listed block open and not waiting", async () => {
		const rig = await twoPanes.makeRig();
		const first = await rig.open();
		twoPanes.fold(first, 1 + first.view.state.doc.toString().split("\n").findIndex((line, i, all) => /^- /.test(line) && /^\s+- /.test(all[i + 1] ?? "")));
		const [line] = twoPanes.foldedLines(first);
		const second = await rig.open({ restore: true });
		const child = second.view.state.doc.line(line + 1);
		second.view.dispatch({ selection: { anchor: child.to } });
		addHighlights(second.view, [{ from: child.from, to: child.to }]);
		twoPanes.type(first, 0, 0, "typed in the other pane\n");
		await advance(1000);
		second.view.dispatch({ selection: { anchor: 0 } });
		await advance(1000);
		expect(twoPanes.foldedLines(second)).toEqual([]);
		expect(twoPanes.foldedLines(first)).toEqual([line + 1]);
		rig.closeAll();
	});
});

describe("the user's own unfold still counts (F6)", () => {
	it.each([
		["an arrow or hotkey unfold", (view: EditorView) => open(view, "Compost"), without("Compost")],
		// The block the match left open is not folded, so "Unfold all" says nothing about it.
		["unfold all", unfoldAll, ["Tool shed"]],
		[
			"an unfold of a block a match opened earlier",
			async (view: EditorView) => {
				fold(view, "Tool shed");
				await advance(10);
				open(view, "Tool shed");
			},
			without("Tool shed"),
		],
	])("%s is recorded, logged once and ends the guard", async (_name, act, expected) => {
		const rig = await setup({ stored: OLDER, guardDelaysMs: [5000] });
		await rig.fileOpen(rig.view);
		addHighlights(rig.view, [matchOf(rig.view, "oil the")]);
		await advance(10);
		await act(rig.view);
		plant(rig.view);
		await advance(6000);
		expect(rig.stored()).toEqual(lower(expected));
		expect(await recorded(rig)).toContain("recorded unfolded");
		expect((await recorded(rig)).filter((l) => l === "recorded unfolded")).toHaveLength(1);
		expect(foldedTexts(rig.view)).toContain("Orders");
	});
});
