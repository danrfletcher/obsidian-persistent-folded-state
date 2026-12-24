/**
 * CM6 adds the folds of one transaction in the order given and throws when a later one starts
 * before an earlier one. So every place that dispatches the plugin's folds gives them sorted by
 * start, then end, however the stored entries are ordered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect } from "@codemirror/language";
import { anchorKey, buildAnchors } from "../../src/anchors";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { applyReadyDeferredFolds, dispatchFolds, restoreSettledChange } from "../../src/fold-restorer";
import { FoldStore, hashText } from "../../src/fold-store";
import { restoreOnOpen, scheduleNativeRestoreGuard } from "../../src/open-restore";
import type { StoredAnchor } from "../../src/types";

const PATH = "Nested.md";
const TEXT = [
	"intro",
	"## alpha",
	"- [ ] one",
	"\t- detail",
	"- [ ] two",
	"\t- detail",
	"## beta",
	"- [ ] three",
	"\t- detail",
	"- [ ] four",
	"\t- detail",
	"",
].join("\n");
/** Folded blocks by their text, deliberately out of document order, headings and their children mixed. */
const SHUFFLED = ["four", "alpha", "three", "beta", "two", "one"];
const IN_ORDER = [2, 3, 5, 7, 8, 10];

const blocks = buildAnchors(TEXT);
const blockOf = (text: string) => blocks.find((b) => b.anchor.text === text)!;
const folds = SHUFFLED.map((text) => blockOf(text).anchor as unknown as StoredAnchor);

let transactions: number[][] = [];
const capture: Extension = EditorView.updateListener.of((update) => {
	for (const tr of update.transactions) {
		if (!tr.annotation(OWN_FOLD_ANNOTATION)) continue;
		const lines = tr.effects.filter((e) => e.is(foldEffect)).map((e) => tr.state.doc.lineAt((e.value as { from: number }).from).number);
		if (lines.length > 0) transactions.push(lines);
	}
});

const makeView = (extra: Extension[] = [], cursor = 0): EditorView =>
	new EditorView({ state: EditorState.create({ doc: TEXT, selection: { anchor: cursor }, extensions: [codeFolding(), capture, ...extra] }), parent: document.body });

async function makeStore(contentHash: string): Promise<FoldStore> {
	const store = new FoldStore({ loadData: async () => null, saveData: async () => {} });
	store.set(PATH, { contentHash, folds: [...folds], dormant: [] });
	return store;
}

beforeEach(() => {
	transactions = [];
	vi.useFakeTimers();
});
afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

describe("fold effects go out in document order", () => {
	it("sorts by start, then end", () => {
		const view = makeView();
		const dispatch = vi.spyOn(view, "dispatch");
		const ranges = [{ startLine: 7, endLine: 11 }, { startLine: 2, endLine: 6 }, { startLine: 2, endLine: 4 }];
		dispatchFolds(view, ranges);
		const effects = (dispatch.mock.calls[0][0] as unknown as { effects: { value: { from: number; to: number } }[] }).effects;
		const at = (startLine: number, endLine: number) => ({ from: view.state.doc.line(startLine).to, to: view.state.doc.line(endLine).to });
		expect(effects.map((e) => e.value)).toEqual([at(2, 4), at(2, 6), at(7, 11)]);
	});

	it("the settled pass", async () => {
		const view = makeView();
		const store = await makeStore("old");
		await restoreSettledChange(view, PATH, TEXT, { store, getActivePath: () => PATH, matcherOptions: { yieldForWork: () => {} } });
		expect(transactions).toEqual([IN_ORDER]);
	});

	it.each([
		["the matched path", "old"],
		["the unchanged-hash path", hashText(TEXT)],
	])("the open pass, %s", async (_name, hash) => {
		const view = makeView();
		const store = await makeStore(hash);
		await restoreOnOpen(view, PATH, TEXT, { store, window, guardDelaysMs: [], matcherOptions: { yieldForWork: () => {} } });
		expect(transactions).toEqual([IN_ORDER]);
	});

	it("the native-restore guard", async () => {
		const view = makeView();
		const store = await makeStore(hashText(TEXT));
		const targets = SHUFFLED.map((text) => blockOf(text).range);
		scheduleNativeRestoreGuard(view, TEXT, blocks, targets, targets, [], store, PATH, window, undefined, undefined, [100]);
		// Native restore replaces the folds with a stale one: the guard folds every target again.
		view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(2).to }) });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(transactions).toEqual([IN_ORDER]);
	});

	it("waiting folds shown once the cursor leaves", () => {
		const view = makeView([], TEXT.indexOf("intro"));
		const pending = SHUFFLED.map((text) => {
			const { range } = blockOf(text);
			const doc = view.state.doc;
			return { from: doc.line(range.startLine).from, lineTo: doc.line(range.startLine).to, to: doc.line(range.endLine).to, contents: "" };
		});
		transactions = [];
		const keys = new Set(SHUFFLED.map((text) => anchorKey(blockOf(text).anchor)));
		applyReadyDeferredFolds(view, pending, () => ({ blocks, liveAnchorKeys: keys }));
		expect(transactions).toEqual([IN_ORDER]);
	});
});
