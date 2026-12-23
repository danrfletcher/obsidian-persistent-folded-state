/**
 * Stored fold keys follow typing (src/note-track.ts): a real `EditorView` with the real editor
 * watcher over an in-memory `FoldStore`. "Reopen" destroys the view, builds a new one and runs
 * `restoreOnOpen`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, foldedRanges, unfoldEffect } from "@codemirror/language";
import type { PluginManifest } from "obsidian";
import { App, TFile, editorInfoField, type Vault as MockVault } from "../mocks/obsidian";
import { anchorKey, buildAnchors, parseAnchor, type Anchor } from "../../src/anchors";
import type { DiagnosticEntry } from "../../src/diagnostic-log";
import { createEditorWatcher } from "../../src/editor-watcher";
import { FoldStore, hashText } from "../../src/fold-store";
import { liveFoldedLineRanges } from "../../src/live-folds";
import PersistentFoldedStatePlugin from "../../src/main";
import { NoteTrack } from "../../src/note-track";
import { restoreOnOpen } from "../../src/open-restore";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";

/** The real `buildAnchors`, wrapped so calls can be counted and made to fail. */
vi.mock("../../src/anchors", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/anchors")>();
	return { ...actual, buildAnchors: vi.fn(actual.buildAnchors) };
});

const PATH = "Practice.md";
const FIXTURE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "practice-levels-150.md"), "utf8");

async function makeStore() {
	let saved: unknown = null;
	const store = new FoldStore({
		loadData: async () => structuredClone(saved),
		saveData: async (data) => {
			saved = structuredClone(data);
		},
	});
	await store.load();
	return { store, saved: () => saved as { version: number; files: Record<string, FileFoldRecord> } };
}

/** One "device": a store, its typed-edit records and its log. */
async function makeRig() {
	const disk = await makeStore();
	const noteTrack = new NoteTrack(disk.store);
	const log: DiagnosticEntry[] = [];
	const watcher = createEditorWatcher({ store: disk.store, noteTrack, window, diagnosticLog: (e) => log.push(e) });
	return { ...disk, noteTrack, log, watcher };
}
type Rig = Awaited<ReturnType<typeof makeRig>>;

function makeView(watcher: Extension, text: string, info = { file: { path: PATH, extension: "md" } }): EditorView {
	const state = EditorState.create({ doc: text, extensions: [codeFolding(), watcher, editorInfoField.init(() => info)] });
	return new EditorView({ state, parent: document.body });
}

async function open(rig: Rig, text: string): Promise<EditorView> {
	const view = makeView(rig.watcher, text);
	await vi.advanceTimersByTimeAsync(1_000);
	return view;
}

/** Closes the tab and opens the note again. */
async function reopen(rig: Rig, view: EditorView, path = PATH): Promise<EditorView> {
	const text = view.state.doc.toString();
	view.destroy();
	const next = makeView(rig.watcher, text, { file: { path, extension: "md" } });
	const done = restoreOnOpen(next, path, text, { store: rig.store, noteTrack: rig.noteTrack, window, guardDelaysMs: [] });
	await vi.advanceTimersByTimeAsync(5_000);
	await done;
	return next;
}

/** The number of the `nth` line that reads exactly `text`. */
function lineOf(view: EditorView, text: string, nth = 0): number {
	const hits = view.state.doc.toString().split("\n").flatMap((line, i) => (line === text ? [i + 1] : []));
	if (hits[nth] === undefined) throw new Error(`no line reads ${JSON.stringify(text)}`);
	return hits[nth];
}

function rangeOf(view: EditorView, line: number): { from: number; to: number } {
	const block = buildAnchors(view.state.doc.toString()).find((b) => b.range.startLine === line);
	if (!block) throw new Error(`no block starts on line ${line}`);
	return { from: view.state.doc.line(line).to, to: view.state.doc.line(block.range.endLine).to };
}

const fold = (view: EditorView, line: number) => view.dispatch({ effects: foldEffect.of(rangeOf(view, line)) });
function unfold(view: EditorView, line: number): void {
	const from = view.state.doc.line(line).to;
	let range: { from: number; to: number } | null = null;
	foldedRanges(view.state).between(from, from, (a, b) => {
		if (a === from) range = { from: a, to: b };
	});
	if (!range) throw new Error(`line ${line} is not folded`);
	view.dispatch({ effects: unfoldEffect.of(range) });
}
const foldedLines = (view: EditorView): number[] => liveFoldedLineRanges(view.state).map((r) => r.startLine);

function type(view: EditorView, from: number, to: number, insert: string, userEvent = "input.type"): void {
	view.dispatch({ changes: { from, to, insert }, annotations: Transaction.userEvent.of(userEvent) });
}
const append = (view: EditorView, line: number, insert: string) => type(view, view.state.doc.line(line).to, view.state.doc.line(line).to, insert);
const rename = (view: EditorView, from: string, to: string) => {
	const line = view.state.doc.line(lineOf(view, from));
	// Typed into the line, not replacing it: the common prefix and suffix stay.
	let head = 0;
	while (head < from.length && from[head] === to[head]) head++;
	let tail = 0;
	while (tail < Math.min(from.length, to.length) - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
	type(view, line.from + head, line.to - tail, to.slice(head, to.length - tail));
};

const entries = (list: readonly StoredAnchor[] = []): Anchor[] => list.map((raw) => parseAnchor(raw) as Anchor);
/** "text" or "parent/text" for every active entry, sorted. */
const named = (rig: Rig, path = PATH): string[] =>
	entries(rig.store.get(path)?.folds).map((a) => [...a.parentChain.map((p) => p.text), a.text].join("/")).sort();

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.replaceChildren();
});

describe("GP6: 150 folded items, the heading above item 7 renamed, item 7 unfolded", () => {
	it("leaves item 7 open and the other 149 folded and stored, with one log line", async () => {
		const rig = await makeRig();
		let view = await open(rig, FIXTURE);
		const items = buildAnchors(FIXTURE)
			.filter((b) => b.anchor.kind === "list" && b.anchor.indent === 0)
			.map((b) => b.range.startLine);
		expect(items).toHaveLength(150);
		for (const line of items) fold(view, line);

		rename(view, "## Level 1", "## Level one");
		expect(foldedLines(view)).toEqual(items);
		unfold(view, items[6]);
		const rest = items.filter((line) => line !== items[6]);
		expect(rig.store.get(PATH)!.folds).toHaveLength(149);
		expect(rig.log.filter((e) => e.pass === "recorded")).toEqual([
			expect.objectContaining({ path: PATH, outcome: "unfolded", foldsBefore: 150, foldsAfter: 149 }),
		]);

		view = await reopen(rig, view);
		expect(foldedLines(view)).toEqual(rest);
		expect(rig.store.get(PATH)!.folds).toHaveLength(149);
		expect(rig.store.get(PATH)!.dormant).toEqual([]);
	});
});

describe("E3 to E7: edits a person makes", () => {
	it.each([
		["E3: the parent renamed", (v: EditorView) => rename(v, "## Head", "## Header"), "- item"],
		["E3: the block itself renamed", (v: EditorView) => rename(v, "- item", "- items"), "- items"],
		["E3: a same-text sibling typed above", (v: EditorView) => type(v, 8, 8, "- item\n  - child\n"), "- item"],
	])("%s: the unfolded child stays open", async (_name, edit, item) => {
		const rig = await makeRig();
		let view = await open(rig, "## Head\n- item\n  - child");
		fold(view, 2);
		edit(view);
		const line = lineOf(view, item, view.state.doc.toString().split("\n").filter((l) => l === item).length - 1);
		unfold(view, line);
		expect(rig.store.get(PATH)!.folds).toEqual([]);
		view = await reopen(rig, view);
		expect(foldedLines(view)).toEqual([]);
	});

	it("E4: two parents renamed, one of two same-text children unfolded", async () => {
		const rig = await makeRig();
		let view = await open(rig, "## One\n- same\n  - a\n## Two\n- same\n  - a");
		fold(view, 2);
		fold(view, 5);
		rename(view, "## One", "## Uno");
		rename(view, "## Two", "## Dos");
		unfold(view, 2);
		expect(named(rig)).toEqual(["dos/same"]);
		view = await reopen(rig, view);
		expect(foldedLines(view)).toEqual([5]);
		expect(named(rig)).toEqual(["dos/same"]);
	});

	it("E5: renamed with no fold afterwards: the key is new before the open pass runs", async () => {
		const rig = await makeRig();
		let view = await open(rig, "intro\n- alpha\n  - child\n- omega");
		fold(view, 2);
		rename(view, "- alpha", "- beta");
		expect(named(rig)).toEqual(["alpha"]); // typing alone writes nothing
		view.destroy();
		expect(named(rig)).toEqual(["beta"]);
		view = await reopen(rig, view);
		expect(foldedLines(view)).toEqual([2]);
	});

	it("E6: split with Enter in the middle: the half with the contents keeps the fold", async () => {
		const rig = await makeRig();
		let view = await open(rig, "- alpha bravo\n  - child");
		fold(view, 1);
		type(view, 7, 8, "\n- ");
		view = await reopen(rig, view);
		expect(named(rig)).toEqual(["bravo"]);
		expect(foldedLines(view)).toEqual([2]);
	});

	it("E6: joined to the line above: the joined line keeps the fold", async () => {
		const rig = await makeRig();
		let view = await open(rig, "intro\n- above\n- below\n  - child");
		fold(view, 3);
		type(view, 13, 14, "", "delete.forward");
		view = await reopen(rig, view);
		expect(named(rig)).toEqual(["above- below"]);
		expect(foldedLines(view)).toEqual([2]);
	});

	const TWINS = "```\ncode\n```\n```\ncode\n```";

	it.each([
		["the first folded: its entry goes and the second stays open", [2], []],
		["only the second folded: it stays folded", [5], [2]],
		["both folded: exactly one entry is left", [2, 5], [2]],
	])("E7: %s", async (_name, folded, after) => {
		const rig = await makeRig();
		let view = await open(rig, `intro\n${TWINS}`);
		for (const line of folded) fold(view, line);
		type(view, 6, 19, "", "delete.selection");
		expect(foldedLines(view)).toEqual(after);
		view = await reopen(rig, view);
		expect(foldedLines(view)).toEqual(after);
		expect(rig.store.get(PATH)!.folds).toHaveLength(after.length);
		expect(rig.store.get(PATH)!.dormant).toEqual([]);
	});
});

describe("text typed where a folded block was deleted", () => {
	const LIST = "intro\n## H\n- apple\n  - pip\n- zebra\n  - stripe\n- last";
	/** "- apple" and its child, with the newline after them. */
	const cut = (v: EditorView) => type(v, 11, 27, "", "delete.selection");

	it.each<[string, (v: EditorView) => void]>([
		[
			"another block typed in its place",
			(v) => {
				cut(v);
				type(v, 11, 11, "- quokka tour\n  - map\n");
			},
		],
		[
			"text typed in front of the block that moved up",
			(v) => {
				cut(v);
				type(v, 11, 11, "x");
			},
		],
		[
			"text typed at the end of the heading above",
			(v) => {
				type(v, 10, 26, "", "delete.selection");
				type(v, 10, 10, " more");
			},
		],
		["two other blocks pasted over it", (v) => type(v, 11, 27, "- one\n  - a\n- two\n  - b\n", "input.paste")],
	])("%s: nothing is folded on reopen", async (_name, edit) => {
		const rig = await makeRig();
		let view = await open(rig, LIST);
		fold(view, 3);
		edit(view);
		expect(foldedLines(view)).toEqual([]);
		view = await reopen(rig, view);
		expect(foldedLines(view)).toEqual([]);
		expect(rig.store.get(PATH)!.folds).toEqual([]);
		expect(entries(rig.store.get(PATH)!.dormant).map((a) => a.text)).toEqual(["apple"]);
	});
});

const NOTE = "## Monday\n- stretch\n  - ten\n## Tuesday\n- run\n  - five";

describe("edge and failure cases", () => {
	it.each([false, true])("an undone deletion keeps its entry (another fold in between: %s)", async (between) => {
		const rig = await makeRig();
		let view = await open(rig, NOTE);
		fold(view, 2);
		const cut = { from: 10, to: 28, text: "- stretch\n  - ten\n" };
		type(view, cut.from, cut.to, "", "delete.selection");
		if (between) fold(view, 3);
		type(view, cut.from, cut.from, cut.text, "undo");
		view = await reopen(rig, view);
		expect(foldedLines(view)).toContain(2);
		expect(named(rig)).toContain("monday/stretch");
	});

	it("a dormant block pasted back and renamed is refreshed with its exact dormantSince, and folds", async () => {
		const rig = await makeRig();
		const dormantSince = Date.now();
		const run = buildAnchors(NOTE).find((b) => b.anchor.text === "run")!.anchor;
		const without = NOTE.replace("\n- run\n  - five", "");
		rig.store.set(PATH, { contentHash: hashText(without), folds: [], dormant: [{ ...run, dormantSince }] });
		let view = await open(rig, without);
		type(view, without.length, without.length, "\n- run\n  - five", "input.paste");
		// Pasting is typing, so the entry names no block of the older text and is left alone...
		fold(view, 1);
		expect(rig.store.get(PATH)!.dormant).toEqual([{ ...run, dormantSince }]);
		// ...and the rename that follows is followed.
		rename(view, "- run", "- sprint");
		view.destroy();
		expect(rig.store.get(PATH)!.dormant).toEqual([expect.objectContaining({ text: "sprint", dormantSince })]);
		view = await reopen(rig, view);
		expect(foldedLines(view)).toContain(5);
	});

	it("a rename followed by an outside change before any fold is refreshed first and pairs exactly", async () => {
		const rig = await makeRig();
		const view = await open(rig, NOTE);
		fold(view, 2);
		rename(view, "- stretch", "- yoga");
		view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: `${view.state.doc.toString()}\nmore` }, annotations: Transaction.userEvent.of("set") });
		expect(named(rig)).toEqual(["monday/yoga"]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(foldedLines(view)).toEqual([2]);
		expect(named(rig)).toEqual(["monday/yoga"]);
		expect(rig.store.get(PATH)!.dormant).toEqual([]);
	});

	it("one transaction that types and folds, or unfolds, is described in its own new text", async () => {
		const rig = await makeRig();
		const view = await open(rig, NOTE);
		const from = view.state.doc.line(2).to + 1;
		view.dispatch({ changes: { from: from - 1, insert: "!" }, effects: foldEffect.of({ from, to: view.state.doc.line(3).to + 1 }), userEvent: "input.type" });
		expect(named(rig)).toEqual(["monday/stretch!"]);
		view.dispatch({ changes: { from, insert: "?" }, effects: unfoldEffect.of({ from: from + 1, to: view.state.doc.line(3).to + 1 }), userEvent: "input.type" });
		expect(rig.store.get(PATH)!.folds).toEqual([]);
	});

	it.each(["a set transaction", "setState"])("the pane moving from A to B (%s) refreshes A under A's path and leaves B alone", async (how) => {
		const rig = await makeRig();
		const info = { file: { path: PATH, extension: "md" } };
		const other: FileFoldRecord = { contentHash: "b", folds: [buildAnchors(NOTE)[0].anchor as unknown as StoredAnchor], dormant: [] };
		rig.store.set("B.md", other);
		const view = makeView(rig.watcher, NOTE, info);
		await vi.advanceTimersByTimeAsync(1_000);
		fold(view, 2);
		rename(view, "- stretch", "- yoga");
		info.file = { path: "B.md", extension: "md" };
		if (how === "setState") {
			view.setState(EditorState.create({ doc: NOTE, extensions: [codeFolding(), rig.watcher, editorInfoField.init(() => info)] }));
		} else {
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: NOTE }, annotations: Transaction.userEvent.of("set") });
		}
		expect(named(rig)).toEqual(["monday/yoga"]);
		expect(rig.store.get("B.md")).toEqual(other);
	});

	it("a change that does not start from the record's text is never composed onto it", async () => {
		const rig = await makeRig();
		const first = await open(rig, NOTE);
		fold(first, 2);
		const second = await open(rig, `intro\n${NOTE}`);
		const error = vi.spyOn(console, "error");
		rename(first, "- stretch", "- yoga");
		rename(second, "- run", "- walk");
		rename(first, "## Tuesday", "## Friday");
		first.destroy();
		second.destroy();
		expect(error).not.toHaveBeenCalled();
		expect(named(rig)).toEqual(["monday/yoga"]);
	});

	it("an error inside a refresh is logged; typing and later folds still work", async () => {
		const rig = await makeRig();
		const view = await open(rig, NOTE);
		fold(view, 2);
		rename(view, "- stretch", "- yoga");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.mocked(buildAnchors).mockImplementationOnce(() => {
			throw new Error("boom");
		});
		view.destroy();
		expect(error).toHaveBeenCalledWith(expect.stringContaining("refreshing fold keys failed"), expect.any(Error));
		const again = await open(rig, NOTE);
		rename(again, "- run", "- walk");
		fold(again, 5);
		expect(named(rig)).toContain("tuesday/walk");
	});
});

describe("fence", () => {
	it("typing reads nothing and writes nothing; the first fold reads the structure twice; a refresh changes only keys", async () => {
		const rig = await makeRig();
		const view = await open(rig, NOTE);
		fold(view, 2);
		const hash = rig.store.get(PATH)!.contentHash;
		const set = vi.spyOn(rig.store, "set");
		vi.mocked(buildAnchors).mockClear();

		rig.noteTrack.refresh(PATH); // nothing typed
		rename(view, "- stretch", "- yoga");
		append(view, 5, "!");
		expect(buildAnchors).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();

		const lines = rig.log.length;
		const effect = foldEffect.of({ from: view.state.doc.line(5).to, to: view.state.doc.line(6).to });
		vi.mocked(buildAnchors).mockClear();
		view.dispatch({ effects: effect });
		expect(buildAnchors).toHaveBeenCalledTimes(2);

		const dispatch = vi.spyOn(view, "dispatch");
		rename(view, "- yoga", "- zumba");
		dispatch.mockClear();
		rig.noteTrack.refresh(PATH);
		expect(named(rig)).toEqual(["monday/zumba", "tuesday/run!"]);
		expect(dispatch).not.toHaveBeenCalled();
		expect(rig.store.get(PATH)!.contentHash).toBe(hash);
		expect(rig.log).toHaveLength(lines);

		await rig.store.flush();
		expect(rig.saved().version).toBe(1);
		expect(Object.keys(rig.saved().files[PATH]).sort()).toEqual(["contentHash", "dormant", "folds"]);
	});
});

describe("the plugin's own wiring", () => {
	async function start() {
		const app = new App();
		(app.vault as unknown as MockVault).setContent(PATH, NOTE);
		const manifest = { id: "persistent-folded-state", version: "0.0.0" } as PluginManifest;
		const plugin = new PersistentFoldedStatePlugin(app as never, manifest);
		const register = vi.spyOn(plugin, "registerEditorExtension");
		await plugin.onload();
		const stretch = buildAnchors(NOTE).find((b) => b.anchor.text === "stretch")!.anchor;
		plugin.store.set(PATH, { contentHash: hashText(NOTE), folds: [stretch as unknown as StoredAnchor], dormant: [] });
		const view = makeView(register.mock.calls[0][0], NOTE);
		await vi.advanceTimersByTimeAsync(1_000);
		rename(view, "- stretch", "- yoga");
		const savedKeys = async (path = PATH) => {
			await vi.advanceTimersByTimeAsync(1_000);
			const data = (await plugin.loadData()) as { files: Record<string, FileFoldRecord> };
			return data.files[path] ? entries(data.files[path].folds).map((a) => anchorKey(a)) : undefined;
		};
		const newKey = anchorKey({ ...stretch, text: "yoga" });
		return { app, plugin, view, savedKeys, newKey };
	}

	it.each(["unload", "pagehide", "hidden window"])("%s saves the new keys", async (how) => {
		const { plugin, savedKeys, newKey } = await start();
		if (how === "unload") plugin.unload();
		else if (how === "pagehide") window.dispatchEvent(new Event("pagehide"));
		else {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
			document.dispatchEvent(new Event("visibilitychange"));
		}
		expect(await savedKeys()).toEqual([newKey]);
		if (how !== "unload") plugin.unload();
	});

	it("pending edits follow a rename on disk", async () => {
		const { app, plugin, savedKeys, newKey } = await start();
		(app.vault as unknown as MockVault).trigger("rename", new TFile("Renamed.md"), PATH);
		plugin.unload();
		expect(await savedKeys("Renamed.md")).toEqual([newKey]);
		expect(await savedKeys()).toBeUndefined();
	});

	it.each(["delete", "forget"])("after a %s, a later close and unload do not recreate the record", async (how) => {
		const { app, plugin, view, savedKeys } = await start();
		if (how === "delete") (app.vault as unknown as MockVault).trigger("delete", new TFile(PATH));
		else plugin.store.forgetNote(PATH);
		view.destroy();
		plugin.unload();
		expect(await savedKeys()).toBeUndefined();
		expect(plugin.store.get(PATH)).toBeUndefined();
	});
});

/** A small deterministic generator (mulberry32). */
function seeded(seed: number): (n: number) => number {
	let a = seed;
	return (n) => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
	};
}

function inventedNote(random: (n: number) => number): string {
	const words = ["alpha", "bravo", "delta", "echo"];
	// The cursor of a reopened note rests on line 1, which is left alone for that reason.
	const lines: string[] = ["intro"];
	for (let h = 0; h < 2 + random(2); h++) {
		lines.push(`## ${words[random(words.length)]}`);
		for (let i = 0; i < 2 + random(3); i++) {
			lines.push(`- ${words[random(words.length)]} ${words[random(words.length)]}`, `  - ${words[random(words.length)]}`);
		}
	}
	return lines.join("\n");
}

/** Lines a person can see and click: not inside a folded range. */
function visibleLines(view: EditorView): number[] {
	const folded = liveFoldedLineRanges(view.state);
	return Array.from({ length: view.state.doc.lines - 1 }, (_, i) => i + 2).filter((n) => !folded.some((r) => n > r.startLine && n <= r.endLine));
}

function randomStep(view: EditorView, random: (n: number) => number, step: number): void {
	const pick = <T>(list: T[]): T => list[random(list.length)];
	const visible = visibleLines(view);
	const folded = foldedLines(view);
	const open = buildAnchors(view.state.doc.toString())
		.map((b) => b.range)
		.filter((r) => r.endLine > r.startLine && visible.includes(r.startLine) && !folded.includes(r.startLine));
	const line = view.state.doc.line(pick(visible));
	const marker = /^\s*(- |## )?/.exec(line.text)![0].length;
	const child = /^\s+- /.test(line.text) && line.number > 2 && visible.includes(line.number - 1);
	switch (random(9)) {
		case 0:
			if (open.length > 0) return fold(view, pick(open).startLine);
			return;
		case 1:
			if (folded.length > 0) return unfold(view, pick(folded.filter((n) => visible.includes(n))));
			return;
		case 2: // rename
			return type(view, line.to, line.to, ` v${step}`);
		case 3: // a new line above
			return type(view, line.from, line.from, `- new ${step}\n`);
		case 4: // a same-text sibling with its child, typed above
			return type(view, line.from, line.from, `${line.text}\n  - child ${step}\n`);
		case 5: // Enter in the middle of a list item's text
			if (line.text.trimStart().startsWith("- ") && line.length > marker + 2) return type(view, line.from + marker + 2, line.from + marker + 2, "\n- ");
			return;
		case 6: // delete a whole line
			if (child && line.number < view.state.doc.lines) return type(view, line.from, line.to + 1, "", "delete.selection");
			return;
		case 7: // join a child line onto the one above
			if (child) return type(view, line.from - 1, line.from + marker, "", "delete.backward");
			return;
		default: // indent or a task box
			if (marker > 0 && line.text.trimStart().startsWith("- ")) return type(view, line.from + marker, line.from + marker, "[ ] ");
			return;
	}
}

describe("seeded run", () => {
	it("150 notes, 5 typed edits or folds each: after reopen the same blocks are folded", async () => {
		const wrong: number[] = [];
		for (let seed = 1; seed <= 150; seed++) {
			const random = seeded(seed);
			const rig = await makeRig();
			let view = await open(rig, inventedNote(random));
			for (let i = 0; i < 2; i++) {
				const ranges = buildAnchors(view.state.doc.toString()).filter((b) => b.range.endLine > b.range.startLine && visibleLines(view).includes(b.range.startLine) && !foldedLines(view).includes(b.range.startLine));
				fold(view, ranges[random(ranges.length)].range.startLine);
			}
			for (let step = 0; step < 5; step++) randomStep(view, random, step);
			const before = foldedLines(view).sort((a, b) => a - b);
			view = await reopen(rig, view);
			if (JSON.stringify(foldedLines(view).sort((a, b) => a - b)) !== JSON.stringify(before)) wrong.push(seed);
			view.destroy();
		}
		expect(wrong).toEqual([]);
	}, 60_000);
});
