/**
 * The `recorded` / `unfolded` line for an unfold in the editor. Real `EditorView` and editor
 * watcher, real store, and the real log writer over an in-memory adapter (tests/guard-rig.ts), so
 * every assertion reads the parsed line.
 */
import { codeFolding, foldEffect, unfoldEffect } from "@codemirror/language";
import { EditorState, type StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorWatcher, type EditorWatcherDeps } from "../../src/editor-watcher";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { FoldStore } from "../../src/fold-store";
import { editorInfoField } from "../mocks/obsidian";
import { makeGuardRig, type GuardRig } from "../guard-rig";

const PATH = "Practice.md";
const MARK = "SECRETWORD";
const ITEMS = 10;
const TEXT = Array.from({ length: ITEMS }, (_, i) => `- ${MARK} item ${i}\n\t- ${MARK} child ${i}`).join("\n");

const views: EditorView[] = [];
afterEach(() => {
	for (const view of views.splice(0)) view.destroy();
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

/** An open note with a stored record that holds no folds yet, so no first-open baseline runs. */
async function open(over: Partial<EditorWatcherDeps> = {}, rig: GuardRig = makeGuardRig()) {
	const store = new FoldStore({ loadData: async () => null, saveData: async () => {} });
	await store.load();
	store.set(PATH, { contentHash: "h", folds: [], dormant: [] });
	const view = new EditorView({
		state: EditorState.create({
			doc: TEXT,
			extensions: [
				codeFolding(),
				createEditorWatcher({ store, ...rig.watcherDeps, ...over }),
				editorInfoField.init(() => ({ file: { path: PATH, extension: "md" } })),
			],
		}),
		parent: document.body,
	});
	views.push(view);
	return { rig, store, view };
}

/** The fold range of item `i`: its own line's end to its child's end. */
const range = (view: EditorView, i: number) => ({ from: view.state.doc.line(2 * i + 1).to, to: view.state.doc.line(2 * i + 2).to });
const all = Array.from({ length: ITEMS }, (_, i) => i);
const fold = (view: EditorView, items: number[]): StateEffect<unknown>[] => items.map((i) => foldEffect.of(range(view, i)));
const unfold = (view: EditorView, items: number[]): StateEffect<unknown>[] => items.map((i) => unfoldEffect.of(range(view, i)));
const stored = (store: FoldStore): number => store.get(PATH)?.folds.length ?? 0;

const line = (before: number, after: number) => ({
	t: "2026-10-28T10:00:00.000Z",
	path: PATH,
	pass: "recorded",
	editorLen: TEXT.length,
	diskLen: -1,
	foldsBefore: before,
	dormantBefore: 0,
	foldsAfter: after,
	dormantAfter: 0,
	outcome: "unfolded",
});

describe("an unfold in the editor is logged", () => {
	it("one unfold writes one line with the counts before and after, and no item text", async () => {
		const { rig, store, view } = await open();
		view.dispatch({ effects: fold(view, all) });
		view.dispatch({ effects: unfold(view, [3]) });
		expect(stored(store)).toBe(9);
		expect(await rig.lines()).toEqual([line(10, 9)]);
		expect(await rig.raw()).not.toContain(MARK);

		view.dispatch({ effects: fold(view, [3]) });
		expect(await rig.lines()).toHaveLength(1);
	});

	it("E25: unfolding everything in one transaction writes one line, n to 0", async () => {
		const { rig, view } = await open();
		view.dispatch({ effects: fold(view, all) });
		view.dispatch({ effects: unfold(view, all) });
		expect(await rig.lines()).toEqual([line(10, 0)]);
	});

	it("E25: one unfold and one fold in one transaction write nothing", async () => {
		const { rig, store, view } = await open();
		view.dispatch({ effects: fold(view, [0]) });
		view.dispatch({ effects: [...unfold(view, [0]), ...fold(view, [1])] });
		expect(stored(store)).toBe(1);
		expect(await rig.lines()).toEqual([]);
	});

	it("folding, typing and an own-tagged unfold write nothing", async () => {
		const { rig, store, view } = await open();
		view.dispatch({ effects: fold(view, [0, 1]) });
		view.dispatch({ changes: { from: view.state.doc.length, insert: " typed" }, userEvent: "input.type" });
		view.dispatch({ effects: unfold(view, [0]), annotations: OWN_FOLD_ANNOTATION.of(true) });
		expect(stored(store)).toBe(2);
		expect(await rig.lines()).toEqual([]);
	});

	it("unfolding a block with no stored entry writes nothing", async () => {
		const { rig, store, view } = await open();
		view.dispatch({ effects: fold(view, [0]) });
		view.dispatch({ effects: unfold(view, [5]) });
		expect(stored(store)).toBe(1);
		expect(await rig.lines()).toEqual([]);
	});

	it("a fold that collapses two old entries sharing a key writes nothing", async () => {
		const { rig, store, view } = await open();
		view.dispatch({ effects: fold(view, [0]) });
		const record = store.get(PATH)!;
		store.set(PATH, { ...record, folds: [record.folds[0], record.folds[0]] });
		view.dispatch({ effects: fold(view, [1]) });
		view.dispatch({ effects: fold(view, [2]) });
		expect(stored(store)).toBe(3);
		expect(await rig.lines()).toEqual([]);
	});

	it("E25: a sink that throws does not stop the unfold leaving the store", async () => {
		const errors = vi.spyOn(console, "error");
		const sink = vi.fn(() => {
			throw new Error("sink exploded");
		});
		const { store, view } = await open({ diagnosticLog: sink });
		view.dispatch({ effects: fold(view, [0, 1]) });
		expect(() => view.dispatch({ effects: unfold(view, [0]) })).not.toThrow();
		expect(sink).toHaveBeenCalledTimes(1);
		expect(stored(store)).toBe(1);
		expect(errors).not.toHaveBeenCalled();
	});

	it("E25: an adapter whose write rejects does not stop the unfold leaving the store", async () => {
		const errors = vi.spyOn(console, "error");
		const rig = makeGuardRig();
		const writes = [vi.spyOn(rig.logAdapter, "write"), vi.spyOn(rig.logAdapter, "append")];
		for (const spy of writes) spy.mockRejectedValue(new Error("disk full"));
		const { store, view } = await open({}, rig);
		view.dispatch({ effects: fold(view, [0, 1]) });
		expect(() => view.dispatch({ effects: unfold(view, [0]) })).not.toThrow();
		await rig.log.drain();
		expect(writes.some((spy) => spy.mock.calls.length > 0)).toBe(true);
		expect(stored(store)).toBe(1);
		expect(errors).not.toHaveBeenCalled();
	});
});
