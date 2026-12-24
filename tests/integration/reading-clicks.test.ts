/**
 * Folds set in Reading view, through the real plugin: its `onload()`, watcher, recorder, store and
 * log writer, over real `EditorView`s, the copy of Obsidian 1.15.1's `setMode`
 * (tests/reading-view-rig.ts) and the mock page (`MockPreviewView`). Clicks are real DOM clicks.
 * Nothing here runs in the live app.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { BIG, OTHER, makePluginRig, rangeOf, record, type PluginRig, type PluginRigOptions } from "../interrupted-rig";
import { addReadingView, installObsidianSetMode, type ReadingLeaf } from "../reading-view-rig";
import { buildViewContainer, MarkdownView, MockPreviewView } from "../mocks/obsidian";
import { World, arrowFor } from "../fixtures/embed-recording-world";
import { buildAnchors, parseAnchor } from "../../src/anchors";
import { OWN_FOLD_ANNOTATION } from "../../src/fold-recorder";
import { hashText } from "../../src/fold-store";
import { liveFoldedLineRanges } from "../../src/live-folds";
import { endNativeRestoreGuard } from "../../src/open-restore";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";

vi.mock("../../src/open-restore", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/open-restore")>();
	return { ...actual, endNativeRestoreGuard: vi.fn(actual.endNativeRestoreGuard) };
});

const LOG_PATH = ".obsidian/plugins/persistent-folded-state/diagnostic-log.jsonl";
const PRACTICE = readFileSync(join(__dirname, "..", "fixtures", "practice-levels-150.md"), "utf8");

const NAMES = ["pantry", "oven", "shelves", "kettle", "drawers", "windows", "floor", "compost"];
const NOTE = NAMES.flatMap((name) => [`# ${name}`, `wipe the ${name}`, `dry the ${name}`, ""]).join("\n");
const FOLDED = ["shelves", "windows", "floor"];
const SORTED = [...FOLDED].sort();

const TASKS = ["alpha", "beta", "gamma"].flatMap((name) => [`- [ ] ${name}`, `  - inside ${name}`]).join("\n");

let setMode: ReturnType<typeof installObsidianSetMode>;
const plugins: PluginRig["plugin"][] = [];

beforeEach(() => {
	vi.useFakeTimers();
	setMode = installObsidianSetMode();
	vi.mocked(endNativeRestoreGuard).mockClear();
});
afterEach(() => {
	plugins.splice(0).forEach((plugin) => plugin.unload());
	setMode.restore();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const tick = (ms = 2_000): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

async function rigWith(options: PluginRigOptions = {}): Promise<PluginRig> {
	const rig = await makePluginRig({ held: false, ...options });
	plugins.push(rig.plugin);
	rig.plugin.isTrusted = () => true;
	return rig;
}

interface Pane {
	view: EditorView;
	leaf: ReadingLeaf;
	page: MockPreviewView;
}

/** Gives the pane on `view` a page. The plugin is told the layout changed, as Obsidian would. */
function addPage(rig: PluginRig, view: EditorView, Page = MockPreviewView): Pane {
	const leaf = addReadingView(rig.leafOf(view), view);
	const page = new Page(leaf, () => leaf.onMarkdownFold?.());
	leaf.previewMode = page as unknown as ReadingLeaf["previewMode"];
	document.body.append(leaf.containerEl);
	return { view, leaf, page };
}

/** A pane on `path` with its open pass done; in the editor. */
async function openPane(rig: PluginRig, text: string, path = BIG, Page = MockPreviewView): Promise<Pane> {
	const view = rig.makePane(path, text);
	const pane = addPage(rig, view, Page);
	await rig.fileOpen(view);
	rig.app.workspace.trigger("layout-change");
	return pane;
}

async function toReading(pane: Pane, render = true): Promise<void> {
	await pane.leaf.toReading();
	if (render) pane.page.renderer.render();
}

/** A pane on NOTE with FOLDED stored, in Reading view. */
async function chores(options: PluginRigOptions = {}, Page = MockPreviewView) {
	const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) }, ...options });
	const pane = await openPane(rig, NOTE, BIG, Page);
	await toReading(pane);
	return { rig, ...pane };
}

/** The 0-based line of `text` that ends with `end`. */
const line = (text: string, end: string): number => {
	const found = text.split("\n").findIndex((each) => each.endsWith(end));
	if (found < 0) throw new Error(`no line ends ${end}`);
	return found;
};

function click(el: Element, init: MouseEventInit = {}): void {
	const win = el.ownerDocument.defaultView!;
	el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
}

/** A click on the page's arrow for the block whose line ends `end`. */
const clickBlock = (pane: Pane, end: string): void => click(pane.page.renderer.arrowAt(line(pane.page.renderer.lastText!, end)));

const folded = (view: EditorView): string[] =>
	liveFoldedLineRanges(view.state)
		.map((range) => view.state.doc.line(range.startLine).text.replace(/^\s*(- \[.\] |- |#+ )/, ""))
		.sort();

const storedRecord = (rig: PluginRig, path = BIG): string => JSON.stringify(rig.plugin.store.get(path));

async function logLines(rig: PluginRig): Promise<Record<string, unknown>[]> {
	await rig.plugin.diagnosticLog?.drain();
	return (rig.vault.adapter.files.get(LOG_PATH) ?? "")
		.split("\n")
		.filter((each) => each !== "")
		.map((each) => JSON.parse(each) as Record<string, unknown>);
}
const unfoldLines = async (rig: PluginRig) => (await logLines(rig)).filter((each) => each.pass === "recorded" && each.outcome === "unfolded");

describe("150 folded items", () => {
	const items = buildAnchors(PRACTICE).filter((block) => PRACTICE.split("\n")[block.range.startLine - 1].startsWith("- "));
	const files: Record<string, FileFoldRecord> = {
		[BIG]: { contentHash: hashText(PRACTICE), folds: items.map((block) => block.anchor) as unknown as StoredAnchor[], dormant: [] },
	};

	async function open() {
		const rig = await rigWith({ files });
		const pane = await openPane(rig, PRACTICE);
		expect(liveFoldedLineRanges(pane.view.state)).toHaveLength(150);
		await toReading(pane);
		expect(pane.page.renderer.getFoldInfo().folds).toHaveLength(150);
		return { rig, ...pane };
	}
	const THIRD = "set 1 drill 3";

	it("GP5: a click on item 3 removes it from the store at once; back in the editor only it is open", async () => {
		const { rig, ...pane } = await open();
		clickBlock(pane, THIRD);

		const texts = () => rig.stored();
		expect(texts()).toHaveLength(149);
		expect(texts().filter((text) => text.endsWith(THIRD))).toEqual([]);

		await pane.leaf.toEditor();
		await tick();
		expect(liveFoldedLineRanges(pane.view.state)).toHaveLength(149);
		expect(folded(pane.view).filter((text) => text.endsWith(THIRD))).toEqual([]);
		expect(texts()).toHaveLength(149);
		expect(rig.saved.data?.files[BIG].folds).toHaveLength(149);
	});

	it("GP10: that click writes one recorded/unfolded line with counts and no note text; folding again writes none", async () => {
		const { rig, ...pane } = await open();
		const before = (await logLines(rig)).length;

		clickBlock(pane, THIRD);
		await tick();
		const written = (await logLines(rig)).slice(before);
		expect(written).toEqual([expect.objectContaining({ path: BIG, pass: "recorded", outcome: "unfolded", foldsBefore: 150, foldsAfter: 149 })]);
		expect(JSON.stringify(written)).not.toContain("drill");

		clickBlock(pane, THIRD);
		await tick();
		expect(rig.stored()).toHaveLength(150);
		expect(await logLines(rig)).toHaveLength(before + 1);
	});
});

describe("before the page is ready, and edits in Reading view", () => {
	it("E19: to Reading view and back before the render changes no stored fold", async () => {
		const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) } });
		const pane = await openPane(rig, NOTE);
		const stored = storedRecord(rig);
		await toReading(pane, false);
		await pane.leaf.toEditor();
		await tick();

		expect(storedRecord(rig)).toBe(stored);
		expect(folded(pane.view)).toEqual(SORTED);
	});

	it("E19: a fold on a half-rendered page is stored at once and survives the late applyFoldInfo and the return", async () => {
		const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) } });
		const pane = await openPane(rig, NOTE);
		await toReading(pane, false);
		pane.page.renderer.render(line(NOTE, "# shelves"));

		clickBlock(pane, "# pantry");
		const all = [...SORTED, "pantry"].sort();
		expect(rig.stored()).toEqual(all);

		pane.page.renderer.render(); // Obsidian's applyFoldInfo runs now, over the click
		await pane.leaf.toEditor();
		await tick();
		expect(rig.stored()).toEqual(all);
		expect(folded(pane.view)).toEqual(all);
	});

	it("E20: clicks before and after a checkbox tick are stored on the right blocks, and stay", async () => {
		const rig = await rigWith({ files: { [BIG]: record(TASKS, ["alpha", "beta", "gamma"]) } });
		const pane = await openPane(rig, TASKS);
		await toReading(pane);
		const texts = () => rig.stored();

		clickBlock(pane, "alpha");
		expect(texts()).toEqual(["beta", "gamma"]);

		const ticked = TASKS.replace("- [ ] beta", "- [x] beta");
		pane.leaf.data = ticked;
		pane.page.set(ticked, false);
		pane.page.renderer.render();
		expect(pane.view.state.doc.toString()).toBe(TASKS);
		clickBlock(pane, "beta");
		expect(texts()).toEqual(["gamma"]);

		await pane.leaf.toEditor();
		await tick();
		expect(pane.view.state.doc.toString()).toBe(ticked);
		expect(texts()).toEqual(["gamma"]);
		expect(folded(pane.view)).toEqual(["gamma"]);
	});
});

describe("Fold all and Unfold all", () => {
	it("F6: stores every block the page folded; Unfold all removes them with one log line", async () => {
		const { rig, ...pane } = await chores();

		expect(pane.page.foldAll()).toBe("folded all");
		await tick();
		expect(rig.stored()).toEqual([...NAMES].sort());
		const before = (await unfoldLines(rig)).length;

		expect(pane.page.unfoldAll()).toBe("unfolded all");
		await tick();
		expect(rig.stored()).toEqual([]);
		expect((await unfoldLines(rig)).slice(before)).toEqual([expect.objectContaining({ foldsBefore: 8, foldsAfter: 0 })]);

		await pane.leaf.toEditor();
		await tick();
		expect(folded(pane.view)).toEqual([]);
	});
});

describe("the native-restore guard", () => {
	it("a click in its window ends it once, for that pane, and the later checks keep the click", async () => {
		const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) }, guardDelaysMs: [2_000, 5_000] });
		const view = rig.makePane(BIG, NOTE);
		const pane = addPage(rig, view);
		await rig.fileOpen(view); // 1 s: the guard's first check is still to come
		rig.app.workspace.trigger("layout-change");
		await toReading(pane);
		vi.mocked(endNativeRestoreGuard).mockClear();
		const sets = rig.sets.mock.calls.length;

		clickBlock(pane, "# pantry");
		await tick(10_000);

		expect(vi.mocked(endNativeRestoreGuard).mock.calls).toEqual([[view]]);
		expect(rig.sets.mock.calls.length).toBe(sets + 1);
		const all = [...SORTED, "pantry"].sort();
		expect(rig.stored()).toEqual(all);
		expect(folded(view)).toEqual(all);
	});
});

describe("the range of an unfold", () => {
	it("opens a block whose live fold is shorter than its own range", async () => {
		const text = "# a\nbody\n\n\n# b\nbody";
		const rig = await rigWith();
		const pane = await openPane(rig, text);
		const short = { from: pane.view.state.doc.line(1).to, to: pane.view.state.doc.line(2).to };
		expect(rangeOf(pane.view, "# a").to).toBeGreaterThan(short.to);
		pane.view.dispatch({ effects: foldEffect.of(short) });
		await toReading(pane);
		expect(rig.stored()).toEqual(["a"]);

		clickBlock(pane, "# a");

		expect(foldedRanges(pane.view.state).size).toBe(0);
		expect(rig.stored()).toEqual([]);
	});

	it("removes the stored entry of a block that is not folded in the editor", async () => {
		const { rig, ...pane } = await chores();
		// Unfolded behind the page's back, untracked: the page still shows it folded.
		pane.view.dispatch({ effects: unfoldEffect.of(rangeOf(pane.view, "# shelves")), annotations: OWN_FOLD_ANNOTATION.of(true) });
		expect(folded(pane.view)).toEqual(["floor", "windows"]);
		expect(rig.stored()).toEqual(SORTED);

		clickBlock(pane, "# shelves");

		expect(rig.stored()).toEqual(["floor", "windows"]);
	});
});

describe("what is not passed on", () => {
	it("a re-render, a search reveal and a fold setting turned off change no stored fold", async () => {
		const { rig, ...pane } = await chores();
		const stored = storedRecord(rig);

		pane.page.set(NOTE, true);
		pane.page.renderer.render();
		pane.page.renderer.reveal(line(NOTE, "# shelves"));
		pane.page.renderer.setAll("heading", false);
		await tick();

		expect(storedRecord(rig)).toBe(stored);
		expect(folded(pane.view)).toEqual(SORTED);
	});

	it("untrusted clicks, clicks elsewhere, editor arrows and cancelled clicks", async () => {
		const { rig, ...pane } = await chores();
		const stored = storedRecord(rig);
		const dispatch = vi.spyOn(pane.view, "dispatch");
		const arrow = pane.page.renderer.arrowAt(line(NOTE, "# pantry"));

		rig.plugin.isTrusted = undefined; // jsdom's events are untrusted
		click(arrow);
		rig.plugin.isTrusted = () => true;

		click(pane.page.renderer.previewEl);
		click(arrow.parentElement!);
		const editorArrow = pane.leaf.sourceSurface().createDiv({ cls: "heading-collapse-indicator" });
		click(editorArrow);
		const cancel = (event: Event): void => event.preventDefault();
		pane.page.renderer.previewEl.addEventListener("click", cancel, true);
		click(arrow);

		expect(dispatch).not.toHaveBeenCalled();
		expect(storedRecord(rig)).toBe(stored);
	});

	it("a right click on an arrow", async () => {
		const { rig, ...pane } = await chores();
		const stored = storedRecord(rig);
		click(pane.page.renderer.arrowAt(line(NOTE, "# pantry")), { button: 2 });
		expect(storedRecord(rig)).toBe(stored);
	});

	it("an arrow inside an embed is recorded once by the embed recorder; the host's record does not change", async () => {
		const host = `${NOTE}\n![[Lessons]]\n`;
		const rig = await rigWith({ files: { [BIG]: record(host, FOLDED) } });
		const world = new World({}, { app: rig.app as never, attach: false });
		world.addNote("Lessons.md", "- lesson one\n  - detail\n");
		const pane = await openPane(rig, host);
		await toReading(pane);
		const embed = world.renderEmbed("Lessons", BIG, "reading-view");
		pane.page.renderer.previewEl.append(embed);
		const stored = storedRecord(rig);
		const dispatch = vi.spyOn(pane.view, "dispatch");

		world.realClick(arrowFor(embed, "lesson one"));
		await tick();

		expect(rig.plugin.store.embedRecords().map((each) => [each.host, each.target, each.folds.length])).toEqual([[BIG, "Lessons.md", 1]]);
		expect(storedRecord(rig)).toBe(stored);
		expect(dispatch).not.toHaveBeenCalled();
	});
});

describe("which pane and which note", () => {
	it("two panes on one note: a click goes to its own pane's editor and is stored once", async () => {
		const rig = await rigWith({ files: { [BIG]: record(NOTE, FOLDED) } });
		const first = await openPane(rig, NOTE);
		const second = await openPane(rig, NOTE);
		await toReading(first);
		await toReading(second);
		const others = vi.spyOn(first.view, "dispatch");
		const sets = rig.sets.mock.calls.length;

		clickBlock(second, "# pantry");
		await tick();

		expect(others).not.toHaveBeenCalled();
		expect(folded(second.view)).toContain("pantry");
		expect(rig.sets.mock.calls.length).toBe(sets + 1);
		expect(rig.stored()).toEqual([...SORTED, "pantry"].sort());
	});

	it("a pane that moves to another note in Reading view stores under the new note", async () => {
		const { rig, ...pane } = await chores();
		const other = "# attic\nsweep\n\n# cellar\nmop";
		const stored = storedRecord(rig);
		rig.switchTo(pane.view, OTHER, other);
		pane.leaf.data = other;
		pane.page.set(other, true);
		pane.page.renderer.render();
		await tick();

		clickBlock(pane, "# cellar");

		expect(rig.stored(OTHER)).toEqual(["cellar"]);
		expect(storedRecord(rig)).toBe(stored);
	});

	it("a note opened directly in Reading view stores a click before the editor was ever shown", async () => {
		const rig = await rigWith();
		const view = rig.makePane(BIG, NOTE);
		const pane = addPage(rig, view);
		const leaf = pane.leaf;
		leaf.mode = "preview";
		leaf.currentMode = leaf.previewMode;
		pane.page.set(NOTE, true);
		pane.page.renderer.render();
		await rig.fileOpen(view);

		clickBlock(pane, "# oven");

		expect(rig.stored()).toEqual(["oven"]);
	});
});

describe("pop-out windows", () => {
	function popout() {
		const frame = document.body.appendChild(document.createElement("iframe"));
		return { win: frame.contentWindow!, container: buildViewContainer(frame.contentDocument!) };
	}

	/** A pane in Reading view whose elements are in the other window. No workspace event is sent. */
	function paneIn(rig: PluginRig, container: HTMLElement): Pane {
		const view = rig.makePane(BIG, NOTE);
		const leaf = addReadingView(rig.leafOf(view), view);
		leaf.containerEl = container;
		container.ownerDocument.body.append(container);
		const page = new MockPreviewView(leaf);
		leaf.previewMode = page as unknown as ReadingLeaf["previewMode"];
		leaf.mode = "preview";
		page.set(NOTE, true);
		page.renderer.render();
		(rig.app.workspace as unknown as { addLeaf(view: unknown): void }).addLeaf(leaf);
		return { view, leaf, page };
	}

	it("one already open when the plugin loads", async () => {
		const { container } = popout();
		const rig = await rigWith({ beforeLoad: (app) => void (app.workspace as any).addLeaf({ containerEl: container }) });
		const pane = paneIn(rig, container);

		clickBlock(pane, "# oven");

		expect(rig.stored()).toEqual(["oven"]);
	});

	it("one opened later, attached once however often it is announced", async () => {
		const rig = await rigWith();
		const { win, container } = popout();
		rig.app.workspace.trigger("window-open", {} as never, win as never);
		rig.app.workspace.trigger("window-open", {} as never, win as never);
		const pane = paneIn(rig, container);
		const dispatch = vi.spyOn(pane.view, "dispatch");

		clickBlock(pane, "# oven");

		expect(dispatch).toHaveBeenCalledOnce();
		expect(rig.stored()).toEqual(["oven"]);
	});
});

describe("Obsidian's private members missing", () => {
	beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

	it.each<[string, (pane: Pane) => void]>([
		["getFoldInfo missing", (pane) => void Object.assign(pane.page.renderer, { getFoldInfo: undefined })],
		[
			"getFoldInfo throwing",
			(pane) =>
				void Object.assign(pane.page.renderer, {
					getFoldInfo: () => {
						throw new Error("gone");
					},
				}),
		],
		["lastText missing", (pane) => void (pane.page.renderer.lastText = null)],
	])("%s: the page still folds and nothing is stored", async (_name, breakIt) => {
		const { rig, ...pane } = await chores();
		const stored = storedRecord(rig);
		const arrow = pane.page.renderer.arrowAt(line(NOTE, "# pantry"));
		// Obsidian's own save of its fold record reads the same list: left out here.
		pane.leaf.onMarkdownFold = undefined;
		breakIt(pane);

		click(arrow);
		pane.page.foldAll();

		expect(arrow.parentElement?.classList.contains("is-collapsed")).toBe(true);
		expect(storedRecord(rig)).toBe(stored);
	});

	it("foldAll and unfoldAll missing: arrow clicks are still stored", async () => {
		class NoCommands extends MockPreviewView {}
		Object.assign(NoCommands.prototype, { foldAll: undefined, unfoldAll: undefined });
		const { rig, ...pane } = await chores({}, NoCommands);

		clickBlock(pane, "# pantry");

		expect(rig.stored()).toEqual([...SORTED, "pantry"].sort());
		expect(pane.page.foldAll).toBeUndefined();
	});
});

describe("unload", () => {
	const proto = MockPreviewView.prototype;
	const clickListeners = (win: Window) => {
		const add = vi.spyOn(win, "addEventListener");
		const remove = vi.spyOn(win, "removeEventListener");
		const count = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === "click").length;
		return () => count(add) - count(remove as typeof add);
	};

	it("removes every listener and restores foldAll and unfoldAll", async () => {
		const { foldAll, unfoldAll } = proto;
		const live = clickListeners(window);
		const { rig, ...pane } = await chores();
		const frame = document.body.appendChild(document.createElement("iframe"));
		const other = clickListeners(frame.contentWindow!);
		rig.app.workspace.trigger("window-open", {} as never, frame.contentWindow as never);
		expect(proto.foldAll).not.toBe(foldAll);
		expect(other()).toBe(2);
		const stored = storedRecord(rig);

		rig.plugin.unload();

		expect(proto.foldAll).toBe(foldAll);
		expect(proto.unfoldAll).toBe(unfoldAll);
		expect(other()).toBe(0);
		expect(live()).toBe(0);
		clickBlock(pane, "# pantry");
		expect(storedRecord(rig)).toBe(stored);
	});

	it("a later wrapper stays in place and ours only passes the call through", async () => {
		const original = proto.foldAll;
		const { rig, ...pane } = await chores();
		const ours = proto.foldAll;
		const theirs = function (this: MockPreviewView): string {
			return ours.call(this);
		};
		proto.foldAll = theirs;
		try {
			rig.plugin.unload();
			const dispatch = vi.spyOn(pane.view, "dispatch");

			expect(proto.foldAll).toBe(theirs);
			expect(pane.page.foldAll()).toBe("folded all");
			expect(dispatch).not.toHaveBeenCalled();
		} finally {
			proto.foldAll = original;
		}
	});

	it("load, unload, load records a click once", async () => {
		const { rig, ...pane } = await chores();
		rig.plugin.unload();
		await rig.plugin.onload();
		rig.plugin.isTrusted = () => true;
		const dispatch = vi.spyOn(pane.view, "dispatch");

		clickBlock(pane, "# pantry");

		expect(dispatch).toHaveBeenCalledOnce();
	});
});

describe("F2: the page is never given a fold", () => {
	it("its fold list after a click and both commands is what Obsidian alone produces", async () => {
		const { page, leaf } = await chores();
		// The same page in a view that is no pane of the workspace: the plugin leaves it alone.
		const alone = new MarkdownView();
		document.body.append(alone.containerEl);
		const control = new MockPreviewView(alone as never);
		control.set(NOTE, true);
		control.renderer.render();
		control.applyFoldInfo(leaf.editMode.getFoldInfo());
		const applied = vi.spyOn(page.renderer, "applyFoldInfo");
		const same = (): void => expect(page.getFoldInfo()).toEqual(control.getFoldInfo());
		same();

		click(page.renderer.arrowAt(line(NOTE, "# pantry")));
		click(control.renderer.arrowAt(line(NOTE, "# pantry")));
		same();
		page.foldAll();
		control.foldAll();
		same();
		page.unfoldAll();
		control.unfoldAll();
		same();
		await tick(20_000);
		same();
		expect(applied).not.toHaveBeenCalled();
	});
});
