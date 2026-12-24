/**
 * The rig for the interrupted-pass tests: the real plugin (its own editor watcher, `file-open`
 * handler, load waits and saved data) over the mock app, with both restore passes held at the
 * matcher's first pacing yield until the test lets them go. Needs vitest fake timers.
 */
import { vi } from "vitest";
import { EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, foldedRanges, unfoldEffect } from "@codemirror/language";
import { App, editorInfoField, MarkdownView, Editor as MockEditor, TFile, Vault, Workspace } from "./mocks/obsidian";
import type { PluginManifest } from "obsidian";
import PersistentFoldedStatePlugin from "../src/main";
import { anchorKey, buildAnchors, parseAnchor, type Anchor } from "../src/anchors";
import { OWN_FOLD_ANNOTATION } from "../src/fold-recorder";
import { hashText } from "../src/fold-store";
import { liveFoldedLineRanges } from "../src/live-folds";
import type { FileFoldRecord, StoredAnchor } from "../src/types";

export const BIG = "Big.md";
export const OTHER = "Other.md";
const LOG_PATH = ".obsidian/plugins/persistent-folded-state/diagnostic-log.jsonl";

export interface Saved {
	version: number;
	files: Record<string, FileFoldRecord>;
}

/** Holds every pacing yield while `held`. */
export function makeGate() {
	const gate = {
		held: true,
		yields: 0,
		waiting: [] as (() => void)[],
		yieldForWork: (): Promise<void> | void => {
			gate.yields++;
			if (!gate.held) return;
			return new Promise<void>((resolve) => gate.waiting.push(resolve));
		},
		/** Lets the passes now waiting go on to their next yield. */
		async step(): Promise<void> {
			gate.waiting.splice(0).forEach((resolve) => resolve());
			await vi.advanceTimersByTimeAsync(0);
		},
		/** Lets everything run to the end, the guard's checks included. */
		async release(): Promise<void> {
			gate.held = false;
			await gate.step();
			await vi.advanceTimersByTimeAsync(2_000);
		},
	};
	return gate;
}

/** The stored folds of `text` whose own text is one of `texts`, in that order. */
export function anchorsOf(text: string, texts: readonly string[]): Anchor[] {
	const blocks = buildAnchors(text);
	return texts.map((wanted) => {
		const block = blocks.find((b) => b.anchor.text === wanted);
		if (!block) throw new Error(`no block ${wanted}`);
		return block.anchor;
	});
}

export function record(text: string, folded: readonly string[], dormant: readonly StoredAnchor[] = []): FileFoldRecord {
	return { contentHash: hashText(text), folds: anchorsOf(text, folded) as unknown as StoredAnchor[], dormant: [...dormant] };
}

export function lineOf(view: EditorView, text: string): number {
	const index = view.state.doc.toString().split("\n").findIndex((line) => line.endsWith(text));
	if (index < 0) throw new Error(`no line ends ${text}`);
	return index + 1;
}

export function rangeOf(view: EditorView, text: string): { from: number; to: number } {
	const doc = view.state.doc;
	const line = lineOf(view, text);
	const block = buildAnchors(doc.toString()).find((b) => b.range.startLine === line);
	if (!block) throw new Error(`no block starts on line ${line}`);
	return { from: doc.line(line).to, to: doc.line(block.range.endLine).to };
}

/** The user's own fold. */
export const fold = (view: EditorView, text: string): void => view.dispatch({ effects: foldEffect.of(rangeOf(view, text)) });

/** The user's own unfold. A block not folded on screen is first folded the way Obsidian's native
 * restore would (which the plugin does not record). */
export function unfold(view: EditorView, text: string): void {
	const range = rangeOf(view, text);
	let folded = false;
	foldedRanges(view.state).between(range.from, range.to, (from) => {
		if (from === range.from) folded = true;
	});
	if (!folded) view.dispatch({ effects: foldEffect.of(range), annotations: OWN_FOLD_ANNOTATION.of(true) });
	view.dispatch({ effects: unfoldEffect.of(range) });
}

/** The user types `insert` at the start of line `line`. */
export function type(view: EditorView, line: number, insert: string): void {
	view.dispatch({ changes: { from: view.state.doc.line(line).from, insert }, annotations: Transaction.userEvent.of("input.type") });
}

/** What each folded line says, without its list or heading marker. */
export function foldedTexts(view: EditorView): string[] {
	return liveFoldedLineRanges(view.state)
		.map((range) => view.state.doc.line(range.startLine).text.replace(/^\s*(- \[.\] |- |#+ )/, ""))
		.sort();
}

export interface PluginRigOptions {
	/** The saved data the plugin loads. */
	files?: Record<string, FileFoldRecord>;
	guardDelaysMs?: readonly number[];
	/** Saved data shared with an earlier instance. */
	disk?: { data: Saved | null; saves: number };
	held?: boolean;
	/** Run on the app before the plugin loads: what is already open then. */
	beforeLoad?: (app: App) => void;
}

export async function makePluginRig({ files = {}, guardDelaysMs = [50, 200], disk, held = true, beforeLoad }: PluginRigOptions = {}) {
	const saved = disk ?? { data: { version: 1, files: structuredClone(files) }, saves: 0 };
	const app = new App();
	const vault = app.vault as unknown as Vault;
	const workspace = app.workspace as unknown as Workspace;
	const manifest = { id: "persistent-folded-state", version: "0.0.0" } as PluginManifest;
	const plugin = new PersistentFoldedStatePlugin(app as never, manifest);
	plugin.loadData = async () => structuredClone(saved.data);
	plugin.saveData = async (data: unknown) => {
		saved.saves++;
		saved.data = structuredClone(data) as Saved;
	};
	const gate = makeGate();
	gate.held = held;
	plugin.guardDelaysMs = guardDelaysMs;
	plugin.matcherOptions = { workUnitsPerYield: 1, yieldForWork: gate.yieldForWork };
	const register = vi.spyOn(plugin, "registerEditorExtension");
	beforeLoad?.(app);
	await plugin.onload();
	const watcher = register.mock.calls[0][0] as Extension;
	const sets = vi.spyOn(plugin.store, "set");

	const panes = new Map<EditorView, { file: TFile; leaf: MarkdownView }>();

	function stateFor(path: string, text: string, view: () => EditorView): EditorState {
		return EditorState.create({
			doc: text,
			selection: { anchor: 0 },
			extensions: [codeFolding(), watcher, editorInfoField.init(() => ({ file: panes.get(view())?.file ?? new TFile(path) }))],
		});
	}

	/** A pane on `path` showing `text`, which is also what the disk holds. No open pass. */
	function makePane(path: string, text: string): EditorView {
		vault.setContent(path, text);
		const file = new TFile(path);
		let view: EditorView | null = null;
		const state = EditorState.create({
			doc: text,
			selection: { anchor: 0 },
			extensions: [codeFolding(), watcher, editorInfoField.init(() => ({ file }))],
		});
		view = new EditorView({ state, parent: document.body });
		const leaf = new MarkdownView();
		leaf.file = file;
		leaf.editor = new MockEditor(view);
		panes.set(view, { file, leaf });
		return view;
	}

	/** Obsidian's `file-open` for the pane: the open pass. */
	async function fileOpen(view: EditorView): Promise<void> {
		const { file, leaf } = panes.get(view)!;
		leaf.file = file;
		workspace.addLeaf(leaf);
		workspace.setActiveView(leaf);
		workspace.trigger("file-open", file);
		await vi.advanceTimersByTimeAsync(1_000);
	}

	/** The pane's editor is given another note, as Obsidian does (`EditorView.setState`). */
	function switchTo(view: EditorView, path: string, text: string): void {
		vault.setContent(path, text);
		const pane = panes.get(view)!;
		pane.file = new TFile(path);
		pane.leaf.file = pane.file;
		view.setState(stateFor(path, text, () => view));
	}

	/** Another program writes the note: the pane gets one smallest change, marked `set`. */
	async function outsideWrite(view: EditorView, text: string): Promise<void> {
		const path = panes.get(view)!.file.path;
		vault.setContent(path, text);
		deliver(view, text);
		await vi.advanceTimersByTimeAsync(1_000);
	}

	function deliver(view: EditorView, text: string): void {
		const old = view.state.doc.toString();
		let head = 0;
		while (head < old.length && old[head] === text[head]) head++;
		let tail = 0;
		while (tail < Math.min(old.length, text.length) - head && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
		view.dispatch({ changes: { from: head, to: old.length - tail, insert: text.slice(head, text.length - tail) }, annotations: Transaction.userEvent.of("set") });
	}

	const stored = (path = BIG): string[] =>
		(plugin.store.get(path)?.folds ?? []).map((raw) => parseAnchor(raw)!.text).sort();
	const dormant = (path = BIG): string[] =>
		(plugin.store.get(path)?.dormant ?? []).map((raw) => parseAnchor(raw)!.text).sort();

	/** The `pass outcome` of every log line written. */
	async function logged(): Promise<string[]> {
		await plugin.diagnosticLog?.drain();
		return (vault.adapter.files.get(LOG_PATH) ?? "")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as { pass: string; outcome: string })
			.map((line) => `${line.pass} ${line.outcome}`);
	}

	/** Whether every stored active fold names a block of `text`. */
	const keysFit = (text: string, path = BIG): boolean => {
		const keys = new Set(buildAnchors(text).map((block) => anchorKey(block.anchor)));
		return (plugin.store.get(path)?.folds ?? []).every((raw) => keys.has(anchorKey(parseAnchor(raw)!)));
	};

	const leafOf = (view: EditorView): MarkdownView => panes.get(view)!.leaf;

	return { app, vault, plugin, gate, sets, saved, makePane, leafOf, fileOpen, switchTo, outsideWrite, deliver, stored, dormant, logged, keysFit };
}

export type PluginRig = Awaited<ReturnType<typeof makePluginRig>>;
