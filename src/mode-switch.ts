/**
 * A trip from Reading view back to the editor keeps the editor's folds and the Properties block.
 *
 * On the way back Obsidian's private `MarkdownView.setMode` (read in 1.15.1) hands the page's fold
 * list, often empty, to the editor: it unfolds everything and folds only what the page listed, in
 * untagged transactions that look like the user's own, then sets the Properties block from the
 * same list. `installModeSwitch` wraps `setMode` for that one direction. While the original runs,
 * the pane's editor is marked: the watcher (src/editor-watcher.ts) treats no fold effect of a
 * marked editor as the user's and hands the unfolds to this file (`seeModeSwitch`), which puts
 * exactly those ranges back before `setMode` returns. No matcher, store or `foldable` is involved,
 * and the Reading view page is never touched.
 *
 * The whole Reading view to editor switch runs in one synchronous task, so the mark is cleared and
 * the folds are put back without awaiting the returned promise, which is passed through unchanged.
 */
import { foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import type { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { diagnosticEntry, reportDiagnostic, type DiagnosticSink } from "./diagnostic-log";
import { OWN_FOLD_ANNOTATION } from "./fold-recorder";

interface Range {
	from: number;
	to: number;
}

/** The private members of a `MarkdownView` that the wrapper reads. All may be missing. */
interface SwitchingView {
	editor?: { cm?: EditorView };
	getMode?: () => string;
	metadataEditor?: { collapsed?: boolean; setCollapse?: (collapsed: boolean, save: boolean) => void };
	onMarkdownFold?: () => void;
}

type SetMode = (this: SwitchingView, ...args: unknown[]) => unknown;

/** The marked editors, each with the ranges unfolded in it since it was marked. */
const marked = new WeakMap<EditorView, Range[]>();

/** True while `view`'s editor is being switched to from Reading view: the fold effects of
 * `transactions` are then Obsidian's, and the ranges they unfold are kept to be put back. */
export function seeModeSwitch(view: EditorView, transactions: readonly Transaction[]): boolean {
	const unfolded = marked.get(view);
	if (!unfolded) return false;
	for (const tr of transactions) {
		for (const effect of tr.effects) if (effect.is(unfoldEffect)) unfolded.push(effect.value);
	}
	return true;
}

/** One transaction, tagged as the plugin's own: unfolds what is live, then folds `ranges`. */
function putBack(cm: EditorView, ranges: readonly Range[]): void {
	if (ranges.length === 0) return;
	const live: Range[] = [];
	foldedRanges(cm.state).between(0, cm.state.doc.length, (from, to) => {
		live.push({ from, to });
	});
	cm.dispatch({
		effects: [
			...live.map((range) => unfoldEffect.of(range)),
			...[...ranges].sort((a, b) => a.from - b.from || a.to - b.to).map((range) => foldEffect.of(range)),
		],
		annotations: OWN_FOLD_ANNOTATION.of(true),
	});
}

/** Sets the Properties block back to `collapsed`, after the folds, so that the fold record
 * Obsidian saves in `onMarkdownFold` holds both. */
function putBackProperties(view: SwitchingView, collapsed: boolean | undefined): void {
	const properties = view.metadataEditor;
	if (collapsed === undefined || typeof properties?.setCollapse !== "function" || typeof view.onMarkdownFold !== "function") return;
	if (properties.collapsed === collapsed) return;
	properties.setCollapse(collapsed, false);
	view.onMarkdownFold();
}

/**
 * Wraps `proto.setMode` and returns the undo, which restores the original if `setMode` is still
 * this wrapper, and otherwise (another plugin wrapped it since) leaves it as a pass-through. With
 * no `setMode` to wrap, nothing is changed and one `mode-switch` / `gave-up` line is logged.
 */
export function installModeSwitch(proto: object, diagnosticLog?: DiagnosticSink): () => void {
	const target = proto as { setMode?: SetMode };
	const original = target.setMode;
	if (typeof original !== "function") {
		const none = { folds: 0, dormant: 0 };
		reportDiagnostic(
			diagnosticLog,
			diagnosticEntry({ path: "", pass: "mode-switch", outcome: "gave-up", editorLen: -1, before: none, after: none }),
		);
		return () => {};
	}

	let active = true;
	const wrapper: SetMode = function (this: SwitchingView, ...args: unknown[]): unknown {
		const cm = this.editor?.cm;
		const mode = args[0] as { type?: unknown } | null | undefined;
		if (!active || !cm || this.getMode?.() !== "preview" || mode?.type !== "source") return original.apply(this, args);

		const collapsed = this.metadataEditor?.collapsed;
		const unfolded: Range[] = [];
		marked.set(cm, unfolded);
		try {
			return original.apply(this, args);
		} finally {
			marked.delete(cm);
			// Never replaces the original's result or error.
			try {
				putBack(cm, unfolded);
				putBackProperties(this, collapsed);
			} catch (err) {
				console.error("persistent-folded-state: putting folds back after Reading view failed", err);
			}
		}
	};
	target.setMode = wrapper;

	return () => {
		active = false;
		if (target.setMode === wrapper) target.setMode = original;
	};
}
