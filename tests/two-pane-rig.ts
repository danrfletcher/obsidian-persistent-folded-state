/**
 * The shared rig for the two-pane and waiting-fold tests: real `EditorView`s on one `FoldStore`,
 * each with its own `createEditorWatcher` call, and a port of how Obsidian 1.15.1 copies typing
 * into a note's other panes: 10 ms after a change, each other pane on the note is given one
 * smallest change to the same text, with `userEvent: "set"`. An outside write reaches every pane
 * on the note the same way. Needs vitest fake timers.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { Annotation, EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, unfoldEffect } from "@codemirror/language";
import { editorInfoField } from "./mocks/obsidian";
import { buildAnchors, parseAnchor } from "../src/anchors";
import type { DiagnosticEntry } from "../src/diagnostic-log";
import { createEditorWatcher } from "../src/editor-watcher";
import { OWN_FOLD_ANNOTATION } from "../src/fold-recorder";
import { FoldStore } from "../src/fold-store";
import { liveFoldedLineRanges } from "../src/live-folds";
import { restoreOnOpen } from "../src/open-restore";

export const PATH = "Garden.md";
export const NOTE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "two-panes.md"), "utf8");

/** Marks a change the rig delivered, so it is not copied back. */
const delivered = Annotation.define<boolean>();

export interface Pane {
	view: EditorView;
	/** What the pane's `editorInfoField` names; change `file` to move the pane to another note. */
	info: { file: { path: string; extension: string } };
	/** The texts `onSettledNonUserChange` was called with: one per restore pass started. */
	settled: string[];
	/** The first line of every block the plugin itself folded in this pane, in order. */
	applied: number[];
	closed: boolean;
}

export async function makeRig() {
	let saved: unknown = null;
	const store = new FoldStore({
		loadData: async () => structuredClone(saved),
		saveData: async (data) => {
			saved = structuredClone(data);
		},
	});
	await store.load();
	const log: DiagnosticEntry[] = [];
	const panes: Pane[] = [];
	/** Each note's text as last saved by a closing pane. */
	const disk = new Map<string, string>();

	function deliver(pane: Pane, text: string): void {
		const old = pane.view.state.doc.toString();
		if (pane.closed || old === text) return;
		let head = 0;
		while (head < old.length && old[head] === text[head]) head++;
		let tail = 0;
		while (tail < Math.min(old.length, text.length) - head && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
		pane.view.dispatch({
			changes: { from: head, to: old.length - tail, insert: text.slice(head, text.length - tail) },
			annotations: [Transaction.userEvent.of("set"), delivered.of(true)],
		});
	}

	interface OpenOptions {
		path?: string;
		text?: string;
		cursor?: number;
		/** Run the open pass, as main.ts does on `file-open`. */
		restore?: boolean;
	}

	/** Opens a pane. Its text is `text`, else that of an open pane on the note, else what the
	 * last pane on it closed with, else `NOTE`. */
	async function open({ path = PATH, text, cursor = 0, restore = false }: OpenOptions = {}): Promise<Pane> {
		const sibling = panes.find((p) => !p.closed && p.info.file.path === path);
		const doc = text ?? sibling?.view.state.doc.toString() ?? disk.get(path) ?? NOTE;
		const info = { file: { path, extension: "md" } };
		const pane = { info, settled: [] as string[], applied: [] as number[], closed: false } as Pane;
		const watcher = createEditorWatcher({
			store,
			window,
			diagnosticLog: (entry) => log.push(entry),
			onSettledNonUserChange: (_path, settledText) => pane.settled.push(settledText),
		});
		const listener = EditorView.updateListener.of((update) => {
			for (const tr of update.transactions) {
				if (tr.annotation(OWN_FOLD_ANNOTATION)) {
					for (const effect of tr.effects) {
						if (effect.is(foldEffect)) pane.applied.push(tr.state.doc.lineAt(effect.value.from).number);
					}
				}
				if (!tr.docChanged || tr.annotation(delivered)) continue;
				window.setTimeout(() => {
					for (const other of panes) {
						if (other !== pane && other.info.file.path === pane.info.file.path) deliver(other, pane.view.state.doc.toString());
					}
				}, 10);
			}
		});
		pane.view = new EditorView({
			state: EditorState.create({
				doc,
				selection: { anchor: cursor },
				extensions: [codeFolding(), watcher, listener, editorInfoField.init(() => info)],
			}),
			parent: document.body,
		});
		panes.push(pane);
		if (restore) {
			const done = restoreOnOpen(pane.view, path, doc, { store, window, guardDelaysMs: [] });
			await vi.advanceTimersByTimeAsync(1_000);
			await done;
		}
		return pane;
	}

	function close(pane: Pane): void {
		pane.closed = true;
		disk.set(pane.info.file.path, pane.view.state.doc.toString());
		pane.view.destroy();
		pane.view.dom.remove();
	}

	return {
		store,
		log,
		open,
		close,
		/** Closes every pane on `path` and opens one again, with the open pass. */
		async reopen(path = PATH): Promise<Pane> {
			const on = panes.filter((p) => !p.closed && p.info.file.path === path);
			on.forEach(close);
			return open({ path, restore: true });
		},
		/** An outside write: every pane on `path` is given `text`. */
		write(text: string, path = PATH): void {
			for (const pane of panes) if (pane.info.file.path === path) deliver(pane, text);
		},
		/** "parent/child" text of every stored active fold, sorted. */
		named(path = PATH): string[] {
			return (store.get(path)?.folds ?? [])
				.map((raw) => parseAnchor(raw)!)
				.map((a) => [...a.parentChain.map((p) => p.text), a.text].join("/"))
				.sort();
		},
		closeAll(): void {
			panes.filter((p) => !p.closed).forEach(close);
		},
	};
}

export type Rig = Awaited<ReturnType<typeof makeRig>>;

/** The number of the first line that contains `text`. */
export function lineOf(pane: Pane, text: string): number {
	const index = pane.view.state.doc.toString().split("\n").findIndex((line) => line.includes(text));
	if (index < 0) throw new Error(`no line holds ${JSON.stringify(text)}`);
	return index + 1;
}

export function rangeOf(pane: Pane, text: string | number): { from: number; to: number } {
	const doc = pane.view.state.doc;
	const line = typeof text === "number" ? text : lineOf(pane, text);
	const block = buildAnchors(doc.toString()).find((b) => b.range.startLine === line);
	if (!block) throw new Error(`no block starts on line ${line}`);
	return { from: doc.line(line).to, to: doc.line(block.range.endLine).to };
}

/** The user's own fold and unfold of the block on a line (by its number or its text). */
export const fold = (pane: Pane, line: string | number): void => pane.view.dispatch({ effects: foldEffect.of(rangeOf(pane, line)) });
export const unfold = (pane: Pane, line: string | number): void => pane.view.dispatch({ effects: unfoldEffect.of(rangeOf(pane, line)) });

export function type(pane: Pane, from: number, to: number, insert: string): void {
	pane.view.dispatch({ changes: { from, to, insert }, annotations: Transaction.userEvent.of("input.type") });
}

/** Types `replacement` over `old`, where it first appears. */
export function retype(pane: Pane, old: string, replacement: string): void {
	const from = pane.view.state.doc.toString().indexOf(old);
	if (from < 0) throw new Error(`no text ${JSON.stringify(old)}`);
	type(pane, from, from + old.length, replacement);
}

/** Puts the cursor at the end of the line that holds `text`. */
export function cursorTo(pane: Pane, text: string): void {
	pane.view.dispatch({ selection: { anchor: pane.view.state.doc.line(lineOf(pane, text)).to } });
}

export const foldedLines = (pane: Pane): number[] => liveFoldedLineRanges(pane.view.state).map((r) => r.startLine);
