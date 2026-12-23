/**
 * E6: a 600-fold document restores all 600, the matcher's paced yielding actually happens (not
 * just a paper no-op default), and a keystroke dispatched mid-match is handled immediately
 * rather than blocked behind it. Real `EditorState`/`EditorView` through the plugin's own
 * extension, same shape as tests/integration/restore-cm6.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldedRanges } from "@codemirror/language";
import { editorInfoField } from "../mocks/obsidian";
import { FoldStore } from "../../src/fold-store";
import { createEditorWatcher } from "../../src/editor-watcher";
import type { FileFoldRecord } from "../../src/types";

const NOTE_PATH = "Large.md";
const HEADING_COUNT = 600;

/** An intro line first, so a cursor at the start of the note is inside no heading (G13). */
function headingLines(suffix: string): string[] {
	const lines: string[] = ["intro"];
	for (let i = 1; i <= HEADING_COUNT; i++) {
		lines.push(`## Heading ${i} ${suffix}`, `body for ${i}`);
	}
	return lines;
}

const BEFORE = headingLines("original").join("\n");
// Every heading is reworded (forces the positional tier, not the no-comparison exact tier) but
// stays at the same sibling index/indent, so each one still has exactly one eligible candidate.
const AFTER = headingLines("renamed").join("\n");

function storedAnchorsSeed(): Record<string, unknown>[] {
	const anchors: Record<string, unknown>[] = [];
	for (let i = 1; i <= HEADING_COUNT; i++) {
		anchors.push({ kind: "heading", indent: 0, text: `heading ${i} original`, siblingIndex: i - 1, parentChain: [] });
	}
	return anchors;
}

async function makeStore(seed: Record<string, FileFoldRecord>): Promise<FoldStore> {
	let stored: unknown = { version: 1, files: seed };
	const store = new FoldStore({
		loadData: async () => stored,
		saveData: async (data) => {
			stored = data;
		},
	});
	await store.load();
	return store;
}

function makeView(store: FoldStore, doc: string, matcherOptions?: Parameters<typeof createEditorWatcher>[0]["matcherOptions"]): EditorView {
	const watcher = createEditorWatcher({ store, window, matcherOptions });
	const state = EditorState.create({
		doc,
		selection: { anchor: 0 },
		extensions: [codeFolding(), watcher, editorInfoField.init(() => ({ file: { path: NOTE_PATH, extension: "md" } }))],
	});
	return new EditorView({ state, parent: document.body });
}

function liveFoldedLineRanges(view: EditorView): { startLine: number; endLine: number }[] {
	const ranges: { startLine: number; endLine: number }[] = [];
	foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => {
		ranges.push({ startLine: view.state.doc.lineAt(from).number, endLine: view.state.doc.lineAt(to).number });
	});
	return ranges;
}

/** Waits for the restore pass to finish: its last step folds the matched blocks, after its last
 * yield, so the pass is over once the folds are there. */
async function settle(view: EditorView): Promise<void> {
	await vi.waitFor(() => expect(liveFoldedLineRanges(view)).toHaveLength(HEADING_COUNT), { timeout: 30_000, interval: 50 });
}

/** The numbers of the headings now folded (heading i starts on line 2i, after the intro line). */
function foldedHeadings(view: EditorView): Set<number> {
	return new Set(liveFoldedLineRanges(view).map((range) => range.startLine / 2));
}

describe("restore-large (E6): a 600-fold document", () => {
	afterEach(() => {
		document.body.replaceChildren();
	});

	it("folds all 600 and yields while doing it", async () => {
		const seed: Record<string, FileFoldRecord> = { [NOTE_PATH]: { contentHash: "x", folds: storedAnchorsSeed(), dormant: [] } };
		const store = await makeStore(seed);

		let yieldCount = 0;
		const view = makeView(store, BEFORE, {
			yieldForWork: () => {
				yieldCount++;
				return new Promise((resolve) => window.setTimeout(resolve, 0));
			},
			// Small enough that a 600-heading pass yields many times.
			workUnitsPerYield: 20_000,
		});

		view.dispatch({
			changes: { from: 0, to: view.state.doc.length, insert: AFTER },
			annotations: Transaction.userEvent.of("set"),
			selection: { anchor: 0 }, // the intro line
		});

		await settle(view);

		expect(foldedHeadings(view).size).toBe(HEADING_COUNT);
		// Yielding actually happened — not just the pure module's own no-op default.
		expect(yieldCount).toBeGreaterThan(0);
	}, 60_000);

	it("a keystroke dispatched mid-match is applied immediately, not blocked behind the matching loop", async () => {
		const seed: Record<string, FileFoldRecord> = { [NOTE_PATH]: { contentHash: "x", folds: storedAnchorsSeed(), dormant: [] } };
		const store = await makeStore(seed);

		let keystrokeDispatched = false;
		let keystrokeAppliedImmediately = false;
		const view = makeView(store, BEFORE, {
			yieldForWork: () => {
				if (!keystrokeDispatched) {
					keystrokeDispatched = true;
					// Simulates the user typing while the match is still working through the
					// large anchor set — a real dispatch to the same view, not a stub.
					view.dispatch({ changes: { from: 0, to: 0, insert: "X" }, annotations: Transaction.userEvent.of("input.type") });
					keystrokeAppliedImmediately = view.state.doc.toString().startsWith("X");
				}
				return new Promise((resolve) => window.setTimeout(resolve, 0));
			},
			workUnitsPerYield: 20_000,
		});

		view.dispatch({
			changes: { from: 0, to: view.state.doc.length, insert: AFTER },
			annotations: Transaction.userEvent.of("set"),
		});

		await settle(view);

		expect(keystrokeDispatched).toBe(true); // sanity: the mid-match hook actually ran
		expect(keystrokeAppliedImmediately).toBe(true);
		// R1: the keystroke only inserted one character at offset 0 — no line was added or
		// removed — so every matched candidate's line range maps forward through it unchanged,
		// and the restore still dispatches normally instead of being silently dropped (the
		// bug this test used to assert as correct).
		expect(foldedHeadings(view).size).toBe(HEADING_COUNT);
	}, 60_000);
});
