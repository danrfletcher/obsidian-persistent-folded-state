/**
 * A Markdown view that goes to Reading view and back the way Obsidian 1.15.1 does it (read from
 * its `app.js`): `MarkdownView.setMode`, the editor's `set` and `applyFoldInfo` (an untagged
 * unfold-all, then the folds the page listed), a page that renders late and may list only some of
 * the folds, and the Properties block's collapsed state. The editor is a real `EditorView`. It is a
 * copy made from reading the code: it cannot show Obsidian behaving differently from that reading.
 *
 * `installObsidianSetMode` puts the copy of `setMode` on the mock `MarkdownView.prototype`, which
 * is what the plugin wraps, so it must run before the plugin's `onload()`.
 */
import { vi } from "vitest";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import { MarkdownView } from "./mocks/obsidian";

/** How long after the page is given its text it has rendered. */
export const RENDER_MS = 500;

export interface FoldInfo {
	/** 0-based line numbers, as Obsidian's. `{from: 0, to: 0}` is the collapsed Properties block. */
	folds: { from: number; to: number }[];
	lines: number;
}

export interface Mode {
	type: "source" | "preview";
	set(data: string, clear: boolean): void;
	getFoldInfo(): FoldInfo;
	applyFoldInfo(info: FoldInfo | null): void;
	show(): void;
	hide(): void;
}

export type ReadingLeaf = MarkdownView & {
	currentMode: Mode;
	editMode: Mode;
	previewMode: Mode & { renderer: { text: string; rendered: boolean; foldAll(): void; unfoldAll(): void; applyFoldInfo(info: FoldInfo): void } };
	metadataEditor?: { collapsed: boolean; setCollapse(collapsed: boolean, save?: boolean): void };
	onMarkdownFold?: () => void;
	/** Obsidian's own fold record for the note: what `onMarkdownFold` or `setMode` last saved. */
	saved: FoldInfo | null;
	/** Resolves the write `setMode` waits for on the way out of the editor. */
	save(): Promise<void>;
	/** Which of the folds the rendered page lists. */
	pageReports: (folds: FoldInfo["folds"]) => FoldInfo["folds"];
	toReading(): Promise<boolean>;
	toEditor(): Promise<boolean>;
};

/** The one smallest change from the editor's text to `text`, marked `set`, as Obsidian writes it. */
function setText(view: EditorView, text: string): void {
	const old = view.state.doc.toString();
	if (old === text) return;
	let head = 0;
	while (head < old.length && old[head] === text[head]) head++;
	let tail = 0;
	while (tail < Math.min(old.length, text.length) - head && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
	view.dispatch({
		changes: { from: head, to: old.length - tail, insert: text.slice(head, text.length - tail) },
		annotations: Transaction.userEvent.of("set"),
	});
}

/** Unfolds everything live in one untagged transaction: Obsidian's `Jy`, and its "Unfold all". */
export function unfoldAll(view: EditorView): void {
	const effects: ReturnType<typeof unfoldEffect.of>[] = [];
	foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => void effects.push(unfoldEffect.of({ from, to })));
	if (effects.length) view.dispatch({ effects });
}

/** The editor's `applyFoldInfo`: nothing when the line counts differ, else an unfold-all and then
 * one transaction of folds, neither with a user event or an annotation. */
export function applyFoldInfo(view: EditorView, info: FoldInfo | null): void {
	const doc = view.state.doc;
	if (info && doc.lines !== info.lines) return;
	unfoldAll(view);
	const effects: ReturnType<typeof foldEffect.of>[] = [];
	for (const fold of info?.folds ?? []) {
		const from = doc.line(fold.from + 1).to;
		const to = doc.line(Math.min(fold.to + 1, doc.lines)).to;
		if (to > from) effects.push(foldEffect.of({ from, to }));
	}
	effects.sort((a, b) => a.value.from - b.value.from);
	if (effects.length) view.dispatch({ effects });
}

/** Gives `leaf`, whose editor is `view`, both modes. It starts in the editor. */
export function addReadingView(leaf: MarkdownView, view: EditorView): ReadingLeaf {
	const pane = leaf as ReadingLeaf;
	pane.data = view.state.doc.toString();
	pane.saved = null;
	pane.pageReports = (folds) => folds;
	pane.save = () => Promise.resolve();

	const properties = {
		collapsed: false,
		setCollapse(collapsed: boolean, save = true): void {
			if (properties.collapsed === collapsed) return;
			properties.collapsed = collapsed;
			if (save) pane.onMarkdownFold?.();
		},
	};
	pane.metadataEditor = properties;
	pane.onMarkdownFold = () => {
		pane.saved = pane.currentMode.getFoldInfo();
	};

	pane.editMode = {
		type: "source",
		set: (data) => setText(view, data),
		getFoldInfo: () => {
			const doc = view.state.doc;
			const folds: FoldInfo["folds"] = [];
			foldedRanges(view.state).between(0, doc.length, (from, to) => void folds.push({ from: doc.lineAt(from).number - 1, to: doc.lineAt(to).number - 1 }));
			if (properties.collapsed) folds.unshift({ from: 0, to: 0 });
			return { folds, lines: doc.lines };
		},
		applyFoldInfo: (info) => applyFoldInfo(view, info),
		show: () => {},
		// Obsidian's `data` follows the editor; the page is given it on the way out.
		hide: () => void (pane.data = view.state.doc.toString()),
	};

	let pageFolds: FoldInfo["folds"] = [];
	let timer: number | undefined;
	const renderer = {
		text: "",
		rendered: false,
		foldAll: () => {},
		unfoldAll: () => {},
		applyFoldInfo(info: FoldInfo): void {
			pageFolds = info.folds;
		},
	};
	pane.previewMode = {
		type: "preview",
		renderer,
		set: (data, clear) => {
			if (!clear && data === renderer.text) return;
			renderer.text = data;
			renderer.rendered = false;
			window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				renderer.rendered = true;
				const page = pane.readingSurface();
				page.replaceChildren(...data.split("\n").map((line) => Object.assign(document.createElement("div"), { textContent: line })));
			}, RENDER_MS);
		},
		getFoldInfo: () => ({ folds: renderer.rendered ? pane.pageReports(pageFolds) : [], lines: renderer.text.split("\n").length }),
		applyFoldInfo: (info) => {
			if (info) renderer.applyFoldInfo(info);
		},
		show: () => {},
		hide: () => {},
	};
	pane.currentMode = pane.editMode;
	pane.toReading = () => pane.setMode(pane.previewMode);
	pane.toEditor = () => pane.setMode(pane.editMode);
	return pane;
}

/** Obsidian 1.15.1's `MarkdownView.setMode`. From Reading view there is no `await`: the whole
 * switch has happened when the call returns. */
async function obsidianSetMode(this: ReadingLeaf, mode: Mode): Promise<boolean> {
	if (!mode || this.currentMode === mode) return false;
	const current = this.currentMode;
	if (current.type === "source") await this.save();
	const info = current.getFoldInfo();
	this.saved = info;
	current.hide();
	this.currentMode = mode;
	this.mode = mode.type;
	mode.show();
	mode.set(this.data, false);
	mode.applyFoldInfo(info);
	this.metadataEditor?.setCollapse(!!info && info.folds.some((fold) => fold.from === 0), false);
	return true;
}

/** Puts the copy of `setMode` on the mock prototype; returns it and the undo. */
export function installObsidianSetMode(): { setMode: unknown; restore: () => void } {
	const proto = MarkdownView.prototype as unknown as { setMode: unknown };
	const before = proto.setMode;
	const setMode = vi.fn(obsidianSetMode);
	proto.setMode = setMode;
	return { setMode, restore: () => void (proto.setMode = before) };
}
