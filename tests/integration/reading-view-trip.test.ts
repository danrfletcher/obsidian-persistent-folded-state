/**
 * A trip to Reading view and back through the real plugin: `onload()`, its watcher, store,
 * `file-open` handler and `setMode` wrapper, over the copy of Obsidian 1.15.1's view in
 * tests/reading-view-rig.ts. Nothing here runs in the live app.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { BIG, lineOf, makePluginRig, rangeOf, record, type PluginRig, type PluginRigOptions } from "../interrupted-rig";
import { addReadingView, applyFoldInfo, installObsidianSetMode, RENDER_MS, unfoldAll, type ReadingLeaf } from "../reading-view-rig";
import { MarkdownView } from "../mocks/obsidian";
import { anchorKey, buildAnchors, parseAnchor } from "../../src/anchors";
import { buildLogLine } from "../../src/diagnostic-log";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { hashText } from "../../src/fold-store";
import { liveFoldedLineRanges } from "../../src/live-folds";
import { SETTLED_NON_USER_CHANGE_EVENT } from "../../src/main";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";

const LOG_PATH = ".obsidian/plugins/persistent-folded-state/diagnostic-log.jsonl";
const FIXTURE = readFileSync(join(__dirname, "..", "fixtures", "reading-trip.md"), "utf8");

const NAMES = ["pantry", "oven", "shelves", "kettle", "drawers", "windows", "floor", "compost"];
const NOTE = ["---", "title: chores", "---", "", ...NAMES.flatMap((name) => [`# ${name}`, `wipe the ${name}`, `dry the ${name}`, ""])].join("\n");
const FOLDED = ["shelves", "windows", "floor"];
const SORTED = [...FOLDED].sort();

let setMode: ReturnType<typeof installObsidianSetMode>;
const plugins: PluginRig["plugin"][] = [];

beforeEach(() => {
	vi.useFakeTimers();
	setMode = installObsidianSetMode();
});
afterEach(() => {
	plugins.splice(0).forEach((plugin) => plugin.unload());
	setMode.restore();
	document.body.replaceChildren();
	vi.useRealTimers();
});

async function rigWith(options: PluginRigOptions = {}): Promise<PluginRig> {
	const rig = await makePluginRig({ held: false, ...options });
	plugins.push(rig.plugin);
	return rig;
}

/** A pane on the note, its open pass done, with both modes. */
async function openPane(rig: PluginRig, text = NOTE): Promise<{ view: EditorView; leaf: ReadingLeaf }> {
	const view = rig.makePane(BIG, text);
	const leaf = addReadingView(rig.leafOf(view), view);
	await rig.fileOpen(view);
	return { view, leaf };
}

async function chores(options: PluginRigOptions = {}) {
	const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) }, ...options });
	return { rig, ...(await openPane(rig)) };
}

const folded = (view: EditorView): string[] =>
	liveFoldedLineRanges(view.state)
		.map((range) => view.state.doc.line(range.startLine).text.replace(/^\s*(- |#+ )/, ""))
		.sort();
const without = (name: string): string[] => SORTED.filter((other) => other !== name);
const storedRecord = (rig: PluginRig): string => JSON.stringify(rig.plugin.store.get(BIG));
const userFold = (view: EditorView, name: string): void => view.dispatch({ effects: foldEffect.of(rangeOf(view, name)) });
const userUnfold = (view: EditorView, name: string): void => view.dispatch({ effects: unfoldEffect.of(rangeOf(view, name)) });
const tick = (ms = 1_000): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** Goes to Reading view; `render` waits for the page to be drawn. */
async function toReading(leaf: ReadingLeaf, render = false): Promise<void> {
	await leaf.toReading();
	if (render) await tick(RENDER_MS);
}

/** Every transaction tagged as the plugin's own that `view` is given from now on. */
function ownDispatches(view: EditorView) {
	const spy = vi.spyOn(view, "dispatch");
	return () => spy.mock.calls.filter(([spec]) => (spec as any).annotations?.type === OWN_FOLD_ANNOTATION);
}

describe("GP4: 150 folded items", () => {
	const lines = FIXTURE.split("\n");
	const items = buildAnchors(FIXTURE).filter((block) => lines[block.range.startLine - 1].startsWith("- Item "));
	const files: Record<string, FileFoldRecord> = {
		[BIG]: { contentHash: hashText(FIXTURE), folds: items.map((block) => block.anchor) as unknown as StoredAnchor[], dormant: [] },
	};

	it("the fixture is over 32 KB and holds 150 items", () => {
		expect(FIXTURE.length).toBeGreaterThan(32 * 1024);
		expect(items).toHaveLength(150);
	});

	it.each([
		["before the page renders", false, (folds: unknown[]) => folds],
		["after it renders, listing only some folds", true, (folds: unknown[]) => folds.slice(0, 20)],
	])("all are live when setMode returns, %s", async (_name, render, reports) => {
		const rig = await rigWith({ files });
		const { view, leaf } = await openPane(rig, FIXTURE);
		leaf.pageReports = reports as ReadingLeaf["pageReports"];
		const before = liveFoldedLineRanges(view.state);
		expect(before).toHaveLength(150);
		const stored = storedRecord(rig);
		await toReading(leaf, render);

		const back = leaf.toEditor(); // no await: no timer or microtask has run
		expect(liveFoldedLineRanges(view.state)).toEqual(before);
		expect(storedRecord(rig)).toBe(stored);

		await back;
		await tick();
		expect(liveFoldedLineRanges(view.state)).toEqual(before);
		expect(storedRecord(rig)).toBe(stored);
		expect(rig.saved.data?.files[BIG].folds ?? []).toHaveLength(150);
	});
});

describe("edge cases", () => {
	it("control: without the wrapper the stored folds are wiped", async () => {
		const { rig, leaf } = await chores();
		(MarkdownView.prototype as any).setMode = setMode.setMode;
		await toReading(leaf);

		await leaf.toEditor();
		await tick();

		expect(rig.stored()).toEqual([]);
	});

	it("E19: three returns before the render change no stored fold and write no log line", async () => {
		const { rig, view, leaf } = await chores();
		const stored = storedRecord(rig);
		const lines = await rig.logged();

		for (let trip = 0; trip < 3; trip++) {
			await toReading(leaf);
			await leaf.toEditor();
		}
		await tick();

		expect(folded(view)).toEqual(SORTED);
		expect(storedRecord(rig)).toBe(stored);
		expect(await rig.logged()).toEqual(lines);
	});

	it.each([
		["the same", "before"],
		["the same", "after"],
		["changed while closed", "before"],
		["changed while closed", "after"],
	])("E21: opened in Reading view with the text %s, switched %s the open pass finishes", async (text, when) => {
		const now = text === "the same" ? NOTE : NOTE.replace("# pantry", "# cellar\nsweep it\n\n# pantry");
		const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) } });
		const view = rig.makePane(BIG, now);
		const leaf = addReadingView(rig.leafOf(view), view);
		leaf.currentMode = leaf.previewMode;
		leaf.mode = "preview";
		leaf.previewMode.set(now, false);
		const workspace = rig.app.workspace as any;
		workspace.addLeaf(leaf);
		workspace.setActiveView(leaf);

		workspace.trigger("file-open", leaf.file);
		if (when === "after") await tick();
		expect(folded(view)).toEqual(when === "after" ? SORTED : []);
		await leaf.toEditor();
		await tick();

		expect(folded(view)).toEqual(SORTED);
		expect(rig.stored()).toEqual(SORTED);
	});

	it("E22: the other pane on the note gets no transaction, and nothing of it or the record changes", async () => {
		const { rig, leaf } = await chores();
		const other = await openPane(rig);
		const stored = storedRecord(rig);
		const dispatch = vi.spyOn(other.view, "dispatch");

		await toReading(leaf, true);
		await leaf.toEditor();
		await tick();

		expect(dispatch).not.toHaveBeenCalled();
		expect(folded(other.view)).toEqual(SORTED);
		expect(storedRecord(rig)).toBe(stored);
	});

	it("E22: a block unfolded in pane B while pane A is in Reading view stays out of the record", async () => {
		const { rig, leaf } = await chores();
		const other = await openPane(rig);
		await toReading(leaf);

		userUnfold(other.view, "windows");
		await tick();
		await leaf.toEditor();
		await tick();

		expect(rig.stored()).toEqual(without("windows"));
		expect(folded(other.view)).toEqual(without("windows"));
	});

	it.each([
		["collapsed", true, false],
		["collapsed", true, true],
		["expanded", false, false],
		["expanded", false, true],
	])("E23: Properties %s (%s) stays so, page rendered: %s", async (_name, collapsed, render) => {
		const { view, leaf } = await chores();
		leaf.metadataEditor!.collapsed = collapsed;
		leaf.pageReports = (folds) => folds.filter((fold) => fold.from !== 0);
		await toReading(leaf, render);
		const atSave: string[][] = [];
		const onMarkdownFold = vi.fn(() => void atSave.push(folded(view)));
		leaf.onMarkdownFold = onMarkdownFold;
		const setCollapse = vi.spyOn(leaf.metadataEditor!, "setCollapse");

		await leaf.toEditor();

		expect(leaf.metadataEditor!.collapsed).toBe(collapsed);
		// Obsidian's own call, then the put-back when that one changed the block.
		expect(setCollapse.mock.calls).toEqual(collapsed ? [[false, false], [true, false]] : [[false, false]]);
		expect(atSave).toEqual(collapsed ? [SORTED] : []);
	});

	it("F2: the trip back calls no fold method on the page and changes none of its elements", async () => {
		const { leaf } = await chores();
		await toReading(leaf, true);
		const page = leaf.readingSurface();
		const drawn = page.innerHTML;
		const calls = [
			vi.spyOn(leaf.previewMode, "applyFoldInfo"),
			vi.spyOn(leaf.previewMode.renderer, "foldAll"),
			vi.spyOn(leaf.previewMode.renderer, "unfoldAll"),
			vi.spyOn(leaf.previewMode.renderer, "applyFoldInfo"),
		];
		const observer = new MutationObserver(() => {});
		observer.observe(page, { subtree: true, childList: true, attributes: true, characterData: true });

		await leaf.toEditor();
		await tick();

		for (const call of calls) expect(call).not.toHaveBeenCalled();
		expect(observer.takeRecords()).toEqual([]);
		expect(page.innerHTML).toBe(drawn);
	});
});

describe("interactions", () => {
	/** An open that runs the matcher, so the native-restore guard is running after it. */
	async function guarded() {
		const stale = { ...record(NOTE, FOLDED), contentHash: hashText("an older text") };
		const all = await chores({ files: { [BIG]: stale }, guardDelaysMs: [5_000] });
		/** Obsidian restoring by line: an unfold-all, then a fold at a place nothing is stored for. */
		const lateRestore = (): void => {
			const doc = all.view.state.doc;
			const line = lineOf(all.view, "# oven") - 1;
			applyFoldInfo(all.view, { folds: [{ from: line, to: line + 3 }], lines: doc.lines });
		};
		return { ...all, lateRestore };
	}

	it("a trip does not end the running native-restore guard", async () => {
		const { rig, view, leaf, lateRestore } = await guarded();
		await toReading(leaf);
		await leaf.toEditor();
		await tick(10);

		lateRestore();
		await tick(10_000);

		expect(folded(view)).toEqual(SORTED);
		expect(rig.stored()).toEqual(SORTED);
	});

	it("the user's first fold after the trip does end it", async () => {
		const { view, leaf, lateRestore } = await guarded();
		await toReading(leaf);
		await leaf.toEditor();
		await tick(10);

		userFold(view, "kettle");
		await tick(10);
		lateRestore();
		await tick(10_000);

		expect(folded(view)).toEqual(["oven"]);
	});

	it.each(["open", "settled"])("a trip while a %s pass is matching: every matched fold shows when it ends", async (pass) => {
		const changed = NOTE.replace("# shelves", "# shelves!").replace("# windows", "# windows!");
		const open = pass === "open";
		const stale = { ...record(NOTE, FOLDED), contentHash: hashText("an older text") };
		const rig = await rigWith({ files: { [BIG]: open ? stale : record(NOTE, FOLDED) } });
		rig.gate.held = open;
		const { view, leaf } = await openPane(rig, open ? changed : NOTE);
		if (open) {
			// One fold already on screen for the trip to lose.
			view.dispatch({ effects: foldEffect.of(rangeOf(view, "floor")), annotations: OWN_FOLD_ANNOTATION.of(true) });
		} else {
			rig.gate.held = true;
			await rig.outsideWrite(view, changed);
		}
		expect(rig.gate.waiting.length).toBeGreaterThan(0);

		await toReading(leaf);
		await leaf.toEditor();
		await rig.gate.release();
		expect(view.state.doc.toString()).toBe(changed);

		const expected = ["floor", "shelves!", "windows!"];
		expect(folded(view)).toEqual(expected);
		expect(rig.stored()).toEqual(expected);
		expect(rig.dormant()).toEqual([]);
		expect(await rig.logged()).not.toContain("recorded unfolded");
	});

	it.each([
		["the same number of lines", NOTE.replace("wipe the pantry", "sweep the pantry")],
		["more lines", NOTE.replace("# pantry", "# cellar\nsweep it\n\n# pantry")],
	])("text changed during the trip with %s: folds are right on return, one settled pass", async (_name, changed) => {
		const { rig, view, leaf } = await chores();
		const settled = vi.fn();
		rig.plugin.events.on(SETTLED_NON_USER_CHANGE_EVENT, settled);
		await toReading(leaf);
		leaf.data = changed;
		leaf.previewMode.set(changed, false);
		await tick(RENDER_MS);

		const back = leaf.toEditor();
		expect(view.state.doc.toString()).toBe(changed);
		expect(folded(view)).toEqual(SORTED);
		await back;
		await tick();

		expect(settled).toHaveBeenCalledTimes(1);
		expect(folded(view)).toEqual(SORTED);
		expect(rig.stored()).toEqual(SORTED);
	});

	it("an unfold made while setMode is still saving on the way out is the user's", async () => {
		const { rig, view, leaf } = await chores();
		let written = (): void => {};
		leaf.save = () => new Promise<void>((resolve) => (written = resolve));
		const out = leaf.toReading();

		userUnfold(view, "windows");
		await tick(10);
		written();
		await out;
		await leaf.toEditor();
		await tick();

		expect(rig.stored()).toEqual(without("windows"));
		expect(folded(view)).toEqual(without("windows"));
	});

	it("Unfold all right after a trip is recorded, with one recorded/unfolded line", async () => {
		const { rig, view, leaf } = await chores();
		await toReading(leaf);
		await leaf.toEditor();
		const lines = await rig.logged();

		unfoldAll(view);
		await tick();

		expect(rig.stored()).toEqual([]);
		expect((await rig.logged()).slice(lines.length)).toEqual(["recorded unfolded"]);
	});

	it("when the original rejects after unfolding: same error, folds back, the next unfold recorded", async () => {
		const { rig, view, leaf } = await chores();
		await toReading(leaf);
		const error = new Error("boom");
		const apply = leaf.editMode.applyFoldInfo;
		leaf.editMode.applyFoldInfo = (info) => {
			apply(info);
			throw error;
		};

		await expect(leaf.toEditor()).rejects.toBe(error);
		expect(folded(view)).toEqual(SORTED);
		userUnfold(view, "floor");
		await tick();

		expect(rig.stored()).toEqual(without("floor"));
	});

	it.each(["editor", "metadataEditor", "onMarkdownFold"])("a view with no %s switches without an error", async (member) => {
		const { leaf } = await chores();
		await toReading(leaf);
		(leaf as any)[member] = undefined;

		await expect(leaf.toEditor()).resolves.toBe(true);
	});
});

describe("install and unload", () => {
	const proto = MarkdownView.prototype as any;

	it("with setMode missing: loads, adds none, and logs exactly one mode-switch/gave-up line", async () => {
		delete proto.setMode;

		const rig = await rigWith();
		await rig.plugin.diagnosticLog!.drain();

		expect(Object.prototype.hasOwnProperty.call(proto, "setMode")).toBe(false);
		const written = rig.vault.adapter.files.get(LOG_PATH)!;
		const entry = { path: "", pass: "mode-switch", outcome: "gave-up", editorLen: -1, diskLen: -1, foldsBefore: 0, dormantBefore: 0, foldsAfter: 0, dormantAfter: 0 } as const;
		expect(written).toBe(`${buildLogLine(entry, new Date(JSON.parse(written).t))}\n`);
	});

	it("with setMode present, loading writes no mode-switch line", async () => {
		const rig = await rigWith();
		expect((await rig.logged()).filter((line) => line.startsWith("mode-switch"))).toEqual([]);
		expect(proto.setMode).not.toBe(setMode.setMode);
	});

	it("unload restores the original function", async () => {
		const rig = await rigWith();
		rig.plugin.unload();
		expect(proto.setMode).toBe(setMode.setMode);
	});

	it("unload leaves a later wrapper in place, and ours then does nothing", async () => {
		const { rig, view, leaf } = await chores();
		const ours = proto.setMode;
		const theirs = function (this: unknown, ...args: unknown[]) {
			return ours.apply(this, args);
		};
		proto.setMode = theirs;
		await toReading(leaf);

		rig.plugin.unload();
		const own = ownDispatches(view);
		await leaf.toEditor();

		expect(proto.setMode).toBe(theirs);
		expect(own()).toEqual([]);
		expect(folded(view)).toEqual([]);
	});

	it("after disable and enable again, one trip sends one put-back transaction", async () => {
		const first = await rigWith();
		first.plugin.unload();
		const { view, leaf } = await chores();
		await toReading(leaf);
		const own = ownDispatches(view);

		await leaf.toEditor();

		expect(own()).toHaveLength(1);
		expect(foldedRanges(view.state).size).toBe(FOLDED.length);
	});
});
