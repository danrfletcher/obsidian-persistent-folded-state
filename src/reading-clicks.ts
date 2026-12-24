/**
 * Folds the user sets in Reading view are stored when he sets them. A click on a fold arrow of a
 * Reading view page, or Obsidian's "Fold all" / "Unfold all" there, is read as the difference in
 * the page's fold list just before and just after Obsidian handles it. Each changed line is mapped
 * to the pane's hidden editor, which is sent an ordinary, untagged fold or unfold: the recorder
 * (src/fold-recorder.ts) stores it and the watcher ends the native-restore guard, as for a fold
 * made in the editor. Nothing is kept between clicks and the page is only read.
 *
 * `getFoldInfo`, `lastText`, `foldAll`, `unfoldAll` and the arrow classes are private to Obsidian
 * (read from 1.15.1). Where one is missing or throws, Obsidian's own action still completes and
 * what depends on it is not passed on. Arrows inside embeds belong to the embed recorder.
 *
 * DOM nodes are told apart by `nodeType`, never `instanceof`: a pop-out window has its own globals.
 */
import { foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { MarkdownView, type Workspace } from "obsidian";
import { buildAnchors, type AnchoredBlock } from "./anchors";

const ARROW_SELECTOR = ".heading-collapse-indicator, .list-collapse-indicator";
const COMMANDS = ["foldAll", "unfoldAll"] as const;

/** The private members of a Reading view that are read. All may be missing. */
interface PageRenderer {
	lastText?: unknown;
	getFoldInfo?: () => { folds?: readonly { from: number }[] } | null | undefined;
}

interface PreviewMode {
	renderer?: PageRenderer;
}

type Command = (this: PreviewMode, ...args: unknown[]) => unknown;

/** The fold arrow of a Reading view page that `target` is in, or null. An arrow inside an embed
 * is not the page's. */
export function readingArrow(target: EventTarget | null): Element | null {
	const node = target as Node | null;
	if (!node || typeof node.nodeType !== "number") return null;
	const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
	const arrow = element?.closest(ARROW_SELECTOR) ?? null;
	if (!arrow || !arrow.closest(".markdown-reading-view") || arrow.closest(".internal-embed")) return null;
	return arrow;
}

/** The 0-based first lines of the folds the page lists, or null when that cannot be read. */
export function pageFoldLines(renderer: PageRenderer | undefined): Set<number> | null {
	try {
		const folds = renderer?.getFoldInfo?.()?.folds;
		return folds ? new Set(folds.map((fold) => fold.from)) : null;
	} catch (err) {
		console.error("persistent-folded-state: reading the page's folds failed", err);
		return null;
	}
}

/** The lines folded or unfolded between two fold lists, in document order. */
export function foldDifference(before: ReadonlySet<number>, after: ReadonlySet<number>): { line: number; fold: boolean }[] {
	return [
		...[...after].filter((line) => !before.has(line)).map((line) => ({ line, fold: true })),
		...[...before].filter((line) => !after.has(line)).map((line) => ({ line, fold: false })),
	].sort((a, b) => a.line - b.line);
}

const withoutMark = (line: string): string => line.replace(/^((?:\s*>)*\s*(?:[-*+]|\d+[.)])\s+\[)[^\]](\])/, "$1 $2");

/**
 * The editor's 0-based line for line `line` of the page's text, or null when it cannot be told.
 * The two texts are compared by their common first and last lines: above the changed part the line
 * is the same, below it the line moves by the difference in line count, and inside it the line is
 * the same only if the line count is equal and the line differs at most in its checkbox mark.
 */
export function mapLine(page: string, editor: string, line: number): number | null {
	const from = page.split(/\r?\n/);
	if (line < 0 || line >= from.length) return null;
	const to = editor.split(/\r?\n/);
	const shortest = Math.min(from.length, to.length);
	let head = 0;
	while (head < shortest && from[head] === to[head]) head++;
	if (line < head) return line;
	let tail = 0;
	while (tail < shortest - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
	if (line >= from.length - tail) return line + to.length - from.length;
	return from.length === to.length && withoutMark(from[line]) === withoutMark(to[line]) ? line : null;
}

/** Sends `changes`, lines of the page, to the pane's hidden editor in one transaction. */
function passOn(view: MarkdownView, changes: readonly { line: number; fold: boolean }[]): void {
	const page = (view.previewMode as unknown as PreviewMode).renderer?.lastText;
	const cm = (view.editor as unknown as { cm?: EditorView } | undefined)?.cm;
	if (changes.length === 0 || typeof page !== "string" || !cm) return;

	const doc = cm.state.doc;
	const text = doc.toString();
	let blocks: Map<number, AnchoredBlock> | null = null;
	const effects: ReturnType<typeof foldEffect.of>[] = [];
	for (const { line, fold } of changes) {
		const mapped = mapLine(page, text, line);
		if (mapped === null) continue;
		blocks ??= new Map(buildAnchors(text).map((block) => [block.range.startLine, block]));
		const block = blocks.get(mapped + 1);
		if (!block) continue;
		const first = doc.line(mapped + 1);
		const live: { from: number; to: number }[] = [];
		foldedRanges(cm.state).between(first.from, first.to, (from, to) => {
			if (from >= first.from && from <= first.to) live.push({ from, to });
		});
		// An unfold must name the folded range exactly, or CodeMirror ignores it. A block already
		// folded is named the same way, so that it never gets a second, overlapping fold.
		const end = doc.line(Math.min(block.range.endLine, doc.lines)).to;
		const ranges = live.length > 0 ? live : end > first.to ? [{ from: first.to, to: end }] : [];
		for (const range of ranges) effects.push((fold ? foldEffect : unfoldEffect).of(range));
	}
	if (effects.length === 0) return;
	effects.sort((a, b) => a.value.from - b.value.from);
	cm.dispatch({ effects });
}

export interface ReadingClicksDeps {
	workspace: Workspace;
	/** Defaults to `event.isTrusted`; a test overrides it, since jsdom marks every event untrusted. */
	isTrusted?: (event: Event) => boolean;
}

export class ReadingClicks {
	/** Each window listened to, with the undo. */
	private readonly windows = new Map<Window, () => void>();
	/** The Reading view classes whose commands are wrapped. */
	private readonly wrapped = new Map<object, () => void>();
	private disposed = false;

	constructor(private readonly deps: ReadingClicksDeps) {}

	/** Listens for clicks in `win`. A second call for the same window does nothing. */
	attach(win: Window): void {
		if (this.disposed || this.windows.has(win)) return;
		// The page's folds before Obsidian handles each event, held only until it has.
		const before = new WeakMap<Event, { view: MarkdownView; folds: Set<number> }>();
		const capture = (event: Event): void => {
			try {
				const trusted = this.deps.isTrusted ? this.deps.isTrusted(event) : event.isTrusted;
				const arrow = trusted ? readingArrow(event.target) : null;
				const view = arrow && this.paneWhere((pane) => pane.containerEl.contains(arrow));
				if (!view) return;
				const folds = pageFoldLines((view.previewMode as unknown as PreviewMode).renderer);
				if (folds) before.set(event, { view, folds });
			} catch (err) {
				console.error("persistent-folded-state: Reading view click failed", err);
			}
		};
		const bubble = (event: Event): void => {
			const held = before.get(event);
			if (!held) return;
			this.passOnSince(held.view, held.folds);
		};
		win.addEventListener("click", capture, true);
		win.addEventListener("click", bubble);
		this.windows.set(win, () => {
			win.removeEventListener("click", capture, true);
			win.removeEventListener("click", bubble);
		});
	}

	detach(win: Window): void {
		this.windows.get(win)?.();
		this.windows.delete(win);
	}

	/** Takes up what is open now: listens in each pane's window, and wraps the commands of each
	 * Markdown pane's Reading view class not yet wrapped. */
	scan(): void {
		if (this.disposed) return;
		this.deps.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view as { containerEl?: HTMLElement; previewMode?: object } | undefined;
			const win = view?.containerEl?.ownerDocument.defaultView;
			if (win) this.attach(win);
			if (leaf.view instanceof MarkdownView && view?.previewMode) this.wrapCommands(Object.getPrototypeOf(view.previewMode) as object);
		});
	}

	/** Removes every listener and undoes the wrappers. One another plugin has wrapped since stays
	 * in place and only passes the call through. */
	dispose(): void {
		this.disposed = true;
		for (const undo of this.windows.values()) undo();
		this.windows.clear();
		for (const undo of this.wrapped.values()) undo();
		this.wrapped.clear();
	}

	private paneWhere(wanted: (view: MarkdownView) => boolean): MarkdownView | null {
		let found: MarkdownView | null = null;
		this.deps.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (!found && view instanceof MarkdownView && view.getMode() === "preview" && wanted(view)) found = view;
		});
		return found;
	}

	private passOnSince(view: MarkdownView, before: ReadonlySet<number>): void {
		try {
			const after = pageFoldLines((view.previewMode as unknown as PreviewMode).renderer);
			if (after) passOn(view, foldDifference(before, after));
		} catch (err) {
			console.error("persistent-folded-state: passing on a Reading view fold failed", err);
		}
	}

	private wrapCommands(proto: object): void {
		if (this.wrapped.has(proto)) return;
		const target = proto as Partial<Record<(typeof COMMANDS)[number], Command>>;
		const undos: (() => void)[] = [];
		for (const name of COMMANDS) {
			const original = target[name];
			if (typeof original !== "function") continue;
			const own = Object.prototype.hasOwnProperty.call(target, name);
			const around = (preview: PreviewMode, run: () => unknown): unknown => {
				const view = this.disposed ? null : this.paneWhere((pane) => (pane.previewMode as unknown) === preview);
				const before = view && pageFoldLines(preview.renderer);
				const result = run();
				if (view && before) this.passOnSince(view, before);
				return result;
			};
			const wrapper: Command = function (this: PreviewMode, ...args: unknown[]): unknown {
				return around(this, () => original.apply(this, args));
			};
			target[name] = wrapper;
			undos.push(() => {
				if (target[name] !== wrapper) return;
				if (own) target[name] = original;
				else delete target[name];
			});
		}
		this.wrapped.set(proto, () => undos.forEach((undo) => undo()));
	}
}
