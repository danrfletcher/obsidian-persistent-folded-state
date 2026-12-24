/**
 * Folded blocks that Obsidian opens to show a find match, a search result or a link's target.
 * That is not the user's unfold.
 *
 * Obsidian (1.15.1) sends such an unfold in one transaction with the highlight: one effect whose
 * value is an array of mark-decoration ranges. `highlightRanges` recognises it by that shape, so
 * that src/fold-recorder.ts can leave its unfolds alone. A removed highlight sends a function,
 * not an array. If the shape ever changes nothing is recognised, and the unfold is the user's.
 *
 * Each pane also keeps a list of the blocks its highlights have reached, which the open pass and
 * its native-restore guard leave open. It is built from the marked ranges, not from the unfolds:
 * Obsidian may have restored no fold, and then there is nothing to unfold. It is kept per
 * `EditorView`, outside the `ViewPlugin` instance, is moved through every change to the text, and
 * is dropped when the pane shows another note. src/editor-watcher.ts feeds it.
 *
 * No Obsidian, DOM, file or network imports.
 */
import type { ChangeDesc, Text, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { buildAnchors, type AnchoredBlock } from "./anchors";
import { blockStartingIn, contentsOf, diffChange, someSurvives } from "./note-track";

export interface MarkedRange {
	from: number;
	to: number;
}

/** The note a pane shows. Obsidian keeps one object per file and changes its path on a rename. */
export interface ShownNote {
	path: string;
}

/** A listed block, held by its place: the span of its first line, and what it held. */
interface Listed {
	from: number;
	lineTo: number;
	contents: string;
}

interface PaneList {
	note: ShownNote;
	/** The text the places are right for. */
	doc: Text;
	blocks: Listed[];
}

const paneLists = new WeakMap<EditorView, PaneList>();
const structures = new WeakMap<Text, AnchoredBlock[]>();

/** The blocks of `doc`, read once however many highlights and checks ask about it. */
function blocksOf(doc: Text): AnchoredBlock[] {
	let blocks = structures.get(doc);
	if (!blocks) structures.set(doc, (blocks = buildAnchors(doc.toString())));
	return blocks;
}

function isMarkRange(item: unknown): item is MarkedRange {
	const range = item as { from?: unknown; to?: unknown; value?: { spec?: { class?: unknown } | null } | null } | null | undefined;
	return typeof range?.from === "number" && typeof range.to === "number" && typeof range.value?.spec?.class === "string";
}

/** The ranges `tr` highlights; empty when it is not a highlight. Any class name counts. */
export function highlightRanges(tr: Transaction): MarkedRange[] {
	const ranges: MarkedRange[] = [];
	for (const effect of tr.effects) {
		const value: unknown = effect.value;
		if (!Array.isArray(value)) continue;
		for (const item of value) if (isMarkRange(item)) ranges.push({ from: item.from, to: item.to });
	}
	return ranges;
}

/** The blocks whose fold range (the end of the first line to the end of the last) overlaps one
 * of `ranges`, by Obsidian's own rule: a range that only touches a fold does not open it. */
export function blocksOverlapping(doc: Text, blocks: readonly AnchoredBlock[], ranges: readonly MarkedRange[]): AnchoredBlock[] {
	return blocks.filter(({ range }) => {
		if (range.endLine <= range.startLine || range.endLine > doc.lines) return false;
		const from = doc.line(range.startLine).to;
		const to = doc.line(range.endLine).to;
		return ranges.some((marked) => marked.from < to && marked.to > from);
	});
}

function listed(doc: Text, block: AnchoredBlock): Listed {
	const line = doc.line(block.range.startLine);
	return { from: line.from, lineTo: line.to, contents: contentsOf(doc, block.range) };
}

/** Moves the list's places through `changes`, which lead to `doc`. A block whose first line has
 * nothing left is dropped. */
function move(list: PaneList, changes: ChangeDesc, doc: Text): void {
	list.blocks = list.blocks
		.filter((block) => someSurvives(changes, block.from, block.lineTo))
		.map((block) => ({ from: changes.mapPos(block.from, -1), lineTo: changes.mapPos(block.lineTo, 1), contents: block.contents }));
	list.doc = doc;
}

/** Makes the list's places right for `doc`, after a change nobody reported (a new editor state). */
function catchUp(list: PaneList, doc: Text): void {
	if (list.doc !== doc && !list.doc.eq(doc)) move(list, diffChange(list.doc, doc), doc);
}

/** The listed blocks as they are in `doc`, by first line. */
function resolve(list: PaneList, doc: Text, blocks: readonly AnchoredBlock[]): Map<number, AnchoredBlock> {
	catchUp(list, doc);
	const found = new Map<number, AnchoredBlock>();
	for (const entry of list.blocks) {
		const block = blockStartingIn(entry.from, entry.lineTo, entry.contents, doc, blocks);
		if (block) found.set(block.range.startLine, block);
	}
	return found;
}

/** `view` now shows `note` (or no Markdown note): the list of any other note is dropped. */
export function keepHighlights(view: EditorView, note: ShownNote | null): void {
	const list = paneLists.get(view);
	if (!list) return;
	if (note && (list.note === note || list.note.path === note.path)) list.note = note;
	else paneLists.delete(view);
}

/** A change to the pane's text, typed or not. */
export function moveHighlights(view: EditorView, tr: Transaction): void {
	const list = paneLists.get(view);
	if (!list || !tr.docChanged) return;
	catchUp(list, tr.startState.doc);
	move(list, tr.changes, tr.newDoc);
}

/** `ranges` were highlighted in `doc`, the pane's text, on `note`. */
export function listHighlighted(view: EditorView, note: ShownNote, doc: Text, ranges: readonly MarkedRange[]): void {
	keepHighlights(view, note);
	const blocks = blocksOf(doc);
	const list = paneLists.get(view);
	const all = list ? resolve(list, doc, blocks) : new Map<number, AnchoredBlock>();
	for (const block of blocksOverlapping(doc, blocks, ranges)) all.set(block.range.startLine, block);
	if (all.size > 0) paneLists.set(view, { note, doc, blocks: [...all.values()].map((block) => listed(doc, block)) });
}

/** The user has folded the blocks starting on `lines` of `doc`: they leave the list. */
export function unlistHighlighted(view: EditorView, doc: Text, lines: readonly number[]): void {
	const list = paneLists.get(view);
	if (!list || lines.length === 0) return;
	const all = resolve(list, doc, blocksOf(doc));
	for (const line of lines) all.delete(line);
	list.blocks = [...all.values()].map((block) => listed(doc, block));
}

/** The first line of every listed block of the pane's text now. `blocks`, when the caller has
 * them, are that text's blocks. */
export function highlightedLines(view: EditorView, blocks?: readonly AnchoredBlock[]): ReadonlySet<number> {
	const list = paneLists.get(view);
	if (!list || list.blocks.length === 0) return new Set();
	const doc = view.state.doc;
	return new Set(resolve(list, doc, blocks ?? blocksOf(doc)).keys());
}
