/**
 * PR-8.B1 (E18): the native-restore guard ends at the user's first fold or unfold in a pane, and
 * still undoes the folds Obsidian restores by itself. The real editor watcher and `restoreOnOpen`
 * run on one `FoldStore`, over a note of eight headings with two stored as folded and a stale
 * stored hash. Blocks are named by their heading's word.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Transaction, type StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, foldedRanges, unfoldEffect } from "@codemirror/language";
import { editorInfoField } from "../mocks/obsidian";
import { buildAnchors, parseAnchor } from "../../src/anchors";
import { createEditorWatcher } from "../../src/editor-watcher";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { FoldStore, hashText } from "../../src/fold-store";
import { liveFoldedLineRanges } from "../../src/live-folds";
import { endNativeRestoreGuard, restoreOnOpen, type OpenRestoreDeps } from "../../src/open-restore";
import type { StoredAnchor } from "../../src/types";
import { makeGuardRig } from "../guard-rig";
import { makeGate } from "../interrupted-rig";

const PATH = "Kitchen jobs.md";
const HEADINGS = ["pantry", "oven", "shelves", "kettle", "drawers", "windows", "floor", "compost"];
const NOTE = HEADINGS.map((h) => `## ${h}\nwipe it down\nput it back`).join("\n");
/** Checks run 100, 200, 300 and 400 ms after the pass. */
const DELAYS = [100, 200, 300, 400];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function makeRig() {
	let saved: unknown = null;
	const store = new FoldStore({
		loadData: async () => structuredClone(saved),
		saveData: async (data) => {
			saved = structuredClone(data);
		},
	});
	await store.load();
	const folds = buildAnchors(NOTE)
		.filter((b) => b.anchor.text === "shelves" || b.anchor.text === "windows")
		.map((b) => b.anchor as unknown as StoredAnchor);
	store.set(PATH, { contentHash: hashText("an older text"), folds, dormant: [] });
	const watcher = createEditorWatcher({ store, window });

	const newState = () =>
		EditorState.create({
			doc: NOTE,
			selection: { anchor: 0 },
			extensions: [codeFolding(), watcher, editorInfoField.init(() => ({ file: { path: PATH, extension: "md" } }))],
		});
	const pane = () => new EditorView({ state: newState(), parent: document.body });

	async function open(view: EditorView, deps: Partial<OpenRestoreDeps> = {}): Promise<void> {
		await restoreOnOpen(view, PATH, view.state.doc.toString(), { store, window, guardDelaysMs: DELAYS, ...deps });
	}

	const stored = (): string[] => (store.get(PATH)?.folds ?? []).map((raw) => parseAnchor(raw)!.text).sort();

	/** Makes the next open pass take the note as changed, so that it starts a guard. */
	const makeStale = (): void => {
		const record = store.get(PATH)!;
		store.set(PATH, { ...record, contentHash: hashText("an older text") });
	};

	return { store, newState, pane, open, stored, makeStale };
}

async function opened(deps: Partial<OpenRestoreDeps> = {}) {
	const rig = await makeRig();
	const view = rig.pane();
	await rig.open(view, deps);
	expect(shown(view)).toEqual(["shelves", "windows"]);
	return { ...rig, view };
}

function rangeOf(view: EditorView, name: string): { from: number; to: number } {
	const doc = view.state.doc;
	const line = doc.toString().split("\n").indexOf(`## ${name}`) + 1;
	return { from: doc.line(line).to, to: doc.line(line + 2).to };
}

/** The headings folded on screen, sorted. */
const shown = (view: EditorView): string[] =>
	liveFoldedLineRanges(view.state)
		.map((range) => view.state.doc.line(range.startLine).text.slice(3))
		.sort();

const fold = (view: EditorView, name: string) => view.dispatch({ effects: foldEffect.of(rangeOf(view, name)) });
const unfold = (view: EditorView, name: string) => view.dispatch({ effects: unfoldEffect.of(rangeOf(view, name)) });

function unfoldAll(view: EditorView): void {
	const effects: StateEffect<unknown>[] = [];
	foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => void effects.push(unfoldEffect.of({ from, to })));
	view.dispatch({ effects });
}

/** Folds that are not the stored ones, as Obsidian's own restore dispatches them: untagged. */
const staleFolds = (view: EditorView) =>
	view.dispatch({ effects: ["oven", "drawers"].map((name) => foldEffect.of(rangeOf(view, name))) });

/** Obsidian's restore with no new editor state: unfold all, then fold, in one task. */
function nativeRestore(view: EditorView): void {
	unfoldAll(view);
	staleFolds(view);
}

/** Obsidian's restore into a new editor state, in one task. */
function restoreIntoNewState(view: EditorView, state: EditorState): void {
	view.setState(state);
	staleFolds(view);
}

/** Puts a stale fold on screen without telling the plugin, so a running check would remove it. */
const plantUnseen = (view: EditorView) =>
	view.dispatch({ effects: foldEffect.of(rangeOf(view, "oven")), annotations: OWN_FOLD_ANNOTATION.of(true) });

describe("the user's action stands (E18)", () => {
	it("E18: unfolding one restored block and folding another between two checks leaves both as he left them", async () => {
		const { view, stored } = await opened();
		await advance(150);
		unfold(view, "shelves");
		fold(view, "floor");
		await advance(1000);
		expect(shown(view)).toEqual(["floor", "windows"]);
		expect(stored()).toEqual(["floor", "windows"]);
	});

	it("E18: a fold made before the first check stays, with the two restored ones", async () => {
		const { view, stored } = await opened();
		fold(view, "floor");
		await advance(1000);
		expect(shown(view)).toEqual(["floor", "shelves", "windows"]);
		expect(stored()).toEqual(["floor", "shelves", "windows"]);
	});

	it("E18: folds and unfolds spread over several checks end as the last action on each block", async () => {
		const { view, stored } = await opened();
		await advance(50);
		unfold(view, "shelves");
		fold(view, "floor");
		await advance(100);
		fold(view, "shelves");
		unfold(view, "windows");
		await advance(100);
		unfold(view, "floor");
		fold(view, "pantry");
		await advance(1000);
		expect(shown(view)).toEqual(["pantry", "shelves"]);
		expect(stored()).toEqual(["pantry", "shelves"]);
	});

	it("E18: \"Unfold all\", then one fold in a later task, leaves only that block", async () => {
		const { view, stored } = await opened();
		unfoldAll(view);
		await advance(10);
		fold(view, "oven");
		await advance(1000);
		expect(shown(view)).toEqual(["oven"]);
		expect(stored()).toEqual(["oven"]);
	});
});

describe("Obsidian's late restore is still undone (E18)", () => {
	it.each([
		["before the first check", 0],
		["after the first check found nothing wrong", 150],
	])("E18: a new editor state with stale folds, %s", async (_when, wait) => {
		const { view, stored, newState } = await opened();
		await advance(wait);
		restoreIntoNewState(view, newState());
		await advance(1000);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		expect(stored()).toEqual(["shelves", "windows"]);
	});

	it.each([
		["before the first check", 0],
		["after the first check", 150],
	])("E18: unfold all then stale folds in one task with no new state, %s", async (_when, wait) => {
		const { view, stored } = await opened();
		await advance(wait);
		nativeRestore(view);
		await advance(1000);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		expect(stored()).toEqual(["shelves", "windows"]);
	});
});

describe("Obsidian's restore as a note opens", () => {
	/** A note loaded into an existing editor, with Obsidian's folds in the same task. */
	function load(rig: Awaited<ReturnType<typeof makeRig>>): EditorView {
		const view = new EditorView({ state: EditorState.create({ doc: "" }), parent: document.body });
		restoreIntoNewState(view, rig.newState());
		return view;
	}

	it("E18: stale folds that come with the loaded note are not recorded, so the open pass leaves them open", async () => {
		const rig = await makeRig();
		const view = load(rig);
		expect(rig.stored()).toEqual(["shelves", "windows"]);
		await rig.open(view);
		await advance(1000);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		expect(rig.stored()).toEqual(["shelves", "windows"]);
	});

	it("on unchanged text, the folds that come with the loaded note are recorded", async () => {
		const rig = await makeRig();
		rig.store.set(PATH, { ...rig.store.get(PATH)!, contentHash: hashText(NOTE) });
		load(rig);
		expect(rig.stored()).toEqual(["drawers", "oven", "shelves", "windows"]);
	});

	it("with no record for the note yet, the folds that come with the loaded note are recorded", async () => {
		const rig = await makeRig();
		rig.store.forget(PATH);
		load(rig);
		expect(rig.stored()).toContain("oven");
		expect(rig.stored()).toContain("drawers");
	});
});

describe("edge and failure cases", () => {
	it("an unmatched block folded while the pass is matching is never unfolded or deleted", async () => {
		const rig = await makeRig();
		const view = rig.pane();
		const gate = makeGate();
		const pass = rig.open(view, { matcherOptions: { workUnitsPerYield: 1, yieldForWork: gate.yieldForWork } });
		await advance(0);
		expect(gate.waiting.length).toBeGreaterThan(0);
		fold(view, "compost");
		await gate.release();
		await pass;
		await advance(1000);
		expect(shown(view)).toEqual(["compost", "shelves", "windows"]);
		expect(rig.stored()).toEqual(["compost", "shelves", "windows"]);
	});

	it("after the user acts, a second open pass with an unchanged hash does not wake the first guard", async () => {
		const { view, stored, open } = await opened();
		unfold(view, "shelves");
		fold(view, "floor");
		await advance(10);
		await open(view);
		await advance(1000);
		expect(shown(view)).toEqual(["floor", "windows"]);
		expect(stored()).toEqual(["floor", "windows"]);
	});

	it("a new editor state after the user's fold: stale folds are undone and his fold is still stored", async () => {
		const { view, stored, newState } = await opened();
		fold(view, "floor");
		await advance(10);
		restoreIntoNewState(view, newState());
		await advance(1000);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		expect(stored()).toEqual(["floor", "shelves", "windows"]);
	});

	it("two stale restores one after the other are both undone", async () => {
		const { view, stored } = await opened();
		await advance(50);
		nativeRestore(view);
		await advance(100);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		nativeRestore(view);
		await advance(1000);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		expect(stored()).toEqual(["shelves", "windows"]);
	});

	it("a user fold in pane A does not end pane B's guard", async () => {
		const rig = await makeRig();
		const a = rig.pane();
		await rig.open(a);
		const b = rig.pane();
		rig.makeStale();
		await rig.open(b);
		fold(a, "floor");
		await advance(10);
		nativeRestore(b);
		await advance(1000);
		expect(shown(a)).toEqual(["floor", "shelves", "windows"]);
		expect(shown(b)).toEqual(["shelves", "windows"]);
		expect(rig.stored()).toEqual(["floor", "shelves", "windows"]);
	});

	it("a check from pane B that resolves to pane A, where the user has since acted, leaves A alone", async () => {
		const rig = await makeRig();
		const a = rig.pane();
		await rig.open(a, { guardDelaysMs: [] });
		const b = rig.pane();
		rig.makeStale();
		await rig.open(b, { resolveView: () => a });
		unfold(a, "shelves");
		fold(a, "floor");
		await advance(1000);
		expect(shown(a)).toEqual(["floor", "windows"]);
		expect(rig.stored()).toEqual(["floor", "windows"]);
	});

	it("after typing two lines above, an unfold and a fold stay on the right lines", async () => {
		const { view, stored } = await opened();
		view.dispatch({ changes: { from: 0, insert: "first\nsecond\n" }, annotations: Transaction.userEvent.of("input.type") });
		unfold(view, "shelves");
		fold(view, "floor");
		await advance(1000);
		expect(shown(view)).toEqual(["floor", "windows"]);
		expect(stored()).toEqual(["floor", "windows"]);
	});

	it("typing alone does not end the guard", async () => {
		const { view, stored } = await opened();
		view.dispatch({ changes: { from: 0, insert: "x" }, annotations: Transaction.userEvent.of("input.type") });
		view.dispatch({ changes: { from: 0, to: 1 }, annotations: Transaction.userEvent.of("delete.backward") });
		await advance(10);
		nativeRestore(view);
		await advance(1000);
		expect(shown(view)).toEqual(["shelves", "windows"]);
		expect(stored()).toEqual(["shelves", "windows"]);
	});
});

describe("direct calls to endNativeRestoreGuard", () => {
	it("after the open pass, no later check (onLayoutReady's included) dispatches or writes", async () => {
		let layoutReady = (): void => {};
		const { view, store, stored } = await opened({ onLayoutReady: (cb) => (layoutReady = cb) });
		plantUnseen(view);
		endNativeRestoreGuard(view);
		const dispatch = vi.spyOn(view, "dispatch");
		const set = vi.spyOn(store, "set");
		layoutReady();
		await advance(1000);
		expect(dispatch).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();
		expect(shown(view)).toEqual(["oven", "shelves", "windows"]);
		expect(stored()).toEqual(["shelves", "windows"]);
	});

	it("while the pass is matching: the pass finishes and writes its record, then the guard does nothing", async () => {
		const rig = await makeRig();
		const view = rig.pane();
		const gate = makeGate();
		const pass = rig.open(view, { matcherOptions: { workUnitsPerYield: 1, yieldForWork: gate.yieldForWork } });
		await advance(0);
		expect(gate.waiting.length).toBeGreaterThan(0);
		endNativeRestoreGuard(view);
		gate.held = false;
		await gate.step();
		await pass;
		expect(rig.store.get(PATH)!.contentHash).toBe(hashText(NOTE));
		plantUnseen(view);
		const dispatch = vi.spyOn(view, "dispatch");
		const set = vi.spyOn(rig.store, "set");
		await advance(1000);
		expect(dispatch).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();
		expect(shown(view)).toEqual(["oven", "shelves", "windows"]);
		expect(rig.stored()).toEqual(["shelves", "windows"]);
	});

	it("on a pane with no guard, twice in a row: nothing happens", async () => {
		const rig = await makeRig();
		const view = rig.pane();
		const dispatch = vi.spyOn(view, "dispatch");
		const set = vi.spyOn(rig.store, "set");
		endNativeRestoreGuard(view);
		endNativeRestoreGuard(view);
		await advance(1000);
		expect(dispatch).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();
		expect(rig.stored()).toEqual(["shelves", "windows"]);
	});
});

describe("diagnostic log", () => {
	async function guardLines(act: (view: EditorView) => void): Promise<unknown[]> {
		const log = makeGuardRig();
		const { view } = await opened({ diagnosticLog: log.watcherDeps.diagnosticLog });
		act(view);
		await advance(1000);
		return (await log.lines()).filter((line) => line.pass === "native-guard").map((line) => line.outcome);
	}

	it("an undone stale restore gives the cleaned and applied lines", async () => {
		expect((await guardLines(nativeRestore)).sort()).toEqual(["applied", "cleaned"]);
	});

	it("an open where the user acted first gives neither", async () => {
		const lines = await guardLines((view) => {
			unfold(view, "shelves");
			fold(view, "floor");
		});
		expect(lines).toEqual([]);
	});
});
