/**
 * src/highlight-unfold.ts: which transactions are highlights, which blocks a highlight reaches,
 * and the per-pane list (moved through edits, cleared with the note, no duplicates).
 */
import { foldEffect, unfoldEffect, codeFolding } from "@codemirror/language";
import { EditorState, StateEffect, Text, type TransactionSpec } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { buildAnchors } from "../../src/anchors";
import {
	blocksOverlapping,
	highlightedLines,
	highlightRanges,
	keepHighlights,
	listHighlighted,
	moveHighlights,
	unlistHighlighted,
} from "../../src/highlight-unfold";
import { highlightEffect } from "../highlight-rig";

const TEXT = "- outer\n\t- inner\n\t\t- deepest\n- next\n\t- child\n- last";
const doc = Text.of(TEXT.split("\n"));
const blocks = buildAnchors(TEXT);

const views: EditorView[] = [];
afterEach(() => {
	for (const view of views.splice(0)) view.destroy();
});
function makeView(text = TEXT): EditorView {
	const view = new EditorView({ state: EditorState.create({ doc: text, extensions: [codeFolding()] }), parent: document.body });
	views.push(view);
	return view;
}

describe("recognition", () => {
	const anyEffect = StateEffect.define<unknown>();
	const mark = (spec: object) => Decoration.mark(spec).range(0, 3);
	const ranges = (spec: TransactionSpec) => highlightRanges(EditorState.create({ doc: TEXT }).update(spec));

	it.each(["is-flashing", "obsidian-search-match-highlight", "anything-else"])("a mark array of class %s is a highlight", (name) => {
		expect(ranges({ effects: highlightEffect.of([mark({ class: name })]) })).toEqual([{ from: 0, to: 3 }]);
	});

	it.each<[string, unknown]>([
		["an empty array", []],
		["a removed highlight (a function)", () => false],
		["null", null],
		["undefined", undefined],
		["a number", 7],
		["a string", "is-flashing"],
		["an array of nulls", [null, undefined]],
		["an array of strings", ["a"]],
		["ranges with no decoration", [{ from: 0, to: 3 }]],
		["a null decoration", [{ from: 0, to: 3, value: null }]],
		["a decoration with no spec", [{ from: 0, to: 3, value: {} }]],
		["a decoration with no class", [mark({ attributes: { a: "b" } })]],
		["a class that is not a string", [{ from: 0, to: 3, value: { spec: { class: 1 } } }]],
		["marks without offsets", [{ value: { spec: { class: "x" } } }]],
	])("%s is not a highlight", (_name, value) => {
		expect(ranges({ effects: anyEffect.of(value) })).toEqual([]);
	});

	it("a plain unfold and unfold all are not highlights", () => {
		const unfold = unfoldEffect.of({ from: 7, to: 27 });
		expect(ranges({ effects: unfold })).toEqual([]);
		expect(ranges({ effects: [unfold, unfoldEffect.of({ from: 34, to: 43 }), foldEffect.of({ from: 7, to: 27 })] })).toEqual([]);
	});
});

describe("overlap", () => {
	// The fold of `- next` runs from the end of its line to the end of `- child`.
	const from = doc.line(4).to;
	const to = doc.line(5).to;
	const names = (marked: { from: number; to: number }) => blocksOverlapping(doc, blocks, [marked]).map((b) => b.anchor.text);

	it.each<[string, number, number, string[]]>([
		["inside", from + 2, from + 4, ["next"]],
		["spanning", doc.line(4).from, to + 1, ["next"]],
		["across the start", from - 2, from + 1, ["next"]],
		["across the end", to - 1, to + 1, ["next"]],
		["touching the start", from - 4, from, []],
		["touching the end", to, to + 2, []],
		["on the visible first line", doc.line(4).from, from - 1, []],
		["nested", doc.line(3).from + 3, doc.line(3).to, ["outer", "inner"]],
	])("%s", (_name, start, end, expected) => {
		expect(names({ from: start, to: end })).toEqual(expected);
	});
});

describe("the per-pane list", () => {
	const note = { path: "A.md" };
	const inChild = (view: EditorView) => ({ from: view.state.doc.line(view.state.doc.lines - 1).from + 1, to: view.state.doc.line(view.state.doc.lines - 1).to });
	const add = (view: EditorView) => listHighlighted(view, note, view.state.doc, [inChild(view)]);
	const lines = (view: EditorView) => [...highlightedLines(view)];
	const edit = (view: EditorView, from: number, insert: string, to = from) => {
		const tr = view.state.update({ changes: { from, to, insert } });
		moveHighlights(view, tr);
		view.dispatch(tr);
	};

	it("lists the block once however often the match is stepped to, and only in its own pane", () => {
		const view = makeView();
		const other = makeView();
		add(view);
		add(view);
		expect(lines(view)).toEqual([4]);
		expect(lines(other)).toEqual([]);
	});

	it("follows typed edits above and inside the block", () => {
		const view = makeView();
		add(view);
		edit(view, 0, "a new line\n");
		edit(view, view.state.doc.line(6).to, " grown");
		expect(lines(view)).toEqual([5]);
	});

	it("follows a change nobody reported", () => {
		const view = makeView();
		add(view);
		view.dispatch({ changes: { from: 0, insert: "one\ntwo\n" } });
		expect(lines(view)).toEqual([6]);
	});

	it("drops a block that was deleted", () => {
		const view = makeView();
		add(view);
		edit(view, view.state.doc.line(4).from, "", view.state.doc.line(6).from);
		expect(lines(view)).toEqual([]);
	});

	it.each([
		["another note", { path: "B.md" }],
		["no Markdown note", null],
	])("is cleared when the pane shows %s", (_name, shown) => {
		const view = makeView();
		add(view);
		keepHighlights(view, shown);
		keepHighlights(view, note);
		expect(lines(view)).toEqual([]);
	});

	it("survives a rename of its note", () => {
		const view = makeView();
		const file = { path: "A.md" };
		listHighlighted(view, file, view.state.doc, [inChild(view)]);
		file.path = "Renamed.md";
		keepHighlights(view, file);
		expect(lines(view)).toEqual([4]);
	});

	it("loses a block the user folds", () => {
		const view = makeView();
		add(view);
		unlistHighlighted(view, view.state.doc, [4]);
		expect(lines(view)).toEqual([]);
	});
});
