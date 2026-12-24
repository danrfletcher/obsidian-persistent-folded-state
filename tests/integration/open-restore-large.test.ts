/**
 * GP7: a closed note with 1,469 folds, changed from outside, opened through `restoreOnOpen`.
 * Every fold lands on the right line, the store is written once after the pass's last yield, and
 * the first-open baseline and its grace recheck keep more than 500 folds.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, foldedRanges } from "@codemirror/language";
import { editorInfoField } from "../mocks/obsidian";
import { buildAnchors, type AnchoredBlock } from "../../src/anchors";
import { createEditorWatcher } from "../../src/editor-watcher";
import { FoldStore, hashText } from "../../src/fold-store";
import { restoreOnOpen } from "../../src/open-restore";
import type { StoredAnchor } from "../../src/types";
import { appended, largeNote, render, spread, taskAnchors, without } from "../fixtures/large-note";

const PATH = "Large.md";

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

async function emptyStore(): Promise<FoldStore> {
	const store = new FoldStore({ loadData: async () => null, saveData: async () => {} });
	await store.load();
	return store;
}

function foldedStartLines(view: EditorView): number[] {
	const lines: number[] = [];
	foldedRanges(view.state).between(0, view.state.doc.length, (from) => {
		lines.push(view.state.doc.lineAt(from).number);
	});
	return lines.sort((a, b) => a - b);
}

function taskBlocks(text: string): AnchoredBlock[] {
	return buildAnchors(text).filter((block) => block.anchor.kind === "task");
}

/** Stores `before`'s every task as folded, then opens the note as `after`. */
async function open(before: string, after: string) {
	const store = await emptyStore();
	const folds = taskAnchors(before) as unknown as StoredAnchor[];
	store.set(PATH, { contentHash: hashText(before), folds, dormant: [] });
	const record = store.get(PATH);
	const view = new EditorView({ state: EditorState.create({ doc: after, extensions: [codeFolding()] }), parent: document.body });
	const set = vi.spyOn(store, "set");

	let yields = 0;
	let writesAtLastYield = -1;
	let recordAtLastYield: unknown;
	await restoreOnOpen(view, PATH, after, {
		store,
		matcherOptions: {
			workUnitsPerYield: 20_000,
			yieldForWork: () => {
				yields++;
				writesAtLastYield = set.mock.calls.length;
				recordAtLastYield = store.get(PATH);
			},
		},
	});
	expect(yields).toBeGreaterThan(0);
	expect(writesAtLastYield).toBe(0);
	expect(recordAtLastYield).toBe(record);
	return { store, view, set };
}

describe("opening a large note changed from outside (GP7)", () => {
	const note = largeNote(1, 1469, 10);

	it("restores all 1,469 folds on the right lines and writes the store once", async () => {
		const after = appended(note);
		const { store, view, set } = await open(render(note), after);

		expect(foldedStartLines(view)).toEqual(taskBlocks(after).map((block) => block.range.startLine));
		expect(foldedStartLines(view)).toHaveLength(1469);
		expect(set).toHaveBeenCalledTimes(1);
		const record = store.get(PATH);
		expect(record?.folds).toHaveLength(1469);
		expect(record?.dormant).toHaveLength(0);
		expect(record?.contentHash).toBe(hashText(after));
	}, 60_000);

	it("keeps every character typed in the intro while the pass runs, and folds each task on its own line", async () => {
		const after = appended(note);
		const store = await emptyStore();
		store.set(PATH, { contentHash: hashText(render(note)), folds: taskAnchors(render(note)) as unknown as StoredAnchor[], dormant: [] });
		const view = new EditorView({ state: EditorState.create({ doc: after, extensions: [codeFolding()] }), parent: document.body });
		const sentence = " and a sentence typed at once";
		let typed = 0;
		const typeOne = (): void => {
			const at = view.state.doc.line(1).to;
			view.dispatch({ changes: { from: at, insert: sentence[typed++] }, userEvent: "input.type" });
		};

		await restoreOnOpen(view, PATH, after, {
			store,
			matcherOptions: {
				workUnitsPerYield: 1_000,
				yieldForWork: () => {
					if (typed < sentence.length) typeOne();
				},
			},
		});

		expect(typed).toBe(sentence.length); // all of it went in before the folds did
		expect(view.state.doc.toString()).toBe(after.replace("intro paragraph", `intro paragraph${sentence}`));
		expect(foldedStartLines(view)).toEqual(taskBlocks(after).map((block) => block.range.startLine));
	}, 60_000);

	it("a 1,500-fold pass sets aside exactly the deleted blocks and writes once, after its last yield", async () => {
		const big = largeNote(3, 1500, 10);
		const after = render(without(big, spread(1500, 40)));
		const { store, view, set } = await open(render(big), after);

		expect(foldedStartLines(view)).toHaveLength(1460);
		expect(set).toHaveBeenCalledTimes(1);
		expect(store.get(PATH)?.folds).toHaveLength(1460);
		expect(store.get(PATH)?.dormant).toHaveLength(40);
	}, 60_000);
});

describe("first open of a note with more than 500 folded blocks", () => {
	it("the grace recheck merges late folds past 500: 510 then 90 more ends with 600", async () => {
		const text = render(largeNote(2, 600, 4));
		const doc = EditorState.create({ doc: text }).doc;
		const effects = taskBlocks(text).map((block) =>
			foldEffect.of({ from: doc.line(block.range.startLine).to, to: doc.line(block.range.endLine).to }),
		);
		const store = await emptyStore();
		const watcher = createEditorWatcher({ store, window, firstOpenGraceMs: 50 });
		const extensions = [codeFolding(), watcher, editorInfoField.init(() => ({ file: { path: PATH, extension: "md" } }))];
		const stateWith = (count: number): EditorState =>
			EditorState.create({ doc: text, extensions }).update({ effects: effects.slice(0, count) }).state;

		const view = new EditorView({ state: stateWith(510), parent: document.body });
		expect(store.get(PATH)?.folds).toHaveLength(510);
		// A state reset, not a dispatch: only the grace recheck can see these.
		view.setState(stateWith(600));

		await vi.waitFor(() => expect(store.get(PATH)?.folds).toHaveLength(600), { timeout: 10_000 });
		view.destroy();
	}, 30_000);
});
