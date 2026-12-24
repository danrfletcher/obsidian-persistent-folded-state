/**
 * `finishEntries` (src/fold-restorer.ts), the record both restore passes end by writing: the
 * matched record, moved through what was typed while the pass matched, with the user's folds and
 * unfolds made meanwhile applied in order.
 */
import { describe, expect, it } from "vitest";
import { ChangeSet, EditorState, Transaction, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, unfoldEffect } from "@codemirror/language";
import { editorInfoField } from "../mocks/obsidian";
import { anchorKey, buildAnchors, parseAnchor, type AnchoredBlock } from "../../src/anchors";
import { createEditorWatcher } from "../../src/editor-watcher";
import { finishEntries, type PassStep } from "../../src/fold-restorer";
import { FoldStore, hashText } from "../../src/fold-store";
import { NoteTrack } from "../../src/note-track";
import type { FileFoldRecord, StoredAnchor } from "../../src/types";
import { largeNote, render, seededRandom } from "../fixtures/large-note";

const NOTE = largeNote(31, 8, 2);
const TEXT = render(NOTE);
const HASH = hashText(TEXT);
const PATH = "Note.md";

const doc = (text: string = TEXT): Text => EditorState.create({ doc: text }).doc;

function blockOf(text: Text, wanted: string): AnchoredBlock {
	const block = buildAnchors(text.toString()).find((b) => b.anchor.text === wanted);
	if (!block) throw new Error(`no block ${wanted}`);
	return block;
}

function recordOf(folded: readonly number[], dormant: readonly number[] = []): FileFoldRecord {
	const anchor = (i: number) => blockOf(doc(), NOTE.tasks[i]).anchor as unknown as StoredAnchor;
	return { contentHash: "old", folds: folded.map(anchor), dormant: dormant.map(anchor) };
}

const texts = (entries: readonly StoredAnchor[]): string[] => entries.map((raw) => parseAnchor(raw)!.text).sort();
const tasks = (...indexes: number[]): string[] => indexes.map((i) => NOTE.tasks[i]).sort();

function typing(before: Text, from: number, to: number, insert: string): { step: PassStep; after: Text } {
	const changes = ChangeSet.of({ from, to, insert }, before.length);
	return { step: { changes }, after: changes.apply(before) };
}

const action = (on: Text, folded: boolean, task: number, name = NOTE.tasks[task]): PassStep => ({ doc: on, ops: [{ folded, block: blockOf(on, name) }] });

describe("finishEntries on plain values", () => {
	it("with nothing done meanwhile it keeps the entries and hashes the text", () => {
		const result = finishEntries(recordOf([1, 3], [5]), doc(), [], doc());
		expect(texts(result.folds)).toEqual(tasks(1, 3));
		expect(texts(result.dormant)).toEqual(tasks(5));
		expect(result.contentHash).toBe(HASH);
	});

	it("moves an entry through typing: a retitled block is stored under its new name", () => {
		const at = TEXT.indexOf(NOTE.tasks[1]) + NOTE.tasks[1].length;
		const { step, after } = typing(doc(), at, at, " typed");
		const result = finishEntries(recordOf([1, 3]), doc(), [step], after);
		expect(texts(result.folds)).toEqual([`${NOTE.tasks[1]} typed`, NOTE.tasks[3]].sort());
		expect(result.contentHash).toBe(hashText(after.toString()));
	});

	it("applies actions in order, and the last one wins", () => {
		const on = doc();
		const run = (...folded: boolean[]) => texts(finishEntries(recordOf([1]), on, folded.map((f) => action(on, f, 1)), on).folds);
		expect(run(false, true)).toEqual(tasks(1));
		expect(run(true, false)).toEqual([]);
		expect(run(false, true, false)).toEqual([]);
	});

	it("a fold takes its block out of the dormant list", () => {
		const result = finishEntries(recordOf([1], [5]), doc(), [action(doc(), true, 5)], doc());
		expect(texts(result.folds)).toEqual(tasks(1, 5));
		expect(result.dormant).toEqual([]);
	});

	it("an unfold reaches an entry whose block was renamed before the pass began", () => {
		const current = doc(TEXT.replace(NOTE.tasks[1], "renamed task"));
		const renamed = buildAnchors(current.toString()).find((b) => b.anchor.text === "renamed task")!;
		const record = { contentHash: "old", folds: [renamed.anchor as unknown as StoredAnchor], dormant: [] };
		const result = finishEntries(record, current, [action(current, false, 1, "renamed task")], current);
		expect(result.folds).toEqual([]);
	});

	it("an action made before later typing is moved through it", () => {
		const on = doc();
		const at = TEXT.indexOf(NOTE.tasks[2]) + NOTE.tasks[2].length;
		const { step, after } = typing(on, at, at, " later");
		const result = finishEntries(recordOf([]), on, [action(on, true, 2), step], after);
		expect(texts(result.folds)).toEqual([`${NOTE.tasks[2]} later`]);
	});

	it("a block that is gone takes no neighbour's place", () => {
		const line = doc().lineAt(TEXT.indexOf(NOTE.tasks[1])).number;
		const { step, after } = typing(doc(), doc().line(line).from, doc().line(line + 2).from, "");
		const result = finishEntries(recordOf([1]), doc(), [step], after);
		const keys = new Set(buildAnchors(after.toString()).map((b) => anchorKey(b.anchor)));
		expect(result.folds.filter((raw) => keys.has(anchorKey(parseAnchor(raw)!)))).toEqual([]);
	});

	it("an empty record stays empty until the user folds", () => {
		const empty = { contentHash: "old", folds: [], dormant: [] };
		expect(finishEntries(empty, doc(), [], doc())).toEqual({ contentHash: HASH, folds: [], dormant: [] });
		expect(texts(finishEntries(empty, doc(), [action(doc(), true, 0)], doc()).folds)).toEqual(tasks(0));
	});
});

/** One random run: the steps the pass would have logged, and the same done in a real pane after
 * the record was already stored. */
function randomRun(seed: number): { finished: FileFoldRecord; afterwards: FileFoldRecord } {
	const random = seededRandom(seed);
	const pick = (n: number) => Math.floor(random() * n);
	const start = recordOf([1, 3, 6], [5]);

	const store = new FoldStore({ loadData: async () => null, saveData: async () => {} });
	store.set(PATH, structuredClone(start));
	const noteTrack = new NoteTrack(store);
	const view = new EditorView({
		state: EditorState.create({
			doc: TEXT,
			extensions: [codeFolding(), createEditorWatcher({ store, noteTrack, window }), editorInfoField.init(() => ({ file: { path: PATH, extension: "md" } }))],
		}),
		parent: document.body,
	});

	const steps: PassStep[] = [];
	const type = (from: number, to: number, insert: string) => {
		const tr = view.state.update({ changes: { from, to, insert }, annotations: Transaction.userEvent.of("input.type") });
		view.dispatch(tr);
		steps.push({ changes: tr.changes });
	};

	const count = 3 + pick(12);
	for (let i = 0; i < count; i++) {
		const now = view.state.doc;
		const blocks = buildAnchors(now.toString()).filter((b) => b.anchor.kind === "task" && b.range.endLine > b.range.startLine);
		const kind = pick(7);
		if (kind === 0) type(0, 0, `typed line ${i}\n`);
		else if (blocks.length === 0) continue;
		else {
			const block = blocks[pick(blocks.length)];
			const first = now.line(block.range.startLine);
			if (kind === 1) type(first.to, first.to, ` more${i}`);
			else if (kind === 2) type(first.from, first.from, `- [ ] added task ${i}\n\t- detail\n`);
			else if (kind === 3 && blocks.length > 2) type(first.from, Math.min(now.length, now.line(block.range.endLine).to + 1), "");
			else {
				const folded = kind !== 4;
				const range = { from: first.to, to: now.line(block.range.endLine).to };
				view.dispatch({ effects: (folded ? foldEffect : unfoldEffect).of(range) });
				steps.push({ doc: now, ops: [{ folded, block }] });
			}
		}
	}

	noteTrack.refresh(PATH);
	const result = { finished: finishEntries(start, doc(), steps, view.state.doc), afterwards: store.get(PATH)! };
	expect(result.finished.contentHash).toBe(hashText(view.state.doc.toString()));
	view.destroy();
	view.dom.remove();
	return result;
}

describe("finishEntries over seeded random runs of typing, folds and unfolds", () => {
	const keys = (entries: readonly StoredAnchor[]) => entries.map((raw) => anchorKey(parseAnchor(raw)!)).sort();

	it.each(Array.from({ length: 60 }, (_, i) => i + 1))("seed %i equals ending the pass first and then doing the same", (seed) => {
		const { finished, afterwards } = randomRun(seed);
		expect({ seed, folds: keys(finished.folds), dormant: keys(finished.dormant) }).toEqual({
			seed,
			folds: keys(afterwards.folds),
			dormant: keys(afterwards.dormant),
		});
	});
});
